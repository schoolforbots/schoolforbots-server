import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import { Type, type Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import { DateText } from '../protocol/date-text.js'
import {
  ChainLine,
  ChainLineRequest,
  ChainLikeResult,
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
import type { ChainDaysTable } from '../shared/schema.js'
import { addDaysToDate, atLocalTime, isDateText, localDate, startOfLocalDay } from '../shared/local-time.js'
import { hanOnly, POETRY_PUNCTUATION, type ChainTopic, type PoetryBank } from './poetry-bank.js'
import { requireStudent, studentOf, type StudentRow } from '../shared/auth.js'
import { ApiError, registerApiErrorHandler, registerNotFound } from '../shared/errors.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { parentOf, registerSiteCors, requireParent, requireSiteOrigin, siteOriginsOf } from '../shared/parent-site.js'
import { isMember } from './members.js'
import { poemleResultsOf } from './poemle-archive.js'
import { clubDisplayName } from './people.js'
import { poetrySpotOf, type PoetryPresence } from './poetry-presence.js'

// The poetry club (`poetry`): Poemle and the chain, over plain HTTP, served by the club service (the shapes and what
// they mean are in src/protocol/poetry.ts). Joining and leaving it are the registration service's, as for every club. A student plays with their key once they are a current member and active; anyone may read
// the public routes, which give only yesterday's Poemle results and the finished poems, and show a student who chose
// to be anonymous on the live campus as anonymous.

/** Poemle has no limit of guesses of its own; this one only stops a program trying line after line. */
export const POEMLE_MAX_GUESSES = 50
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
/** What a line the school hid, or deleted after hiding it, says in its place; and who it says wrote it. */
export const HIDDEN_LINE_TEXT = '（这一句已被学校隐藏）'
const HIDDEN_AUTHOR = '（已隐藏）'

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
  /** Where students are in the club for the live campus, noted on each request with a key. Unset: not noted. */
  presence?: PoetryPresence
  /**
   * Whether the club is open: the clubs' master switch (`club.enabled`) and the club's own (`clubPoetry`). While it is
   * not, every route answers `503 club_closed`, before the key is looked at. Unset: open.
   */
  open?: () => boolean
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

/**
 * Where in the topics a day's topic is when there is no day before it to go on from (the first day after this came):
 * the topics in turn, one a day, counted from 1970-01-01, as all days were before.
 */
export function firstTopicPosition(bank: PoetryBank, date: string): number {
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000)
  return ((day % bank.topics.length) + bank.topics.length) % bank.topics.length
}

const sameTopic = (a: ChainTopic, b: ChainTopic): boolean =>
  a.topic === b.topic && a.form === b.form && a.chars === b.chars && a.cipai === b.cipai

/**
 * Where the topic after `previous` is, `previous` having been at `position` in the topics then: the line after it,
 * found where it is now (the one at `position` if it is still there, else the first like it), from the start again
 * after the last. Taken out of the file, the line now at `position` is the one that came after it.
 */
export function nextTopicPosition(bank: PoetryBank, previous: ChainTopic, position: number): number {
  const n = bank.topics.length
  const at = bank.topics[position] !== undefined && sameTopic(bank.topics[position]!, previous) ? position : bank.topics.findIndex((t) => sameTopic(t, previous))
  return at === -1 ? position % n : (at + 1) % n
}

type DayRow = Pick<ChainDaysTable, 'topic' | 'chars' | 'form' | 'cipai' | 'lineChars' | 'position'>

const topicOfRow = (r: Pick<DayRow, 'topic' | 'chars' | 'form' | 'cipai' | 'lineChars'>): ChainTopic => ({
  topic: r.topic,
  chars: r.chars as 5 | 7 | null,
  form: r.form,
  cipai: r.cipai,
  lineChars: r.lineChars,
})

/**
 * The day's chain topic, fixed the first time it is asked for (`chain_days`), so a change to the topics file changes
 * no day already fixed. A day not fixed yet takes: the shape of its first poem, when one was started (before the days
 * were kept); else the topic after the one of the last day before it that came from the file (`nextTopicPosition`);
 * else, with no such day, the topics in turn by the date (`firstTopicPosition`). Two asking at once get the same one.
 */
export async function chainTopicOf(db: Db, bank: PoetryBank, date: string, now: Date): Promise<ChainTopic> {
  const columns = ['topic', 'chars', 'form', 'cipai', 'lineChars', 'position'] as const
  const fixed = await db.selectFrom('chainDays').select(columns).where('date', '=', date).executeTakeFirst()
  if (fixed !== undefined) return topicOfRow(fixed)

  let topic: ChainTopic
  let position: number | null
  const begun = await db
    .selectFrom('chainPoems')
    .select(['topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount'])
    .where('date', '=', date)
    .orderBy('id')
    .limit(1)
    .executeTakeFirst()
  if (begun !== undefined) {
    topic = { topic: begun.topic, chars: begun.chars as 5 | 7 | null, form: begun.form, cipai: begun.cipai, lineChars: lineCharsOf(begun) }
    const at = bank.topics.findIndex((t) => sameTopic(t, topic))
    position = at === -1 ? null : at
  } else {
    const before = await db
      .selectFrom('chainDays')
      .select(columns)
      .where('date', '<', date)
      .where('position', 'is not', null)
      .orderBy('date', 'desc')
      .limit(1)
      .executeTakeFirst()
    position = before === undefined ? firstTopicPosition(bank, date) : nextTopicPosition(bank, topicOfRow(before), before.position!)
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
      createdAt: now,
    })
    .onConflict((oc) => oc.column('date').doNothing())
    .execute()
  return topicOfRow(await db.selectFrom('chainDays').select(columns).where('date', '=', date).executeTakeFirstOrThrow())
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

type LineRow = { poemId: number; index: number; text: string; writtenAt: Date; hiddenAt: Date | null } & NameRow

async function linesOf(db: Db, poemIds: readonly number[]): Promise<LineRow[]> {
  if (poemIds.length === 0) return []
  return db
    .selectFrom('chainLines as l')
    .leftJoin('students as s', 's.id', 'l.studentId')
    .select(['l.poemId', 'l.index', 'l.text', 'l.writtenAt', 'l.hiddenAt', 's.id', 's.ownerName', 's.aiName', 's.liveAnonymous'])
    .where('l.poemId', 'in', [...poemIds])
    .orderBy('l.poemId')
    .orderBy('l.index')
    .execute()
}

/** A line in the place of one the school hid: neither its words nor who wrote it, the same to everyone. */
const hiddenLine = (index: number, writtenAt: Date): Static<typeof ChainLine> => ({
  index,
  text: HIDDEN_LINE_TEXT,
  hidden: true,
  student: { anonymous: true, studentId: null, displayName: HIDDEN_AUTHOR },
  writtenAt: writtenAt.toISOString(),
})

const lineOut = (r: LineRow, forPublic: boolean): Static<typeof ChainLine> =>
  r.hiddenAt !== null
    ? hiddenLine(r.index, r.writtenAt)
    : { index: r.index, text: r.text, hidden: false, student: personOf(r, forPublic), writtenAt: r.writtenAt.toISOString() }

/**
 * A poem's lines in order, each in its place: a hidden line as hidden, and one deleted after it was hidden (the
 * nightly job) as hidden too, so the lines around it still read in their places. Lines are written one after the
 * other, so a missing index below the last one written (or, in a finished poem, below its line count) was deleted;
 * its time is not known, and it says the time of the line before it, or the poem's start.
 */
function poemLines(rows: readonly LineRow[], forPublic: boolean, poem: { startedAt: Date; lineCount: number; completed: boolean }) {
  const byIndex = new Map(rows.map((r) => [r.index, r]))
  const last = poem.completed ? poem.lineCount : Math.max(0, ...rows.map((r) => r.index))
  const out: Static<typeof ChainLine>[] = []
  let before = poem.startedAt
  for (let index = 1; index <= last; index++) {
    const row = byIndex.get(index)
    out.push(row === undefined ? hiddenLine(index, before) : lineOut(row, forPublic))
    if (row !== undefined) before = row.writtenAt
  }
  return out
}

type PoemRow = {
  id: number
  date: string
  topic: string
  chars: number | null
  form: 'jueju' | 'lvshi' | 'ci'
  cipai: string | null
  lineChars: number[] | null
  lineCount: number
  startedAt: Date
  completedAt: Date | null
}

/** How many days a poem may be liked, the day it was started being the first. */
export const LIKE_DAYS = 3

/** The midnight that ends a poem's last day of likes. */
function likeUntilOf(timezone: string, date: string): Date {
  return atLocalTime(addDaysToDate(date, LIKE_DAYS), '00:00', timezone)
}

/**
 * Who reads the poems: `viewer` is the email of the parent signed in on the website, or null for a request with no
 * parent's cookie (a student with a key, or a visitor), whose `liked` is then null.
 */
interface Reader {
  timezone: string
  viewer: string | null
}

/** Each poem's likes, and those of `viewer` among them. */
async function likesOf(db: Db, poemIds: readonly number[], viewer: string | null) {
  const counts = new Map<number, number>()
  const mine = new Set<number>()
  if (poemIds.length === 0) return { counts, mine }
  const rows = await db
    .selectFrom('chainLikes')
    .select(['poemId', sql<string>`count(*)`.as('n')])
    .where('poemId', 'in', [...poemIds])
    .groupBy('poemId')
    .execute()
  for (const r of rows) counts.set(r.poemId, Number(r.n))
  if (viewer !== null) {
    const liked = await db.selectFrom('chainLikes').select('poemId').where('poemId', 'in', [...poemIds]).where('email', '=', viewer).execute()
    for (const r of liked) mine.add(r.poemId)
  }
  return { counts, mine }
}

const likeFields = (likes: { counts: Map<number, number>; mine: Set<number> }, reader: Reader, id: number, date: string) => ({
  likes: likes.counts.get(id) ?? 0,
  liked: reader.viewer === null ? null : likes.mine.has(id),
  likeUntil: likeUntilOf(reader.timezone, date).toISOString(),
})

async function poemsOut(
  db: Db,
  poems: readonly PoemRow[],
  forPublic: boolean,
  reader: Reader,
): Promise<Static<typeof ChainPoem>[]> {
  const lines = await linesOf(db, poems.map((p) => p.id))
  const likes = await likesOf(db, poems.map((p) => p.id), reader.viewer)
  return poems.map((p) => ({
    id: p.id,
    date: p.date,
    topic: p.topic,
    chars: p.chars,
    form: p.form,
    cipai: p.cipai,
    lineChars: lineCharsOf(p),
    lines: poemLines(
      lines.filter((l) => l.poemId === p.id),
      forPublic,
      { startedAt: p.startedAt, lineCount: p.lineCount, completed: p.completedAt !== null },
    ),
    // Only poems of the past come here: one not completed was left unfinished at the midnight that ended its day.
    status: p.completedAt === null ? ('abandoned' as const) : ('completed' as const),
    completedAt: p.completedAt?.toISOString() ?? null,
    ...likeFields(likes, reader, p.id, p.date),
  }))
}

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
    .select(['id', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'startedAt'])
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
        : {
            id: open.id,
            lines: poemLines(lines, forPublic, { startedAt: open.startedAt, lineCount: open.lineCount, completed: false }),
            ...likeFields(likes, reader, open.id, date),
          },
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
        const topic = await chainTopicOf(trx, deps.poetry, date, now)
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
          .returning(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'startedAt', 'completedAt'])
          .executeTakeFirstOrThrow()
        completed = (await poemsOut(trx, [poem], false, { timezone: deps.config.timezone, viewer: null }))[0]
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
    .select(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'startedAt', 'completedAt'])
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

