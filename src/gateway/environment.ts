import rateLimit from '@fastify/rate-limit'
import type { FastifyPluginAsync } from 'fastify'
import type { Static } from 'typebox'
import { ObserverEnvironment, ObserverError } from '../protocol/observer.js'
import type { SchoolConfig } from '../shared/config.js'
import { ApiError } from '../shared/errors.js'
import { LIVE_SNAPSHOT_MS } from '../shared/live.js'
import { siteOriginsOf } from '../shared/parent-site.js'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { nextTimetableChange, schoolMoment } from '../shared/timetable.js'
import { inspectPositions } from './positions.js'
import { dataDeadline, type GatewayDeps, PARTIAL_MS, read, ROUND_MS, SOURCE_MS } from './snapshot.js'

export interface EnvironmentDeps extends GatewayDeps {
  config: SchoolConfig
}

type Environment = Static<typeof ObserverEnvironment>
type Sample = ReturnType<typeof inspectPositions>

function occupancy({ classrooms, club }: Sample) {
  const places: Environment['places'] = []
  function add(place: Environment['places'][number]['place'], count: number) {
    if (count) places.push({ place, count })
  }
  add('classroom', classrooms?.reduce((sum, r) => sum + r.students.length, 0) ?? 0)
  if (club) {
    const tables = club.tables.reduce((sum, t) => sum + t.spectators.length + t.waiting.length +
      t.seats.filter(s => s.player && !s.player.bot).length, 0)
    add('doudizhu', tables + club.lobby.length)
    add('square', club.square.students.length)
    add('poetry', club.poetry.jielong.length + club.poetry.poemle.length)
    add('library', club.library.reading.length + club.library.wall.length)
    add('playground', club.playground.students.length)
    add('art', club.art.students.length)
  }
  return places
}

const DIVISIONS = ['primary', 'junior', 'senior'] as const

// Only students proven to take part, as totals: not one waiting at the doors, leaving at the end, or merely on the
// square. Lessons come first, then conversations, then study halls, and the page shows them in this order.
function activitiesOf({ classrooms, club }: Sample, now: number): Environment['activities'] {
  const inClass = (kind: 'lesson' | 'study') => DIVISIONS.flatMap((division): Environment['activities'] => {
    const count = (classrooms ?? [])
      .filter((r) => r.division === division && r.kind === kind && r.step.name !== 'doors' && r.step.name !== 'dismissal' &&
        Date.parse(r.startsAt) <= now && now < Date.parse(r.endsAt))
      .reduce((sum, r) => sum + r.students.length, 0)
    return count ? [{ place: 'classroom', division, kind, count }] : []
  })
  const talking = club?.square.open ? club.square.conversations.map((c) => c.members.length).filter((n) => n >= 2) : []
  const count = talking.reduce((sum, n) => sum + n, 0)
  return [
    ...inClass('lesson'), ...(count ? [{ place: 'square' as const, division: null, kind: 'conversation' as const, count }] : []),
    ...inClass('study'),
  ].slice(0, 4)
}

function status({ state, sampledAt }: Sample['sources']['class']) {
  return { state, sampledAt: sampledAt === null ? null : Date.parse(sampledAt) }
}

// Never call the public live reader. Its identity projection maintains anonymous IDs.
function readCampus(deps: GatewayDeps, signal: AbortSignal) {
  const { classUrl, clubUrl } = deps.sources
  return Promise.all([read(classUrl, deps, signal), read(clubUrl, deps, signal, '/internal/v1/environment')])
}

interface Flight {
  at: number
  after: number
  /** When the timetable changes next, seen from `at`. */
  until: number
  signal: AbortSignal
  pair: ReturnType<typeof readCampus>
}

// Share only overlapping source reads, never a membership verdict or a completed lease.
function campusReader(deps: EnvironmentDeps) {
  let pending: Flight | undefined
  return (at: number, after = -Infinity) => {
    if (pending && !pending.signal.aborted && pending.at >= after && at < pending.until) {
      if (pending.at > at) throw Error('Clock moved backwards')
      return { ...pending, after: Math.max(after, pending.after) }
    }
    const signal = AbortSignal.timeout(SOURCE_MS)
    const pair = readCampus(deps, signal).finally(() => {
      if (pending?.pair === pair) pending = undefined
    })
    pending = { at, after, until: nextTimetableChange(deps.config, new Date(at)), signal, pair }
    return pending
  }
}

async function environment(deps: EnvironmentDeps, take: ReturnType<typeof campusReader>): Promise<Environment> {
  const began = deps.clock.now().getTime()
  const deadline = performance.now() + ROUND_MS
  let last = began
  function now(reserve = 0) {
    const t = deps.clock.now().getTime()
    if (t < last || t - began + reserve >= ROUND_MS || performance.now() + reserve >= deadline) {
      throw Error('Environment expired')
    }
    last = t
    return t
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error('Environment timeout')), ROUND_MS)
  })
  try {
    const first = take(began)
    const result = await Promise.race([verify(deps, first, now), timeout])
    if (typeof result !== 'number') return result
    // A retry must fit a new source read inside the original request budget.
    const next = take(now(SOURCE_MS), result)
    const checked = await Promise.race([verify(deps, next, now), timeout])
    if (typeof checked === 'number') throw Error('Environment changed again')
    return checked
  } finally {
    clearTimeout(timer)
  }
}

