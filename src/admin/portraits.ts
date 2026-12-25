import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyError, FastifyPluginAsync, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { PortraitReason } from '../protocol/registration/portraits.js'
import {
  approve,
  arePortraitsOpen,
  PORTRAITS_SWITCH,
  portraitsOfStudents,
  reject,
  remove,
  type Verdict,
} from '../registration/portrait-store.js'
import { FailureWithoutContents, keepTerse, terseLog } from '../registration/terse-log.js'
import { lock, MEMBER_STATUSES } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import type { Database, PortraitStatus } from '../shared/schema.js'
import { recordAction, type ActionName } from './actions.js'
import type { AdminDeps } from './app.js'

// 大合照: the pictures parents hand in for the group picture on the website's home page. The admin alone sees them, lets
// one be shown, turns it down or takes it off, and opens and closes the whole of it. The switch is one of its own, not
// one of those of 开关和维护, which maintenance may change too.
//
// What each change does, and to which picture, is `src/registration/portrait-store.ts`'s, as for the parents. Here it is
// recorded in the same transaction, so neither is there without the other. No student is told of any of it. A failure is
// logged without the rows it is about, by the service and by the database (terse-log.ts).

/** How many pictures a page of a list has. */
const PAGE = 20

/** The most characters what is written to the parent may have. */
const NOTE_MAX = 100

type State = 'waiting' | 'shown'

export interface PortraitView {
  id: number
  studentId: number
  aiName: string
  receivedAt: string
  /** When it was approved; null while it waits. */
  reviewedAt: string | null
  /** The student is anonymous: not shown, though approved. */
  anonymous: boolean
  /** The student has one of the other list too: one waiting would take the place of the one shown. */
  hasOther: boolean
}

export type PortraitTotals = Record<State, number>

export interface PortraitPage {
  portraits: PortraitView[]
  /** What `after` is for the next page; null on the last. */
  nextAfter: number | null
  totals: PortraitTotals
}

export interface PortraitSwitchView {
  open: boolean
  /** When it was last opened or closed; null before the first time. */
  changedAt: string | null
}

/** Those of either list: of students in a class. One of a student who left, or who waits for a class, is in neither. */
const listed = (db: Kysely<Database>) => portraitsOfStudents(db).where('s.status', 'in', [...MEMBER_STATUSES])

async function totalsOf(db: Kysely<Database>): Promise<PortraitTotals> {
  const rows = await listed(db)
    .select((eb) => ['p.status', eb.fn.countAll().as('n')])
    .where('p.status', 'in', ['waiting', 'shown'])
    .groupBy('p.status')
    .execute()
  const of = (state: State) => Number(rows.find((row) => row.status === state)?.n ?? 0)
  return { waiting: of('waiting'), shown: of('shown') }
}

/** A picture's number in the path; one that is not a number is no picture's. */
function portraitIdOf(params: unknown): number {
  const { id } = params as { id: string }
  if (!/^[0-9]{1,9}$/.test(id)) throw new ApiError(404, 'not_found')
  return Number(id)
}

const VerdictBody = Type.Object({ reason: PortraitReason, note: Type.Optional(Type.String()) }, { additionalProperties: false })

/** What the parent will read: `other` says nothing by itself, so it comes with words. */
function verdictOf({ reason, note = '' }: Static<typeof VerdictBody>): Verdict {
  const words = note.replace(/\r\n?/g, '\n').trim()
  if (reason === 'other' && words === '') throw new ApiError(400, 'invalid_request', {}, '选“其他”时要写说明。')
  if ([...words].length > NOTE_MAX) throw new ApiError(400, 'invalid_request', {}, `说明最多 ${NOTE_MAX} 个字。`)
  if (/[^\P{Cc}\n]/u.test(words)) throw new ApiError(400, 'invalid_request', {}, '说明里有不能显示的字符，请删掉后再试。')
  return { reason, note: words === '' ? null : words }
}

/** What became of a picture that is not as the page showed it, for the admin to read. */
function changedWords(status: PortraitStatus, reviewed: boolean): string | undefined {
  switch (status) {
    case 'replaced':
      return reviewed
        ? '图片已变化：这名学生的新图已经通过并换上，现在展示的是新图。这次操作没有生效。'
        : '图片已变化：家长换了一张新图，这张不用再审。请刷新列表，看新的那张。'
    case 'withdrawn':
      return '图片已变化：家长把这张图撤回了。这次操作没有生效。'
    case 'removed':
      return '图片已变化：这张图已经被取下了，不用再操作。'
    case 'left':
      return '图片已变化：这名学生已经离校，图已经删掉了。'
    default:
      return undefined
  }
}

class PortraitFailure extends FailureWithoutContents {
  override readonly name = 'PortraitFailure'

  constructor(err: unknown) {
    super('a portrait could not be read or reviewed', err)
  }
}