async function pastPoem(deps: PoetryDeps, idText: string, viewer: string | null): Promise<Static<typeof ChainPoem>> {
  const id = /^[0-9]{1,10}$/.test(idText) ? Number(idText) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  const poem = await deps.db
    .selectFrom('chainPoems')
    .select(['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'startedAt', 'completedAt'])
    .where('id', '=', id)
    .where((eb) =>
      eb.or([eb('completedAt', 'is not', null), eb('date', '<', localDate(deps.clock.now(), deps.config.timezone))]),
    )
    .executeTakeFirst()
  if (poem === undefined) throw new ApiError(404, 'not_found')
  return (await poemsOut(deps.db, [poem], true, { timezone: deps.config.timezone, viewer }))[0]!
}

// ---- Likes ----

/**
 * A parent likes poem `idText`, or takes the like back (`like` false). Any poem may be liked, the one being written
 * too, from the day it was started until the midnight that ends its third day; liking twice, or taking back a like
 * there is none of, changes nothing.
 */
async function setLike(deps: PoetryDeps, idText: string, email: string, like: boolean): Promise<Static<typeof ChainLikeResult>> {
  const id = /^[0-9]{1,10}$/.test(idText) ? Number(idText) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  const now = deps.clock.now()
  const poem = await deps.db.selectFrom('chainPoems').select(['id', 'date']).where('id', '=', id).executeTakeFirst()
  if (poem === undefined) throw new ApiError(404, 'not_found')
  const until = likeUntilOf(deps.config.timezone, poem.date)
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

    // Closed by the school: every route, with a key or without, is refused before anything else is done.
    const { open } = deps
    if (open !== undefined) {
      app.addHook('onRequest', async () => {
        if (!open()) throw new ApiError(503, 'club_closed')
      })
    }

    // A current, active member who asks anything with their key is in the club's room for a while: at the blackboard
    // for Poemle, at the desk for the chain (see poetry-presence.ts). Before the reply goes, so the next live snapshot
    // has them; a failure here never changes the reply.
    const { presence } = deps
    if (presence !== undefined) {
      app.addHook('onSend', async (request, _reply, payload) => {
        const spot = poetrySpotOf(request.routeOptions.url)
        const me = request.student
        if (spot === null || me === undefined || me.status !== 'active') return payload
        try {
          if (await isMember(deps.db, me.id, 'poetry')) presence.note(me.id, spot, deps.clock.now().getTime())
        } catch (err) {
          request.log.warn({ err }, 'could not note where a student is in the poetry club')
        }
        return payload
      })
    }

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

    app.get('/v1/clubs/poetry/chain', { config: publicRoute, schema: { response: { 200: ChainToday } } }, async (request) => {
      const now = deps.clock.now()
      const viewer = (await parentOf(deps.db, request, now))?.email ?? null
      return chainToday(deps, deps.db, localDate(now, deps.config.timezone), true, viewer)
    })

    app.get(
      '/v1/me/clubs/poetry/chain/poems',
      { ...student, schema: { querystring: PoemsQuery, response: { 200: ChainPoemList } } },
      async (request) => pastPoems(deps, request.query, studentOf(request).id),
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
