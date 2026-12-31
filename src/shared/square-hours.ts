import { type SchoolConfig, squareConfig } from './config.js'
import { addDaysToDate, atLocalTime, localDate } from './local-time.js'

/** The school chooses nights by the local date on which each night starts. */
export function squareOvernight(config: SchoolConfig, day: string): boolean {
  return squareConfig(config).overnightDates.includes(day)
}

/** The nightly closure starting on `day`, shared by the door, live campus, calendar and observer. */
export function squareNightAfter(config: SchoolConfig, day: string) {
  if (squareOvernight(config, day)) return null
  const { opensAt, closesAt } = squareConfig(config)
  return {
    from: atLocalTime(day, closesAt, config.timezone).getTime(),
    until: atLocalTime(addDaysToDate(day, 1), opensAt, config.timezone).getTime(),
  }
}

/** School-wide hours, before applying personal class restrictions, switches and maintenance. */
export function squareHoursOpenAt(config: SchoolConfig, now: Date): boolean {
  const today = localDate(now, config.timezone)
  const yesterday = squareNightAfter(config, addDaysToDate(today, -1))
  const tonight = squareNightAfter(config, today)
  const t = now.getTime()
  return (yesterday === null || t >= yesterday.until) && (tonight === null || t < tonight.from)
}
