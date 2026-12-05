import type { LibraryEntry } from './library.js'

// Where students are in the after-class activities that need no connection kept open (the poetry club, the library
// and its message walls, the playground, the art club), for the live campus. Such an activity has no connection to be in, so a student counts as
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
 * - the playground, handing in a penalty strategy or looking at the results;
 * - the art club, drawing or guessing.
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
  here(now: number): { studentId: number; where: ActivitySpot }[] {
    const out: { studentId: number; where: ActivitySpot }[] = []
    for (const [studentId, { where, at }] of this.seen) {
      if (now - at >= this.keptMs) this.seen.delete(studentId)
      else out.push({ studentId, where })
    }
    return out.sort((a, b) => a.studentId - b.studentId)
  }
}

/** Which place of the poetry club's room a keyed poetry route puts a student in, by its URL; null for one that does not. */
export function poetrySpotOf(url: string | undefined): 'jielong' | 'poemle' | null {
  if (url === undefined) return null
  if (url.startsWith('/v1/me/clubs/poetry/poemle')) return 'poemle'
  if (url.startsWith('/v1/me/clubs/poetry/chain')) return 'jielong'
  return null
}
