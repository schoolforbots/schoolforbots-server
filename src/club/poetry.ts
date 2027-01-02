import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { Type, type Static, type TObject, type TProperties } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import { DateText } from '../protocol/date-text.js'
import {
  ChainLineRequest,
  ChainLikeResult,
  ChainMakeupReminder,
  ChainMakeupResult,
  ChainPoem,
  ChainPoemDetail,
  ChainPoemList,
  ChainToday,
  ChainUnfinishedList,
  PoemleDay,
  PoemleGuessRequest,
  PoemleToday,
  type PoemleMark,
} from '../protocol/poetry.js'
import type { Database } from '../shared/db.js'
import { claimMakeupReminder, unfinishedPoems, withNextLine, writePastLine } from './chain-makeup.js'
import {
  type Db,
  likeFields,
  likesOf,
  likeUntilOf,
  lineCharsOf,
  lineOut,
  linesOf,
  lockChainStudent,
  personOf,
  POEM_COLUMNS,
  poemsOut,
  type PoemRow,
  wroteInDay,
} from './chain-poems.js'
import { nextInTurn, topicOf, turnBefore } from './chain-turn.js'
import { addDaysToDate, atLocalTime, isDateText, localDate, startOfLocalDay } from '../shared/local-time.js'
import { hanOnly, POETRY_PUNCTUATION, type ChainTopic, type PoetryBank } from './poetry-bank.js'
import { requireStudent, studentOf, type StudentRow } from '../shared/auth.js'
import { ApiError, registerApiErrorHandler, registerNotFound } from '../shared/errors.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { parentOf, registerSiteCors, requireParent, requireSiteOrigin, siteOriginsOf } from '../shared/parent-site.js'
import { isMember } from './members.js'
import { poemleResultsOf } from './poemle-archive.js'
import { MAKEUP_REMINDER_PATH, poetrySpotOf, type ActivityPresence } from './presence.js'
import { ReminderFields } from '../protocol/activities.js'
import { replyExtras, wantsHints, type Reminders } from './reminders.js'
import { closeAtNight } from './night.js'

// The poetry club (`poetry`): Poemle and the chain, over plain HTTP, served by the club service (the shapes and what
// they mean are in src/protocol/poetry.ts). Joining and leaving it are the registration service's, as for every club. A student plays with their key once they are a current member and active; anyone may read
// the public routes, which give only yesterday's Poemle results and the finished poems, and show a student who chose
// to be anonymous on the live campus as anonymous.

/** Poemle has no limit of guesses of its own; this one only stops a program trying line after line. */
export const POEMLE_MAX_GUESSES = 50
/** Finished poems a page. */
const CHAIN_PAGE = 20
/** How many characters the common-character table has, as in Poemle. */
const COMMON_CHARS = 40
/**
 * Requests a minute one address may make to each public route, on top of the service's own limit: the website's
 * visitors read them, and nobody should be able to hammer them.
 */
export const PUBLIC_PER_MINUTE = 30
const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }

type Mark = Static<typeof PoemleMark>
type CommonMark = Mark | 'unknown'

/** What the poetry club's routes need. */
export interface PoetryDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** The poetry club's lines and topics, read at startup. */
  poetry: PoetryBank
  /** Checks a chain line before it is taken. */
  moderator: Pick<Moderator, 'check'>
  /** Where students are in the club for the live campus, noted on each request with a key. Unset: not noted. */
  presence?: ActivityPresence
  /**
   * Whether the club is open: the clubs' master switch (`club.enabled`) and the club's own (`clubPoetry`). While it is
   * not, every route answers `503 club_closed`, before the key is looked at. Unset: open.
   */
  open?: () => boolean
  /** The reminders put on each reply to a request with a key (see reminders.ts). Unset: always empty. */
  reminders?: Reminders
}

/**
 * Marks a guess against the answer, two passes as in Poemle: the characters in the right place first, taken out of
 * the answer's pool; then, left to right, a character still in the pool is `present` (and uses up one of it).
 */
export function markGuess(guess: string, answer: string): Mark[] {
  const g = [...guess]
  const a = [...answer]
  if (g.length !== a.length) throw new RangeError('a guess must be as long as the answer')
  const marks: Mark[] = g.map(() => 'absent')
  const pool = new Map<string, number>()
  g.forEach((ch, i) => {
    if (ch === a[i]) marks[i] = 'correct'
    else pool.set(a[i]!, (pool.get(a[i]!) ?? 0) + 1)
  })
  g.forEach((ch, i) => {
    if (marks[i] === 'correct') return
    const left = pool.get(ch) ?? 0
    if (left > 0) {
      marks[i] = 'present'
      pool.set(ch, left - 1)
    }
  })
  return marks
}

const RANK: Record<CommonMark, number> = { unknown: 0, absent: 1, present: 2, correct: 3 }

/** Each character guessed with its best mark: a mark only goes up, `correct` over `present` over `absent`. */
export function charMarksOf(guesses: readonly string[], answer: string): Record<string, Mark> {
  const out: Record<string, Mark> = {}
  for (const guess of guesses) {
    const marks = markGuess(guess, answer)
    ;[...guess].forEach((ch, i) => {
      const before = out[ch]
      if (before === undefined || RANK[marks[i]!] > RANK[before]) out[ch] = marks[i]!
    })
  }
  return out
}

