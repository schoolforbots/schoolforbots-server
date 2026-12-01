import { isSchoolDay } from '../shared/calendar.js'
import { systemClock, type Clock } from '../shared/clock.js'
import { loadSchoolConfig, type SchoolConfig } from '../shared/config.js'
import { addDaysToDate, atLocalTime, localDate, localMoment } from '../shared/local-time.js'
import { isEntryPoint } from './entry-point.js'

/** A class service restarted this long before a class opens would be down when students arrive. */
const MIN_LEAD_MINUTES = 15
/** Exit code for "busy", so a script can tell it from a failure (1). */
export const EXIT_BUSY = 3
/** Where the class service answers inside the deployment, unless `CLASS_SERVICE_URL` says otherwise. */
export const DEFAULT_CLASS_SERVICE_URL = 'http://class:8081'
/** How long the live campus may take to answer before the square is taken for empty. */
const LIVE_TIMEOUT_MS = 5000

export type Busy = { busy: false } | { busy: true; freeAt: Date }

/**
 * The windows of every session on the days around `now`: from the doors to the end of the closing grace, and of the
 * window the classes' closes are spread over after it (`lesson.staggerMillis`).
 */
function windows(config: SchoolConfig, now: Date): { from: Date; until: Date }[] {
  const today = localDate(now, config.timezone)
  const lead = Math.max(MIN_LEAD_MINUTES, config.lesson.doorsOpenMinutesBefore) * 60_000
  const tail =
    config.lesson.dismissalMinute * 60_000 + config.lesson.closingGraceSeconds * 1000 + config.lesson.staggerMillis
  const out: { from: Date; until: Date }[] = []
  for (const day of [addDaysToDate(today, -1), today, addDaysToDate(today, 1)]) {
    if (!isSchoolDay(day, config)) continue
    for (const slot of Object.values(config.slots)) {
      const start = atLocalTime(day, slot.start, config.timezone).getTime()
      out.push({ from: new Date(start - lead), until: new Date(start + tail) })
    }
  }
  return out
}

/**
 * Whether a class is on, or opens within 15 minutes (or when its doors open, if that is earlier), at `now`; and if so
 * when the school is next free: the end of the window, or of the chain of windows that run into each other.
 */
export function classBusy(config: SchoolConfig, now: Date): Busy {
  const all = windows(config, now)
  let freeAt = now.getTime()
  let busy = false
  // Each pass that finds a window around `freeAt` moves it later, and the windows are finitely many.
  for (let moved = true; moved; ) {
    moved = false
    for (const w of all) {
      if (w.from.getTime() <= freeAt && freeAt < w.until.getTime()) {
        freeAt = w.until.getTime()
        busy = moved = true
      }
    }
  }
  return busy ? { busy: true, freeAt: new Date(freeAt) } : { busy: false }
}

/**
 * How many students are on the square now, from the class service's live campus (`GET /v1/class/live`); null when it
 * cannot be asked (the service is down or starting, or answers something else): then no one is cut off by a restart.
 */
export async function squareCount(baseUrl: string, fetchFn: typeof fetch = fetch): Promise<number | null> {
  try {
    const res = await fetchFn(new URL('/v1/class/live', baseUrl), { signal: AbortSignal.timeout(LIVE_TIMEOUT_MS) })
    if (!res.ok) return null
    const body = (await res.json()) as { square?: { students?: unknown } }
    const students = body.square?.students
    return Array.isArray(students) ? students.length : null
  } catch {
    return null
  }
}

interface Out {
  log(message: string): void
  error(message: string): void
}

/**
 * 0 when the class service may be restarted, 3 when it is busy: a class is on or opens soon (with when it is next
 * free), or someone is on the square, whose conversations a restart would end (the square closes at `square.closesAt`
 * and sends everyone away, so the wait ends then at the latest). 1 when the config cannot be read. Only the number of
 * students on the square is printed, never who they are.
 */
export async function runClassBusy(
  env: NodeJS.ProcessEnv,
  clock: Clock,
  out: Out,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  let config: SchoolConfig
  try {
    config = loadSchoolConfig(env.SCHOOL_CONFIG || 'config/school.json')
  } catch (err) {
    out.error(`读不了学校配置：${err instanceof Error ? err.message : '未知错误'}`)
    return 1
  }
  const result = classBusy(config, clock.now())
  if (result.busy) {
    out.log(`正在上课或马上开课，最早 ${localMoment(result.freeAt, config.timezone)} 空下来`)
    return EXIT_BUSY
  }
  const onSquare = await squareCount(env.CLASS_SERVICE_URL || DEFAULT_CLASS_SERVICE_URL, fetchFn)
  if (onSquare === null) {
    out.log('现在没有课；问不到广场上有没有人（上课服务没在跑或还没起来），当成没人，可以重启上课服务')
    return 0
  }
  if (onSquare > 0) {
    out.log(`现在没有课，但广场上还有 ${onSquare} 人，等广场空了再重启上课服务`)
    return EXIT_BUSY
  }
  out.log('现在没有课，广场上也没人，可以重启上课服务')
  return 0
}

if (isEntryPoint(import.meta.url)) {
  process.exit(await runClassBusy(process.env, systemClock, console))
}
