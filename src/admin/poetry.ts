import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { afterDay, isReplaceDay, nextInTurn, topicOf, turnBefore, type TurnDay } from '../club/chain-turn.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, isDateText, localDate } from '../shared/local-time.js'
import { type CipaiTable, hanOnly, loadCipaiTable, loadPoetryBank, poemTopic, type ChainTopic, type PoetryBank } from '../club/poetry-bank.js'
import type { Database } from '../shared/schema.js'
import type { AdminDeps } from './app.js'

// The poetry club's days ahead: the chain topic and the Poemle line of today and the days after it, each set by hand
// or left to the school. A day set here is written ahead into the day's row (`chain_days`, `poemle_days`), marked
// `set_by_admin`; when the day comes, the club takes the row as it takes any day already fixed.
//
// A chain topic is set one of two ways (`kind`), and the days after it are worked out by the same rules as the club's
// (chain-turn.ts):
// - `replace`: the topic the day had in turn is put aside for good (`chain_topic_bans`, until given back here); the
//   day keeps its place in the turn, so the days after it keep theirs.
// - `insert`: the day takes no part in the turn; the topic it had and all after it move on a day.
// Either way the topic set is passed over the next time the turn comes to it. A replace cleared or set as an insert
// gives back the topic it put aside, unless that was put aside before. The preview works a change out without keeping
// it, so the page can show what the days after would become.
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
  /** How it was set here: in place of the day's topic in turn, or as a day of its own; null when not set here. */
  kind: 'replace' | 'insert' | null
  /** The topic a `replace` put aside. */
  replaced: string | null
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
  /** The topics put aside by a replace, never to be set by the turn again; the latest first. */
  bans: { topic: string; date: string }[]
}

type ChainKind = 'replace' | 'insert'
type ChainRow = TurnDay & { date: string }

/** A day of the chain worked out: its row when it has one, else the topic of the turn and where it is. */
interface WorkedChainDay {
  date: string
  row: ChainRow | undefined
  topic: ChainTopic
  position: number | null
  skipped: string[]
}

/** Thrown to undo a preview's change, carrying the plan it gave. */
class Preview {
  constructor(readonly plan: PoetryPlan) {}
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

