import type { Kysely } from 'kysely'
import { Value } from 'typebox/value'
import { UnifiedLiveResult } from '../protocol/live.js'
import type { Clock } from '../shared/clock.js'
import { AnonIds, byShownOrder, livePeople, LIVE_SNAPSHOT_MS } from '../shared/live.js'
import { showClassrooms, showClub } from '../shared/live-presentation.js'
import type { Database } from '../shared/schema.js'
import { resolvePositions } from './positions.js'

export interface Sources {
  classUrl: string
  clubUrl: string
  token: string
}

export interface GatewayDeps {
  db: Kysely<Database>
  clock: Clock
  sources: Sources
  fetch?: typeof fetch
}

export const SOURCE_MS = 1200
export const ROUND_MS = 3000
export const PARTIAL_MS = 1000

export async function read(url: string, deps: GatewayDeps, signal: AbortSignal, path = '/internal/v1/positions'): Promise<unknown> {
  try {
    const response = await (deps.fetch ?? fetch)(new URL(path, url), {
      headers: { authorization: 'Bearer ' + deps.sources.token },
      redirect: 'error', cache: 'no-store', signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    return await response.json()
  } catch {
    return null
  }
}

type Positions = NonNullable<ReturnType<typeof resolvePositions>>

// Timetabled changes fall on minute boundaries. Visit expiry can be anywhere within a polling interval.
export function validUntil(sample: Positions, now: number) {
  const { classrooms } = sample
  let until = (Math.floor(now / 60000) + 1) * 60000
  for (const room of classrooms ?? []) {
    const end = Date.parse(room.endsAt)
    if (end > now) until = Math.min(until, end)
  }
  return until
}

export function dataDeadline({ club, sources }: Positions) {
  let until = Infinity
  for (const source of [sources.class, sources.club]) {
    if (source.state === 'ok') until = Math.min(until, Date.parse(source.sampledAt) + LIVE_SNAPSHOT_MS)
  }
  if (club) {
    for (const visits of [
      club.library.wall, club.library.reading, club.art.students,
      club.playground.students, club.poetry.jielong, club.poetry.poemle,
    ]) {
      for (const visit of visits) until = Math.min(until, Date.parse(visit.expiresAt))
    }
  }
  return until
}

async function assemble(deps: GatewayDeps, signal: AbortSignal) {
  const { sources, clock, db } = deps
  const upstream = AbortSignal.any([signal, AbortSignal.timeout(SOURCE_MS)])
  const [lessons, activities] = await Promise.all([
    read(sources.classUrl, deps, upstream), read(sources.clubUrl, deps, upstream),
  ])
  const sampled = clock.now().getTime()
  const initial = resolvePositions(sampled, lessons, activities)
  if (!initial) throw new Error('No current source')
  const boundary = validUntil(initial, sampled)
  const people = await livePeople(db, initial.activeIds, new AnonIds(db), sampled, {
    members: initial.activeCount === null ? 'active' : 'all',
  })
  signal.throwIfAborted()
  const now = clock.now().getTime()
  if (now >= boundary) throw new Error('Sample expired during projection')
  // A visit or source can expire during the identity query. Resolve the original inputs again
  // without admitting a previously invalid source, so every visible student was in the first read.
  const expiry = dataDeadline(initial)
  const sample = now < expiry ? initial : resolvePositions(
    now,
    initial.sources.class.state === 'unavailable' ? null : lessons,
    initial.sources.club.state === 'unavailable' ? null : activities,
  )
  if (!sample) throw new Error('No current source')
  const { activeIds, activeCount, classrooms, club } = sample
  const until = Math.min(boundary, sample === initial ? expiry : dataDeadline(sample))
  const dorm = activeCount === null ? null : [...people].filter(([id]) => !activeIds.has(id)).map(([, p]) => p).sort(byShownOrder)
  const snapshot: unknown = {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    sources: sample.sources,
    classrooms: classrooms && showClassrooms(classrooms, people),
    club: club && showClub(club, people),
    dorm, activeCount,
  }
  if (!Value.Check(UnifiedLiveResult, snapshot)) throw new Error('Invalid live response')
  return { snapshot, until: activeCount === null ? Math.min(until, now + PARTIAL_MS) : until }
}

/** Never cache a late result. Socket reads are cancelled and database queries also have server-side limits. */
export async function takeSnapshot(deps: GatewayDeps) {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('Live read timed out'))
    }, ROUND_MS)
  })
  try {
    return await Promise.race([assemble(deps, controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}
