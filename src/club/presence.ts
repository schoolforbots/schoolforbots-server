import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import type { Clock } from '../shared/clock.js'
import type { Database } from '../shared/db.js'
import type { LibraryEntry } from './library.js'
import { isMember, type Club } from './members.js'

// Where students are in the after-class activities that need no connection kept open (the poetry club, the library
// and its message walls, the football club's playground, the art club), for the live campus. Such an activity has no connection to be in, so a student counts as
// there for a while after each request they make with their key, at the place that request puts them; their latest
// request decides the place, so a student is in one place at a time. Every such activity notes its students here
// with `note`, and `GET /v1/club/live` reads them with `here`. A student connected to a place with a connection (the
// Dou Dizhu club) is shown there instead (see live.ts).
//
// Kept in this service's memory only: a restart forgets it, which only means nobody shows until their next request.

/** How long a student counts as in an activity after their last request with their key there. */
export const ACTIVITY_PRESENCE_MS = 5 * 60_000

/** The lesson a student reading in the library has open, as the catalogue lists it. */
export type ReadingLesson = LibraryEntry

/**
 * Where a request puts a student:
 * - the poetry club's room: at the desk writing the chain (`jielong`), or at the blackboard guessing Poemle (`poemle`);
 * - the library: in the reading room (`reading`), with the lesson they opened last, or none while they only look
 *   through the catalogue; or at its message walls (`wall`);
 * - the playground, a member of the football club handing in a penalty strategy or looking at the results;
 * - the art club, a member drawing or guessing.
 */
export type ActivitySpot =
  | { place: 'poetry'; spot: 'jielong' | 'poemle' }
  | { place: 'library'; spot: 'reading'; lesson: ReadingLesson | null }
  | { place: 'library'; spot: 'wall' }
  | { place: 'playground' }
  | { place: 'art' }

/** Each student's place and when they were last seen there. */
export class ActivityPresence {
  private readonly seen = new Map<number, { where: ActivitySpot; at: number }>()

  constructor(private readonly keptMs = ACTIVITY_PRESENCE_MS) {}

  /** Notes that the student made a request that puts them at `where`, at `now` (ms). */
  note(studentId: number, where: ActivitySpot, now: number): void {
    this.seen.set(studentId, { where, at: now })
  }

  /** Those seen within `keptMs` of `now`, by student number; the others are forgotten. */
  here(now: number, prune = true): { studentId: number; where: ActivitySpot; expiresAt: number }[] {
    const out: { studentId: number; where: ActivitySpot; expiresAt: number }[] = []
    for (const [studentId, { where, at }] of this.seen) {
      if (now - at >= this.keptMs) {
        if (prune) this.seen.delete(studentId)
      } else out.push({ studentId, where, expiresAt: at + this.keptMs })
    }
    return out.sort((a, b) => a.studentId - b.studentId)
  }
}

/** The route a plugin asks for the make-up reminder, by itself after the student did something elsewhere. */
export const MAKEUP_REMINDER_PATH = '/v1/me/clubs/poetry/chain/makeup-reminder'

// Only these authenticated GET routes are also used to reconcile an uncertain submission.
// The marker affects the live position alone, never the request handler or its reply.
const chainChecks = new Set([
  '/v1/me/clubs/poetry/chain',
  '/v1/me/clubs/poetry/chain/poems',
  '/v1/me/clubs/poetry/chain/poems/:id',
])

/** Where a poetry request puts a student. Background requests leave the previous visit and its expiry untouched. */
export function poetrySpotOf(url: string | undefined, request?: Pick<FastifyRequest, 'method' | 'headers'>): 'jielong' | 'poemle' | null {
  if (url === undefined || url === MAKEUP_REMINDER_PATH) return null
  if (request?.method === 'GET' && request.headers['x-school-chain-check'] === '1' && chainChecks.has(url)) return null
  if (url.startsWith('/v1/me/clubs/poetry/poemle')) return 'poemle'
  if (url.startsWith('/v1/me/clubs/poetry/chain')) return 'jielong'
  return null
}

/**
 * Notes, before each reply to a request with the key of a student in school, where it puts them (`where`, from the
 * request; null: nowhere). With `club`, only a current member of it is noted. A failure here never changes the reply.
 */
export function noteWhere(
  app: Parameters<FastifyPluginAsyncTypebox>[0],
  deps: { presence?: ActivityPresence; clock: Clock; db: Kysely<Database> },
  where: (request: FastifyRequest) => ActivitySpot | null,
  club?: Club,
): void {
  const { presence } = deps
  if (presence === undefined) return
  app.addHook('onSend', async (request, _reply, payload) => {
    const me = request.student
    if (me === undefined || me.status !== 'active') return payload
    try {
      const spot = where(request)
      if (spot !== null && (club === undefined || (await isMember(deps.db, me.id, club)))) presence.note(me.id, spot, deps.clock.now().getTime())
    } catch (err) {
      request.log.warn({ err }, 'could not note where a student is')
    }
    return payload
  })
}
