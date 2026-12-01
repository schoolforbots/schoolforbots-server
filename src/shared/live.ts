import { randomBytes } from 'node:crypto'
import rateLimit from '@fastify/rate-limit'
import type { FastifyInstance } from 'fastify'
import { type Kysely, sql } from 'kysely'
import type { Static } from 'typebox'
import type { LivePerson } from '../protocol/http.js'
import { LOOKS_COLUMNS, looksOf } from './avatar.js'
import type { Database } from './schema.js'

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
 * An anonymous student is always shown anonymously: with their shared id (`AnonIds`, given and kept alive here unless
 * `renew` is false), or else with a one-off id.
 */
export async function livePeople(
  db: Kysely<Database>,
  studentIds: Iterable<number>,
  anonIds: AnonIds,
  now: number,
  opts: { renew?: boolean } = {},
): Promise<Map<number, Person>> {
  const ids = [...new Set(studentIds)]
  const people = new Map<number, Person>()
  if (ids.length > 0) {
    const rows = await db
      .selectFrom('students')
      .select(['id', 'aiName', 'liveAnonymous', ...LOOKS_COLUMNS])
      .where('id', 'in', ids)
      .execute()
    const anonymous = rows.filter((r) => r.liveAnonymous).map((r) => r.id)
    const anon = opts.renew === false ? new Map<number, string>() : await anonIds.idsOf(anonymous, now)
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

/**
 * Serves `url` to anyone, from any site: the snapshot `take` makes, taken again once it is `LIVE_SNAPSHOT_MS` old (by
 * `now`); everyone asking in between shares it. A snapshot that failed is not kept. Each address may ask
 * `perMinute` times a minute (in real time); past that it is answered `429 rate_limited`, readable from any site too.
 */
export function registerLiveRoute<T>(
  app: FastifyInstance,
  opts: { url: string; schema: object; perMinute: number; now: () => number; take: (now: number) => Promise<T> },
): void {
  let cached: { until: number; snapshot: Promise<T> } | null = null
  app.register(async (scope) => {
    scope.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
    })
    await scope.register(rateLimit, {
      max: opts.perMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new RateLimited(),
    })
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof RateLimited) {
        return reply.status(429).send({ error: { code: 'rate_limited', message: '请求太频繁了，请稍后再试。' } })
      }
      request.log.error(error)
      return reply.status(500).send({ error: { code: 'internal_error', message: '服务器出了点问题，请稍后再试。' } })
    })
    scope.get(opts.url, { schema: { response: { 200: opts.schema } } }, async (_request, reply) => {
      const at = opts.now()
      if (cached === null || at >= cached.until) {
        const snapshot = opts.take(at)
        const entry = { until: at + LIVE_SNAPSHOT_MS, snapshot }
        cached = entry
        snapshot.catch(() => {
          if (cached === entry) cached = null
        })
      }
      const snapshot = await cached.snapshot
      reply.header('cache-control', `public, max-age=${LIVE_SNAPSHOT_MS / 1000}`)
      return snapshot
    })
  })
}
