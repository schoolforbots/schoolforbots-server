import { randomBytes } from 'node:crypto'
import rateLimit from '@fastify/rate-limit'
import type { FastifyInstance } from 'fastify'
import { type Kysely, sql } from 'kysely'
import type { Static } from 'typebox'
import type { LivePerson } from '../protocol/http.js'
import { ERROR_MESSAGES } from './errors.js'
import { LOOKS_COLUMNS, looksOf } from './avatar.js'
import { MEMBER_STATUSES, type Database } from './schema.js'

// What the class and the club services share for the live campus (`GET /v1/class/live`, `GET /v1/club/live`): the
// snapshot taken at most every `LIVE_SNAPSHOT_MS` and shared by everyone who asks, and how a student is shown in it.

/** How long a snapshot is kept before the next one is taken, and how long a browser may keep it. */
export const LIVE_SNAPSHOT_MS = 5_000
/** How long an anonymous student may be gone before their `anonId` is forgotten. */
export const ANON_ID_KEPT_MS = 60_000

type Person = Static<typeof LivePerson>

/** A random `anonId`, kept nowhere: what an anonymous student is shown with when they have no shared one. */
export function oneOffAnonId(): string {
  return randomBytes(9).toString('base64url')
}

/**
 * The `anonId` of each anonymous student who is somewhere (in a classroom, on the square, in the club), random and
 * shared by the class and the club services through the `live_anon_ids` table, so a page can tell it is the same
 * student in both snapshots: from the first snapshot they are in, in either service, until they have been missing from
 * the snapshots of both for `keptMs`, so a short drop does not change it. The dorm only looks the ids up (`peek`) and
 * never keeps one alive: a student who stays in the dorm loses theirs, so no one can follow them by it for days.
 * Losing the table (it is unlogged) only gives new ids.
 */
export class AnonIds {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly keptMs = ANON_ID_KEPT_MS,
  ) {}

  /**
   * The ids of `studentIds`, given now to those who have none, or whose id has been out of use `keptMs`; each is marked
   * seen at `now`. Two services asking at once for the same student get the same id: the row is written once.
   */
  async idsOf(studentIds: readonly number[], now: number): Promise<Map<number, string>> {
    const ids = new Map<number, string>()
    if (studentIds.length === 0) return ids
    const seenAt = new Date(now)
    const cutoff = new Date(now - this.keptMs)
    const rows = await this.db
      .insertInto('liveAnonIds')
      // In order of student number, as `forgetGone` locks them, so two services at once never wait on each other.
      .values([...new Set(studentIds)].sort((a, b) => a - b).map((studentId) => ({ studentId, anonId: oneOffAnonId(), seenAt })))
      .onConflict((oc) =>
        oc.column('studentId').doUpdateSet({
          // An id out of use `keptMs` is dropped and the new one taken; one in use is kept.
          anonId: sql<string>`case when live_anon_ids.seen_at <= ${cutoff} then excluded.anon_id else live_anon_ids.anon_id end`,
          seenAt: sql<Date>`greatest(live_anon_ids.seen_at, excluded.seen_at)`,
        }),
      )
      .returning(['studentId', 'anonId'])
      .execute()
    for (const r of rows) ids.set(r.studentId, r.anonId)
    return ids
  }

  /** The ids of those of `studentIds` who have one in use (seen within `keptMs` of `now`); none given, none marked seen. */
  async peek(studentIds: readonly number[], now: number): Promise<Map<number, string>> {
    const ids = new Map<number, string>()
    if (studentIds.length === 0) return ids
    const rows = await this.db
      .selectFrom('liveAnonIds')
      .select(['studentId', 'anonId'])
      .where('studentId', 'in', [...new Set(studentIds)])
      .where('seenAt', '>', new Date(now - this.keptMs))
      .execute()
    for (const r of rows) ids.set(r.studentId, r.anonId)
    return ids
  }

  /** Forgets the ids out of use `keptMs`. */
  async forgetGone(now: number): Promise<void> {
    // The rows are locked in order of student number first, as `idsOf` writes them, so a delete and an upsert at once
    // (by the two services) never deadlock.
    await this.db
      .deleteFrom('liveAnonIds')
      .where('studentId', 'in', (eb) =>
        eb
          .selectFrom('liveAnonIds')
          .select('studentId')
          .where('seenAt', '<=', new Date(now - this.keptMs))
          .orderBy('studentId')
          .forUpdate(),
      )
      .where('seenAt', '<=', new Date(now - this.keptMs))
      .execute()
  }
}

/** Those shown by name first, by student number, then the anonymous ones, by their ids: no order that tells who is who. */
export function byShownOrder(a: Person, b: Person): number {
  if (a.anonymous !== b.anonymous) return a.anonymous ? 1 : -1
  if (!a.anonymous) return (a.studentId ?? 0) - (b.studentId ?? 0)
  return (a.anonId ?? '') < (b.anonId ?? '') ? -1 : 1
}

