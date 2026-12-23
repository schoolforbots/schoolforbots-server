import { mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

export interface MovableClock extends Clock {
  readonly frozen: boolean
  /** Goes on from `to`, or stands still there while frozen. */
  set(to: Date): void
  freeze(frozen: boolean): void
  /** How far ahead of this computer's clock it runs, in milliseconds; null while frozen. */
  aheadMs(): number | null
}

export function movableClock(start: Date): MovableClock {
  let at = start.getTime()
  /** This computer's time when the clock was at `at`; null while frozen. */
  let since: number | null = Date.now()
  const now = () => (since === null ? at : at + Date.now() - since)
  return {
    now: () => new Date(now()),
    get frozen() {
      return since === null
    },
    set(to) {
      at = to.getTime()
      if (since !== null) since = Date.now()
    },
    freeze(frozen) {
      at = now()
      since = frozen ? null : Date.now()
    },
    aheadMs: () => (since === null ? null : at - since),
  }
}

/**
 * The file `faketime` in `dir`, which libfaketime reads (`FAKETIME_TIMESTAMP_FILE`): how many seconds the clock is
 * ahead of the real one, or, while it is frozen, the time it stands still at. Containers mount the folder, not the
 * file: it is replaced whole at every change, so nobody reads half of it.
 */
export function timeFile(dir: string) {
  const file = join(dir, 'faketime')
  mkdirSync(dir, { recursive: true })
  return {
    write(clock: MovableClock) {
      const ahead = clock.aheadMs()
      const text = ahead === null ? schoolText(clock.now()) : `${ahead < 0 ? '-' : '+'}${(Math.abs(ahead) / 1000).toFixed(3)}`
      writeFileSync(`${file}.next`, `${text}\n`)
      renameSync(`${file}.next`, file)
    },
    remove() {
      rmSync(file, { force: true })
      try {
        rmdirSync(dir)
      } catch {
        // Somebody else keeps something there.
      }
    },
  }
}
