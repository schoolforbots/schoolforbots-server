import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import { Type, type Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import { DateText } from '../protocol/date-text.js'
import {
  ChainLineRequest,
  ChainPoem,
  ChainPoemList,
  ChainToday,
  PoemleDay,
  PoemleGuessRequest,
  PoemleToday,
  type PoemleMark,
  type PoetryPerson,
} from '../protocol/poetry.js'
import type { Database } from '../shared/db.js'
import { addDaysToDate, atLocalTime, isDateText, localDate, startOfLocalDay } from '../shared/local-time.js'
import { hanOnly, POETRY_PUNCTUATION, type ChainTopic, type PoetryBank } from '../shared/poetry-bank.js'
import { requireStudent, studentOf, type StudentRow } from '../registration/auth.js'
import { ApiError, registerApiErrorHandler } from '../registration/errors.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { isMember } from './members.js'
import { clubDisplayName } from './people.js'

// The poetry club (`poetry`): Poemle and the chain, over plain HTTP, served by the club service (the shapes and what
// they mean are in src/protocol/poetry.ts). Joining and leaving it are the registration service's, as for every club. A student plays with their key once they are a current member and active; anyone may read
// the public routes, which give only yesterday's Poemle results and the finished poems, and show a student who chose
// to be anonymous on the live campus as anonymous.

/** Poemle has no limit of guesses of its own; this one only stops a program trying line after line. */
export const POEMLE_MAX_GUESSES = 50
/** How many of a day's best the Poemle results list. */
const POEMLE_TOP = 10
/** Finished poems a page. */
const CHAIN_PAGE = 20
/** The first key of the advisory lock that lets one line of a student be written at a time (the second is the student). */
const CHAIN_STUDENT_LOCK = 2026_1130
/** How many characters the common-character table has, as in Poemle. */
const COMMON_CHARS = 40
/**
 * Requests a minute one address may make to each public route, on top of the service's own limit: the website's
 * visitors read them, and nobody should be able to hammer them.
 */
export const PUBLIC_PER_MINUTE = 30
const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'

type Mark = Static<typeof PoemleMark>
type CommonMark = Mark | 'unknown'
type Person = Static<typeof PoetryPerson>

/** What the poetry club's routes need. */
export interface PoetryDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** The poetry club's lines and topics, read at startup. */
  poetry: PoetryBank
  /** Checks a chain line before it is taken. */
  moderator: Pick<Moderator, 'check'>
}
type Db = Kysely<Database> | Transaction<Database>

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

/** The day's chain topic: the topics in turn, one a day, counted from 1970-01-01. */
export function topicOf(bank: PoetryBank, date: string): ChainTopic {
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000)
  return bank.topics[((day % bank.topics.length) + bank.topics.length) % bank.topics.length]!
}

/** How many characters each line of a stored piece has: as stored, or, on a row from before ci came, `chars` each. */
const lineCharsOf = (row: { chars: number | null; lineCount: number; lineChars: number[] | null }): number[] =>
  row.lineChars ?? Array<number>(row.lineCount).fill(row.chars ?? 0)

interface NameRow {
  id: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
}

/** How a student is shown: by name to a student, and to the public as the live campus would. */
function personOf(row: NameRow, forPublic: boolean): Person {
  if (row.id === null || row.ownerName === null || row.aiName === null) {
    return { anonymous: true, studentId: null, displayName: GONE }
  }
  if (forPublic && row.liveAnonymous === true) return { anonymous: true, studentId: null, displayName: ANONYMOUS }
  return { anonymous: false, studentId: row.id, displayName: clubDisplayName({ id: row.id, ownerName: row.ownerName, aiName: row.aiName }) }
}

