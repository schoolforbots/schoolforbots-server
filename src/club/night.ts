import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, localDate, localMoment } from '../shared/local-time.js'
import { squareOvernight } from '../square/hours.js'
import { nightClosedAt } from './hours.js'

// The club service's routes with a key at night: from `club.closesAt` until `club.opensAt` the next day (see
// `nightClosedAt`), every one of them, reading ones too, is refused with the closing of its club or activity, which
// says, in `reopensAt` and in its text, when it opens again. The public routes (no key, under `/v1/clubs` and
// `/v1/activities`) stay open, and so does the list of the activities (`GET /v1/me/activities`), which says each is
// closed instead.

/** The routes with a key: those under `/v1/me/`. */
const WITH_KEY = '/v1/me/'

/** What a student is told at night: when the activities close every day, and when they open again. */
export function nightMessage(config: SchoolConfig, reopensAt: Date): string {
  const night = addDaysToDate(localDate(reopensAt, config.timezone), -1)
  const scope = squareOvernight(config, night) ? '社团和课外活动（不含广场）' : '社团和课外活动'
  return `现在是晚上休息时间：${scope}每天 ${config.club.closesAt} 关门，${localMoment(reopensAt, config.timezone)} 再开，到时候再来吧。`
}

/** The answer to a route with a key at night, or null when it is not night. */
export function nightClosing(
  deps: { config: SchoolConfig; clock: Clock },
  code: 'club_closed' | 'activity_closed',
  now: Date = deps.clock.now(),
): ApiError | null {
  const night = nightClosedAt(deps.config, now)
  if (!night.closed) return null
  return new ApiError(503, code, { reopensAt: night.reopensAt.toISOString() }, nightMessage(deps.config, night.reopensAt))
}

/**
 * Refuses the scope's routes with a key at night with `503 <code>`. Added after the scope's own switch, so a club or
 * activity the school has switched off says so instead (with no `reopensAt`: the night ending does not open it).
 * `arrivedAt` is when a request came, for a scope that goes by one moment all through it; unset, now.
 */
export function closeAtNight(
  app: FastifyInstance,
  deps: { config: SchoolConfig; clock: Clock },
  code: 'club_closed' | 'activity_closed',
  arrivedAt: (request: FastifyRequest) => Date = () => deps.clock.now(),
): void {
  app.addHook('onRequest', async (request) => {
    // `routeOptions.url` is the route's own path; a path that is no route has none and is answered `404` as before.
    if (!(request.routeOptions.url ?? '').startsWith(WITH_KEY)) return
    const closing = nightClosing(deps, code, arrivedAt(request))
    if (closing !== null) throw closing
  })
}
