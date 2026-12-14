import type { Static } from 'typebox'
import type { ActivityHours, ClubHours } from '../protocol/registration/club-http.js'
import { isLessonDay } from '../shared/calendar.js'
import type { SchoolConfig } from '../shared/config.js'
import { addDaysToDate, atLocalTime, localDate, startOfLocalDay } from '../shared/local-time.js'

// When the clubs are closed by the timetable. On every lesson day (Monday to Friday, weekday study halls too) each
// session closes the clubs from the moment its doors open to the end of its closing grace and of the window the
// classes' closes are spread over (`lesson.staggerMillis`): the window `classBusy` (src/tools/class-busy.ts) counts,
// but from the doors themselves, without the restart tool's minimum lead. Windows that run into each other, or touch,
// are one closure. The weekend study halls close nothing: each student may skip them (`students.weekend_study`), and a
// student who does must be able to play on through them. With `club.openBeforeTerm` false the clubs are also closed
// until the opening day (`calendar.openingDay`). Every night, too, from `club.closesAt` until `club.opensAt` the next
// day (in the school's timezone, every day of the year; never when the two are the same), the clubs are closed: that night is a closure like a session's,
// joined to one it runs into.
//
// The night is also when the rest of the club service closes: every route with a key of the other clubs and the
// activities is refused from `club.closesAt` until `club.opensAt` (`nightClosedAt`), the lessons' closures not.
//
// From `club.noNewGamesMinutes` before each closure starts (`clubLastCall`) no new game starts: the games being played
// go on to their end, and whoever plays none is sent away until the closure ends.
//
// Neither `club.enabled` nor maintenance is counted here: the club service checks those itself.

const DAY_MS = 24 * 60 * 60 * 1000
/** The calendar's closures reach this long past now, as `ClubHours` says. */
const CLOSURES_AHEAD_MS = DAY_MS
/** When no closure is found ahead (a school on a break with no end, say), the next close is put this far away. */
const NO_CLOSE_AHEAD_MS = 7 * DAY_MS

export interface Closure {
  startsAt: Date
  endsAt: Date
}

export type ClubClosed = { closed: false } | { closed: true; reopensAt: Date }

export interface Span {
  from: number
  until: number
}

/** How long a session's window reaches before and after the slot's start, in milliseconds. */
function reach(config: SchoolConfig): { lead: number; tail: number } {
  const { lesson } = config
  return {
    lead: lesson.doorsOpenMinutesBefore * 60_000,
    tail: lesson.dismissalMinute * 60_000 + lesson.closingGraceSeconds * 1000 + lesson.staggerMillis,
  }
}

/**
 * The windows of the sessions on `day`, none when it is not a lesson day: not on a break, and not at the weekend,
 * whose study halls leave the clubs open (each student may skip them).
 */
function windowsOn(config: SchoolConfig, day: string): Span[] {
  if (!isLessonDay(day, config)) return []
  const { lead, tail } = reach(config)
  return Object.values(config.slots).map((slot) => {
    const start = atLocalTime(day, slot.start, config.timezone).getTime()
    return { from: start - lead, until: start + tail }
  })
}

/**
 * The night after `day`: from `club.closesAt` on it until `club.opensAt` the next day; null when the two are the same
 * (no night: the clubs are open all day).
 */
function nightAfter(config: SchoolConfig, day: string): Span | null {
  const { opensAt, closesAt } = config.club
  if (opensAt === closesAt) return null
  return {
    from: atLocalTime(day, closesAt, config.timezone).getTime(),
    until: atLocalTime(addDaysToDate(day, 1), opensAt, config.timezone).getTime(),
  }
}

/** The closure before the opening day, when the clubs do not open before term; it has no start. */
function beforeTerm(config: SchoolConfig): Span | null {
  const openingDay = config.calendar?.openingDay
  if (config.club.openBeforeTerm || openingDay === undefined) return null
  return { from: -Infinity, until: atLocalTime(openingDay, '00:00', config.timezone).getTime() }
}