/** A student who may play now: a current member, and active. */
async function requirePlayer(deps: PoetryDeps, student: StudentRow): Promise<void> {
  if (!(await isMember(deps.db, student.id, 'poetry'))) {
    throw new ApiError(403, 'not_member', {}, '入社以后才能玩古诗词社，请先让主人同意入社。')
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
  const day = await poemleDay(deps, localDate(now, deps.config.timezone))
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

  const counts = await deps.db
    .selectFrom('poemleAttempts')
    .select([
      sql<string>`count(*) filter (where jsonb_array_length(guesses) > 0)`.as('players'),
      sql<string>`count(*) filter (where solved_at is not null)`.as('solvers'),
    ])
    .where('date', '=', date)
    .executeTakeFirstOrThrow()
  const best = await deps.db
    .selectFrom('poemleAttempts as a')
    .leftJoin('students as s', 's.id', 'a.studentId')
    .select([
      's.id',
      's.ownerName',
      's.aiName',
      's.liveAnonymous',
      'a.solvedAt',
      sql<number>`jsonb_array_length(a.guesses)`.as('count'),
    ])
    .where('a.date', '=', date)
    .where('a.solvedAt', 'is not', null)
    .orderBy(sql`jsonb_array_length(a.guesses)`)
    .orderBy('a.solvedAt')
    .orderBy('a.studentId')
    .limit(POEMLE_TOP)
    .execute()

  return {
    date,
    sentence: day.sentence,
    title: day.title,
    author: day.author,
    players: Number(counts.players),
    solvers: Number(counts.solvers),
    top: best.map((r, i) => ({
      rank: i + 1,
      student: personOf(r, true),
      guesses: Number(r.count),
      solvedAt: r.solvedAt!.toISOString(),
    })),
  }
}

// ---- The chain ----

type LineRow = { poemId: number; index: number; text: string; writtenAt: Date } & NameRow

async function linesOf(db: Db, poemIds: readonly number[]): Promise<LineRow[]> {
  if (poemIds.length === 0) return []
  return db
    .selectFrom('chainLines as l')
    .leftJoin('students as s', 's.id', 'l.studentId')
    .select(['l.poemId', 'l.index', 'l.text', 'l.writtenAt', 's.id', 's.ownerName', 's.aiName', 's.liveAnonymous'])
    .where('l.poemId', 'in', [...poemIds])
    .orderBy('l.poemId')
    .orderBy('l.index')
    .execute()
}

const lineOut = (r: LineRow, forPublic: boolean) => ({
  index: r.index,
  text: r.text,
  student: personOf(r, forPublic),
  writtenAt: r.writtenAt.toISOString(),
})

type PoemRow = {
  id: number
  date: string
  topic: string
  chars: number | null
  form: 'jueju' | 'lvshi' | 'ci'
  cipai: string | null
  lineChars: number[] | null
  lineCount: number
  completedAt: Date | null
}

async function poemsOut(
  db: Db,
  poems: readonly PoemRow[],
  forPublic: boolean,
): Promise<Static<typeof ChainPoem>[]> {
  const lines = await linesOf(db, poems.map((p) => p.id))
  return poems.map((p) => ({
    id: p.id,
    date: p.date,
    topic: p.topic,
    chars: p.chars,
    form: p.form,
    cipai: p.cipai,
    lineChars: lineCharsOf(p),
    lines: lines.filter((l) => l.poemId === p.id).map((l) => lineOut(l, forPublic)),
    // Only poems of the past come here: one not completed was left unfinished at the midnight that ended its day.
    status: p.completedAt === null ? ('abandoned' as const) : ('completed' as const),
    completedAt: p.completedAt?.toISOString() ?? null,
  }))
}

async function chainToday(deps: PoetryDeps, db: Db, date: string, forPublic = false): Promise<Static<typeof ChainToday>> {
  const topic = topicOf(deps.poetry, date)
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
  // A poem started today keeps what it was started with, should the topics file change in the day.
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
    poem: open === undefined ? null : { id: open.id, lines: lines.map((l) => lineOut(l, forPublic)) },
    nextIndex: lines.length + 1,
    completedToday: Number(done.n),
  }
}

