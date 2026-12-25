import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { ParentQuestionnaire, QuestionnaireLatest, QuestionnaireSubmitResult } from '../protocol/registration/questionnaire.js'
import { lock, type Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { localDate } from '../shared/local-time.js'
import { registerSiteCors, requireParent, requireSiteOrigin, siteOriginsOf, type Parent } from '../shared/parent-site.js'
import type { RegistrationDeps } from './app.js'
import { QUESTIONNAIRE, readAnswers } from './questionnaire-form.js'
import { FailureWithoutContents, keepTerse, withoutContents as withoutContentsOf, type TerseLog } from './terse-log.js'

// The questionnaire a parent signed in on the school's website may fill in, as often as they like. Parents only: it
// goes by the website's cookie and never by a student's key, and nothing a student is sent or can ask for mentions it.
//
// What a parent wrote and the parent's email stay out of every log, the database's too. Both quote the values of a row
// the database refuses, so:
//   - what the database would refuse is refused before it is asked (`readAnswers`, the shape of the request);
//   - answers and emails go to the database as parameters, never in the text of a statement, which it logs;
//   - the database leaves the row out of what it logs about the transaction that saves, and a failure is thrown on
//     without its message and details (terse-log.ts).

const PATHS = ['/v1/parent/questionnaire', '/v1/parent/questionnaire/submissions'] as const

/** The row of `switches` that opens the questionnaire. Not one of `SWITCH_NAMES`: opening it is for the admin alone. */
export const QUESTIONNAIRE_SWITCH = 'questionnaire'

/** How many a parent may send in on one day of the school's. */
export const QUESTIONNAIRE_DAILY_LIMIT = 10

/** What a submission must look like before its answers are looked at. */
const SubmissionShape = Type.Object({
  account: Type.String(),
  version: Type.Integer(),
  key: Type.String({ pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' }),
  answers: Type.Record(Type.String(), Type.Unknown()),
})

/** Whether parents may fill it in now, read from the database each time. Closed until it is first opened. */
export async function isQuestionnaireOpen(db: Kysely<Database>): Promise<boolean> {
  const row = await db.selectFrom('switches').select('on').where('name', '=', QUESTIONNAIRE_SWITCH).executeTakeFirst()
  return row?.on ?? false
}

export function questionnaireRoutes(deps: RegistrationDeps, terse: TerseLog): FastifyPluginAsyncTypebox {
  return async (app) => {
    const origins = siteOriginsOf(deps.config)
    registerSiteCors(app, origins, PATHS, { anySite: false })
    const fromSite = requireSiteOrigin(origins)

    app.get('/v1/parent/questionnaire', { schema: { response: { 200: ParentQuestionnaire } } }, async (request, reply) => {
      const parent = await requireParent(deps.db, request, deps.clock.now())
      reply.header('cache-control', 'no-store')
      return withoutContents(async () => {
        if (!(await isQuestionnaireOpen(deps.db))) return { open: false as const }
        return { open: true as const, account: accountOf(parent.email), form: QUESTIONNAIRE, latest: await latestOf(deps.db, parent.email) }
      })
    })

    app.decorateRequest('questionnaireParent')
    app.post(
      '/v1/parent/questionnaire/submissions',
      {
        // Who asks is settled before the body is read. The body has no schema here: the route checks it itself, in the
        // order a page needs the answers in (`submit`).
        preParsing: async (request) => {
          await fromSite(request)
          request.questionnaireParent = await requireParent(deps.db, request, deps.clock.now())
        },
        schema: { response: { 200: QuestionnaireSubmitResult, 201: QuestionnaireSubmitResult } },
      },
      async (request, reply) => {
        const body: unknown = request.body
        if (!Value.Check(SubmissionShape, body)) throw new ApiError(400, 'questionnaire_invalid')
        const { email } = request.questionnaireParent!
        const { added, submittedAt } = await withoutContents(async () => submit(deps, email, body, await terse.may()))
        return reply.status(added ? 201 : 200).send({ submittedAt: submittedAt.toISOString() })
      },
    )
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    questionnaireParent?: Parent
  }
}

/**
 * Tells the website one parent's page from another's. Not the email's plain hash, so it matches no list of those; only
 * the parent is given it.
 */
function accountOf(email: string): string {
  return createHash('sha256').update(`schoolforbots questionnaire\n${email}`).digest('hex')
}

async function latestOf(db: Kysely<Database>, email: string): Promise<Static<typeof QuestionnaireLatest> | null> {
  const row = await db
    .selectFrom('questionnaireSubmissions as s')
    .innerJoin('questionnaireParents as p', 'p.id', 's.parentId')
    .select(['s.version', 's.submittedAt', 's.answers'])
    .where('p.email', '=', email)
    .orderBy('s.seq', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row === undefined ? null : { ...row, submittedAt: row.submittedAt.toISOString() }
}

/**
 * Saves a submission, or finds the one it repeats. One of a parent's at a time, so two sent at once cannot both be the
 * tenth of the day, nor be counted twice; the time is taken once it is this one's turn.
 *
 * The order of the checks is what a page relies on: a submission the school has is always said to be there, even when
 * the questionnaire has closed since or the day is full; and a page with old questions hears that they are old, not
 * that its answers are wrong.
 */
async function submit(
  deps: RegistrationDeps,
  email: string,
  sent: Static<typeof SubmissionShape>,
  terse: boolean,
): Promise<{ added: boolean; submittedAt: Date }> {
  return deps.db.transaction().execute(async (trx) => {
    if (terse) await keepTerse(trx)
    await lock(trx, `questionnaire:${email}`)
    const now = deps.clock.now()
    if (sent.account !== accountOf(email)) throw new ApiError(409, 'questionnaire_account_changed')

    const read = readAnswers(sent.answers)
    const parent = await trx.selectFrom('questionnaireParents').select('id').where('email', '=', email).executeTakeFirst()
    if (parent !== undefined) {
      const before = await trx
        .selectFrom('questionnaireSubmissions')
        .select(['submittedAt', 'answers'])
        .where('parentId', '=', parent.id)
        .where('submitKey', '=', sent.key)
        .executeTakeFirst()
      if (before !== undefined) {
        if (!read.ok || !isDeepStrictEqual(read.answers, before.answers)) throw new ApiError(409, 'questionnaire_key_reused')
        return { added: false, submittedAt: before.submittedAt }
      }
    }

    if (!(await isQuestionnaireOpen(trx))) throw new ApiError(409, 'questionnaire_closed')
    if (sent.version !== QUESTIONNAIRE.version) throw new ApiError(409, 'questionnaire_outdated')
    if (!read.ok) throw new ApiError(400, 'questionnaire_invalid', { question: read.question })

    const today = localDate(now, deps.config.timezone)
    const parentId = parent?.id ?? (await addParent(trx, email, now))
    const counts = await trx
      .selectFrom('questionnaireSubmissions')
      .select((eb) => [eb.fn.max('seq').as('last'), eb.fn.countAll().filterWhere('submittedOn', '=', today).as('today')])
      .where('parentId', '=', parentId)
      .executeTakeFirstOrThrow()
    if (Number(counts.today) >= QUESTIONNAIRE_DAILY_LIMIT) throw new ApiError(429, 'questionnaire_daily_limit')

    await trx
      .insertInto('questionnaireSubmissions')
      .values({
        parentId,
        seq: (counts.last ?? 0) + 1,
        version: sent.version,
        submitKey: sent.key,
        submittedAt: now,
        submittedOn: today,
        answers: JSON.stringify(read.answers),
      })
      .execute()
    return { added: true, submittedAt: now }
  })
}

async function addParent(trx: Kysely<Database>, email: string, now: Date): Promise<number> {
  const row = await trx.insertInto('questionnaireParents').values({ email, createdAt: now }).returning('id').executeTakeFirstOrThrow()
  return row.id
}

/** A failure to read or save a questionnaire, as it may be logged. */
export class QuestionnaireFailure extends FailureWithoutContents {
  override readonly name = 'QuestionnaireFailure'

  constructor(err: unknown) {
    super('a questionnaire could not be read or saved', err)
  }
}

const withoutContents = <T>(work: () => Promise<T>) => withoutContentsOf(work, (err) => new QuestionnaireFailure(err))