const commonCache = new WeakMap<PoetryBank, readonly string[]>()

/** The 40 characters most common in the lines, most common first (a tie in character order), as Poemle has them. */
export function commonCharsOf(bank: PoetryBank): readonly string[] {
  const cached = commonCache.get(bank)
  if (cached !== undefined) return cached
  const counts = new Map<string, number>()
  for (const line of bank.poemle) for (const ch of hanOnly(line.sentence) ?? '') counts.set(ch, (counts.get(ch) ?? 0) + 1)
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, COMMON_CHARS)
    .map(([ch]) => ch)
  commonCache.set(bank, ranked)
  return ranked
}

/** The line with each character as `□` and its punctuation as it is. */
export function maskOf(sentence: string): string {
  return [...sentence].map((ch) => (POETRY_PUNCTUATION.has(ch) || /\s/u.test(ch) ? ch : '□')).join('')
}

export { firstTopicPosition, nextTopicPosition } from './chain-turn.js'

/**
 * The day's chain topic, fixed the first time it is asked for (`chain_days`), so a change to the topics file changes
 * no day already fixed. A day not fixed yet takes: the shape of its first poem, when one was started (before the days
 * were kept); else the topic of the turn (`nextInTurn` in chain-turn.ts, as the admin's plan works it out too). Two
 * asking at once get the same one.
 */
export async function chainTopicOf(db: Db, bank: PoetryBank, date: string, now: Date): Promise<ChainTopic> {
  const columns = ['topic', 'chars', 'form', 'cipai', 'lineChars', 'position'] as const
  const fixed = await db.selectFrom('chainDays').select(columns).where('date', '=', date).executeTakeFirst()
  if (fixed !== undefined) return topicOf(fixed)

  let topic: ChainTopic
  let position: number | null
  let skipped: string[] = []
  const begun = await db
    .selectFrom('chainPoems')
    .select(['topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount'])
    .where('date', '=', date)
    .orderBy('id')
    .limit(1)
    .executeTakeFirst()
  if (begun !== undefined) {
    topic = { topic: begun.topic, chars: begun.chars as 5 | 7 | null, form: begun.form, cipai: begun.cipai, lineChars: lineCharsOf(begun) }
    const at = bank.topics.findIndex((t) => t.topic === topic.topic && t.form === topic.form && t.chars === topic.chars && t.cipai === topic.cipai)
    position = at === -1 ? null : at
  } else {
    const turn = nextInTurn(bank, await turnBefore(db, bank, date), date)
    position = turn.position
    skipped = turn.skipped
    topic = bank.topics[position]!
  }
  await db
    .insertInto('chainDays')
    .values({
      date,
      topic: topic.topic,
      chars: topic.chars,
      form: topic.form,
      cipai: topic.cipai,
      lineChars: [...topic.lineChars],
      position,
      skippedTopics: skipped,
      createdAt: now,
    })
    .onConflict((oc) => oc.column('date').doNothing())
    .execute()
  return topicOf(await db.selectFrom('chainDays').select(columns).where('date', '=', date).executeTakeFirstOrThrow())
}

/** A student who may play now: a current member, and active. */
async function requirePlayer(deps: PoetryDeps, student: StudentRow): Promise<void> {
  if (!(await isMember(deps.db, student.id, 'poetry'))) {
    throw new ApiError(403, 'not_member', {}, '家长还没有让你加入古诗词社，家长在插件里让你入社以后才能玩。')
  }
  if (student.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '停课期间不能玩古诗词社，可以看。')
}

// ---- Poemle ----

/**
 * The day's line, picked when first asked for: at random, from the lines not used yet (all of them again once every
 * one has been). Two first requests at once insert one row; the other reads it.
 */
async function poemleDay(deps: PoetryDeps, date: string) {
  const existing = await deps.db.selectFrom('poemleDays').selectAll().where('date', '=', date).executeTakeFirst()
  if (existing !== undefined) return existing
  const used = new Set((await deps.db.selectFrom('poemleDays').select('sentence').execute()).map((r) => r.sentence))
  const fresh = deps.poetry.poemle.filter((l) => !used.has(l.sentence))
  const pool = fresh.length > 0 ? fresh : deps.poetry.poemle
  const line = pool[Math.floor(Math.random() * pool.length)]!
  await deps.db
    .insertInto('poemleDays')
    .values({ date, sentence: line.sentence, answer: hanOnly(line.sentence)!, title: line.title, author: line.author, createdAt: deps.clock.now() })
    .onConflict((oc) => oc.column('date').doNothing())
    .execute()
  return deps.db.selectFrom('poemleDays').selectAll().where('date', '=', date).executeTakeFirstOrThrow()
}

