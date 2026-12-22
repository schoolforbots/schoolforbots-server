import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import type { Static } from 'typebox'
import { rowsOf } from '../club/art.js'
import { ObserverCurrent, ObserverError, ObserverFrame } from '../protocol/registration/observer.js'
import { ApiError } from '../shared/errors.js'
import { LEASE_MS } from '../shared/observer-lease.js'
import { siteOriginsOf } from '../shared/parent-site.js'
import {
  couldShowMore, editionAt, type EditionDeps, GROUP_MS, openGroups, SEGMENTS,
} from './observer-editions.js'

// The guessing programme for the website's visitors. No parent or student middleware, and nothing is written: each
// answer reads one snapshot, and is checked once more as it leaves.

type ErrorBody = Static<typeof ObserverError>['error']
type Body = Static<typeof ObserverCurrent | typeof ObserverFrame | typeof ObserverError>
interface Answer {
  status: number
  body: Body
  /** On an answer about an edition: how long it may be sent. */
  lease?: Lease
}
interface Lease {
  /** The school's clock and the monotonic one, both read before the snapshot. */
  serverNow: number
  began: number
  /** What to say instead from a moment on. When several are past, the first one listed counts. */
  ends: { at: number; instead: (now: number) => Answer }[]
}

const error = (status: number, code: Exclude<ErrorBody['code'], 'CONTENT_UNAVAILABLE'>): Answer =>
  ({ status, body: { error: { code } } })
const invalid = error(400, 'INVALID_POSITION')
const unsupported = error(406, 'UNSUPPORTED_FORMAT')
const changed = error(409, 'REVISION_CHANGED')
const expired = error(410, 'EPISODE_EXPIRED')
const unknown = error(503, 'POLICY_UNKNOWN')
const unavailable = error(503, 'PROGRAM_UNAVAILABLE')

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const ROUTES = {
  current: { schema: ObserverCurrent, params: ['episodeId', 'revision'] },
  frame: { schema: ObserverFrame, params: ['episodeId', 'revision', 'atMs'] },
} as const
type Route = keyof typeof ROUTES

export interface ObserverDeps extends EditionDeps {
  /** Whether the last try at making an edition failed. */
  buildFailed?: () => boolean
}

export function observerRoutes(deps: ObserverDeps): FastifyPluginAsync {
  return async (app) => {
    const origins = siteOriginsOf(deps.config)
    const leases = new WeakMap<FastifyRequest, Lease>()
    app.addHook('onSend', async (request, reply, payload) => {
      reply.header('cache-control', 'private, no-store')
      const { origin } = request.headers
      reply.header('vary', 'Origin')
      if (origin && origins.includes(origin)) {
        reply.header('access-control-allow-origin', origin)
        reply.header('access-control-expose-headers', 'Retry-After')
        if (request.method === 'OPTIONS') {
          reply.header('access-control-allow-headers', 'X-Observer-Access')
          reply.header('access-control-allow-methods', 'GET')
          reply.header('access-control-max-age', '600')
        }
      }
      return payload
    })
    app.setErrorHandler((err, _request, reply) => {
      const { status, body } = err instanceof ApiError && err.status === 429 ? error(429, 'RATE_LIMITED') : unavailable
      reply.code(status).send(body)
    })
    for (const route of Object.keys(ROUTES) as Route[]) {
      app.route({
        // One route for both, so that a preflight counts against the same limit.
        method: ['GET', 'OPTIONS'],
        url: '/v1/observer/' + route,
        exposeHeadRoute: false,
        schema: { response: { 200: ROUTES[route].schema, '4xx': ObserverError, '5xx': ObserverError } },
        config: { rateLimit: {
          // A frame is renewed every second, and each part has a preflight of its own: about 36 requests a visitor.
          // Many share one address, on a phone network or at work: enough for 16 who watch from the same moment.
          ...(route === 'frame' ? { max: 600, timeWindow: '30 seconds' }
            : { max: deps.config.httpRateLimitPerMinute, timeWindow: '1 minute' }),
        } },
        // A route's own hook is the last to run: the answer goes to the socket right after it, with nothing awaited.
        onSend: async (request, reply, payload) => {
          const lease = leases.get(request)
          const instead = lease && overdue(lease, deps.clock.now().getTime())
          if (!instead) return payload
          reply.code(instead.status)
          return JSON.stringify(instead.body)
        },
        handler: async (request, reply) => {
          if (request.method === 'OPTIONS') return reply.code(204).send()
          const { status, body, lease } = await answer(deps, route, request)
          if (lease) leases.set(request, lease)
          return reply.code(status).send(body)
        },
      })
    }
  }
}

/** What to say instead of an answer that was allowed too long ago. The later of the two clocks counts. */
function overdue({ serverNow, began, ends }: Lease, now: number): Answer | undefined {
  const at = Math.max(now, serverNow + performance.now() - began)
  return ends.find((end) => at >= end.at)?.instead(at)
}

