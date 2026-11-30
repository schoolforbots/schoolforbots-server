import { type SchoolConfig, type Slot, squareConfig } from '../shared/config.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'

// When a student may be on the square: every day from the end of their own slot (`slots.<slot>.end`) until the square
// closes (`square.closesAt`), in the school's timezone. The timetable's days off are not looked at: a student whose
// slot has no lesson today may still come after the time it would have ended.

export type SquareWindow = { open: true; closesAt: Date } | { open: false; reopensAt: Date | null }

/** Whether the student of `slot` may be on the square at `now`, and until when; or when they may come next. */
export function squareWindow(config: SchoolConfig, slot: Slot, now: Date): SquareWindow {
  const tz = config.timezone
  const { closesAt } = squareConfig(config)
  const from = config.slots[slot].end
  // A config whose square closes before the slot ends never lets that slot in.
  if (closesAt <= from) return { open: false, reopensAt: null }
  const today = localDate(now, tz)
  const opens = atLocalTime(today, from, tz)
  const closes = atLocalTime(today, closesAt, tz)
  if (now < opens) return { open: false, reopensAt: opens }
  if (now >= closes) return { open: false, reopensAt: atLocalTime(addDaysToDate(today, 1), from, tz) }
  return { open: true, closesAt: closes }
}
