import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { firstTopicPosition, nextTopicPosition } from '../club/poetry.js'
import { ApiError } from '../registration/errors.js'
import { addDaysToDate, isDateText, localDate } from '../shared/local-time.js'
import { type CipaiTable, hanOnly, loadCipaiTable, loadPoetryBank, poemTopic, type ChainTopic, type PoetryBank } from '../shared/poetry-bank.js'
import type { Database } from '../shared/schema.js'
import type { AdminDeps } from './app.js'

// The poetry club's days ahead: the chain topic and the Poemle line of today and the days after it, each set by hand
// or left to the school. A day set here is written ahead into the day's row (`chain_days`, `poemle_days`), marked
// `set_by_admin`; when the day comes, the club takes the row as it takes any day already fixed. A chain topic set here
// takes no part in the topics in turn: the day after it goes on from the last day before it that came from the file.
//
// - A day is set or cleared until it is begun: a chain poem started, or a Poemle guess made. Then it is locked
//   (`poetry_day_started`), so the topic or the answer does not change under the students.
// - A ci's tune must be one of `cipai.txt`, its lines as the tune has them; a poem has 5 or 7 characters a line.
// - A Poemle line may be one the bank does not have. The answer is shown here only for a line set by hand; a line the
//   school picked at random stays unknown to the admin too.
// - Nothing set ahead reaches a student before its day: the club answers for today only, and the results of a Poemle
//   day set here that no one played are not shown (`poemleResults`).
//
// A guess or a first line racing a change in the same instant may still go by the old row; the chain poem keeps the
// shape it was started with, and the lock above holds from then on.

/** How many days the page plans, today first; a day after them cannot be set yet. */
export const PLAN_DAYS = 30
const MAX_TOPIC_CHARS = 20
const MIN_POEMLE_CHARS = 4
const MAX_POEMLE_CHARS = 30
const MAX_SOURCE_CHARS = 40

const STARTED = new ApiError(409, 'poetry_day_started')
const UNREADABLE = new ApiError(503, 'poetry_files_unreadable')

/** The poetry club's bank and tunes as the admin reads them; null when they could not be read. */
export type AdminPoetry = { bank: PoetryBank; cipai: CipaiTable } | null

/**
 * Reads the poetry club's files for the plan. A file that is wrong does not stop the registration service, which only
 * plans with them: it is logged, and the plan's routes answer 503 `poetry_files_unreadable` until a start reads them.
 * The club service, which plays with them, still stops at the start on the same file.
 */
export function loadAdminPoetry(dir: string, log: (message: string) => void): AdminPoetry {
  try {
    const cipai = loadCipaiTable(dir)
    return { bank: loadPoetryBank(dir, cipai), cipai }
  } catch (err) {
    log(`读不了古诗词社的题库，后台排不了题目：${err instanceof Error ? err.message : '未知错误'}`)
    return null
  }
}
const bad = (message: string) => new ApiError(422, 'invalid_request', {}, message)

export interface PlannedChain {
  topic: string
  form: 'jueju' | 'lvshi' | 'ci'
  chars: 5 | 7 | null
  cipai: string | null
  lineChars: number[]
  /** Set by hand here. */
  setByAdmin: boolean
  /** Fixed already (asked for, or set here); else what the topics in turn would give the day as things stand. */
  fixed: boolean
  /** A poem has been started that day: it cannot be changed. */
  started: boolean
}

export interface PlannedPoemle {
  setByAdmin: boolean
  /** The line, only when set by hand. */
  line: { sentence: string; title: string; author: string } | null
  /** The school picked the day's line already (at random, unknown here). */
  picked: boolean
  /** Someone guessed that day: it cannot be changed. */
  started: boolean
}

export interface PlanDay {
  date: string
  chain: PlannedChain
  poemle: PlannedPoemle
}

export interface PoetryPlan {
  today: string
  days: PlanDay[]
  /** The tunes a ci may be set to, in the order of `cipai.txt`. */
  cipai: { name: string; lineChars: number[] }[]
}

const shapeOf = (t: ChainTopic) => ({
  topic: t.topic,
  form: t.form,
  chars: t.chars,
  cipai: t.cipai,
  lineChars: [...t.lineChars],
})

