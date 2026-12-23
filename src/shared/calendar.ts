import type { SchoolConfig } from './config.js'
import { addDaysToDate, isoWeekday } from './local-time.js'

// The school calendar: which days the school is open, whether it is in term, and what is said when it opens. Pure
// functions of a day (`YYYY-MM-DD` in the school's time zone) and the config, shared by both services.
//
// A break covers its `from` day up to the day before `reopensOn`, the day the school is back; `reopensOn: null` means
// that day is not decided, so the break has no end yet. The days before the opening day count as a break too: the
// school has not opened. Weekends follow `lesson.weekendStudy`. Without a calendar the school is always in term.

export type SchoolState = 'not_started' | 'in_term' | 'on_break'

export interface CalendarStatus {
  state: SchoolState
  /** The name of the break the day is in, when it is in one that has a name. */
  breakName: string | null
  /** The first school day on or after the day the school is back; null in term, and when it is not decided. */
  reopensOn: string | null
}

type Break = NonNullable<SchoolConfig['calendar']>['breaks'][number]

/** The break from the config that `date` is in, if any (the days before the opening day are not one of them). */
function breakOn(date: string, config: SchoolConfig): Break | undefined {
  return config.calendar?.breaks.find((b) => b.from <= date && (b.reopensOn === null || date < b.reopensOn))
}

/** Whether the school is on holiday on `date`: before the opening day, or in a break. */
export function isOnBreak(date: string, config: SchoolConfig): boolean {
  const openingDay = config.calendar?.openingDay
  return (openingDay !== undefined && date < openingDay) || breakOn(date, config) !== undefined
}

/**
 * Whether the school holds sessions on `date`: it is not on break, and it is a weekday, or Saturday or Sunday with
 * the config having weekend study halls (without them the weekend is a holiday).
 */
export function isSchoolDay(date: string, config: SchoolConfig): boolean {
  return !isOnBreak(date, config) && (isoWeekday(date) <= 5 || config.lesson.weekendStudy)
}

/**
 * Whether a lesson is taught on `date`: a school day from Monday to Friday. A weekend study hall has no lesson, so the
 * weekend is never a lesson day, whatever `lesson.weekendStudy` says.
 */
export function isLessonDay(date: string, config: SchoolConfig): boolean {
  return !isOnBreak(date, config) && isoWeekday(date) <= 5
}

/**
 * Whether `date` would be a lesson day but for a break of the calendar: a weekday in one of `calendar.breaks`. Unlike
 * `isOnBreak`, the days before the opening day are not one, and neither is a weekend in a break. A topic given before
 * the day became a holiday can still be taken away then.
 */
export function isBreakWeekday(date: string, config: SchoolConfig): boolean {
  const openingDay = config.calendar?.openingDay
  if (openingDay !== undefined && date < openingDay) return false
  return breakOn(date, config) !== undefined && isoWeekday(date) <= 5
}

/**
 * Whether `date` holds a weekend study hall: a school day that is not a lesson day (Saturday or Sunday, with
 * `lesson.weekendStudy`). A weekday study hall (a weekday whose lesson was not approved) is not one: it is a lesson day.
 * Each student may skip these (`students.weekend_study`); the clubs and the square stay open during them.
 */
export function isWeekendStudyDay(date: string, config: SchoolConfig): boolean {
  return isSchoolDay(date, config) && !isLessonDay(date, config)
}

/**
 * How many school days come after `from`, up to and including `to`: the lesson days (see `isLessonDay`), so neither
 * the weekend, nor a break, nor the days before the opening day count. 0 when `to` is not after `from`. The deadline
 * of a pasted lesson is counted this way.
 */
export function schoolDaysUntil(from: string, to: string, config: SchoolConfig): number {
  let count = 0
  // Day by day up to `to`: the walk is as long as the dates are apart, even across a break with no end.
  for (let day = addDaysToDate(from, 1); day <= to; day = addDaysToDate(day, 1)) {
    if (isLessonDay(day, config)) count += 1
  }
  return count
}

/** The lesson days among the `lessonGeneration.horizonDays` days after `today` (today not among them), in order. */
export function lessonDaysAhead(today: string, config: SchoolConfig): string[] {
  const days: string[] = []
  for (let ahead = 1; ahead <= config.lessonGeneration.horizonDays; ahead++) {
    const day = addDaysToDate(today, ahead)
    if (isLessonDay(day, config)) days.push(day)
  }
  return days
}

/**
 * Walks from `from` to the first school day on or after it, or to the break with no end that comes first. With
 * `weekendStudy` false, for a student who does not go to the weekend study halls, those days are walked past.
 */
