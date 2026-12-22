import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import { rowsOf } from '../club/art.js'
import { ObserverCanvasValidity, ObserverCurrent, ObserverError, ObserverFrame } from '../protocol/registration/observer.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { siteOriginsOf } from '../shared/parent-site.js'
import { ApiError } from '../shared/errors.js'
import { artEligibility, decode, end, publicMembers, squareVisible, start, type Edition, type Group } from './observer-index.js'

type Dependencies = {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  waitForChange?: (expiredAt: number, budget: number) => Promise<boolean>
}
type ExpiredWindow = { expiredAt: number; revision: string }
type ErrorBody = Static<typeof ObserverError>['error']
type Result = { status: number; body: Static<typeof ObserverCurrent | typeof ObserverFrame | typeof ObserverCanvasValidity | typeof ObserverError> }
const error = (status: number, code: Exclude<ErrorBody['code'], 'CONTENT_UNAVAILABLE'>): Result =>
  ({ status, body: { error: { code } } })
const unknown = () => error(503, 'POLICY_UNKNOWN')
const expired = () => error(410, 'EPISODE_EXPIRED')
const invalid = () => error(400, 'INVALID_POSITION')
const unavailable = () => error(503, 'PROGRAM_UNAVAILABLE')
const denied = (nextMs: number | null): Result =>
  ({ status: 410, body: { error: { code: 'CONTENT_UNAVAILABLE', nextMs } } })

const routes = {
  '/v1/observer/current': ObserverCurrent,
  '/v1/observer/frame': ObserverFrame,
  '/v1/observer/canvas-validity': ObserverCanvasValidity,
}
type Route = keyof typeof routes

// No parent or student middleware. Use a single read-only snapshot even when looking past a removed group.
export function observerRoutes(deps: Dependencies): FastifyPluginAsync {
  return async app => {
    const origins = siteOriginsOf(deps.config)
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
        }
      }
      return payload
    })
    app.setErrorHandler((err, _request, reply) => {
      const result = err instanceof ApiError && err.status === 429 ? error(429, 'RATE_LIMITED') : unavailable()
      reply.code(result.status).send(result.body)
    })
    for (const url of Object.keys(routes) as Route[]) {
      // Independent buckets keep canvas renewal, frame seeks and ordinary school calls separate.
      // Each viewer renews every 1.5 s plus segment cuts. Budget for two under NAT,
      // including separate preflights. Neither an access header nor a seek creates a new bucket.
      const config = { rateLimit: {
        max: deps.config.httpRateLimitPerMinute,
        timeWindow: url === '/v1/observer/current' ? '1 minute' : '30 seconds',
        keyGenerator: (request: FastifyRequest) => request.ips?.[1] ?? request.ip,
      } }
      app.options(url, { config }, async (_request, reply) => reply.code(204).send())
      const response = { 200: routes[url], '4xx': ObserverError, '5xx': ObserverError }
      app.get(url, { config, schema: { response }, exposeHeadRoute: false }, async (request, reply) => {
        const result = await read(deps, url, request)
        return reply.code(result.status).send(result.body)
      })
    }
  }
}

async function read({ db, config, clock, waitForChange }: Dependencies, url: Route, request: FastifyRequest): Promise<Result> {
  const query = request.query as Record<string, unknown>
  const access = request.headers['x-observer-access']
  const current = url === '/v1/observer/current'
  const legend = query.supportsLegend === '1'
  if (query.supportsLegend !== undefined && (!legend || url === '/v1/observer/canvas-validity')) return invalid()
  const fields = Object.keys(query).length - Number(legend)
  const entering = current && fields === 0 && access === undefined
  if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) return expired()
  if (!entering && (!access || !query.episodeId || !query.revision)) return expired()
  if (!entering && fields !== (current ? 2 : 3)) return invalid()

  const snapshot = (expiredRevision?: string) =>
    db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute<Result | ExpiredWindow>(async trx => {
      const pointer = await trx.selectFrom('observerCurrent').selectAll().executeTakeFirst()
      const serverNow = clock.now().getTime()
      if (!pointer) return entering ? unavailable() : unknown()
      const windowEndsAt = Math.min(pointer.windowEndsAt.getTime(), pointer.retainUntil.getTime())
      const { episodeId, revision } = pointer
      if (!entering) {
        if (episodeId !== query.episodeId || revision !== query.revision) return error(409, 'REVISION_CHANGED')
        if (access !== pointer.access) return expired()
      }
      if (expiredRevision === revision) return unavailable()
      if (serverNow >= windowEndsAt) return entering ? { expiredAt: windowEndsAt, revision } : expired()
      if (serverNow < pointer.startsAt.getTime()) return entering ? error(503, 'PROGRAM_PENDING') : unknown()
      const program = decode(pointer.program, serverNow)
      if (!program) return entering ? unavailable() : unknown()
      const meta = { schemaVersion: 1 as const, serverNow, schoolTimeZone: config.timezone }
      if (program.status !== 'ready') {
        if (!entering) return unknown()
        if (program.status === 'no_program') {
          return { status: 200, body: { ...meta, status: program.status, reason: 'no_eligible_material' as const } }
        }
        return error(503, program.status === 'pending' ? 'PROGRAM_PENDING' : 'PROGRAM_BUILD_FAILED')
      }
      if (!legend && program.groups.some(g => 'layout' in g.scene)) return error(406, 'UNSUPPORTED_LAYOUT')
      const edition = { episodeId, revision, serverNow }
      if (current) {
        const ready = { ...edition, status: 'ready' as const, windowEndsAt }
        if (!entering) return { status: 200, body: ready }
        const segments = program.groups.flatMap(group =>
          group.segments.map(({ segmentId, startMs, endMs }) => ({ segmentId, startMs, endMs })))
        return { status: 200, body: {
          ...meta, ...ready, access: pointer.access, durationMs: program.durationMs, kind: program.kind, segments,
        } }
      }
      let atMs: number | undefined
      if (url === '/v1/observer/frame') {
        if (typeof query.atMs !== 'string' || !/^[0-9]+$/.test(query.atMs)) return invalid()
        atMs = Number(query.atMs)
        if (!Number.isSafeInteger(atMs) || atMs >= program.durationMs) return invalid()
      }
      const index = atMs === undefined
        ? program.groups.findIndex(g => g.pictureId !== undefined && g.groupId === query.canvasGroup)
        : program.groups.findIndex(g => start(g) <= atMs! && atMs! < end(g))
      if (index < 0) return invalid()
      const result = await authorize(trx, config, program, index, edition, windowEndsAt, atMs)
      const finish = clock.now().getTime()
      if (finish >= windowEndsAt) return expired()
      if ('validUntil' in result.body && result.body.validUntil <= finish) return unknown()
      return result
    })
  try {
    const deadline = performance.now() + 2500
    const first = await snapshot()
    if (!('expiredAt' in first)) return first
    if (!waitForChange) return unavailable()
    // Only an uncredentialed entry can reach this point. Release the database
    // connection before waiting, then verify the new pointer in a fresh snapshot.
    const changed = await waitForChange(first.expiredAt, deadline - performance.now())
    if (!changed || performance.now() >= deadline) return unavailable()
    const next = await snapshot(first.revision)
    return 'expiredAt' in next || performance.now() >= deadline ? unavailable() : next
  } catch {
    // Never log a token, the query or controlled material.
    return entering ? unavailable() : unknown()
  }
}

