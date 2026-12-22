import type { NextSchoolDayResult } from '../protocol/registration/http.js'
import type { Static } from 'typebox'
import { isSchoolDay, nextSchoolDay } from './calendar.js'
import { squareConfig, type SchoolConfig, type Slot } from './config.js'
import { addDaysToDate, atLocalTime, localDate, localTimeOfDay } from './local-time.js'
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

/** What the timetable says about `now`, for telling a visitor why the campus is busy or quiet. */
export function schoolMoment(config: SchoolConfig, now: Date) {
  const { club, calendar, timezone } = config
  const square = squareConfig(config)
  const today = localDate(now, timezone)
  const time = localTimeOfDay(now, timezone)
  const within = (from: string, until: string) => from <= time && time < until
  const inClass = isSchoolDay(today, config) && slotsOf(today, config)
    .some((s) => Date.parse(s.doorsOpenAt) <= now.getTime() && now.getTime() < Date.parse(s.endsAt))
  const beforeTerm = calendar?.openingDay !== undefined && today < calendar.openingDay
  // The same opening and closing time keep the clubs open all day.
  const clubsOpen = club.enabled && (club.openBeforeTerm || !beforeTerm) &&
    (club.opensAt === club.closesAt || within(club.opensAt, club.closesAt))
  const open = inClass || clubsOpen || (square.enabled && within(square.opensAt, square.closesAt))
  return {
    phase: within('06:00', '18:00') ? 'day' as const : 'night' as const,
    reason: open ? 'in_session' as const : isSchoolDay(today, config) ? 'after_hours' as const : 'no_school' as const,
    nextSchoolDay: comingSchoolDay(config, now),
  }
}
