import rateLimit from '@fastify/rate-limit'
import type { FastifyPluginAsync } from 'fastify'
import type { Static } from 'typebox'
import { ObserverEnvironment, ObserverError } from '../protocol/observer-legacy.js'
import { ApiError } from '../shared/errors.js'
import { siteOriginsOf } from '../shared/parent-site.js'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { inspectPositions } from './positions.js'
import { dataDeadline, type GatewayDeps, PARTIAL_MS, read, ROUND_MS, SOURCE_MS, validUntil } from './snapshot.js'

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

function status({ state, sampledAt }: Sample['sources']['class']) {
  return { state, sampledAt: sampledAt === null ? null : Date.parse(sampledAt) }
}

// Never call the public live reader. Its identity projection maintains anonymous IDs.
export function campusReads(deps: GatewayDeps, signal: AbortSignal) {
  const { sources } = deps
  return [
    read(sources.classUrl, deps, signal),
    read(sources.clubUrl, deps, signal, '/internal/v1/environment'),
  ] as const
}

export function readCampus(deps: GatewayDeps, signal = AbortSignal.timeout(SOURCE_MS)) {
  return Promise.all(campusReads(deps, signal))
}

type Flight = { at: number; after: number; signal: AbortSignal; pair: ReturnType<typeof readCampus> }

// Share only overlapping source reads, never a membership verdict or a completed lease.
function campusReader(deps: GatewayDeps) {
  let pending: Flight | undefined
  return (at: number, after = -Infinity) => {
    if (pending && !pending.signal.aborted && pending.at >= after &&
        Math.floor(pending.at / 60000) === Math.floor(at / 60000)) {
      if (pending.at > at) throw Error('Clock moved backwards')
      return { ...pending, after: Math.max(after, pending.after) }
    }
    const signal = AbortSignal.timeout(SOURCE_MS)
    const pair = readCampus(deps, signal).finally(() => {
      if (pending?.pair === pair) pending = undefined
    })
    pending = { at, after, signal, pair }
    return pending
  }
}

async function environment(deps: GatewayDeps, take: ReturnType<typeof campusReader>): Promise<Environment> {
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
async function verify({ db }: GatewayDeps, flight: Flight, now: () => number): Promise<Environment | number> {
  const [rooms, activities] = await flight.pair
  const timedOut = flight.signal.aborted
  const start = now()
  const initial = inspectPositions(start, rooms, activities, true)
  for (const source of Object.values(initial.sources)) {
    if (source.state === 'ok' && Date.parse(source.sampledAt) < flight.after) throw Error('Pre-boundary sample')
  }
  const boundary = validUntil(initial, flight.at)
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
    schemaVersion: 1, state, serverNow, sampledAt, places, sources: states,
    validUntil: !fresh.length ? serverNow : fresh.length === 1 ? Math.min(until, serverNow + PARTIAL_MS) : until,
  }
}

export function environmentRoutes(deps: GatewayDeps & { siteOrigins?: string[]; perMinute: number }): FastifyPluginAsync {
  return async app => {
    const url = '/v1/observer/environment'
    const origins = siteOriginsOf(deps)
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
      max: deps.perMinute, timeWindow: '5 seconds', errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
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
