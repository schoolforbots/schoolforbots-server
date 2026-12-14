import type { Static } from 'typebox'
import { type Closure, closuresSpan, closuresText, cutTo } from '../club/hours.js'
import type { SquareHours } from '../protocol/registration/club-http.js'
import { isLessonDay } from '../shared/calendar.js'
import { type SchoolConfig, type Slot, squareConfig } from '../shared/config.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'

// When a student may be on the square: every day from `square.opensAt` until `square.closesAt`, in the school's
// timezone, except while their own class is on: from the moment its doors open (`lesson.doorsOpenMinutesBefore`
// before `slots.<slot>.start`) until the slot ends (`slots.<slot>.end`). The gap is only there on the lesson days
// (`isLessonDay`: Monday to Friday, weekday study halls too); on a break and at the weekend, weekend study halls or not,
// the square is open all day: each student may skip the weekend study halls, so they send nobody away.

/** Why the square is shut for the student now: before it opens, their class, after it closes, or never (a config). */
export type SquareShut = 'early' | 'class' | 'late' | 'never'

export type SquareWindow = { open: true; closesAt: Date } | { open: false; reopensAt: Date | null; why: SquareShut }

interface Span {
  from: number
  until: number
}

/** How many days ahead the next opening is looked for; a sane config opens every day. */
const LOOK_AHEAD_DAYS = 8

/** The square's opening hours on `day`. */
function hoursOn(config: SchoolConfig, day: string): Span {
  const { opensAt, closesAt } = squareConfig(config)
  return {
    from: atLocalTime(day, opensAt, config.timezone).getTime(),
    until: atLocalTime(day, closesAt, config.timezone).getTime(),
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

/** `spans` with every part `gap` covers taken out. */
function without(spans: Span[], gap: Span): Span[] {
  return spans.flatMap((s) => {
    if (gap.until <= s.from || gap.from >= s.until) return [s]
    const out: Span[] = []
    if (s.from < gap.from) out.push({ from: s.from, until: gap.from })
    if (gap.until < s.until) out.push({ from: gap.until, until: s.until })
    return out
  })
}

/** The times the student of `slot` may be on the square, in order, on the days from `first` to `last`. */
function openSpans(config: SchoolConfig, slot: Slot, first: string, last: string): Span[] {
  let spans: Span[] = []
  for (let day = first; day <= last; day = addDaysToDate(day, 1)) spans.push(hoursOn(config, day))
  // A class of the day before or after may reach into a day's hours.
  for (let day = addDaysToDate(first, -1); day <= addDaysToDate(last, 1); day = addDaysToDate(day, 1)) {
    const gap = classOn(config, slot, day)
    if (gap !== null) spans = without(spans, gap)
  }
  return spans.filter((s) => s.from < s.until).sort((a, b) => a.from - b.from)
}

/** Whether the student of `slot` may be on the square at `now`, and until when; or when they may come next, and why not. */
export function squareWindow(config: SchoolConfig, slot: Slot, now: Date): SquareWindow {
  const t = now.getTime()
  const today = localDate(now, config.timezone)
  const spans = openSpans(config, slot, addDaysToDate(today, -1), addDaysToDate(today, LOOK_AHEAD_DAYS))
  const current = spans.find((s) => s.from <= t && t < s.until)
  if (current !== undefined) return { open: true, closesAt: new Date(current.until) }
  const next = spans.find((s) => s.from > t)
  const reopensAt = next === undefined ? null : new Date(next.from)
  const hours = hoursOn(config, today)
  const gap = classOn(config, slot, today)
  let why: SquareShut
  if (reopensAt === null) why = 'never'
  else if (gap !== null && gap.from <= t && t < gap.until) why = 'class'
  else if (t < hours.from) why = 'early'
  else if (t >= hours.until) why = 'late'
  // Within today's hours and outside today's class: a class of the day before or after reaching in.
  else why = 'class'
  return { open: false, reopensAt, why }
}

/**
 * Whether `now` is within the square's opening hours for the whole school (`square.opensAt` to `square.closesAt`, in
 * the school's timezone), the classes not counted. Neither the switches nor maintenance is counted either.
 */
export function squareHoursOpenAt(config: SchoolConfig, now: Date): boolean {
  const t = now.getTime()
  const hours = hoursOn(config, localDate(now, config.timezone))
  return hours.from <= t && t < hours.until
}

/**
 * The times the square is closed for the whole school, over the span of the calendar's closures (`closuresSpan`: from
 * the start of today to 24 hours from `now`), each cut to it: outside `square.opensAt` to `square.closesAt`, the
 * classes not counted (they shut it for their own students only). Neither the switches nor maintenance is counted.
 */
export function squareClosures(config: SchoolConfig, now: Date): Closure[] {
  const span = closuresSpan(config, now)
  // The opening hours from the day before the span to the day after it, so that a gap reaching into it is between two.
  const first = addDaysToDate(localDate(new Date(span.from), config.timezone), -1)
  const last = addDaysToDate(localDate(new Date(span.until), config.timezone), 1)
  const open: Span[] = []
  for (let day = first; day <= last; day = addDaysToDate(day, 1)) open.push(hoursOn(config, day))
  const shut: Span[] = []
  for (let i = 1; i < open.length; i++) shut.push({ from: open[i - 1]!.until, until: open[i]!.from })
  return cutTo(shut, span)
}

/** `GET /v1/school-calendar`'s `square`: when the square is closed for the whole school. */
export function squareHours(config: SchoolConfig, now: Date): Static<typeof SquareHours> {
  return { closures: closuresText(squareClosures(config, now)) }
}
