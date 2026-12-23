import { mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Clock } from '../../src/shared/clock.js'

/** The school's time zone, eight hours ahead all year. */
const OFFSET = '+08:00'
const OFFSET_MS = 8 * 60 * 60 * 1000

/** A moment as the school's own day and time, `2026-12-23 09:00:00`. */
export const schoolText = (at: Date) => new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ')

/** The moment of a school time, with or without seconds, or null when it is none. */
export function parseSchoolText(text: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/.exec(text)
  if (m === null) return null
  const whole = `${m[1]} ${m[2]}${m[3] ?? ':00'}`
  const at = new Date(`${whole.replace(' ', 'T')}${OFFSET}`)
  // A day or a time there is none of (30 February, 24:10) comes out as another one.
  return Number.isNaN(at.getTime()) || schoolText(at) !== whole ? null : at
}

/** How a clock runs: from `at` on, where it was when this computer's clock said `since`, or, without one, still. */
export interface Course {
  at: number
  since: number | null
}

export interface MovableClock extends Clock {
  readonly frozen: boolean
  readonly course: Course
  take(course: Course): void
  /** How far ahead of this computer's clock it runs, in milliseconds; null while frozen. */
  aheadMs(): number | null
}

const aheadMs = ({ at, since }: Course) => (since === null ? null : at - since)

export function movableClock(start: Date): MovableClock {
  let course: Course = { at: start.getTime(), since: Date.now() }
  return {
    now: () => new Date(course.since === null ? course.at : course.at + Date.now() - course.since),
    get frozen() {
      return course.since === null
    },
    get course() {
      return course
    },
    take(next) {
      course = next
    },
    aheadMs: () => aheadMs(course),
  }
}

/** The file of the time cannot be written: the message says why, and what became of what was asked. */
export class TimeFileError extends Error {}

/** What Windows answers when a file somebody has open is to be replaced. */
const BUSY = ['EPERM', 'EACCES', 'EBUSY']
/** Whoever reads the file has it open for a moment only. */
const PATIENCE_MS = 3000

/**
 * The file `faketime` in `dir`, which libfaketime reads (`FAKETIME_TIMESTAMP_FILE`): how many seconds the clock is
 * ahead of the real one, or, while it is frozen, the time it stands still at. Containers mount the folder, not the
 * file: it is replaced whole at every change, so nobody reads half of it.
 *
 * `write` asks for the course anew each time it tries, and returns the one that is in the file. When it gives up, the
 * file is as it was. `remove` takes away what was written here, and nothing somebody else wrote.
 */
export function timeFile(dir: string) {
  const file = join(dir, 'faketime')
  const next = `${file}.next`
  let written = false
  mkdirSync(dir, { recursive: true })
  return {
    async write(course: () => Course): Promise<Course> {
      for (const end = Date.now() + PATIENCE_MS; ; await wait(20)) {
        const to = course()
        const ahead = aheadMs(to)
        try {
          writeFileSync(next, `${ahead === null ? schoolText(new Date(to.at)) : `${ahead < 0 ? '-' : '+'}${(Math.abs(ahead) / 1000).toFixed(3)}`}\n`)
          renameSync(next, file)
          written = true
          return to
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? ''
          if (BUSY.includes(code) && Date.now() < end) continue
          rmSync(next, { force: true })
          throw new TimeFileError(`时间文件写不进去（${code}）`, { cause: err })
        }
      }
    },
    remove() {
      if (written) rmSync(file, { force: true })
      try {
        rmdirSync(dir)
      } catch {
        // Somebody else keeps something there.
      }
    },
  }
}