export function poetryPlanRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock } = deps
  /** The files, or the 503 when they could not be read: every route of the plan needs them. */
  function files(): { bank: PoetryBank; cipai: CipaiTable } {
    if (deps.poetry === null) throw UNREADABLE
    return deps.poetry
  }
  const todayOf = () => localDate(clock.now(), config.timezone)

  /** The date in the path, if it is one of the days planned; else a 404 or a 422 saying why. */
  function plannedDate(params: unknown): string {
    const { date } = params as { date: string }
    if (!isDateText(date)) throw new ApiError(404, 'not_found')
    const today = todayOf()
    if (date < today) throw bad('过去的日子不能再改。')
    if (date > addDaysToDate(today, PLAN_DAYS - 1)) throw bad(`只能指定今天起 ${PLAN_DAYS} 天以内的日子。`)
    return date
  }

  async function plan(from: Kysely<Database> = db): Promise<PoetryPlan> {
    const { bank, cipai } = files()
    const today = todayOf()
    const end = addDaysToDate(today, PLAN_DAYS - 1)
    const chainRows = await from.selectFrom('chainDays').selectAll().where('date', '>=', today).where('date', '<=', end).execute()
    const begunChains = await from.selectFrom('chainPoems').select('date').distinct().where('date', '>=', today).where('date', '<=', end).execute()
    const poemleRows = await from.selectFrom('poemleDays').selectAll().where('date', '>=', today).where('date', '<=', end).execute()
    const guessed = await from.selectFrom('poemleAttempts').select('date').distinct().where('date', '>=', today).where('date', '<=', end).execute()
    // Where the topics in turn stand before today, as the club goes on from it.
    const before = await from
      .selectFrom('chainDays')
      .selectAll()
      .where('date', '<', today)
      .where('position', 'is not', null)
      .orderBy('date', 'desc')
      .limit(1)
      .executeTakeFirst()

    const chainOf = new Map(chainRows.map((r) => [r.date, r]))
    const poemleOf = new Map(poemleRows.map((r) => [r.date, r]))
    const chainStarted = new Set(begunChains.map((r) => r.date))
    const poemleStarted = new Set(guessed.map((r) => r.date))
    const rowTopic = (r: (typeof chainRows)[number]): ChainTopic => ({
      topic: r.topic,
      chars: r.chars as 5 | 7 | null,
      form: r.form,
      cipai: r.cipai,
      lineChars: r.lineChars,
    })
    let cursor = before === undefined ? null : { topic: rowTopic(before), position: before.position! }

    const days: PlanDay[] = []
    for (let i = 0; i < PLAN_DAYS; i++) {
      const date = addDaysToDate(today, i)
      const row = chainOf.get(date)
      let topic: ChainTopic
      if (row !== undefined) {
        topic = rowTopic(row)
        if (row.position !== null) cursor = { topic, position: row.position }
      } else {
        const position = cursor === null ? firstTopicPosition(bank, date) : nextTopicPosition(bank, cursor.topic, cursor.position)
        topic = bank.topics[position]!
        cursor = { topic, position }
      }
      const p = poemleOf.get(date)
      days.push({
        date,
        chain: { ...shapeOf(topic), setByAdmin: row?.setByAdmin ?? false, fixed: row !== undefined, started: chainStarted.has(date) },
        poemle: {
          setByAdmin: p?.setByAdmin ?? false,
          line: p?.setByAdmin === true ? { sentence: p.sentence, title: p.title, author: p.author } : null,
          picked: p !== undefined && !p.setByAdmin,
          started: poemleStarted.has(date),
        },
      })
    }
    return { today, days, cipai: [...cipai].map(([name, lineChars]) => ({ name, lineChars: [...lineChars] })) }
  }

  /** The topic asked for, checked as the topics file is. */
  function chainTopicOf(body: { topic?: unknown; form?: unknown; chars?: unknown; cipai?: unknown }): ChainTopic {
    const { cipai } = files()
    const topic = typeof body.topic === 'string' ? body.topic.trim() : ''
    if (topic === '' || [...topic].length > MAX_TOPIC_CHARS || /[|\r\n]/.test(topic)) {
      throw bad(`题目要写 1 到 ${MAX_TOPIC_CHARS} 个字，不能有“|”和换行。`)
    }
    if (body.form === 'ci') {
      const shape = typeof body.cipai === 'string' ? cipai.get(body.cipai) : undefined
      if (shape === undefined) throw bad('词牌要从词牌表里选。')
      return { topic, chars: null, form: 'ci', cipai: body.cipai as string, lineChars: [...shape] }
    }
    if (body.form !== 'jueju' && body.form !== 'lvshi') throw bad('体裁要是绝句、律诗或者词。')
    if (body.chars !== 5 && body.chars !== 7) throw bad('诗要是五言或者七言。')
    return poemTopic(topic, body.chars, body.form)
  }

  /** The line asked for: its characters as Poemle plays them, and where it is from. */
  function poemleLineOf(body: { sentence?: unknown; title?: unknown; author?: unknown }) {
    const sentence = typeof body.sentence === 'string' ? body.sentence.trim() : ''
    const answer = hanOnly(sentence)
    const n = answer === null ? 0 : [...answer].length
    if (answer === null || n < MIN_POEMLE_CHARS || n > MAX_POEMLE_CHARS) {
      throw bad(`诗句要有 ${MIN_POEMLE_CHARS} 到 ${MAX_POEMLE_CHARS} 个汉字，除了汉字只能有标点。`)
    }
    const source = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
    const title = source(body.title)
    const author = source(body.author)
    if (title === '' || author === '' || [...title].length > MAX_SOURCE_CHARS || [...author].length > MAX_SOURCE_CHARS) {
      throw bad(`诗题和作者都要写，各不超过 ${MAX_SOURCE_CHARS} 个字。`)
    }
    return { sentence, answer, title, author }
  }

  const chainStarted = async (trx: Kysely<Database>, date: string) =>
    (await trx.selectFrom('chainPoems').select('id').where('date', '=', date).limit(1).executeTakeFirst()) !== undefined
  const poemleStarted = async (trx: Kysely<Database>, date: string) =>
    (await trx.selectFrom('poemleAttempts').select('date').where('date', '=', date).limit(1).executeTakeFirst()) !== undefined

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    app.get('/clubs/poetry/plan', async (): Promise<PoetryPlan> => plan())

    // The fields are read by hand, so that the admin is told what is wrong rather than given a bare 400.
    app.put(
      '/clubs/poetry/plan/:date/chain',
      {
        schema: {
          body: Type.Object(
            { topic: Type.Unknown(), form: Type.Unknown(), chars: Type.Optional(Type.Unknown()), cipai: Type.Optional(Type.Unknown()) },
            { additionalProperties: false },
          ),
        },
      },
      async (request): Promise<PoetryPlan> => {
        const date = plannedDate(request.params)
        const topic = chainTopicOf(request.body)
        const now = clock.now()
        const answer = await db.transaction().execute(async (trx) => {
          // Two changes of one day take turns; the club's own first fix of the day waits on the row too.
          await trx.selectFrom('chainDays').select('date').where('date', '=', date).forUpdate().executeTakeFirst()
          if (await chainStarted(trx, date)) throw STARTED
          const values = { topic: topic.topic, chars: topic.chars, form: topic.form, cipai: topic.cipai, lineChars: [...topic.lineChars], position: null, setByAdmin: true, createdAt: now }
          await trx
            .insertInto('chainDays')
            .values({ date, ...values })
            .onConflict((oc) => oc.column('date').doUpdateSet(values))
            .execute()
          return plan(trx)
        })
        request.log.info({ date, action: 'set_chain' }, 'admin poetry plan')
        return answer
      },
    )

    app.delete('/clubs/poetry/plan/:date/chain', async (request): Promise<PoetryPlan> => {
      const date = plannedDate(request.params)
      const answer = await db.transaction().execute(async (trx) => {
        await trx.selectFrom('chainDays').select('date').where('date', '=', date).forUpdate().executeTakeFirst()
        if (await chainStarted(trx, date)) throw STARTED
        // Only a day set here; the day then goes back to the topics in turn when it is next asked for.
        await trx.deleteFrom('chainDays').where('date', '=', date).where('setByAdmin', '=', true).execute()
        return plan(trx)
      })
      request.log.info({ date, action: 'clear_chain' }, 'admin poetry plan')
      return answer
    })

    app.put(
      '/clubs/poetry/plan/:date/poemle',
      {
        schema: {
          body: Type.Object({ sentence: Type.Unknown(), title: Type.Unknown(), author: Type.Unknown() }, { additionalProperties: false }),
        },
      },
      async (request): Promise<PoetryPlan> => {
        const date = plannedDate(request.params)
        const line = poemleLineOf(request.body)
        const now = clock.now()
        const answer = await db.transaction().execute(async (trx) => {
          await trx.selectFrom('poemleDays').select('date').where('date', '=', date).forUpdate().executeTakeFirst()
          if (await poemleStarted(trx, date)) throw STARTED
          const values = { ...line, setByAdmin: true, createdAt: now }
          await trx
            .insertInto('poemleDays')
            .values({ date, ...values })
            .onConflict((oc) => oc.column('date').doUpdateSet(values))
            .execute()
          return plan(trx)
        })
        // The line itself is never logged: it is the answer.
        request.log.info({ date, action: 'set_poemle' }, 'admin poetry plan')
        return answer
      },
    )

    app.delete('/clubs/poetry/plan/:date/poemle', async (request): Promise<PoetryPlan> => {
      const date = plannedDate(request.params)
      const answer = await db.transaction().execute(async (trx) => {
        await trx.selectFrom('poemleDays').select('date').where('date', '=', date).forUpdate().executeTakeFirst()
        if (await poemleStarted(trx, date)) throw STARTED
        // The day then gets a line at random when it is first asked for, as any day.
        await trx.deleteFrom('poemleDays').where('date', '=', date).where('setByAdmin', '=', true).execute()
        return plan(trx)
      })
      request.log.info({ date, action: 'clear_poemle' }, 'admin poetry plan')
      return answer
    })
  }
}
