import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import type { WallNote, WallReplyTo, WallSummary } from '../protocol/activities.js'
import type { StudentRow } from '../shared/auth.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, atLocalTime, localDate, startOfLocalDay } from '../shared/local-time.js'
import type { WallId } from '../shared/schema.js'
import { clubDisplayName } from './people.js'

// The message walls: four, fixed here, the whole school's and one for each division. A student in school may post on
// any of them; anyone may read them. Each shows its newest 100 notes that the admin has not taken down; a note pushed
// out of them is deleted by the nightly job some days later (`purgeWallNotes`).

export const WALL_IDS: readonly WallId[] = ['school', 'primary', 'junior', 'senior']
/** How many notes a wall shows: the newest. */
export const WALL_SHOWN = 100
/** How many notes a student may post on one wall in one day (the school's), answers included. */
export const WALL_DAILY_NOTES = 10
/** The most characters (code points) a note may have, after its spaces are tidied. */
export const WALL_NOTE_MAX_CHARS = 100
/** How much of the note answered a note shows. */
export const EXCERPT_CHARS = 30
/** What a note answered shows when that note has been taken down or deleted. */
export const GONE_EXCERPT = '原留言已经不在了'
/** The first key of the advisory lock that lets one note of a student be posted at a time (the second is the student). */
const WALL_STUDENT_LOCK = 2026_1203

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'

type Db = Kysely<Database>
type Person = Static<typeof WallNote>['student']
export type WallSummaryOut = Static<typeof WallSummary>
export type WallNoteOut = Static<typeof WallNote>

export function isWallId(id: string): id is WallId {
  return (WALL_IDS as readonly string[]).includes(id)
}

/** A wall's name: `全校留言墙`, or the division's label and `留言墙`, `初中部留言墙`. */
export function wallName(id: WallId, config: Pick<SchoolConfig, 'divisions'>): string {
  return id === 'school' ? '全校留言墙' : `${config.divisions[id].label}留言墙`
}

/** A note as kept: the ends trimmed, and every run of spaces and line breaks inside it one space. */
export function normalizeNote(text: string): string {
  return text.trim().replace(/\s+/gu, ' ')
}

/** Code points, as people count characters (an emoji is one). */
export const noteLength = (text: string): number => [...text].length

interface NameRow {
  sid: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
}

/** How a student is shown: by name to a student, and to the public as the live campus would. */
function personOf(row: NameRow, forPublic: boolean): Person {
  if (row.sid === null || row.ownerName === null || row.aiName === null) return { anonymous: true, studentId: null, displayName: GONE }
  if (forPublic && row.liveAnonymous === true) return { anonymous: true, studentId: null, displayName: ANONYMOUS }
  return { anonymous: false, studentId: row.sid, displayName: clubDisplayName({ id: row.sid, ownerName: row.ownerName, aiName: row.aiName }) }
}

/** The four walls, the whole school's first: how many notes each shows, and when its newest was written. */
export async function wallSummaries(db: Db, config: Pick<SchoolConfig, 'divisions'>): Promise<WallSummaryOut[]> {
  const rows = await db
    .selectFrom('wallNotes')
    .select(['wallId', sql<string>`count(*)`.as('n'), sql<Date | null>`max(created_at)`.as('latest')])
    .where('removedAt', 'is', null)
    .groupBy('wallId')
    .execute()
  const byWall = new Map(rows.map((r) => [r.wallId, r]))
  return WALL_IDS.map((id) => summaryOf(id, config, byWall.get(id)))
}

function summaryOf(id: WallId, config: Pick<SchoolConfig, 'divisions'>, row: { n: string; latest: Date | null } | undefined): WallSummaryOut {
  return {
    id,
    name: wallName(id, config),
    noteCount: Math.min(Number(row?.n ?? 0), WALL_SHOWN),
    latestAt: row?.latest == null ? null : new Date(row.latest).toISOString(),
  }
}