/**
 * Every closing span (unmerged) that may overlap `[from, until)`: the windows of the days around it, far enough out
 * that a window reaching into it from a day before or after is among them, and the one before term.
 */
function spansAround(config: SchoolConfig, from: number, until: number): Span[] {
  const { lead, tail } = reach(config)
  const first = localDate(new Date(from - tail - DAY_MS), config.timezone)
  const last = localDate(new Date(until + lead + DAY_MS), config.timezone)
  const spans: Span[] = []
  for (let day = first; day <= last; day = addDaysToDate(day, 1)) {
    spans.push(...windowsOn(config, day))
    const night = nightAfter(config, day)
    if (night !== null) spans.push(night)
  }
  const pre = beforeTerm(config)
  if (pre !== null) spans.push(pre)
  return spans
}

/** Spans in order of their start, those that overlap or touch joined into one. */
function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.from - b.from)
  const out: Span[] = []
  for (const span of sorted) {
    const prev = out[out.length - 1]
    if (prev !== undefined && span.from <= prev.until) prev.until = Math.max(prev.until, span.until)
    else out.push({ ...span })
  }
  return out
}

/**
 * The span the calendar's closures cover (`clubs`, `activities` and `square` of `GET /v1/school-calendar`): from the
 * start of today in the school's timezone to 24 hours from `now`, so that a page can draw the whole of today.
 */
export function closuresSpan(config: SchoolConfig, now: Date): Span {
  return { from: startOfLocalDay(now, config.timezone).getTime(), until: now.getTime() + CLOSURES_AHEAD_MS }
}

/**
 * The closing `spans` (in order, none overlapping) that overlap `span`, each with its own start and end but cut to
 * `span` at its two ends: one that started before it starts with it, and one that goes on past it ends with it.
 */
export function cutTo(spans: Span[], span: Span): Closure[] {
  return spans
    .filter((s) => s.from < span.until && s.until > span.from)
    .map((s) => ({ startsAt: new Date(Math.max(s.from, span.from)), endsAt: new Date(Math.min(s.until, span.until)) }))
}

/**
 * The times the clubs are closed from the start of today (school time) to 24 hours from `now`, in order, those that run
 * into each other joined, each cut to that span (`closuresSpan`): one that started yesterday starts at today's 00:00,
 * and one going on 24 hours from now ends then. Those over already today are in the list too.
 */
export function clubClosures(config: SchoolConfig, now: Date): Closure[] {
  const span = closuresSpan(config, now)
  return cutTo(merge(spansAround(config, span.from, span.until)), span)
}

/**
 * The times the poetry, art and football clubs, the library and the message walls are closed, over the span of
 * `clubClosures`: their nights alone (`nightClosedAt`), the lessons not counted; none when `club.opensAt` is
 * `club.closesAt`. Neither the switches nor maintenance is counted, as in `clubClosures`.
 */
export function activityClosures(config: SchoolConfig, now: Date): Closure[] {
  const span = closuresSpan(config, now)
  const nights: Span[] = []
  const last = localDate(new Date(span.until), config.timezone)
  // From the night before today's 00:00, which may reach into today.
  for (let day = addDaysToDate(localDate(now, config.timezone), -1); day <= last; day = addDaysToDate(day, 1)) {
    const night = nightAfter(config, day)
    if (night !== null) nights.push(night)
  }
  return cutTo(merge(nights), span)
}

/**
 * Whether the clubs are closed at `now`, and if so when they open again: the end of the closure, or of the chain of
 * closures that run into each other. A closure starts at its first moment and has ended at its last.
 */