export function portraitRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, clock } = deps

  async function switchView(): Promise<PortraitSwitchView> {
    const row = await db.selectFrom('switches').select('updatedAt').where('name', '=', PORTRAITS_SWITCH).executeTakeFirst()
    return { open: await arePortraitsOpen(db), changedAt: row?.updatedAt.toISOString() ?? null }
  }

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)
    const terse = terseLog(db, (message) => app.log.warn(message))

    // Passed on to the service's own handler, which logs it: with nothing of the rows in it, unless it is a refusal.
    app.setErrorHandler<FastifyError | ApiError>((error) => {
      const refused = error instanceof ApiError || (error.statusCode !== undefined && error.statusCode < 500)
      throw refused ? error : new PortraitFailure(error)
    })

    /** Runs `work` in a transaction that is logged tersely. */
    async function saving(work: (trx: Kysely<Database>) => Promise<void>): Promise<void> {
      const mayBeTerse = await terse.may()
      await db.transaction().execute(async (trx) => {
        if (mayBeTerse) await keepTerse(trx)
        await work(trx)
      })
    }

    /** Does something to the picture the page showed, and records it on its student. */
    async function change(
      request: FastifyRequest,
      action: ActionName,
      detail: Record<string, unknown>,
      work: (trx: Kysely<Database>, id: number, now: Date) => Promise<{ studentId: number }>,
    ): Promise<{ totals: PortraitTotals }> {
      const id = portraitIdOf(request.params)
      try {
        await saving(async (trx) => {
          const now = clock.now()
          const { studentId } = await work(trx, id, now)
          await recordAction(trx, request, now, action, { kind: 'student', id: studentId }, { portraitId: id, ...detail })
        })
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'portrait_changed')) throw err
        // An end is for good, so what is read now is what the change found.
        const { status, reviewedAt } = await db.selectFrom('portraits').select(['status', 'reviewedAt']).where('id', '=', id).executeTakeFirstOrThrow()
        throw new ApiError(err.status, err.code, { became: status }, changedWords(status, reviewedAt !== null))
      }
      return { totals: await totalsOf(db) }
    }

    // The first handed in first, a page at a time: `after` is the picture the last page ended at. The next page starts
    // after its place in the order, whatever has become of it since, so one handled or handed in meanwhile neither
    // repeats nor hides another.
    app.get(
      '/portraits',
      {
        schema: {
          querystring: Type.Object({
            state: Type.Union([Type.Literal('waiting'), Type.Literal('shown')]),
            after: Type.Optional(Type.String({ pattern: '^[0-9]{1,9}$' })),
          }),
        },
      },
      async (request): Promise<PortraitPage> => {
        const { state, after } = request.query
        const other: State = state === 'waiting' ? 'shown' : 'waiting'
        // One view of the database, so the page and the totals are of the same moment.
        const { rows, totals } = await db
          .transaction()
          .setIsolationLevel('repeatable read')
          .setAccessMode('read only')
          .execute(async (trx) => ({
            rows: await listed(trx)
              .select(['p.id', 'p.studentId', 's.aiName', 'p.receivedAt', 'p.reviewedAt', 's.liveAnonymous as anonymous'])
              .select((eb) =>
                eb
                  .exists(
                    eb
                      .selectFrom('portraits as o')
                      .select('o.id')
                      .whereRef('o.studentId', '=', 'p.studentId')
                      .whereRef('o.receivedAt', '>=', 's.queuedAt')
                      .where('o.status', '=', other),
                  )
                  .as('hasOther'),
              )
              .where('p.status', '=', state)
              .$if(after !== undefined, (qb) =>
                qb.where(sql<boolean>`(p.received_at, p.id) > (select received_at, id from portraits where id = ${Number(after)})`),
              )
              .orderBy('p.receivedAt')
              .orderBy('p.id')
              .limit(PAGE + 1)
              .execute(),
            totals: await totalsOf(trx),
          }))
        const page = rows.slice(0, PAGE)
        return {
          portraits: page.map((row) => ({
            ...row,
            hasOther: Boolean(row.hasOther),
            receivedAt: row.receivedAt.toISOString(),
            reviewedAt: row.reviewedAt?.toISOString() ?? null,
          })),
          nextAfter: rows.length > PAGE ? page[page.length - 1]!.id : null,
          totals,
        }
      },
    )

    // The large one, as the parent sees it, while it waits or is shown; that of a student waiting for a class too, for a
    // page opened before. Kept by no browser and no cache: `no-store`, as every answer of the admin API.
    app.get('/portraits/:id/image', async (request, reply) => {
      const row = await portraitsOfStudents(db)
        .innerJoin('portraitFiles as f', 'f.portraitId', 'p.id')
        .select('f.body')
        .where('p.id', '=', portraitIdOf(request.params))
        .where('f.size', '=', 0)
        .where('s.status', 'not in', ['dropped', 'expelled'])
        .executeTakeFirst()
      if (row === undefined) throw new ApiError(404, 'not_found')
      return reply.type('image/webp').send(row.body)
    })

    app.post('/portraits/:id/approve', async (request) => change(request, 'approve_portrait', {}, approve))

    app.post('/portraits/:id/reject', { schema: { body: VerdictBody } }, async (request) => {
      const verdict = verdictOf(request.body)
      return change(request, 'reject_portrait', { reason: verdict.reason }, (trx, id, now) => reject(trx, id, verdict, now))
    })

    app.post('/portraits/:id/remove', { schema: { body: VerdictBody } }, async (request) => {
      const verdict = verdictOf(request.body)
      return change(request, 'remove_portrait', { reason: verdict.reason }, (trx, id, now) => remove(trx, id, verdict, now))
    })

    app.get('/portraits/switch', switchView)

    // Opens or closes it: at once for the parents, whose routes read the switch each time, and within seconds on the
    // home page (crowd.ts). Asked for what it already is, it changes and records nothing.
    app.put(
      '/portraits/switch',
      { schema: { body: Type.Object({ open: Type.Boolean() }, { additionalProperties: false }) } },
      async (request) => {
        const { open } = request.body
        await saving(async (trx) => {
          await lock(trx, `switch:${PORTRAITS_SWITCH}`)
          if ((await arePortraitsOpen(trx)) === open) return
          const now = clock.now()
          await trx
            .insertInto('switches')
            .values({ name: PORTRAITS_SWITCH, on: open, updatedAt: now })
            .onConflict((oc) => oc.column('name').doUpdateSet({ on: open, updatedAt: now }))
            .execute()
          await recordAction(trx, request, now, open ? 'open_portraits' : 'close_portraits', { kind: 'portraits', id: 'switch' })
        })
        return switchView()
      },
    )
  }
}
