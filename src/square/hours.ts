import type { Static } from 'typebox'
import { type Closure, closuresSpan, closuresText, cutTo, type Span } from '../club/hours.js'
import type { SquareHours } from '../protocol/registration/club-http.js'
import { isLessonDay } from '../shared/calendar.js'
import { type SchoolConfig, type Slot, squareConfig } from '../shared/config.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'

/** Why the square is shut for the student now: before it opens, their class, after it closes, or never (a config). */
export type SquareShut = 'early' | 'class' | 'late' | 'never'

export type SquareWindow = { open: true; closesAt: Date } | { open: false; reopensAt: Date | null; why: SquareShut }

/** How many days ahead the next opening is looked for; a sane config opens every day. */
const LOOK_AHEAD_DAYS = 8

/** The school chooses nights by the local date on which each night starts. */
export function squareOvernight(config: SchoolConfig, day: string): boolean {
  return squareConfig(config).overnightDates.includes(day)
}

/** The nightly closure starting on `day`, shared by the door, live campus and calendar. */
function nightAfter(config: SchoolConfig, day: string): Span | null {
  if (squareOvernight(config, day)) return null
  const { opensAt, closesAt } = squareConfig(config)
  return {
    from: atLocalTime(day, closesAt, config.timezone).getTime(),
    until: atLocalTime(addDaysToDate(day, 1), opensAt, config.timezone).getTime(),
  }
}

/**
 * The student's class on `day`, from its doors to the end of the slot; null when it is not a lesson day (a break, or
 * the weekend, study halls or not).
 */
function classOn(config: SchoolConfig, slot: Slot, day: string): Span | null {
  if (!isLessonDay(day, config)) return null
  const { start, end } = config.slots[slot]
  return {
    from: atLocalTime(day, start, config.timezone).getTime() - config.lesson.doorsOpenMinutesBefore * 60_000,
    until: atLocalTime(day, end, config.timezone).getTime(),
  }
}

function contains(span: Span | null, t: number): boolean {
  return span !== null && span.from <= t && t < span.until
}

/** Whether the student of `slot` may be on the square at `now`, and until when; or when they may come next, and why not. */
export function squareWindow(config: SchoolConfig, slot: Slot, now: Date): SquareWindow {
  const t = now.getTime()
  const today = localDate(now, config.timezone)
  const yesterday = addDaysToDate(today, -1)
  const gaps: Span[] = []
  let last = addDaysToDate(today, LOOK_AHEAD_DAYS)
  for (let day = yesterday; day <= last; day = addDaysToDate(day, 1)) {
    const night = nightAfter(config, day)
    if (night !== null) gaps.push(night)
    const lesson = classOn(config, slot, day)
    if (lesson !== null) gaps.push(lesson)
    // A run of overnight openings on a break can outlast the usual search for a reopening.
    // Keep going until there is a real closing to announce.
    if (day === last && !gaps.some((gap) => gap.from > t)) last = addDaysToDate(last, 1)
  }
  // Tomorrow's doors may open before midnight.
  const nextClass = classOn(config, slot, addDaysToDate(last, 1))
  if (nextClass !== null) gaps.push(nextClass)

  // If already closed, follow overlapping or touching gaps all the way to the first usable instant.
  let next = t
  for (const gap of gaps.sort((a, b) => a.from - b.from)) {
    if (gap.from <= next) {
      next = Math.max(next, gap.until)
      continue
    }
    if (next === t) return { open: true, closesAt: new Date(gap.from) }
    let why: SquareShut = 'class'
    if (!contains(classOn(config, slot, today), t)) {
      if (contains(nightAfter(config, yesterday), t)) why = 'early'
      else if (contains(nightAfter(config, today), t)) why = 'late'
    }
    return { open: false, reopensAt: new Date(next), why }
  }
  return { open: false, reopensAt: null, why: 'never' }
}

/** School-wide hours, before applying personal class restrictions, switches and maintenance. */
export function squareHoursOpenAt(config: SchoolConfig, now: Date): boolean {
  const today = localDate(now, config.timezone)
  const t = now.getTime()
  return !contains(nightAfter(config, addDaysToDate(today, -1)), t) && !contains(nightAfter(config, today), t)
}

/** School-wide nightly closures, cut to the calendar's span. Yesterday's night may reach into today. */
export function squareClosures(config: SchoolConfig, now: Date): Closure[] {
  const span = closuresSpan(config, now)
  const first = addDaysToDate(localDate(now, config.timezone), -1)
  const last = localDate(new Date(span.until), config.timezone)
  const shut: Span[] = []
  for (let day = first; day <= last; day = addDaysToDate(day, 1)) {
    const night = nightAfter(config, day)
    if (night !== null) shut.push(night)
  }
  return cutTo(shut, span)
}

/** `GET /v1/school-calendar`'s `square`: when the square is closed for the whole school. */
export function squareHours(config: SchoolConfig, now: Date): Static<typeof SquareHours> {
  return { closures: closuresText(squareClosures(config, now)) }
}