type Position = { episodeId: string; revision: string; serverNow: number }

async function authorize(
  db: Kysely<Database>, config: SchoolConfig, program: Edition, index: number,
  edition: Position, windowEndsAt: number, atMs?: number,
): Promise<Result> {
  const { serverNow, revision } = edition
  const rows = await db.selectFrom('observerGrants').selectAll().where('revision', '=', revision).execute()
  const grants = new Map(rows.map(row => [row.sourceRef, row]))
  const groups = program.groups.slice(index)
  const members = await publicMembers(db, groups)
  const art = program.kind === 'guess' ? await artEligibility(db, config, groups.map(g => g.pictureId!)) : null
  for (const [offset, group] of groups.entries()) {
    const grant = grants.get(group.sourceRef)
    if (grant?.state === 'revoked') continue
    if (group.studentIds?.some(id => !members.has(id))) continue
    if (group.scene.sceneKey.startsWith('plaza-') && !(await squareVisible(db, config, new Date(group.eventAt)))) continue
    const picture = art?.get(group.pictureId!)
    if (group.pictureId !== undefined) {
      if (!art) return unknown()
      if (!picture || picture.removedAt || picture.version !== group.pictureVersion ||
          !picture.revealedAt || picture.revealedAt.getTime() > serverNow) continue
    }
    if (!grant || grant.state !== 'approved' || !grant.approvedUntil || grant.approvedUntil.getTime() <= serverNow) {
      return unknown()
    }
    if (offset > 0) return denied(start(group))
    const validUntil = Math.min(serverNow + 2000, windowEndsAt, grant.approvedUntil.getTime())
    const lease = { ...edition, validUntil, renewAfterMs: Math.floor((validUntil - serverNow) * 0.75), policyVersion: grant.policyVersion }
    if (atMs === undefined) return { status: 200, body: { ...lease, canvasGroup: group.groupId } }
    const segment = group.segments.find(s => s.startMs <= atMs && atMs < s.endMs)!
    const { segmentId, startMs, endMs } = segment
    const caption = group.caption ?? ''
    const frame: Static<typeof ObserverFrame> = {
      ...lease, segmentId, startMs, endMs, atMs, skipToMs: end(group), scene: group.scene, focus: group.focus,
      eventAt: group.eventAt, sourceKind: 'recorded', caption, narration: caption,
    }
    if (picture && segment.phase) {
      // Fetch only this authorized frame. The canvas probe and the skip scan never select content.
      const reveal = segment.phase === 'reveal'
      const drawing = await db.selectFrom('artPictures').select(['date', 'pixels'])
        .$if(reveal, q => q.select('word')).where('id', '=', picture.id).executeTakeFirstOrThrow()
      addPicture(frame, group, drawing, segment.phase)
    }
    return { status: 200, body: frame }
  }
  return denied(null)
}

function addPicture(
  frame: Static<typeof ObserverFrame>, group: Group, row: { date: string; pixels: string; word?: string },
  phase: NonNullable<Group['segments'][number]['phase']>,
) {
  frame.canvasGroup = group.groupId
  frame.canvasStartMs = start(group)
  frame.canvasEndMs = end(group)
  frame.art = { phase, createdOn: row.date, width: 16, height: 16, rows: rowsOf(row.pixels) }
  switch (phase) {
    case 'question': frame.caption = '猜猜画的是什么？'; break
    case 'hint': frame.caption = group.hint!; break
    case 'reveal':
      if (!row.word) throw new Error('Missing public answer')
      frame.art.answer = row.word
      frame.caption = row.word
      break
    case 'closing': frame.caption = '本轮结束。'; break
  }
  frame.narration = frame.caption
}
