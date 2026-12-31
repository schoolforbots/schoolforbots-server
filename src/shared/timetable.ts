import type { NextSchoolDayResult } from '../protocol/registration/http.js'
import type { Static } from 'typebox'
import { isSchoolDay, nextSchoolDay } from './calendar.js'
import { squareConfig, type SchoolConfig, type Slot } from './config.js'
import { addDaysToDate, atLocalTime, localDate, localTimeOfDay } from './local-time.js'
import { squareHoursOpenAt, squareOvernight } from './square-hours.js'
import { lessonSteps, type StepName } from './timeline.js'

// The timetable of a day, from the config and the clock alone: neither the switches nor maintenance is counted.

export const SLOTS: readonly Slot[] = ['morning', 'afternoon', 'evening']
export type DaySlots = NonNullable<Static<typeof NextSchoolDayResult>['day']>['slots']

/** The three slots of `date`, morning, afternoon, evening: when each starts, is dismissed and opens its doors. */
export function slotsOf(date: string, config: SchoolConfig): DaySlots {
  return SLOTS.map((slot) => {
    const startsAt = atLocalTime(date, config.slots[slot].start, config.timezone)
    const { doorsAt, endsAt } = timesOf(startsAt, config)
    return { slot, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), doorsOpenAt: doorsAt.toISOString() }
  })
}

/**
 * When a session starting at `startsAt` opens its doors, is dismissed and closes, as the class service times it. These
 * do not depend on the kind of session.
 */
export function timesOf(startsAt: Date, config: SchoolConfig): { doorsAt: Date; endsAt: Date; closeAt: Date } {
  const steps = lessonSteps(startsAt, 'lesson', config.lesson, 1, config.teacherAi.answerLeadSeconds)
  const atOf = (name: StepName): Date => {
    const found = steps.find((s) => s.step === name)
    if (found === undefined) throw new Error(`The timeline has no ${name} step`)
    return found.at
  }
  return { doorsAt: atOf('doors'), endsAt: atOf('dismissal'), closeAt: atOf('close') }
}

/**
 * Today while it is a school day and its last slot has not been dismissed, or else the next school day. Null when the
 * school is on a break with no reopening day yet.
 */
export function comingSchoolDay(config: SchoolConfig, now: Date): string | null {
  const today = localDate(now, config.timezone)
  const date = nextSchoolDay(today, config)
  if (date !== today) return date
  const dismissed = slotsOf(today, config).every((s) => Date.parse(s.endsAt) <= now.getTime())
  return dismissed ? nextSchoolDay(addDaysToDate(today, 1), config) : date
}

const DAY = { from: '06:00', until: '18:00' }

/** Whether the clubs open on `date` at all. */
function clubsOpenOn(date: string, { club, calendar }: SchoolConfig): boolean {
  return club.enabled && (club.openBeforeTerm || calendar?.openingDay === undefined || date >= calendar.openingDay)
}

/** What the timetable says about `now`, for telling a visitor why the campus is busy or quiet. */
export function schoolMoment(config: SchoolConfig, now: Date) {
  const { club, timezone } = config
  const square = squareConfig(config)
  const today = localDate(now, timezone)
  const time = localTimeOfDay(now, timezone)
  const within = (from: string, until: string) => from <= time && time < until
  const inClass = isSchoolDay(today, config) && slotsOf(today, config)
    .some((s) => Date.parse(s.doorsOpenAt) <= now.getTime() && now.getTime() < Date.parse(s.endsAt))
  // The same opening and closing time keep the clubs open all day.
  const clubsOpen = clubsOpenOn(today, config) && (club.opensAt === club.closesAt || within(club.opensAt, club.closesAt))
  const open = inClass || clubsOpen || (square.enabled && squareHoursOpenAt(config, now))
  return {
    phase: within(DAY.from, DAY.until) ? 'day' as const : 'night' as const,
    reason: open ? 'in_session' as const : isSchoolDay(today, config) ? 'after_hours' as const : 'no_school' as const,
    nextSchoolDay: comingSchoolDay(config, now),
  }
}

/**
 * The first moment after `now` at which the timetable changes: a slot of a school day opens its doors, starts or is
 * dismissed, the clubs or the square open or close for the day, the day or the night begins, or the date changes.
 * Until then `schoolMoment` says the same. The clubs' closing for a lesson and opening after it are not counted.
 */
export function nextTimetableChange(config: SchoolConfig, now: Date): number {
  const { club, timezone } = config
  const square = squareConfig(config)
  const today = localDate(now, timezone)
  const times = [DAY.from, DAY.until]
  if (clubsOpenOn(today, config) && club.opensAt !== club.closesAt) times.push(club.opensAt, club.closesAt)
  if (square.enabled) {
    if (!squareOvernight(config, addDaysToDate(today, -1))) times.push(square.opensAt)
    if (!squareOvernight(config, today)) times.push(square.closesAt)
  }
  const slots = isSchoolDay(today, config) ? slotsOf(today, config) : []
  return Math.min(...[
    atLocalTime(addDaysToDate(today, 1), '00:00', timezone).getTime(),
    ...times.map((time) => atLocalTime(today, time, timezone).getTime()),
    ...slots.flatMap((s) => [s.doorsOpenAt, s.startsAt, s.endsAt].map(Date.parse)),
  ].filter((at) => at > now.getTime()))
}
