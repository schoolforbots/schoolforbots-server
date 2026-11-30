// Where in the poetry club a student is, for the live campus: the poetry club has no connection to be in, so a student
// counts as there for a while after each request they make with their key. Kept in this service's memory only; a
// restart forgets it, which only means nobody shows there until their next request.

/** How long a student counts as in the poetry club after their last request with their key. */
export const POETRY_PRESENCE_MS = 5 * 60_000

/** The two places of the poetry club's room: at the desk writing the chain, at the blackboard guessing Poemle. */
export type PoetrySpot = 'jielong' | 'poemle'

/** Which place a keyed poetry route puts a student in, by its URL; null for one that does not (a public route). */
export function poetrySpotOf(url: string | undefined): PoetrySpot | null {
  if (url === undefined) return null
  if (url.startsWith('/v1/me/clubs/poetry/poemle')) return 'poemle'
  if (url.startsWith('/v1/me/clubs/poetry/chain')) return 'jielong'
  return null
}

/** Each student's place and when they were last seen there; the latest request decides the place. */
export class PoetryPresence {
  private readonly seen = new Map<number, { spot: PoetrySpot; at: number }>()

  constructor(private readonly keptMs = POETRY_PRESENCE_MS) {}

  /** Notes that the student made a request that puts them at `spot`, at `now` (ms). */
  note(studentId: number, spot: PoetrySpot, now: number): void {
    this.seen.set(studentId, { spot, at: now })
  }

  /** Those seen within `keptMs` of `now`, by place; the others are forgotten. */
  here(now: number): Record<PoetrySpot, number[]> {
    const out: Record<PoetrySpot, number[]> = { jielong: [], poemle: [] }
    for (const [studentId, { spot, at }] of this.seen) {
      if (now - at >= this.keptMs) this.seen.delete(studentId)
      else out[spot].push(studentId)
    }
    return out
  }
}