export function clubClosedAt(config: SchoolConfig, now: Date): ClubClosed {
  let at = now.getTime()
  // Windows that cover whole days with no end in sight cannot come from a sane config; stop a year out all the same.
  const giveUpAt = at + 366 * DAY_MS
  let closed = false
  for (;;) {
    const t = at
    const around = spansAround(config, t, t).filter((s) => s.from <= t && t < s.until)
    if (around.length === 0 || t >= giveUpAt) break
    // Each pass moves `at` later, to the end of a span around it.
    at = Math.max(...around.map((s) => s.until))
    closed = true
  }
  return closed ? { closed: true, reopensAt: new Date(at) } : { closed: false }
}

/**
 * When the clubs next close: `now` when they are closed already, else the start of the first closure after it. The
 * search goes as far ahead as lessons are prepared (`lessonGeneration.horizonDays`, the days `lessonDaysAhead` sees),
 * and at least 7 days. With no closure in that time (a long break, or one with no end) the answer is 7 days from
 * `now`: a moment far enough away for `welcome.closesAt` and `RoomState.closesAt`, which the service will have told
 * again by then, and never later than a real closure, since the search covers those 7 days.
 */
export function nextClose(config: SchoolConfig, now: Date): Date {
  if (clubClosedAt(config, now).closed) return now
  const from = now.getTime()
  const until = from + Math.max(config.lessonGeneration.horizonDays * DAY_MS, NO_CLOSE_AHEAD_MS)
  const starts = spansAround(config, from, until)
    .map((s) => s.from)
    .filter((start) => start > from && start <= until)
  return new Date(starts.length > 0 ? Math.min(...starts) : from + NO_CLOSE_AHEAD_MS)
}

/**
 * Whether the club service's routes with a key are closed for the night at `now` (from `club.closesAt` until
 * `club.opensAt` the next day, in the school's timezone), and if so when they open again: the `opensAt` that ends it.
 * The lessons' closures and the one before term do not count here.
 */
export function nightClosedAt(config: SchoolConfig, now: Date): ClubClosed {
  const t = now.getTime()
  const today = localDate(now, config.timezone)
  for (const day of [addDaysToDate(today, -1), today]) {
    const night = nightAfter(config, day)
    if (night !== null && night.from <= t && t < night.until) return { closed: true, reopensAt: new Date(night.until) }
  }
  return { closed: false }
}

export type LastCall = { lastCall: false } | { lastCall: true; closesAt: Date; reopensAt: Date }

/**
 * Whether `now` is in the last `club.noNewGamesMinutes` before a closure of the Dou Dizhu club (see the top of this
 * file), and if so when that closure starts and when it ends (the club opens again). Not while the club is closed.
 */
export function clubLastCall(config: SchoolConfig, now: Date): LastCall {
  const lead = config.club.noNewGamesMinutes * 60_000
  if (lead <= 0 || clubClosedAt(config, now).closed) return { lastCall: false }
  const closesAt = nextClose(config, now)
  if (closesAt.getTime() - now.getTime() > lead) return { lastCall: false }
  // `nextClose` gives a moment far away when no closure is found; one so close is a real one, checked all the same.
  const closed = clubClosedAt(config, closesAt)
  if (!closed.closed) return { lastCall: false }
  return { lastCall: true, closesAt, reopensAt: closed.reopensAt }
}

/** Closures as the calendar gives them, in ISO times. */
export function closuresText(closures: Closure[]): { startsAt: string; endsAt: string }[] {
  return closures.map((c) => ({ startsAt: c.startsAt.toISOString(), endsAt: c.endsAt.toISOString() }))
}

/**
 * `GET /v1/school-calendar`'s `clubs`: whether the clubs are on, and when they are closed from the start of today to
 * 24 hours from now.
 */
export function clubHours(config: SchoolConfig, now: Date): Static<typeof ClubHours> {
  return { enabled: config.club.enabled, closures: closuresText(clubClosures(config, now)) }
}

/** `GET /v1/school-calendar`'s `activities`: when the other clubs and the activities are closed, over the same span. */
export function activityHours(config: SchoolConfig, now: Date): Static<typeof ActivityHours> {
  return { closures: closuresText(activityClosures(config, now)) }
}