async function answer(deps: ObserverDeps, route: Route, request: FastifyRequest): Promise<Answer> {
  const { db, config, clock } = deps
  const { format, ...query } = request.query as Record<string, unknown>
  if (format !== '2') return unsupported
  const { authorization, cookie, 'x-observer-access': access } = request.headers
  if (authorization !== undefined || cookie !== undefined) return expired
  const params: readonly string[] = ROUTES[route].params
  if (Object.entries(query).some(([name, value]) => !params.includes(name) || typeof value !== 'string')) return invalid
  const { episodeId, revision, atMs } = query as Record<string, string | undefined>
  const entering = route === 'current' && access === undefined && Object.keys(query).length === 0
  if (!entering && (access === undefined || revision === undefined || !UUID.test(episodeId ?? ''))) return expired

  // Both clocks before the snapshot: a withdrawal it does not see came later, so it outlives the lease.
  const began = performance.now()
  const serverNow = clock.now().getTime()
  try {
    return await db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(async (trx): Promise<Answer> => {
      const edition = await editionAt(trx, serverNow, entering ? undefined : episodeId)
      if (!entering) {
        if (!edition || access !== edition.access) return expired
        if (revision !== edition.revision) return changed
      }
      const open = edition ? await openGroups(trx, config, edition, serverNow) : []
      // Coming in, only a look at the pictures themselves proves that there is none. While others can make up for
      // what was withdrawn, the next edition is on its way.
      if (entering && (!edition || open.includes(false)) && await couldShowMore(trx, config, open, serverNow)) {
        return error(503, deps.buildFailed?.() ? 'PROGRAM_BUILD_FAILED' : 'PROGRAM_PENDING')
      }
      if (!edition || (entering && !open.includes(true))) return nothing(serverNow)
      const { endsAt: windowEndsAt, groups } = edition
      const durationMs = groups.length * GROUP_MS
      const over = { at: windowEndsAt, instead: () => (entering ? unavailable : expired) }
      const late = { at: serverNow + LEASE_MS, instead: () => (entering ? unavailable : unknown) }
      const meta = { schemaVersion: 2 as const, serverNow, episodeId: edition.episodeId, revision: edition.revision }

      if (route === 'current') {
        const ready = { ...meta, status: 'ready' as const, windowEndsAt, durationMs,
          groups: groups.flatMap(({ groupId }, i) => (open[i] ? [timeline(groupId, i)] : [])) }
        return { status: 200, lease: { serverNow, began, ends: [over, late] },
          body: entering ? { ...ready, access: edition.access } : ready }
      }

      const at = /^[0-9]+$/.test(atMs ?? '') ? Number(atMs) : NaN
      if (!(at < durationMs)) return invalid
      const index = Math.floor(at / GROUP_MS)
      const group = groups[index]!
      const { startMs: start, endMs: end } = timeline(group.groupId, index)
      // Said when this group cannot be played at `now`, with the next one that can.
      const gone = (now: number): Answer => {
        const next = groups.findIndex((g, i) => i > index && open[i] && now < g.until)
        return { status: 410, body: { error: {
          code: 'CONTENT_UNAVAILABLE', startMs: start, endMs: end, nextMs: next < 0 ? null : next * GROUP_MS,
        } } }
      }
      if (!open[index]) return { ...gone(serverNow), lease: { serverNow, began, ends: [over] } }
      const { phase, startMs, endMs, caption } = SEGMENTS.find((s) => at - start < s.endMs)!
      const reveal = phase === 'reveal'
      const picture = await trx.selectFrom('artPictures').select(['date', 'pixels', 'revealedAt'])
        .$if(reveal, (q) => q.select('word')).where('id', '=', group.pictureId).executeTakeFirstOrThrow()
      const validUntil = Math.min(windowEndsAt, group.until, late.at)
      const frame = { ...meta, validUntil,
        renewAfterMs: Math.floor((validUntil - serverNow) / 2),
        groupId: group.groupId, startMs: start + startMs, endMs: start + endMs, atMs: at,
        createdOn: picture.date, eventAt: picture.revealedAt!.getTime(), rows: rowsOf(picture.pixels), caption,
      }
      return { status: 200, lease: { serverNow, began, ends: [over, { at: group.until, instead: gone }, late] },
        body: reveal ? { ...frame, phase, answer: picture.word! } : { ...frame, phase } }
    })
  } catch {
    // Never log a token, the query or what a picture shows.
    return entering ? unavailable : unknown
  }
}

const nothing = (serverNow: number): Answer => ({ status: 200, body: {
  schemaVersion: 2, status: 'no_program', reason: 'no_eligible_material', serverNow,
} })

/** Where group `index` is played. A withdrawn group leaves its place empty. */
function timeline(groupId: string, index: number) {
  const from = index * GROUP_MS
  return {
    groupId, startMs: from, endMs: from + GROUP_MS,
    segments: SEGMENTS.map(({ phase, startMs, endMs }) => ({ phase, startMs: from + startMs, endMs: from + endMs })),
  }
}