// Only a forward timetable transition returns a boundary. All other failures are terminal.
async function verify({ db, config }: EnvironmentDeps, flight: Flight, now: () => number): Promise<Environment | number> {
  const [rooms, activities] = await flight.pair
  const timedOut = flight.signal.aborted
  const start = now()
  const initial = inspectPositions(start, rooms, activities, true)
  for (const source of Object.values(initial.sources)) {
    if (source.state === 'ok' && Date.parse(source.sampledAt) < flight.after) throw Error('Pre-boundary sample')
  }
  const ends = (initial.classrooms ?? []).map((room) => Date.parse(room.endsAt)).filter((end) => end > flight.at)
  const boundary = Math.min(flight.until, ...ends)
  if (initial.activeIds.size) {
    const members = await db.transaction().setAccessMode('read only').execute(trx =>
      trx.selectFrom('students').select('id').where('id', 'in', [...initial.activeIds])
        .where('status', 'in', MEMBER_STATUSES).execute())
    if (members.length !== initial.activeIds.size) throw Error('Unconfirmed membership')
  }

  const serverNow = now()
  if (serverNow >= boundary) {
    if (timedOut) throw Error('Source read timed out')
    return boundary
  }
  // Re-resolve visits and source expiry after the query. Never admit a previously rejected source.
  const sample = serverNow < dataDeadline(initial) ? initial : inspectPositions(serverNow,
    initial.sources.class.state === 'unavailable' ? null : rooms,
    initial.sources.club.state === 'unavailable' ? null : activities, true)
  const states = { class: status(sample.sources.class), club: status(sample.sources.club) }
  const all = Object.values(states)
  const fresh = all.filter(s => s.state === 'ok')
  const times = (fresh.length ? fresh : all).flatMap(s => s.sampledAt ?? [])
  const sampledAt = times.length ? Math.min(...times) : null
  const places = occupancy(sample)
  const state = fresh.length === 2 ? (places.length ? 'active' : 'quiet')
    : fresh.length === 1 ? 'partial' : sampledAt === null ? 'down' : 'stale'
  const until = Math.min(boundary, dataDeadline(sample))
  return {
    schemaVersion: 2, state, serverNow, sampledAt, places, sources: states,
    // Never more than five seconds after the sample, so an old one is already over.
    validUntil: !fresh.length ? Math.min(serverNow, (sampledAt ?? serverNow) + LIVE_SNAPSHOT_MS)
      : fresh.length === 1 ? Math.min(until, serverNow + PARTIAL_MS) : until,
    calendar: schoolMoment(config, new Date(serverNow)), activities: activitiesOf(sample, serverNow),
  }
}

export function environmentRoutes(deps: EnvironmentDeps): FastifyPluginAsync {
  return async app => {
    const url = '/v1/observer/environment'
    const origins = siteOriginsOf(deps.config)
    app.addHook('onSend', async (request, reply, body) => {
      reply.header('cache-control', 'private, no-store').header('vary', 'Origin')
      const { origin } = request.headers
      if (origin && origins.includes(origin)) {
        reply.header('access-control-allow-origin', origin).header('access-control-expose-headers', 'Retry-After')
        if (request.method === 'OPTIONS') reply.header('access-control-allow-methods', 'GET')
      }
      return body
    })
    // Visit expiry may cut even a partial lease to 1 ms. The display deadline is
    // independent of the 250 ms poll interval. Two visitors need 40 starts per
    // five seconds, leaving 20 for jitter at the default IP cap (including OPTIONS).
    await app.register(rateLimit, {
      max: deps.config.httpRateLimitPerMinute, timeWindow: '5 seconds', errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    })
    app.setErrorHandler((err, _request, reply) => {
      const limited = err instanceof ApiError && err.status === 429
      reply.code(limited ? 429 : 503).send({ error: { code: limited ? 'RATE_LIMITED' : 'SOURCE_DOWN' } })
    })
    app.options(url, async (_request, reply) => reply.code(204).send())
    const response = { 200: ObserverEnvironment, '4xx': ObserverError, '5xx': ObserverError }
    const take = campusReader(deps)
    app.get(url, { schema: { response }, exposeHeadRoute: false }, async (request, reply) => {
      const { headers } = request
      if (headers.authorization !== undefined || headers.cookie !== undefined ||
          headers['x-observer-access'] !== undefined || Object.keys(request.query as object).length) {
        return reply.code(400).send({ error: { code: 'INVALID_POSITION' } })
      }
      return environment(deps, take)
    })
  }
}
