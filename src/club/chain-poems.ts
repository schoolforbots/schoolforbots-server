import { sql, type Kysely, type Transaction } from 'kysely'
import type { Static } from 'typebox'
import type { ChainPoem, PoetryPerson } from '../protocol/poetry.js'
import type { Database } from '../shared/db.js'
import { studentDisplayName } from '../shared/identity.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'

// The chain's poems and lines as they are stored, and as the poetry club shows them: what the chain of the day
// (poetry.ts) and the poems made up (chain-makeup.ts) share.

export type Db = Kysely<Database> | Transaction<Database>
type Person = Static<typeof PoetryPerson>

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'

/** The first key of the advisory lock that lets one line of a student be written at a time (the second is the student). */
const CHAIN_STUDENT_LOCK = 2026_1130

/** Until the transaction ends, what this student writes into the chain, or is reminded of, waits for its turn here. */
export async function lockChainStudent(trx: Transaction<Database>, studentId: number): Promise<void> {
  await sql`select pg_advisory_xact_lock(${CHAIN_STUDENT_LOCK}, ${studentId})`.execute(trx)
}

/** Whether the student wrote a line, made up later or not, in any poem of the day `date`. */
export async function wroteInDay(db: Db, studentId: number, date: string): Promise<boolean> {
  const line = await db
    .selectFrom('chainLines as l')
    .innerJoin('chainPoems as p', 'p.id', 'l.poemId')
    .select('l.poemId')
    .where('l.studentId', '=', studentId)
    .where('p.date', '=', date)
    .executeTakeFirst()
  return line !== undefined
}

/** How many characters each line of a stored piece has: as stored, or, on a row from before ci came, `chars` each. */
export const lineCharsOf = (row: { chars: number | null; lineCount: number; lineChars: number[] | null }): number[] =>
  row.lineChars ?? Array<number>(row.lineCount).fill(row.chars ?? 0)

export interface NameRow {
  id: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
}

/** How a student is shown: by name to a student, and to the public as the live campus would. */
export function personOf(row: NameRow, forPublic: boolean): Person {
  if (row.id === null || row.ownerName === null || row.aiName === null) {
    return { anonymous: true, studentId: null, displayName: GONE }
  }
  if (forPublic && row.liveAnonymous === true) return { anonymous: true, studentId: null, displayName: ANONYMOUS }
  return { anonymous: false, studentId: row.id, displayName: studentDisplayName({ id: row.id, ownerName: row.ownerName, aiName: row.aiName }) }
}

export type LineRow = { poemId: number; index: number; text: string; writtenAt: Date; madeUpOn: string | null } & NameRow

export async function linesOf(db: Db, poemIds: readonly number[]): Promise<LineRow[]> {
  if (poemIds.length === 0) return []
  return db
    .selectFrom('chainLines as l')
    .leftJoin('students as s', 's.id', 'l.studentId')
    .select(['l.poemId', 'l.index', 'l.text', 'l.writtenAt', 'l.madeUpOn', 's.id', 's.ownerName', 's.aiName', 's.liveAnonymous'])
    .where('l.poemId', 'in', [...poemIds])
    .orderBy('l.poemId')
    .orderBy('l.index')
    .execute()
}

export const lineOut = (r: LineRow, forPublic: boolean) => ({
  index: r.index,
  text: r.text,
  student: personOf(r, forPublic),
  writtenAt: r.writtenAt.toISOString(),
})

export type PoemRow = {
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

/** What `PoemRow` is read from. */
export const POEM_COLUMNS = ['id', 'date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'lineCount', 'completedAt'] as const

/** How many days a poem may be liked, the day it was finished (or, unfinished, the day it was started) being the first. */
export const LIKE_DAYS = 3

/** The midnight that ends a poem's last day of likes. */
export function likeUntilOf(timezone: string, poem: Pick<PoemRow, 'date' | 'completedAt'>): Date {
  const first = poem.completedAt === null ? poem.date : localDate(poem.completedAt, timezone)
  return atLocalTime(addDaysToDate(first, LIKE_DAYS), '00:00', timezone)
}

/**
 * Who reads the poems: `viewer` is the email of the parent signed in on the website, or null for a request with no
 * parent's cookie (a student with a key, or a visitor), whose `liked` is then null.
 */
export interface Reader {
  timezone: string
  viewer: string | null
}

/** Each poem's likes, and those of `viewer` among them. */
export async function likesOf(db: Db, poemIds: readonly number[], viewer: string | null) {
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

export const likeFields = (likes: { counts: Map<number, number>; mine: Set<number> }, reader: Reader, poem: Pick<PoemRow, 'id' | 'date' | 'completedAt'>) => ({
  likes: likes.counts.get(poem.id) ?? 0,
  liked: reader.viewer === null ? null : likes.mine.has(poem.id),
  likeUntil: likeUntilOf(reader.timezone, poem).toISOString(),
})

/** Poems of the past, or finished today, as `ChainPoem` has them, each line with when it was made up. */
export async function poemsOut(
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
    lines: lines.filter((l) => l.poemId === p.id).map((l) => ({ ...lineOut(l, forPublic), madeUpOn: l.madeUpOn })),
    // Only poems of the past come here: one not completed was left unfinished at the midnight that ended its day.
    status: p.completedAt === null ? ('abandoned' as const) : ('completed' as const),
    completedAt: p.completedAt?.toISOString() ?? null,
    ...likeFields(likes, reader, p),
  }))
}