function walkToSchoolDay(
  from: string,
  config: SchoolConfig,
  weekendStudy = true,
): { schoolDay: string } | { endless: Break } {
  const openingDay = config.calendar?.openingDay
  let day = from
  // Each pass moves to a later day: the opening day, the end of a break, or the next day. A break with no end
  // returns, and the breaks and the opening day are finitely many, so the walk ends.
  for (;;) {
    if (openingDay !== undefined && day < openingDay) {
      day = openingDay
      continue
    }
    const onBreak = breakOn(day, config)
    if (onBreak !== undefined) {
      if (onBreak.reopensOn === null) return { endless: onBreak }
      day = onBreak.reopensOn
      continue
    }
    if (isoWeekday(day) <= 5 || (config.lesson.weekendStudy && weekendStudy)) return { schoolDay: day }
    day = addDaysToDate(day, 1)
  }
}

/**
 * The first school day on or after `from`: `from` itself when it is one. Null when the school is on a break from
 * then on that has no reopening day yet. With `weekendStudy` false, the first one a student who does not go to the
 * weekend study halls comes to: those are passed over.
 */
export function nextSchoolDay(from: string, config: SchoolConfig, weekendStudy = true): string | null {
  const reached = walkToSchoolDay(from, config, weekendStudy)
  return 'schoolDay' in reached ? reached.schoolDay : null
}

/**
 * The break with no reopening day yet that comes before any school day on or after `from`: the one that makes
 * `nextSchoolDay` null, whether `from` is in it or in term before it. Null when there is a school day first.
 * `weekendStudy` as for `nextSchoolDay`.
 */
export function undecidedBreakAhead(
  from: string,
  config: SchoolConfig,
  weekendStudy = true,
): { name: string | null; from: string } | null {
  const reached = walkToSchoolDay(from, config, weekendStudy)
  return 'endless' in reached ? { name: reached.endless.name ?? null, from: reached.endless.from } : null
}

/** The first school day after break `b`, null when it has no reopening day yet. */
function reopeningOf(b: Break, config: SchoolConfig): string | null {
  return b.reopensOn === null ? null : nextSchoolDay(b.reopensOn, config)
}

/** Whether the school has not opened yet, is in term, or is on a break on `date`, and when it is next in session. */
export function calendarStatus(date: string, config: SchoolConfig): CalendarStatus {
  const openingDay = config.calendar?.openingDay
  if (openingDay !== undefined && date < openingDay) {
    return { state: 'not_started', breakName: null, reopensOn: nextSchoolDay(openingDay, config) }
  }
  const onBreak = breakOn(date, config)
  if (onBreak === undefined) return { state: 'in_term', breakName: null, reopensOn: null }
  return { state: 'on_break', breakName: onBreak.name ?? null, reopensOn: reopeningOf(onBreak, config) }
}

/**
 * The break to announce at the end of the last class of the school day `date`: the one the next day of study falls
 * in. That day is the next one, or when the weekend is a holiday, the Monday after a Friday, so a break that takes
 * no school day away is not announced. `reopensOn` is the first school day after the break.
 */
export function breakAfter(
  date: string,
  config: SchoolConfig,
): { name: string | null; from: string; reopensOn: string | null } | null {
  let next = addDaysToDate(date, 1)
  while (isoWeekday(next) > 5 && !config.lesson.weekendStudy) next = addDaysToDate(next, 1)
  const onBreak = breakOn(next, config)
  if (onBreak === undefined) return null
  return { name: onBreak.name ?? null, from: onBreak.from, reopensOn: reopeningOf(onBreak, config) }
}

/**
 * The speech the teacher gives to open the school day `date`, one sentence per item, or null for an ordinary day:
 * the opening speech on the first school day on or after the opening day, the speech of a break on the first school
 * day after it. Where breaks follow each other, the last of them speaks, and the opening speech goes before any.
 */
export function speechOn(date: string, config: SchoolConfig): string[] | null {
  const { calendar } = config
  if (calendar === undefined) return null
  if (calendar.openingDay !== undefined && nextSchoolDay(calendar.openingDay, config) === date) {
    return calendar.openingSpeech ?? null
  }
  let speech: string[] | null = null
  let latestReopensOn = ''
  for (const b of calendar.breaks) {
    if (b.speech === undefined || b.reopensOn === null || b.reopensOn <= latestReopensOn) continue
    if (nextSchoolDay(b.reopensOn, config) === date) {
      speech = b.speech
      latestReopensOn = b.reopensOn
    }
  }
  return speech
}

/**
 * The day D with `days` days that are not a holiday in `[D, today)`, for dropping students who have not come to class
 * since before D. Weekends count as days; days on a break, and all the days before the opening day, do not. Null when
 * there are not that many such days since the opening day, so that nobody is dropped for it yet. The days in `skip`
 * (days the school was under maintenance) do not count either, like a holiday.
 */
export function inactivityCutoffDay(
  today: string,
  days: number,
  config: SchoolConfig,
  skip: ReadonlySet<string> = new Set(),
): string | null {
  const openingDay = config.calendar?.openingDay
  let day = today
  let counted = 0
  while (counted < days) {
    day = addDaysToDate(day, -1)
    if (openingDay !== undefined && day < openingDay) return null
    if (!isOnBreak(day, config) && !skip.has(day)) counted += 1
  }
  return day
}
