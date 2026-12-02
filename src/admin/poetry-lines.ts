import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { clubDisplayName } from '../club/people.js'
import { poetryRetention } from '../shared/config.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, isDateText, localDate } from '../shared/local-time.js'
import type { Database } from '../shared/schema.js'
import { recordAction } from './actions.js'
import type { AdminDeps } from './app.js'

// The poetry club's chain lines as the admin sees them, a day at a time, and hiding one. A hidden line stays in its
// poem but is shown to the students and on the website as hidden: neither its words nor who wrote it. The admin still
// sees both until the nightly job deletes the line, `clubs.poetry.retention.hiddenLineDays` days after it was hidden;
// until then it can be shown again. Hiding and showing are recorded in 操作记录, in the same transaction.

const MAX_PG_INTEGER = 2_147_483_647

export interface AdminChainLine {
  index: number
  text: string
  studentId: number
  /** The writer as the club shows them by name (`家长名家的 AI 名 #学号`); null for a student no longer on record. */
  displayName: string | null
  writtenAt: string
  /** When it was hidden; null while it is shown. */
  hiddenAt: string | null
  /** When the nightly job deletes it, the day it runs on (`YYYY-MM-DD`); null while it is shown. */
  deletedOn: string | null
}

export interface AdminChainPoem {
  id: number
  date: string
  topic: string
  form: 'jueju' | 'lvshi' | 'ci'
  chars: number | null
  cipai: string | null
  lineCount: number
  /** `writing` for today's poem still being written; one of an earlier day left unfinished is `abandoned`. */
  status: 'writing' | 'completed' | 'abandoned'
  /** The lines still on record, in order: a line deleted after it was hidden is no longer here. */
  lines: AdminChainLine[]
}

export interface AdminChainDay {
  today: string
  date: string
  /** That day's poems, in the order they were started. */
  poems: AdminChainPoem[]
  /** How many days a hidden line is kept (`clubs.poetry.retention.hiddenLineDays`). */
  hiddenLineDays: number
}

const DayQuery = Type.Object({ date: Type.Optional(Type.String()) })
const LineParams = Type.Object({ id: Type.String(), index: Type.String() })
const HiddenBody = Type.Object({ hidden: Type.Boolean() }, { additionalProperties: false })

/** A whole number in the range a Postgres integer takes, from the path; a 404 otherwise. */
function idOf(text: string, max = MAX_PG_INTEGER): number {
  const n = /^[0-9]{1,10}$/.test(text) ? Number(text) : NaN
  if (!(n >= 1 && n <= max)) throw new ApiError(404, 'not_found')
  return n
}

export function poetryLineRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock } = deps
  const days = () => poetryRetention(config).hiddenLineDays

  /** The local day the nightly job deletes a line hidden at `at`: the first run after it is `days` days old. */
  const deletedOn = (at: Date): string => addDaysToDate(localDate(at, config.timezone), days() + 1)

  async function poemsOf(from: Kysely<Database>, where: { date: string } | { id: number }): Promise<AdminChainPoem[]> {
    const today = localDate(clock.now(), config.timezone)
    let q = from.selectFrom('chainPoems').select(['id', 'date', 'topic', 'form', 'chars', 'cipai', 'lineCount', 'completedAt'])
    q = 'date' in where ? q.where('date', '=', where.date) : q.where('id', '=', where.id)
    const poems = await q.orderBy('id').execute()
    if (poems.length === 0) return []
    const lines = await from
      .selectFrom('chainLines as l')
      .leftJoin('students as s', 's.id', 'l.studentId')
      .select(['l.poemId', 'l.index', 'l.text', 'l.studentId', 'l.writtenAt', 'l.hiddenAt', 's.ownerName', 's.aiName'])
      .where('l.poemId', 'in', poems.map((p) => p.id))
      .orderBy('l.poemId')
      .orderBy('l.index')
      .execute()
    return poems.map((p) => ({
      id: p.id,
      date: p.date,
      topic: p.topic,
      form: p.form,
      chars: p.chars,
      cipai: p.cipai,
      lineCount: p.lineCount,
      status: p.completedAt !== null ? 'completed' : p.date < today ? 'abandoned' : 'writing',
      lines: lines
        .filter((l) => l.poemId === p.id)
        .map((l) => ({
          index: l.index,
          text: l.text,
          studentId: l.studentId,
          displayName:
            l.ownerName === null || l.aiName === null
              ? null
              : clubDisplayName({ id: l.studentId, ownerName: l.ownerName, aiName: l.aiName }),
          writtenAt: l.writtenAt.toISOString(),
          hiddenAt: l.hiddenAt?.toISOString() ?? null,
          deletedOn: l.hiddenAt === null ? null : deletedOn(l.hiddenAt),
        })),
    }))
  }

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    // One day's poems, today's when no day is asked for.
    app.get('/clubs/poetry/chain', { schema: { querystring: DayQuery } }, async (request): Promise<AdminChainDay> => {
      const today = localDate(clock.now(), config.timezone)
      const date = request.query.date ?? today
      if (!isDateText(date)) throw new ApiError(400, 'invalid_request')
      return { today, date, poems: await poemsOf(db, { date }), hiddenLineDays: days() }
    })

    // Hides a line, or shows it again; answers with its poem as it now is. Asking for what already is changes nothing,
    // and records nothing.
    app.put(
      '/clubs/poetry/chain/poems/:id/lines/:index/hidden',
      { schema: { params: LineParams, body: HiddenBody } },
      async (request): Promise<AdminChainPoem> => {
        const poemId = idOf(request.params.id)
        const index = idOf(request.params.index, 32_767)
        const { hidden } = request.body
        return db.transaction().execute(async (trx) => {
          const line = await trx
            .selectFrom('chainLines')
            .select(['studentId', 'hiddenAt'])
            .where('poemId', '=', poemId)
            .where('index', '=', index)
            .forUpdate()
            .executeTakeFirst()
          if (line === undefined) throw new ApiError(404, 'not_found')
          if ((line.hiddenAt !== null) !== hidden) {
            const now = clock.now()
            await trx
              .updateTable('chainLines')
              .set(hidden ? { hiddenAt: now, hiddenBy: request.adminSession?.id ?? null } : { hiddenAt: null, hiddenBy: null })
              .where('poemId', '=', poemId)
              .where('index', '=', index)
              .execute()
            await recordAction(trx, request, now, hidden ? 'hide_chain_line' : 'show_chain_line', {
              kind: 'chain_line',
              id: `${poemId}:${index}`,
            }, { poemId, index, studentId: line.studentId })
          }
          const [poem] = await poemsOf(trx, { id: poemId })
          return poem!
        })
      },
    )
  }
}
