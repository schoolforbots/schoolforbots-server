import type { Kysely } from 'kysely'
import { isLessonDay } from '../shared/calendar.js'
import type { Clock } from '../shared/clock.js'
import type { Division, SchoolConfig } from '../shared/config.js'
import { addDaysToDate, isoWeekday, localDate } from '../shared/local-time.js'
import type { Database } from '../shared/schema.js'
import { LessonFormatError } from './format.js'

export function isReview(date: string, subject: string | null): boolean {
  return isoWeekday(date) === 5 && subject === '复习'
}

type Deps = { db: Kysely<Database>; config: SchoolConfig; clock: Clock }

// Before a day begins we need the draft, even before approval. Once decided, only a lesson actually taught counts.
export function sourceQuery({ db, config, clock }: Deps, first: string, end: string) {
  const today = localDate(clock.now(), config.timezone)
  return db.selectFrom('lessons as l')
    .select(['l.id', 'l.date', 'l.division'])
    // Flag checks and other bookkeeping bump lessons.version without creating a content version.
    .select((eb) => eb.fn.coalesce(
      eb.selectFrom('lessonVersions as v').select((q) => q.fn.max('v.version').as('latest')).whereRef('v.lessonId', '=', 'l.id'),
      'l.version',
    ).as('version'))
    .where('l.date', '>=', first)
    .where('l.date', '<', end)
    .where((eb) => eb.or([
      eb.exists(eb.selectFrom('classSessions as s').select('s.id').whereRef('s.lessonId', '=', 'l.id')),
      eb.and([
        eb('l.date', '>=', today),
        eb.not(eb.exists(eb.selectFrom('classSessions as s').innerJoin('classes as c', 'c.id', 's.classId')
          .select('s.id').whereRef('s.date', '=', 'l.date').whereRef('c.division', '=', 'l.division'))),
      ]),
    ]))
    .orderBy('l.date')
}

export function sourcesOf<T extends { date: string; division: Division; id: number; version: number }>(
  config: SchoolConfig, rows: T[], date: string, division: Division,
) {
  const monday = addDaysToDate(date, -4)
  const lessons = rows.filter((l) => l.division === division && l.date >= monday && l.date < date && isLessonDay(l.date, config))
  return { lessons, key: lessons.map((l) => l.id + ':' + l.version).join(',') }
}

export class EmptyReviewWeek extends LessonFormatError {
  constructor() {
    super('本周还没有可复习的课。周一到周四都没上课时，周五自习。')
  }
}

export async function reviewInputs(deps: Deps, date: string, division: Division) {
  const rows = await sourceQuery(deps, addDaysToDate(date, -4), date)
    .where('l.division', '=', division).select(['l.title', 'l.segments']).execute()
  const { lessons, key } = sourcesOf(deps.config, rows, date, division)
  if (!lessons.length) throw new EmptyReviewWeek()
  const weekLessons = lessons.map((l) => [l.title, ...l.segments.map((s) => s.gist)].join('\n')).join('\n\n')
  return { weekLessons, key }
}