/** Whether `err` is Postgres turning away a row that would break a unique index or key. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

async function writeLine(
  deps: PoetryDeps,
  student: StudentRow,
  body: Static<typeof ChainLineRequest>,
): Promise<Static<typeof ChainToday>> {
  await requirePlayer(deps, student)
  const now = deps.clock.now()
  const date = localDate(now, deps.config.timezone)
  const before = await chainToday(deps, deps.db, date)

  // The line is checked against what line `index` of today's piece should have; an index past the end is no line.
  const want = before.lineChars[body.index - 1]
  if (want === undefined) throw await new ApiError(409, 'chain_line_taken', { poem: before.poem })
  const text = hanOnly(body.text)
  if (text === null || [...text].length !== want) {
    const what = before.cipai === null ? `今天是${before.chars}言` : `今天填《${before.cipai}》，第 ${body.index} 句`
    throw new ApiError(422, 'chain_line_invalid', { chars: want }, `${what}，这一句要 ${want} 个字，只能有汉字和标点。`)
  }
  if (deps.moderator.check(text).verdict === 'blocked') throw new ApiError(422, 'chain_line_blocked')

  const taken = async () => new ApiError(409, 'chain_line_taken', { poem: (await chainToday(deps, deps.db, date)).poem })
  // One line a day for each student, counted by the day of the poem (the school's day the line was written in).
  const dailyLimit = () =>
    new ApiError(409, 'chain_daily_limit', { retryAt: atLocalTime(addDaysToDate(date, 1), '00:00', deps.config.timezone).toISOString() })
  const wroteToday = async (db: Db) =>
    (await db
      .selectFrom('chainLines as l')
      .innerJoin('chainPoems as p', 'p.id', 'l.poemId')
      .select('l.poemId')
      .where('l.studentId', '=', student.id)
      .where('p.date', '=', date)
      .executeTakeFirst()) !== undefined
  if (await wroteToday(deps.db)) throw dailyLimit()

  try {
    return await deps.db.transaction().execute(async (trx) => {
      // Two lines of one student at once: the second waits here for the first to be written (or not), then counts it.
      await sql`select pg_advisory_xact_lock(${CHAIN_STUDENT_LOCK}, ${student.id})`.execute(trx)
      if (await wroteToday(trx)) throw dailyLimit()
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
        if (open !== undefined || body.index !== 1) throw await taken()
        const topic = topicOf(deps.poetry, date)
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
        if (open === undefined || open.id !== body.poemId) throw await taken()
        const written = await trx
          .selectFrom('chainLines')
          .select(sql<string>`count(*)`.as('n'))
          .where('poemId', '=', open.id)
          .executeTakeFirstOrThrow()
        if (body.index !== Number(written.n) + 1) throw await taken()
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
        const poem = await trx
          .updateTable('chainPoems')
          .set({ completedAt: now })
          .where('id', '=', poemId)
          .returning(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'completedAt'])
          .executeTakeFirstOrThrow()
        completed = (await poemsOut(trx, [poem], false))[0]
      }
      const today = await chainToday(deps, trx, date)
      return completed === undefined ? today : { ...today, completed }
    })
  } catch (err) {
    if (isUniqueViolation(err)) throw await taken()
    throw err
  }
}

async function pastPoems(
  deps: PoetryDeps,
  query: { date?: string; before?: string },
  studentId: number | null,
): Promise<Static<typeof ChainPoemList>> {
  if (query.date !== undefined && !isDateText(query.date)) throw new ApiError(400, 'invalid_request')
  const before = query.before === undefined ? null : /^[0-9]{1,10}$/.test(query.before) ? Number(query.before) : NaN
  if (Number.isNaN(before) || (before !== null && (before < 1 || before > 2_147_483_647))) throw new ApiError(400, 'invalid_request')

  // The finished poems, and those of earlier days left unfinished; not the one being written today.
  const today = localDate(deps.clock.now(), deps.config.timezone)
  let q = deps.db
    .selectFrom('chainPoems')
    .select(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'completedAt'])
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
  const rows = await q.orderBy('id', 'desc').limit(CHAIN_PAGE + 1).execute()
  const page = rows.slice(0, CHAIN_PAGE)
  return {
    poems: await poemsOut(deps.db, page, studentId === null),
    nextBefore: rows.length > CHAIN_PAGE ? page[page.length - 1]!.id : null,
  }
}

async function pastPoem(deps: PoetryDeps, idText: string): Promise<Static<typeof ChainPoem>> {
  const id = /^[0-9]{1,10}$/.test(idText) ? Number(idText) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  const poem = await deps.db
    .selectFrom('chainPoems')
    .select(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'completedAt'])
    .where('id', '=', id)
    .where((eb) =>
      eb.or([eb('completedAt', 'is not', null), eb('date', '<', localDate(deps.clock.now(), deps.config.timezone))]),
    )
    .executeTakeFirst()
  if (poem === undefined) throw new ApiError(404, 'not_found')
  return (await poemsOut(deps.db, [poem], true))[0]!
}

// ---- Routes ----

const DateParams = Type.Object({ date: DateText })
const PoemsQuery = Type.Object({ date: Type.Optional(Type.String()), before: Type.Optional(Type.String()) })
const PoemParams = Type.Object({ id: Type.String() })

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
    await typed.register(rateLimit, {
      max: deps.config.httpRateLimitPerMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    })
    await typed.register(poetryRoutes(deps))
  })
}

export function poetryRoutes(deps: PoetryDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }

    app.get('/v1/me/clubs/poetry/poemle', { ...student, schema: { response: { 200: PoemleToday } } }, async (request) => {
      const me = studentOf(request)
      const day = await poemleDay(deps, localDate(deps.clock.now(), deps.config.timezone))
      const row = await deps.db
        .selectFrom('poemleAttempts')
        .select(['guesses', 'solvedAt'])
        .where('date', '=', day.date)
        .where('studentId', '=', me.id)
        .executeTakeFirst()
      return poemleToday(deps, day, row?.guesses ?? [], row?.solvedAt ?? null)
    })

    app.post(
      '/v1/me/clubs/poetry/poemle/guesses',
      { ...student, schema: { body: PoemleGuessRequest, response: { 200: PoemleToday } } },
      async (request) => poemleGuess(deps, studentOf(request), request.body),
    )

    app.get('/v1/clubs/poetry/poemle/days/:date', { config: publicRoute, schema: { params: DateParams, response: { 200: PoemleDay } } }, async (request) =>
      poemleResults(deps, request.params.date),
    )

    app.get('/v1/me/clubs/poetry/chain', { ...student, schema: { response: { 200: ChainToday } } }, async () =>
      chainToday(deps, deps.db, localDate(deps.clock.now(), deps.config.timezone)),
    )

    app.post(
      '/v1/me/clubs/poetry/chain/lines',
      { ...student, schema: { body: ChainLineRequest, response: { 201: ChainToday } } },
      async (request, reply) => {
        const today = await writeLine(deps, studentOf(request), request.body)
        return reply.status(201).send(today)
      },
    )

    app.get('/v1/clubs/poetry/chain', { config: publicRoute, schema: { response: { 200: ChainToday } } }, async () =>
      chainToday(deps, deps.db, localDate(deps.clock.now(), deps.config.timezone), true),
    )

    app.get(
      '/v1/me/clubs/poetry/chain/poems',
      { ...student, schema: { querystring: PoemsQuery, response: { 200: ChainPoemList } } },
      async (request) => pastPoems(deps, request.query, studentOf(request).id),
    )

    app.get('/v1/clubs/poetry/chain/poems', { config: publicRoute, schema: { querystring: PoemsQuery, response: { 200: ChainPoemList } } }, async (request) =>
      pastPoems(deps, request.query, null),
    )

    app.get('/v1/clubs/poetry/chain/poems/:id', { config: publicRoute, schema: { params: PoemParams, response: { 200: ChainPoem } } }, async (request) =>
      pastPoem(deps, request.params.id),
    )
  }
}