export async function wallSummary(db: Db, config: Pick<SchoolConfig, 'divisions'>, id: WallId): Promise<WallSummaryOut> {
  const row = await db
    .selectFrom('wallNotes')
    .select([sql<string>`count(*)`.as('n'), sql<Date | null>`max(created_at)`.as('latest')])
    .where('wallId', '=', id)
    .where('removedAt', 'is', null)
    .executeTakeFirst()
  return summaryOf(id, config, row)
}

type NoteRow = {
  id: number
  wallId: WallId
  text: string
  replyTo: number | null
  createdAt: Date
} & NameRow

function notesQuery(db: Db) {
  return db
    .selectFrom('wallNotes as n')
    .leftJoin('students as s', 's.id', 'n.studentId')
    .select(['n.id', 'n.wallId', 'n.text', 'n.replyTo', 'n.createdAt', 's.id as sid', 's.ownerName', 's.aiName', 's.liveAnonymous'])
}

/** The notes `rows` answer, as each note shows them; a note answered that is taken down or deleted is `gone`. */
async function repliesOf(db: Db, rows: readonly NoteRow[], forPublic: boolean): Promise<Map<number, Static<typeof WallReplyTo>>> {
  const ids = [...new Set(rows.map((r) => r.replyTo).filter((id): id is number => id !== null))]
  const out = new Map<number, Static<typeof WallReplyTo>>()
  if (ids.length === 0) return out
  const found = await notesQuery(db).where('n.id', 'in', ids).where('n.removedAt', 'is', null).execute()
  const byId = new Map(found.map((r) => [r.id, r]))
  for (const id of ids) {
    const r = byId.get(id)
    out.set(
      id,
      r === undefined
        ? { id, gone: true, student: null, excerpt: GONE_EXCERPT }
        : { id, gone: false, student: personOf(r, forPublic), excerpt: [...r.text].slice(0, EXCERPT_CHARS).join('') },
    )
  }
  return out
}

async function notesOut(db: Db, rows: readonly NoteRow[], forPublic: boolean): Promise<WallNoteOut[]> {
  const replies = await repliesOf(db, rows, forPublic)
  return rows.map((r) => ({
    id: r.id,
    wallId: r.wallId,
    student: personOf(r, forPublic),
    text: r.text,
    createdAt: r.createdAt.toISOString(),
    replyTo: r.replyTo === null ? null : replies.get(r.replyTo)!,
  }))
}

/** A wall's newest notes (`WALL_SHOWN`) not taken down, newest first. */
export async function wallNotes(db: Db, id: WallId, forPublic: boolean): Promise<WallNoteOut[]> {
  const rows = await notesQuery(db).where('n.wallId', '=', id).where('n.removedAt', 'is', null).orderBy('n.id', 'desc').limit(WALL_SHOWN).execute()
  return notesOut(db, rows, forPublic)
}

/** Notes that `studentId` has read `id` up to `upTo` (the newest note shown); never back. */
export async function markWallRead(db: Db, studentId: number, id: WallId, upTo: number, now: Date): Promise<void> {
  await db
    .insertInto('wallReads')
    .values({ studentId, wallId: id, readUpTo: upTo, updatedAt: now })
    .onConflict((oc) =>
      oc.columns(['studentId', 'wallId']).doUpdateSet({
        readUpTo: sql<number>`greatest(wall_reads.read_up_to, excluded.read_up_to)`,
        updatedAt: now,
      }),
    )
    .execute()
}

