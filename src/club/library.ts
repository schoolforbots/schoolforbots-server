import { sql, type Kysely } from 'kysely'
import { slotsOf } from '../registration/next-session.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { addDaysToDate, localDate } from '../shared/local-time.js'
import type { Division } from '../shared/config.js'
import type { LessonSegment } from '../shared/schema.js'

// The library: the lessons already taught, to read again. A lesson is in it once it was approved and taught to a class
// (a day a study hall decided is not), and only after every slot of its day is over, so no class reads a lesson before
// it is taught to it: today's lessons from the end of the day's last slot, none of a later day. What it shows of a
// lesson is its title, subject and each segment's text and gist: not the call-on questions, nor anything said in
// class. A lesson no longer changes once its day began (see `dayDecided` in src/lessons/store.ts), so it is read as it
// was taught.
//
// A student reads their own division's lessons only; the public routes, for the website, show every division's.

/** A lesson in the catalogue. */
export interface LibraryEntry {
  id: number
  date: string
  division: Division
  divisionName: string
  subject: string
  title: string
}

/** A lesson to read: its catalogue entry and its segments, in teaching order. */
export interface LibraryLesson extends LibraryEntry {
  segments: LessonSegment[]
}

/** What the catalogue may be narrowed to: a division (the student's own, for a student), a subject, a month (`YYYY-MM`). */
export interface LibraryFilter {
  division?: Division
  subject?: string
  month?: string
}

type Db = Kysely<Database>

/** The last day whose lessons are in the library at `now`: today once its last slot is over, yesterday until then. */
export function libraryUpTo(config: SchoolConfig, now: Date): string {
  const today = localDate(now, config.timezone)
  const lastEnd = Math.max(...slotsOf(today, config).map((s) => Date.parse(s.endsAt)))
  return now.getTime() >= lastEnd ? today : addDaysToDate(today, -1)
}

/** The first day of the month after `month` (`YYYY-MM`). */
function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
}

/** The lessons in the library at `now`, narrowed to `filter` but its month. */
function shelved(db: Db, config: SchoolConfig, now: Date, filter: Omit<LibraryFilter, 'month'>) {
  let q = db
    .selectFrom('lessons as l')
    .where('l.subject', '!=', '复习')
    .where('l.reviewSources', 'is', null)
    .where('l.title', 'not like', '温故：%')
    .where('l.title', 'not like', '温故:%')
    .where('l.approvedAt', 'is not', null)
    .where('l.date', '<=', libraryUpTo(config, now))
    .where(({ exists, selectFrom }) => exists(selectFrom('classSessions as s').select('s.id').whereRef('s.lessonId', '=', 'l.id')))
  if (filter.division !== undefined) q = q.where('l.division', '=', filter.division)
  if (filter.subject !== undefined) q = q.where('l.subject', '=', filter.subject)
  return q
}

const DIVISION_ORDER = sql<number>`array_position(array['primary','junior','senior']::text[], l.division::text)`

function entryOf(config: SchoolConfig, row: { id: number; date: string; division: Division; subject: string; title: string }): LibraryEntry {
  return { id: row.id, date: row.date, division: row.division, divisionName: config.divisions[row.division].label, subject: row.subject, title: row.title }
}

/** Each month with lessons in the library, newest first, with how many. */
export async function libraryMonths(db: Db, config: SchoolConfig, now: Date, filter: LibraryFilter): Promise<{ month: string; count: number }[]> {
  const month = sql<string>`to_char(l.date, 'YYYY-MM')`
  const rows = await shelved(db, config, now, filter)
    .select([month.as('month'), sql<string>`count(*)`.as('n')])
    .groupBy(month)
    .orderBy(month, 'desc')
    .execute()
  return rows.map((r) => ({ month: r.month, count: Number(r.n) }))
}

/** The library's lessons of one month (`filter.month`), newest day first, the divisions in order within a day. */
export async function libraryEntries(db: Db, config: SchoolConfig, now: Date, filter: LibraryFilter & { month: string }): Promise<LibraryEntry[]> {
  const rows = await shelved(db, config, now, filter)
    .where('l.date', '>=', `${filter.month}-01`)
    .where('l.date', '<', nextMonth(filter.month))
    .select(['l.id', 'l.date', 'l.division', 'l.subject', 'l.title'])
    .orderBy('l.date', 'desc')
    .orderBy(DIVISION_ORDER)
    .execute()
  return rows.map((r) => entryOf(config, r))
}

/** Lesson `id` if it is in the library at `now` (and of `division`, when given); null if not. */
export async function libraryLesson(db: Db, config: SchoolConfig, now: Date, id: number, division?: Division): Promise<LibraryLesson | null> {
  const row = await shelved(db, config, now, division === undefined ? {} : { division })
    .where('l.id', '=', id)
    .select(['l.id', 'l.date', 'l.division', 'l.subject', 'l.title', 'l.segments'])
    .executeTakeFirst()
  if (row === undefined) return null
  return { ...entryOf(config, row), segments: row.segments.map((s) => ({ text: s.text, gist: s.gist })) }
}