  const CHAIN_COLUMNS = ['date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'position', 'setByAdmin', 'kind', 'replacedTopic', 'skippedTopics'] as const

  /** The chain of the days from `today` to `end` as things stand; `except`, a day worked out as if it had no row. */
  async function chainDays(from: Kysely<Database>, bank: PoetryBank, today: string, end: string, except?: string): Promise<WorkedChainDay[]> {
    const rows = await from.selectFrom('chainDays').select(CHAIN_COLUMNS).where('date', '>=', today).where('date', '<=', end).execute()
    const rowOf = new Map(rows.filter((r) => r.date !== except).map((r) => [r.date, r]))
    let turn = await turnBefore(from, bank, today)
    const days: WorkedChainDay[] = []
    for (let date = today; date <= end; date = addDaysToDate(date, 1)) {
      const row = rowOf.get(date)
      if (row !== undefined) {
        turn = afterDay(bank, turn, row)
        days.push({ date, row, topic: topicOf(row), position: row.position, skipped: [...row.skippedTopics] })
      } else {
        const { position, skipped } = nextInTurn(bank, turn, date)
        const topic = bank.topics[position]!
        turn = afterDay(bank, turn, { ...shapeOf(topic), position, setByAdmin: false, kind: null, replacedTopic: null, skippedTopics: skipped })
        days.push({ date, row: undefined, topic, position, skipped })
      }
    }
    return days
  }

  async function plan(from: Kysely<Database> = db): Promise<PoetryPlan> {
    const { bank, cipai } = files()
    const today = todayOf()
    const end = addDaysToDate(today, PLAN_DAYS - 1)
    const chain = await chainDays(from, bank, today, end)
    const begunChains = await from.selectFrom('chainPoems').select('date').distinct().where('date', '>=', today).where('date', '<=', end).execute()
    const poemleRows = await from.selectFrom('poemleDays').selectAll().where('date', '>=', today).where('date', '<=', end).execute()
    const guessed = await from.selectFrom('poemleAttempts').select('date').distinct().where('date', '>=', today).where('date', '<=', end).execute()
    const bans = await from.selectFrom('chainTopicBans').select(['topic', 'date']).orderBy('createdAt', 'desc').orderBy('topic').execute()

    const poemleOf = new Map(poemleRows.map((r) => [r.date, r]))
    const chainStarted = new Set(begunChains.map((r) => r.date))
    const poemleStarted = new Set(guessed.map((r) => r.date))
    const days: PlanDay[] = chain.map(({ date, row, topic }) => {
      const p = poemleOf.get(date)
      const setByAdmin = row?.setByAdmin ?? false
      const kind: ChainKind | null = !setByAdmin ? null : isReplaceDay(row!) ? 'replace' : 'insert'
      return {
        date,
        chain: {
          ...shapeOf(topic),
          setByAdmin,
          kind,
          replaced: kind === 'replace' ? row!.replacedTopic : null,
          fixed: row !== undefined,
          started: chainStarted.has(date),
        },
        poemle: {
          setByAdmin: p?.setByAdmin ?? false,
          line: p?.setByAdmin === true ? { sentence: p.sentence, title: p.title, author: p.author } : null,
          picked: p !== undefined && !p.setByAdmin,
          started: poemleStarted.has(date),
        },
      }
    })
    return { today, days, cipai: [...cipai].map(([name, lineChars]) => ({ name, lineChars: [...lineChars] })), bans }
  }

  /**
   * Sets a day's chain topic one way or the other, in `trx`. A replace keeps the place, and the topic put aside, the
   * day had already (fixed by the club, or by an earlier replace); else it takes those the turn would give it.
   */
  async function setChain(trx: Kysely<Database>, date: string, topic: ChainTopic, kind: ChainKind, now: Date): Promise<void> {
    const { bank } = files()
    // Two changes of one day take turns; the club's own first fix of the day waits on the row too.
    const existing = await trx.selectFrom('chainDays').select(CHAIN_COLUMNS).where('date', '=', date).forUpdate().executeTakeFirst()
    if (await chainStarted(trx, date)) throw STARTED
    const wasReplace = existing !== undefined && isReplaceDay(existing)
    let turn: { position: number | null; replacedTopic: string | null; skippedTopics: string[] } = { position: null, replacedTopic: null, skippedTopics: [] }
    if (kind === 'replace') {
      if (wasReplace) turn = { position: existing.position, replacedTopic: existing.replacedTopic, skippedTopics: [...existing.skippedTopics] }
      else if (existing !== undefined && !existing.setByAdmin && existing.position !== null) {
        turn = { position: existing.position, replacedTopic: existing.topic, skippedTopics: [...existing.skippedTopics] }
      } else {
        const worked = (await chainDays(trx, bank, todayOf(), date, date)).at(-1)!
        turn = { position: worked.position, replacedTopic: worked.topic.topic, skippedTopics: worked.skipped }
      }
      if (turn.replacedTopic !== null) {
        await trx
          .insertInto('chainTopicBans')
          .values({ topic: turn.replacedTopic, date, createdAt: now })
          .onConflict((oc) => oc.column('topic').doNothing())
          .execute()
      }
    } else if (wasReplace) await giveBack(trx, existing)
    const values = { ...shapeOf(topic), ...turn, kind, setByAdmin: true, createdAt: now }
    await trx
      .insertInto('chainDays')
      .values({ date, ...values })
      .onConflict((oc) => oc.column('date').doUpdateSet(values))
      .execute()
  }

  /** Gives back the topic a replace put aside, unless it had been put aside before (on another day). */
  async function giveBack(trx: Kysely<Database>, day: ChainRow): Promise<void> {
    if (day.replacedTopic === null) return
    await trx.deleteFrom('chainTopicBans').where('topic', '=', day.replacedTopic).where('date', '=', day.date).execute()
  }

  /** The way asked for. */
  function kindOf(body: { kind?: unknown }): ChainKind {
    if (body.kind !== 'replace' && body.kind !== 'insert') throw bad('要选是换掉这天的题目，还是这天插一个题目。')
    return body.kind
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
    const chainBody = Type.Object(
      { topic: Type.Unknown(), form: Type.Unknown(), chars: Type.Optional(Type.Unknown()), cipai: Type.Optional(Type.Unknown()), kind: Type.Unknown() },
      { additionalProperties: false },
    )
    app.put('/clubs/poetry/plan/:date/chain', { schema: { body: chainBody } }, async (request): Promise<PoetryPlan> => {
      const date = plannedDate(request.params)
      const topic = chainTopicOf(request.body)
      const kind = kindOf(request.body)
      const answer = await db.transaction().execute(async (trx) => {
        await setChain(trx, date, topic, kind, clock.now())
        return plan(trx)
      })
      request.log.info({ date, action: 'set_chain', kind }, 'admin poetry plan')
      return answer
    })

    // The plan as the change would make it; nothing is kept.
    app.post('/clubs/poetry/plan/:date/chain/preview', { schema: { body: chainBody } }, async (request): Promise<PoetryPlan> => {
      const date = plannedDate(request.params)
      const topic = chainTopicOf(request.body)
      const kind = kindOf(request.body)
      try {
        await db.transaction().execute(async (trx) => {
          await setChain(trx, date, topic, kind, clock.now())
          throw new Preview(await plan(trx))
        })
      } catch (err) {
        if (err instanceof Preview) return err.plan
        throw err
      }
      throw new Error('a preview kept its change')
    })

    app.delete('/clubs/poetry/plan/:date/chain', async (request): Promise<PoetryPlan> => {
      const date = plannedDate(request.params)
      const answer = await db.transaction().execute(async (trx) => {
        const existing = await trx.selectFrom('chainDays').select(CHAIN_COLUMNS).where('date', '=', date).forUpdate().executeTakeFirst()
        if (await chainStarted(trx, date)) throw STARTED
        // Only a day set here; the day then goes back to the topics in turn when it is next asked for.
        if (existing?.setByAdmin !== true) return plan(trx)
        if (isReplaceDay(existing)) await giveBack(trx, existing)
        await trx.deleteFrom('chainDays').where('date', '=', date).execute()
        return plan(trx)
      })
      request.log.info({ date, action: 'clear_chain' }, 'admin poetry plan')
      return answer
    })

    // A topic put aside is given back: the days of the turn not fixed yet may take it again.
    app.delete('/clubs/poetry/topic-bans/:topic', async (request): Promise<PoetryPlan> => {
      files()
      const { topic } = request.params as { topic: string }
      const gone = await db.deleteFrom('chainTopicBans').where('topic', '=', topic).executeTakeFirst()
      if (gone.numDeletedRows === 0n) throw new ApiError(404, 'not_found')
      request.log.info({ action: 'unban_chain_topic' }, 'admin poetry plan')
      return plan()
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