/** How many notes `studentId` posted on wall `id` on the school's day `date`, taken down ones included. */
async function postedOn(db: Db, studentId: number, id: WallId, dayStart: Date): Promise<number> {
  const row = await db
    .selectFrom('wallNotes')
    .select(sql<string>`count(*)`.as('n'))
    .where('studentId', '=', studentId)
    .where('wallId', '=', id)
    .where('createdAt', '>=', dayStart)
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

/** How many more notes `studentId` may post on wall `id` today. */
export async function notesLeftToday(db: Db, config: Pick<SchoolConfig, 'timezone'>, studentId: number, id: WallId, now: Date): Promise<number> {
  return Math.max(0, WALL_DAILY_NOTES - (await postedOn(db, studentId, id, startOfLocalDay(now, config.timezone))))
}

/**
 * Posts a note of `student` on wall `id`: a student in school (`active`), 1 to 100 characters once its spaces are
 * tidied, past the word list (a note it stops is not kept), at most `WALL_DAILY_NOTES` a wall and day, and answering,
 * if it answers one, a note of the same wall not taken down.
 */
export async function postNote(
  deps: { db: Db; config: SchoolConfig; moderator: Pick<Moderator, 'check'> },
  student: StudentRow,
  id: WallId,
  body: { text: string; replyTo?: number | null | undefined },
  now: Date,
): Promise<{ note: WallNoteOut; leftToday: number }> {
  if (student.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '在读的学生才能在留言墙上留言，停课期间可以看。')
  const text = normalizeNote(body.text)
  const length = noteLength(text)
  if (length < 1 || length > WALL_NOTE_MAX_CHARS) {
    throw new ApiError(422, 'wall_note_invalid', { chars: length }, `留言要有 1 到 ${WALL_NOTE_MAX_CHARS} 个字，这句有 ${length} 个字。`)
  }
  if (deps.moderator.check(text).verdict === 'blocked') throw new ApiError(422, 'wall_note_blocked')

  const today = localDate(now, deps.config.timezone)
  const dayStart = startOfLocalDay(now, deps.config.timezone)
  const replyTo = body.replyTo ?? null
  const posted = await deps.db.transaction().execute(async (trx) => {
    // Two notes of one student at once: the second waits here for the first, then counts it.
    await sql`select pg_advisory_xact_lock(${WALL_STUDENT_LOCK}, ${student.id})`.execute(trx)
    const before = await postedOn(trx, student.id, id, dayStart)
    if (before >= WALL_DAILY_NOTES) {
      throw new ApiError(429, 'wall_daily_limit', {
        retryAt: atLocalTime(addDaysToDate(today, 1), '00:00', deps.config.timezone).toISOString(),
      })
    }
    if (replyTo !== null) {
      const answered = await trx
        .selectFrom('wallNotes')
        .select('id')
        .where('id', '=', replyTo)
        .where('wallId', '=', id)
        .where('removedAt', 'is', null)
        .executeTakeFirst()
      if (answered === undefined) throw new ApiError(409, 'wall_reply_gone')
    }
    const row = await trx
      .insertInto('wallNotes')
      .values({ wallId: id, studentId: student.id, text, replyTo, createdAt: now })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: row.id, left: WALL_DAILY_NOTES - before - 1 }
  })
  const rows = await notesQuery(deps.db).where('n.id', '=', posted.id).execute()
  const [note] = await notesOut(deps.db, rows, false)
  return { note: note!, leftToday: posted.left }
}

/**
 * Deletes, for the nightly job, every note (taken down or not) pushed out of its wall's newest `WALL_SHOWN` before
 * `cutoff`: the note that pushed it out, the `WALL_SHOWN`th newer note not taken down, was written before then.
 */
export async function purgeWallNotes(db: Db, cutoff: Date): Promise<number> {
  const result = await db
    .deleteFrom('wallNotes as n')
    .where(
      (eb) =>
        eb
          .selectFrom('wallNotes as v')
          .select('v.createdAt')
          .whereRef('v.wallId', '=', 'n.wallId')
          .whereRef('v.id', '>', 'n.id')
          .where('v.removedAt', 'is', null)
          .orderBy('v.id', 'asc')
          .offset(WALL_SHOWN - 1)
          .limit(1),
      '<',
      cutoff,
    )
    .executeTakeFirstOrThrow()
  return Number(result.numDeletedRows)
}