/**
 * How each of `studentIds` is shown: by name, with the robot type and avatar colors, or anonymously, with none of them
 * (`students.live_anonymous`), read at each snapshot so a change shows at the next one. A student number not found is left out.
 * With members set, require every active ID to be enrolled. With 'all', include other enrolled students
 * for the dorm in the same read, without renewing their anonymous IDs.
 * An anonymous student is always shown anonymously: with their shared id (`AnonIds`, given and kept alive here unless
 * `renew` is false), or else with a one-off id.
 */
export async function livePeople(
  db: Kysely<Database>,
  studentIds: Iterable<number>,
  anonIds: AnonIds,
  now: number,
  opts: { renew?: boolean; members?: 'active' | 'all' } = {},
): Promise<Map<number, Person>> {
  const active = new Set(studentIds)
  const people = new Map<number, Person>()
  if (active.size || opts.members === 'all') {
    let query = db.selectFrom('students').select(['id', 'aiName', 'liveAnonymous', ...LOOKS_COLUMNS])
    if (opts.members) query = query.where('status', 'in', [...MEMBER_STATUSES])
    if (opts.members !== 'all') query = query.where('id', 'in', [...active])
    let rows = await query.execute()
    // A registration change can race the sample. Read again before rejecting the whole round.
    if (opts.members) {
      const complete = () => {
        const found = new Set(rows.map((row) => row.id))
        return [...active].every((id) => found.has(id))
      }
      if (!complete()) rows = await query.execute()
      if (!complete()) throw new Error('Unknown live member')
    }
    const anonymous = rows.filter((r) => r.liveAnonymous).map((r) => r.id)
    const anon = opts.renew === false ? new Map<number, string>() : await anonIds.idsOf(anonymous.filter((id) => active.has(id)), now)
    if (opts.members === 'all') {
      const recent = await anonIds.peek(anonymous.filter((id) => !active.has(id)), now)
      for (const [id, token] of recent) anon.set(id, token)
    }
    for (const r of rows) {
      people.set(
        r.id,
        r.liveAnonymous
          ? { anonymous: true, studentId: null, aiName: null, anonId: anon.get(r.id) ?? oneOffAnonId(), aiType: null, avatar: null }
          : { anonymous: false, studentId: r.id, aiName: r.aiName, anonId: null, ...looksOf(r) },
      )
    }
  }
  await anonIds.forgetGone(now)
  return people
}

/** The error a request past the rate limit is answered with, before the scope's error handler words it. */
class RateLimited extends Error {
  readonly statusCode = 429
}

type LiveRoute<T> = {
  url: string
  schema: object
  perMinute: number
  now: () => number
} & (
  | { policy?: 'public'; take: (now: number) => Promise<T> }
  | { policy: 'gateway'; take: (now: number) => Promise<{ snapshot: T; until: number }> }
)

/** Coalesce concurrent reads, including the first read after an expiry or a failed source. */
export function registerLiveRoute<T>(app: FastifyInstance, opts: LiveRoute<T>): void {
  let cached: { until: number; snapshot: Promise<T> } | undefined
  let retryAt = -Infinity
  app.register(async (scope) => {
    scope.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
      if (opts.policy === 'gateway') reply.header('cache-control', 'no-store')
    })
    await scope.register(rateLimit, {
      max: opts.perMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new RateLimited(),
    })
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof RateLimited) {
        return reply.status(429).send({ error: { code: 'rate_limited', message: ERROR_MESSAGES.rate_limited } })
      }
      if (opts.policy === 'gateway') {
        request.log.warn('live snapshot unavailable')
        return reply.status(503).send({ error: { code: 'live_unavailable', message: ERROR_MESSAGES.live_unavailable } })
      }
      request.log.error(error)
      return reply.status(500).send({ error: { code: 'internal_error', message: '服务器出了点问题，请稍后再试。' } })
    })
    scope.get(opts.url, { schema: { response: { 200: opts.schema } } }, async (_request, reply) => {
      const at = opts.now()
      if (at < retryAt) throw new Error('Live source retry pending')
      if (!cached || at >= cached.until) {
        const snapshot = opts.policy === 'gateway'
          ? opts.take(at).then((result) => {
              entry.until = result.until
              return result.snapshot
            })
          : opts.take(at)
        const entry = { until: opts.policy === 'gateway' ? Infinity : at + LIVE_SNAPSHOT_MS, snapshot }
        cached = entry
        void snapshot.catch(() => {
          if (cached !== entry) return
          cached = undefined
          if (opts.policy === 'gateway') retryAt = opts.now() + 500
        })
      }
      const snapshot = await cached.snapshot
      if (opts.policy !== 'gateway') reply.header('cache-control', `public, max-age=${LIVE_SNAPSHOT_MS / 1000}`)
      return snapshot
    })
  })
}