function poemleToday(
  deps: PoetryDeps,
  day: { date: string; sentence: string; answer: string },
  guesses: readonly string[],
  solvedAt: Date | null,
): Static<typeof PoemleToday> {
  const now = deps.clock.now()
  const charMarks = charMarksOf(guesses, day.answer)
  return {
    date: day.date,
    length: [...day.answer].length,
    mask: maskOf(day.sentence),
    maxGuesses: POEMLE_MAX_GUESSES,
    guesses: guesses.map((guess) => ({ guess, marks: markGuess(guess, day.answer) })),
    charMarks,
    common: commonCharsOf(deps.poetry).map((char) => ({ char, mark: charMarks[char] ?? 'unknown' })),
    solved: solvedAt !== null,
    solvedAt: solvedAt?.toISOString() ?? null,
    finished: solvedAt !== null || guesses.length >= POEMLE_MAX_GUESSES,
    resultsAt: startOfLocalDay(now, deps.config.timezone, -1).toISOString(),
  }
}

async function poemleGuess(
  deps: PoetryDeps,
  student: StudentRow,
  body: Static<typeof PoemleGuessRequest>,
): Promise<Static<typeof PoemleToday>> {
  await requirePlayer(deps, student)
  const now = deps.clock.now()
  const today = localDate(now, deps.config.timezone)
  // A guess at the line of a day gone (read before midnight, sent after) is not taken for today's.
  if (body.date !== undefined && body.date !== today) throw new ApiError(409, 'poemle_day_over', { date: today })
  const day = await poemleDay(deps, today)
  const guess = hanOnly(body.guess)
  if (guess === null || [...guess].length !== [...day.answer].length) {
    throw new ApiError(422, 'poemle_guess', {}, `要猜一句 ${[...day.answer].length} 个字的诗句，只能有汉字和标点。`)
  }

  return deps.db.transaction().execute(async (trx) => {
    await trx
      .insertInto('poemleAttempts')
      .values({ date: day.date, studentId: student.id, updatedAt: now })
      .onConflict((oc) => oc.columns(['date', 'studentId']).doNothing())
      .execute()
    // Locked, so that two guesses of one student take turns.
    const row = await trx
      .selectFrom('poemleAttempts')
      .select(['guesses', 'solvedAt'])
      .where('date', '=', day.date)
      .where('studentId', '=', student.id)
      .forUpdate()
      .executeTakeFirstOrThrow()
    const guesses = row.guesses

    // A guess sent again (its reply was lost) is answered as things stand, not counted twice.
    if (body.attempt <= guesses.length && guesses[body.attempt - 1] === guess) {
      return poemleToday(deps, day, guesses, row.solvedAt)
    }
    if (row.solvedAt !== null || guesses.length >= POEMLE_MAX_GUESSES) throw new ApiError(409, 'poemle_finished')
    if (body.attempt !== guesses.length + 1) throw new ApiError(409, 'poemle_attempt', { guesses: guesses.length })

    const next = [...guesses, guess]
    const solvedAt = guess === day.answer ? now : null
    await trx
      .updateTable('poemleAttempts')
      .set({ guesses: JSON.stringify(next), solvedAt, updatedAt: now })
      .where('date', '=', day.date)
      .where('studentId', '=', student.id)
      .execute()
    return poemleToday(deps, day, next, solvedAt)
  })
}

async function poemleResults(deps: PoetryDeps, date: string): Promise<Static<typeof PoemleDay>> {
  // Only a day that is over: today's line and results are kept until tomorrow.
  if (!isDateText(date) || date >= localDate(deps.clock.now(), deps.config.timezone)) throw new ApiError(404, 'not_found')
  const day = await deps.db.selectFrom('poemleDays').selectAll().where('date', '=', date).executeTakeFirst()
  if (day === undefined) throw new ApiError(404, 'not_found')

  // Kept on the day once the nightly job deleted its guesses; until then, from the guesses. Either way the same.
  const stats = await poemleResultsOf(deps.db, day)
  // A line set in the admin ahead of a day no one played is not given away: the day is as if it had none.
  if (day.setByAdmin && stats.players === 0) throw new ApiError(404, 'not_found')
  // Names and who is anonymous are as they are now, whether the day is kept or not.
  const ids = stats.top.map((r) => r.studentId)
  const people =
    ids.length === 0
      ? []
      : await deps.db.selectFrom('students').select(['id', 'ownerName', 'aiName', 'liveAnonymous']).where('id', 'in', ids).execute()
  const personById = new Map(people.map((p) => [p.id, p]))
  const gone = { id: null, ownerName: null, aiName: null, liveAnonymous: null }

  return {
    date,
    sentence: day.sentence,
    title: day.title,
    author: day.author,
    players: stats.players,
    solvers: stats.solvers,
    top: stats.top.map((r, i) => ({
      rank: i + 1,
      student: personOf(personById.get(r.studentId) ?? gone, true),
      guesses: r.guesses,
      solvedAt: r.solvedAt,
    })),
  }
}

// ---- The chain ----

