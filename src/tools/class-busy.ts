import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { isSchoolDay } from '../shared/calendar.js'
import { systemClock, type Clock } from '../shared/clock.js'
import { loadSchoolConfig, type SchoolConfig } from '../shared/config.js'
import { SquareCount } from '../shared/live-positions.js'
import { addDaysToDate, atLocalTime, localDate, localMoment } from '../shared/local-time.js'
import { isEntryPoint } from './entry-point.js'

/** A class service restarted this long before a class opens would be down when students arrive. */
const MIN_LEAD_MINUTES = 15
/** Exit code for "busy", so a script can tell it from a failure (1). */
export const EXIT_BUSY = 3
/** Where the club service answers inside the deployment, unless `CLUB_SERVICE_URL` says otherwise. */
export const DEFAULT_CLUB_SERVICE_URL = 'http://club:8082'
/** A failed or timed out request must stop the deployment. */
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

const ClubLiveCount = Type.Object({
  generatedAt: Type.String({ format: 'date-time' }),
  square: Type.Object({ students: Type.Array(Type.Unknown()) }),
})

/** Select the contract before fetching. Never retry a failed internal counter against the public list. */
async function squareCount(probe: string, env: NodeJS.ProcessEnv, clock: Clock, fetchFn: typeof fetch): Promise<number | null> {
  const init: RequestInit = { signal: AbortSignal.timeout(LIVE_TIMEOUT_MS), redirect: 'error', cache: 'no-store' }
  try {
    if (probe === 'club-live-v1') {
      const url = new URL('/v1/club/live', env.CLUB_SERVICE_URL || DEFAULT_CLUB_SERVICE_URL)
      const res = await fetchFn(url, init)
      if (!res.ok) return null
      const body: unknown = await res.json()
      if (!Value.Check(ClubLiveCount, body) || !fresh(body.generatedAt, clock)) return null
      return body.square.students.length
    }
    if (probe !== 'count-v1' || !env.SQUARE_COUNT_URL || !env.SQUARE_COUNT_TOKEN) return null
    const url = new URL('/internal/v1/square-count', env.SQUARE_COUNT_URL)
    const headers = { authorization: `Bearer ${env.SQUARE_COUNT_TOKEN}` }
    const res = await fetchFn(url, { ...init, headers })
    if (!res.ok) return null
    const body: unknown = await res.json()
    return Value.Check(SquareCount, body) && fresh(body.sampledAt, clock) ? body.count : null
  } catch {
    return null
  }
}

function fresh(sampledAt: string, clock: Clock) {
  const age = clock.now().getTime() - Date.parse(sampledAt)
  return age >= -1000 && age <= LIVE_TIMEOUT_MS
}

interface Out {
  log(message: string): void
  error(message: string): void
}

/**
 * 0 when the class service may be restarted, 3 when it is busy: a class is on or opens soon (with when it is next
 * free), or someone is on the square, whose conversations a restart would end (the square closes at `square.closesAt`
 * and sends everyone away, so the wait ends then at the latest). With `mode` `square`, for a restart of the club
 * service alone, only the square counts. 1 on a configuration or probe failure. Only the number of students on the square
 * is printed, never who they are.
 */
export async function runClassBusy(
  env: NodeJS.ProcessEnv,
  clock: Clock,
  out: Out,
  fetchFn: typeof fetch = fetch,
  mode: 'class' | 'square' = 'class',
  probe = 'club-live-v1',
): Promise<number> {
  let config: SchoolConfig
  try {
    config = loadSchoolConfig(env.SCHOOL_CONFIG || 'config/school.json')
  } catch (err) {
    out.error(`读不了学校配置：${err instanceof Error ? err.message : '未知错误'}`)
    return 1
  }
  const result = mode === 'square' ? ({ busy: false } as Busy) : classBusy(config, clock.now())
  if (result.busy) {
    out.log(`正在上课或马上开课，最早 ${localMoment(result.freeAt, config.timezone)} 空下来`)
    return EXIT_BUSY
  }
  const what = mode === 'square' ? '课外服务' : '上课服务'
  const noClass = mode === 'square' ? '' : '现在没有课，'
  // deploy.sh verifies both the empty database and the absence of the two service containers.
  if (probe === 'fresh' && mode === 'class') {
    out.log('首次安装，未发现既有上课或课外服务')
    return 0
  }
  const onSquare = await squareCount(probe, env, clock, fetchFn)
  if (onSquare === null) {
    out.error(`无法确认广场人数，停止重启${what}`)
    return 1
  }
  if (onSquare > 0) {
    out.log(`${mode === 'square' ? '' : '现在没有课，但'}广场上还有 ${onSquare} 人，等广场空了再重启${what}`)
    return EXIT_BUSY
  }
  out.log(`${noClass}广场上${mode === 'square' ? '' : '也'}没人，可以重启${what}`)
  return 0
}

if (isEntryPoint(import.meta.url)) {
  process.exit(await runClassBusy(process.env, systemClock, console, fetch, process.argv[2] === 'square' ? 'square' : 'class', process.argv[3] ?? 'count-v1'))
}