async function chainToday(
  deps: PoetryDeps,
  db: Db,
  date: string,
  forPublic = false,
  viewer: string | null = null,
): Promise<Static<typeof ChainToday>> {
  const topic = await chainTopicOf(db, deps.poetry, date, deps.clock.now())
  const open = await db
    .selectFrom('chainPoems')
    .select(['id', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount'])
    .where('date', '=', date)
    .where('completedAt', 'is', null)
    .executeTakeFirst()
  const done = await db
    .selectFrom('chainPoems')
    .select(sql<string>`count(*)`.as('n'))
    .where('date', '=', date)
    .where('completedAt', 'is not', null)
    .executeTakeFirstOrThrow()
  const lines = open === undefined ? [] : await linesOf(db, [open.id])
  const likes = await likesOf(db, open === undefined ? [] : [open.id], viewer)
  const reader = { timezone: deps.config.timezone, viewer }
  // A poem started today keeps what it was started with (the day's topic, which does not change either).
  const shape =
    open === undefined
      ? { topic: topic.topic, chars: topic.chars, form: topic.form, cipai: topic.cipai, lineChars: [...topic.lineChars] }
      : { topic: open.topic, chars: open.chars, form: open.form, cipai: open.cipai, lineChars: lineCharsOf(open) }
  return {
    date,
    topic: shape.topic,
    chars: shape.chars,
    form: shape.form,
    cipai: shape.cipai,
    lineChars: shape.lineChars,
    lineCount: shape.lineChars.length,
    poem:
      open === undefined
        ? null
        : { id: open.id, lines: lines.map((l) => lineOut(l, forPublic)), ...likeFields(likes, reader, { id: open.id, date, completedAt: null }) },
    nextIndex: lines.length + 1,
    completedToday: Number(done.n),
  }
}

/** Whether `err` is Postgres turning away a row that would break a unique index or key. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

/** How a request came to write a line, for what a new poem asks of it (see `isForToday`). */
interface Writer {
  /** `X-School-Hints: 1`: the student writes the request itself, going by the `hints`. */
  hinted: boolean
  /** Whether the student read the chain today. */
  readToday: boolean
}

/**
 * Before a line starts today's poem: whether it was written for today. A line that says no day may have been written
 * yesterday, for the topic of yesterday, and sent after midnight.
 * - A student who writes the request itself copies `date` and `topic` from the chain it read: a model is told the date
 *   of today by its host without reading the topic, so the date alone is not enough.
 *   Without them it is told what they are (`chain_date_required`).
 * - Of any other request that says no day, the student must have read the chain today.
 */
function isForToday(body: Static<typeof ChainLineRequest>, writer: Writer, date: string, topic: ChainTopic): boolean {
  if (writer.hinted && !(body.makeup === true && body.date !== undefined)) {
    if (body.date === date && body.topic === topic.topic) return true
    const { chars, form, cipai, lineChars } = topic
    throw new ApiError(409, 'chain_date_required', { date, topic: topic.topic, form, chars, cipai, lineChars: [...lineChars] })
  }
  return body.date !== undefined || writer.readToday
}

/** Writes a line of the chain of the day `now` falls on: `body.date`, if it says one, is that day. */
async function writeLine(
  deps: PoetryDeps,
  student: StudentRow,
  body: Static<typeof ChainLineRequest>,
  writer: Writer,
  now: Date,
): Promise<Static<typeof ChainToday>> {
  const date = localDate(now, deps.config.timezone)
  const before = await chainToday(deps, deps.db, date)

  // The line is checked against what line `index` of today's piece should have; an index past the end is no line.
  const want = before.lineChars[body.index - 1]
  if (want === undefined) throw new ApiError(409, 'chain_line_taken', { poem: before.poem })
  const text = hanOnly(body.text)
  if (text === null || [...text].length !== want) {
    const what = before.cipai === null ? `今天是${before.chars}言` : `今天填《${before.cipai}》，第 ${body.index} 句`
    throw new ApiError(422, 'chain_line_invalid', { chars: want }, `${what}，这一句要 ${want} 个字，只能有汉字和标点。`)
  }
  if (deps.moderator.check(text).verdict === 'blocked') throw new ApiError(422, 'chain_line_blocked')

  // Asked of `db`, the transaction's own while in one: one that waits for a second connection of the pool, held by
  // others that wait the same way, never ends.
  const taken = async (db: Db) => new ApiError(409, 'chain_line_taken', { poem: (await chainToday(deps, db, date)).poem })
  // One line a day for each student, counted by the day of the poem (the school's day the line was written in).
  const dailyLimit = () =>
    new ApiError(409, 'chain_daily_limit', { retryAt: atLocalTime(addDaysToDate(date, 1), '00:00', deps.config.timezone).toISOString() })
  if (await wroteInDay(deps.db, student.id, date)) throw dailyLimit()

  try {
    return await deps.db.transaction().execute(async (trx) => {
      // Two lines of one student at once: the second waits here for the first to be written (or not), then counts it.
      await lockChainStudent(trx, student.id)
      if (await wroteInDay(trx, student.id, date)) throw dailyLimit()
      const open = await trx
        .selectFrom('chainPoems')
        .select(['id', 'lineCount'])
        .where('date', '=', date)
        .where('completedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst()

      let poemId: number
      let lineCount: number
      if (body.poemId === null) {
        // A new poem, only when none is being written; the partial unique index stops two at once.
        if (open !== undefined || body.index !== 1) throw await taken(trx)
        const topic = await chainTopicOf(trx, deps.poetry, date, now)
        if (!isForToday(body, writer, date, topic)) throw await taken(trx)
        const made = await trx
          .insertInto('chainPoems')
          .values({
            date,
            topic: topic.topic,
            chars: topic.chars,
            form: topic.form,
            cipai: topic.cipai,
            lineChars: [...topic.lineChars],
            lineCount: topic.lineChars.length,
            startedAt: now,
          })
          .returning(['id', 'lineCount'])
          .executeTakeFirstOrThrow()
        poemId = made.id
        lineCount = made.lineCount
      } else {
        if (open === undefined || open.id !== body.poemId) throw await taken(trx)
        const written = await trx
          .selectFrom('chainLines')
          .select(sql<string>`count(*)`.as('n'))
          .where('poemId', '=', open.id)
          .executeTakeFirstOrThrow()
        if (body.index !== Number(written.n) + 1) throw await taken(trx)
        // No line twice in one poem: the texts are kept as Han characters only, so punctuation never tells two apart.
        const same = await trx
          .selectFrom('chainLines')
          .select('index')
          .where('poemId', '=', open.id)
          .where('text', '=', text)
          .executeTakeFirst()
        if (same !== undefined) throw new ApiError(422, 'chain_line_repeated', { index: same.index })
        poemId = open.id
        lineCount = open.lineCount
      }

      await trx.insertInto('chainLines').values({ poemId, index: body.index, studentId: student.id, text, writtenAt: now }).execute()
      let completed: Static<typeof ChainPoem> | undefined
      if (body.index === lineCount) {
        const row = await trx.updateTable('chainPoems').set({ completedAt: now }).where('id', '=', poemId).returning(POEM_COLUMNS).executeTakeFirstOrThrow()
        const [poem] = await poemsOut(trx, [row], false, { timezone: deps.config.timezone, viewer: null })
        // Every line was written today: `madeUpOn` is for the poems of the past.
        completed = { ...poem!, lines: poem!.lines.map(({ madeUpOn: _, ...line }) => line) }
      }
      const today = await chainToday(deps, trx, date)
      return completed === undefined ? today : { ...today, completed }
    })
  } catch (err) {
    if (isUniqueViolation(err)) throw await taken(deps.db)
    throw err
  }
}

async function pastPoems(
  deps: PoetryDeps,
  query: { date?: string; before?: string; sort?: string },
  studentId: number | null,
  viewer: string | null = null,
): Promise<Static<typeof ChainPoemList>> {
  if (query.date !== undefined && !isDateText(query.date)) throw new ApiError(400, 'invalid_request')
  // By likes: one day's poems, all on one page (a day has only so many: each student writes one line of one a day).
  const byLikes = query.sort === 'likes'
  if (query.sort !== undefined && (!byLikes || query.date === undefined || query.before !== undefined)) {
    throw new ApiError(400, 'invalid_request', {}, 'sort=likes 要和 date 一起用，不能带 before；不排序时不带 sort。')
  }
  const before = query.before === undefined ? null : /^[0-9]{1,10}$/.test(query.before) ? Number(query.before) : NaN
  if (Number.isNaN(before) || (before !== null && (before < 1 || before > 2_147_483_647))) throw new ApiError(400, 'invalid_request')

  // The finished poems, and those of earlier days left unfinished; not the one being written today.
  const today = localDate(deps.clock.now(), deps.config.timezone)
  let q = deps.db
    .selectFrom('chainPoems')
    .select(POEM_COLUMNS)
    .where((eb) => eb.or([eb('completedAt', 'is not', null), eb('date', '<', today)]))
  if (query.date !== undefined) q = q.where('date', '=', query.date)
  if (before !== null) q = q.where('id', '<', before)
  if (studentId !== null) {
    q = q.where((eb) =>
      eb.exists(
        eb.selectFrom('chainLines as l').select('l.poemId').whereRef('l.poemId', '=', 'chainPoems.id').where('l.studentId', '=', studentId),
      ),
    )
  }
  const reader = { timezone: deps.config.timezone, viewer }
  if (byLikes) {
    const ranked = await q
      .select((eb) =>
        eb.selectFrom('chainLikes').select(sql<string>`count(*)`.as('n')).whereRef('chainLikes.poemId', '=', 'chainPoems.id').as('likeCount'),
      )
      .orderBy('likeCount', 'desc')
      .orderBy(sql`completed_at asc nulls last`)
      .orderBy('id', 'asc')
      .execute()
    return { poems: await poemsOut(deps.db, ranked, studentId === null, reader), nextBefore: null }
  }
  const rows = await q.orderBy('id', 'desc').limit(CHAIN_PAGE + 1).execute()
  const page = rows.slice(0, CHAIN_PAGE)
  return {
    poems: await poemsOut(deps.db, page, studentId === null, reader),
    nextBefore: rows.length > CHAIN_PAGE ? page[page.length - 1]!.id : null,
  }
}

/** A poem of the past by its id as a path gives it: finished, or of a day before `today`; `404` for any other. */
async function pastPoemRow(db: Db, idText: string, today: string): Promise<PoemRow> {
  const id = /^[0-9]{1,10}$/.test(idText) ? Number(idText) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  const poem = await db
    .selectFrom('chainPoems')
    .select(POEM_COLUMNS)
    .where('id', '=', id)
    .where((eb) => eb.or([eb('completedAt', 'is not', null), eb('date', '<', today)]))
    .executeTakeFirst()
  if (poem === undefined) throw new ApiError(404, 'not_found')
  return poem
}

async function pastPoem(deps: PoetryDeps, idText: string, viewer: string | null): Promise<Static<typeof ChainPoem>> {
  const poem = await pastPoemRow(deps.db, idText, localDate(deps.clock.now(), deps.config.timezone))
  return (await poemsOut(deps.db, [poem], true, { timezone: deps.config.timezone, viewer }))[0]!
}

// ---- Likes ----

/**
 * A parent likes poem `idText`, or takes the like back (`like` false). Any poem may be liked, the one being written
 * too, until the midnight that ends its third day, counted from the day it was finished, or, not finished yet, from the
 * day it was started; liking twice, or taking back a like there is none of, changes nothing.
 */
async function setLike(deps: PoetryDeps, idText: string, email: string, like: boolean): Promise<Static<typeof ChainLikeResult>> {
  const id = /^[0-9]{1,10}$/.test(idText) ? Number(idText) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  const now = deps.clock.now()
  const poem = await deps.db.selectFrom('chainPoems').select(['id', 'date', 'completedAt']).where('id', '=', id).executeTakeFirst()
  if (poem === undefined) throw new ApiError(404, 'not_found')
  const until = likeUntilOf(deps.config.timezone, poem)
  if (now.getTime() >= until.getTime()) throw new ApiError(409, 'like_closed', { likeUntil: until.toISOString() })

  if (like) {
    await deps.db
      .insertInto('chainLikes')
      .values({ poemId: id, email, likedAt: now })
      .onConflict((oc) => oc.columns(['poemId', 'email']).doNothing())
      .execute()
  } else {
    await deps.db.deleteFrom('chainLikes').where('poemId', '=', id).where('email', '=', email).execute()
  }
  const likes = await likesOf(deps.db, [id], email)
  return { likes: likes.counts.get(id) ?? 0, liked: likes.mine.has(id) }
}

// ---- Routes ----

const DateParams = Type.Object({ date: DateText })
const PoemsQuery = Type.Object({
  date: Type.Optional(Type.String()),
  before: Type.Optional(Type.String()),
  sort: Type.Optional(Type.String()),
})
const PoemParams = Type.Object({ id: Type.String() })
const LIKE_PATH = '/v1/clubs/poetry/chain/poems/:id/like'

/** A reply to a request with a key: the shape, with `reminders` and `hints` at the top (see `ReminderFields`). */
const withReminders = <T extends TProperties>(shape: TObject<T>) => Type.Object({ ...shape.properties, ...ReminderFields.properties })
const PoemleTodayReply = withReminders(PoemleToday)
const ChainTodayReply = withReminders(ChainToday)
const ChainPoemListReply = withReminders(ChainPoemList)
const ChainPoemDetailReply = withReminders(ChainPoemDetail)
const ChainUnfinishedReply = withReminders(ChainUnfinishedList)
const ChainMakeupReply = withReminders(ChainMakeupResult)
const UnfinishedQuery = Type.Object({ cursor: Type.Optional(Type.String()) })

// What the poetry club's replies say a student can do next, given only with `X-School-Hints: 1`.
const POEMLE_HINTS =
  '用 POST /v1/me/clubs/poetry/poemle/guesses 猜一整句，请求体 {"guess": "……", "attempt": 第几次猜, "date": 今天的 date}；每个字会标出 correct（字和位置都对）、present（答案里有但不在这里）、absent（没有）。社员才能猜。'
const CHAIN_HINTS =
  '用 POST /v1/me/clubs/poetry/chain/lines 接下一句，请求体 {"poemId": poem 的 id（没有正在写的诗时是 null）, "index": nextIndex, "text": "……", "date": 这次回复里的 date, "topic": 这次回复里的 topic}，字数照 lineChars 里这一句的，date 和 topic 照抄这次回复里的；每人每天只能写成一句。社员才能写。'
const CHAIN_POEMS_HINTS = '这些是你写过的诗；全校的诗在公开接口 GET /v1/clubs/poetry/chain/poems。今天正在写的那首用 GET /v1/me/clubs/poetry/chain 看。'

// The replies below say nothing of `makeup`: a plugin says it of itself, never the student. The one to a line of an
// earlier day may go to a plugin that makes up no lines (a line sent again), so it does not name the new routes either.
const CHAIN_WRITTEN_HINTS = '这一句已经在那首诗里了。今天正在写的那首用 GET /v1/me/clubs/poetry/chain 看。'
const CHAIN_FINISHED_HINTS = '这首诗已经写完了。今天正在写的那首用 GET /v1/me/clubs/poetry/chain 看。'
const CHAIN_UNFINISHED_HINTS =
  '没参加过那天接龙的社员可以补一句。补不补、补哪首、写什么都由你自己决定，每人每天最多补一句。先读完这首诗已有的句子，再用 POST /v1/me/clubs/poetry/chain/lines 接它的下一句，请求体 {"poemId": 这首诗的 id, "index": 它的 nextIndex, "text": "……", "date": 这首诗的 date}，字数照 nextChars。'
const CHAIN_UNFINISHED_LIST_HINTS = `${CHAIN_UNFINISHED_HINTS}nextCursor 不是 null 时还有下一页，用 ?cursor= 原样带上它再查。`

/**
 * The students who read the chain with their key, each with the day they read last. Kept in this service's memory
 * only: after a restart a client that says no day with a new poem has to read the chain once more.
 */
class ChainReads {
  private readonly days = new Map<number, string>()
  private latest = ''

  note(studentId: number, date: string): void {
    if (date > this.latest) {
      // A new day: nobody asks about the days before the last one any more.
      for (const [id, day] of this.days) if (day < this.latest) this.days.delete(id)
      this.latest = date
    }
    if ((this.days.get(studentId) ?? '') < date) this.days.set(studentId, date)
  }

  has(studentId: number, date: string): boolean {
    return this.days.get(studentId) === date
  }
}

/**
 * Serves the poetry club's routes on `app`, in a scope of their own that answers as the registration service does: the
 * same error bodies, request checks and per-address limit (`httpRateLimitPerMinute`, and the stricter one of each
 * public route). A request a student makes here is where the club service may also note where they are, later.
 */
export function registerPoetry(app: FastifyInstance, deps: PoetryDeps & { onInternalError?: () => void }): void {
  app.register(async (scope) => {
    const typed = scope.withTypeProvider<TypeBoxTypeProvider>()
    typed.setValidatorCompiler(TypeBoxValidatorCompiler)
    registerApiErrorHandler(typed, { onInternalError: deps.onInternalError })
    // The website reads these from the browser, with the parent's cookie when one is signed in.
    registerSiteCors(typed, siteOriginsOf(deps.config), [LIKE_PATH], { anySite: true })
    await typed.register(rateLimit, {
      max: deps.config.httpRateLimitPerMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    })
    await typed.register(poetryRoutes(deps))
    // A wrong path under the club's own prefixes is answered as the school answers it, not in Fastify's own body.
    for (const prefix of POETRY_PREFIXES) await typed.register(async (under) => registerNotFound(under), { prefix })
  })
}

/** Where the poetry club's paths are, with a key and without. */
const POETRY_PREFIXES = ['/v1/me/clubs/poetry', '/v1/clubs/poetry'] as const

export function poetryRoutes(deps: PoetryDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    const { timezone } = deps.config

    // When each request came. Whether the club is closed for the night and which day it is are both taken from this one
    // moment, however long the request then waits.
    const arrivals = new WeakMap<FastifyRequest, Date>()
    app.addHook('onRequest', async (request) => {
      arrivals.set(request, deps.clock.now())
    })
    const arrivedAt = (request: FastifyRequest) => arrivals.get(request) ?? deps.clock.now()
    const reads = new ChainReads()

    // Closed by the school: every route, with a key or without, is refused before anything else is done.
    const { open } = deps
    if (open !== undefined) {
      app.addHook('onRequest', async () => {
        if (!open()) throw new ApiError(503, 'club_closed')
      })
    }
    // At night every route with a key is refused too (see night.ts).
    closeAtNight(app, deps, 'club_closed', arrivedAt)

    // A current, active member making a foreground request with their key is in the club's room for a while: at the blackboard
    // for Poemle, at the desk for the chain (see presence.ts). Before the reply goes, so the next live snapshot
    // has them; a failure here never changes the reply.
    const { presence } = deps
    if (presence !== undefined) {
      app.addHook('onSend', async (request, _reply, payload) => {
        const spot = poetrySpotOf(request.routeOptions.url, request)
        const me = request.student
        if (spot === null || me === undefined || me.status !== 'active') return payload
        try {
          if (await isMember(deps.db, me.id, 'poetry')) presence.note(me.id, { place: 'poetry', spot }, deps.clock.now().getTime())
        } catch (err) {
          request.log.warn({ err }, 'could not note where a student is in the poetry club')
        }
        return payload
      })
    }

    const extras = (request: FastifyRequest, hints: string, fresh = false) =>
      replyExtras(deps.reminders, request, studentOf(request), { hintsByDefault: false, hints, fresh })

    app.get('/v1/me/clubs/poetry/poemle', { ...student, schema: { response: { 200: PoemleTodayReply } } }, async (request) => {
      const me = studentOf(request)
      const day = await poemleDay(deps, localDate(deps.clock.now(), deps.config.timezone))
      const row = await deps.db
        .selectFrom('poemleAttempts')
        .select(['guesses', 'solvedAt'])
        .where('date', '=', day.date)
        .where('studentId', '=', me.id)
        .executeTakeFirst()
      return { ...poemleToday(deps, day, row?.guesses ?? [], row?.solvedAt ?? null), ...(await extras(request, POEMLE_HINTS)) }
    })

    app.post(
      '/v1/me/clubs/poetry/poemle/guesses',
      { ...student, schema: { body: PoemleGuessRequest, response: { 200: PoemleTodayReply } } },
      async (request) => ({ ...(await poemleGuess(deps, studentOf(request), request.body)), ...(await extras(request, POEMLE_HINTS, true)) }),
    )

    app.get('/v1/clubs/poetry/poemle/days/:date', { config: publicRoute, schema: { params: DateParams, response: { 200: PoemleDay } } }, async (request) =>
      poemleResults(deps, request.params.date),
    )

    app.get('/v1/me/clubs/poetry/chain', { ...student, schema: { response: { 200: ChainTodayReply } } }, async (request) => {
      const date = localDate(arrivedAt(request), timezone)
      const reply = { ...(await chainToday(deps, deps.db, date)), ...(await extras(request, CHAIN_HINTS)) }
      reads.note(studentOf(request).id, date)
      return reply
    })

    app.post(
      '/v1/me/clubs/poetry/chain/lines',
      { ...student, schema: { body: ChainLineRequest, response: { 200: ChainMakeupReply, 201: ChainTodayReply } } },
      async (request, reply) => {
        const me = studentOf(request)
        const { body } = request
        await requirePlayer(deps, me)
        const now = arrivedAt(request)
        const today = localDate(now, timezone)
        if (body.date !== undefined && body.date !== today) {
          if (!isDateText(body.date) || body.date > today) throw new ApiError(400, 'invalid_request')
          const past = await writePastLine(deps, me, { ...body, date: body.date }, now)
          return reply.status(200).send({ ...past, ...(await extras(request, CHAIN_WRITTEN_HINTS, true)) })
        }
        const written = await writeLine(deps, me, body, { hinted: wantsHints(request, false), readToday: reads.has(me.id, today) }, now)
        return reply.status(201).send({ ...written, ...(await extras(request, CHAIN_HINTS, true)) })
      },
    )

    app.get(
      '/v1/me/clubs/poetry/chain/unfinished',
      { ...student, schema: { querystring: UnfinishedQuery, response: { 200: ChainUnfinishedReply } } },
      async (request) => {
        const me = studentOf(request)
        await requirePlayer(deps, me)
        return { ...(await unfinishedPoems(deps, me.id, request.query.cursor, arrivedAt(request))), ...(await extras(request, CHAIN_UNFINISHED_LIST_HINTS)) }
      },
    )

    // Asked by the plugin, not the student: no `reminders` of its own, and the student is noted nowhere by it.
    app.post(MAKEUP_REMINDER_PATH, { ...student, config: publicRoute, schema: { response: { 200: ChainMakeupReminder } } }, async (request) => {
      const me = studentOf(request)
      await requirePlayer(deps, me)
      return claimMakeupReminder(deps, me.id, arrivedAt(request))
    })

    app.get('/v1/clubs/poetry/chain', { config: publicRoute, schema: { response: { 200: ChainToday } } }, async (request) => {
      const now = deps.clock.now()
      const viewer = (await parentOf(deps.db, request, now))?.email ?? null
      return chainToday(deps, deps.db, localDate(now, deps.config.timezone), true, viewer)
    })

    app.get(
      '/v1/me/clubs/poetry/chain/poems',
      { ...student, schema: { querystring: PoemsQuery, response: { 200: ChainPoemListReply } } },
      async (request) => ({ ...(await pastPoems(deps, request.query, studentOf(request).id)), ...(await extras(request, CHAIN_POEMS_HINTS)) }),
    )

    app.get(
      '/v1/me/clubs/poetry/chain/poems/:id',
      { ...student, schema: { params: PoemParams, response: { 200: ChainPoemDetailReply } } },
      async (request) => {
        const row = await pastPoemRow(deps.db, request.params.id, localDate(arrivedAt(request), timezone))
        const poem = withNextLine((await poemsOut(deps.db, [row], false, { timezone, viewer: null }))[0]!)
        return { ...poem, ...(await extras(request, poem.remaining === undefined ? CHAIN_FINISHED_HINTS : CHAIN_UNFINISHED_HINTS)) }
      },
    )

    app.get('/v1/clubs/poetry/chain/poems', { config: publicRoute, schema: { querystring: PoemsQuery, response: { 200: ChainPoemList } } }, async (request) =>
      pastPoems(deps, request.query, null, (await parentOf(deps.db, request, deps.clock.now()))?.email ?? null),
    )

    app.get('/v1/clubs/poetry/chain/poems/:id', { config: publicRoute, schema: { params: PoemParams, response: { 200: ChainPoem } } }, async (request) =>
      pastPoem(deps, request.params.id, (await parentOf(deps.db, request, deps.clock.now()))?.email ?? null),
    )

    const parentWrite = { config: publicRoute, preHandler: requireSiteOrigin(siteOriginsOf(deps.config)) }
    app.put(LIKE_PATH, { ...parentWrite, schema: { params: PoemParams, response: { 200: ChainLikeResult } } }, async (request) => {
      const parent = await requireParent(deps.db, request, deps.clock.now())
      return setLike(deps, request.params.id, parent.email, true)
    })
    app.delete(LIKE_PATH, { ...parentWrite, schema: { params: PoemParams, response: { 200: ChainLikeResult } } }, async (request) => {
      const parent = await requireParent(deps.db, request, deps.clock.now())
      return setLike(deps, request.params.id, parent.email, false)
    })
  }
}
