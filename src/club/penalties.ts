// The playground's penalty shoot-out, as pure functions: one match between two strategies, the house strategy of the
// school's sparring partner, and the pairing of the school's students for a day. Nothing here reads the clock, the
// database or `Math.random`: the same input gives the same result, which is what lets a match be played again from
// what is stored (its two strategies and its seed).
//
// A match (`playMatch`):
// - Each round, both sides shoot once and keep once. In odd rounds side A shoots first, in even rounds side B.
// - The shooter picks L, M or R; the keeper dives L, M or R. The same side but M: saved. Different sides: a goal. Both
//   M: saved or a goal, one chance in two, by the match's seed.
// - Five rounds. Still level: extra rounds, one more round at a time (up to `EXTRA_ROUNDS`), until one round
//   ends with one side ahead. Still level after those: the seed picks the winner, one chance in two (`decidedBy:
//   'coin'`), the score staying level.
// - Each kick is decided by the side's strategy (`PenaltyStrategy`): its first rule that matches the moment and says
//   what to do in that role (`shoot` when shooting, `save` when keeping), or else its list: the side's nth shot is
//   `shots[n]` and its dive against the other side's nth shot is `saves[n]`, the lists read again from the start in
//   the extra rounds.
// - Each kick keeps what chose the shot (`shotBy`) and the dive (`diveBy`): `{ rule: n }`, the strategy's nth rule
//   (from 1, counting all its rules), or `{ list: n }`, the nth entry of `shots` or `saves` (from 1; in the extra
//   rounds the entry read again, so 1 to 5).
//
// The seed is an unsigned 32-bit integer; the draws come from mulberry32, one for each kick where both chose M, in
// the order of the kicks, then one for a coin at the end.

import type { KickSource, MatchSide, PenaltyKick, PenaltyRule, PenaltySide, PenaltyStrategy } from '../shared/schema.js'

// The shapes, kept with the tables that store them (migration 0038).
export type { KickSource, MatchSide, PenaltyKick, PenaltyRule, PenaltySide, PenaltyStrategy } from '../shared/schema.js'

export interface MatchResult {
  goalsA: number
  goalsB: number
  winner: MatchSide
  /** `kicks`: one side scored more; `coin`: level after the extra rounds, the seed picked the winner. */
  decidedBy: 'kicks' | 'coin'
  kicks: PenaltyKick[]
}

export const REGULAR_ROUNDS = 5
export const EXTRA_ROUNDS = 5
export const PENALTY_SIDES: readonly PenaltySide[] = ['L', 'M', 'R']

/** A stream of draws in [0, 1) from a 32-bit seed (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** A whole number in [0, n) from a draw. */
const pick = (random: () => number, n: number): number => Math.floor(random() * n)

interface SideState {
  goals: number
  shotsTaken: number
  lastShot: PenaltySide | null
  lastSave: PenaltySide | null
}

function ruleMatches(rule: PenaltyRule, me: SideState, them: SideState, round: number): boolean {
  switch (rule.when) {
    case 'opponentLastShot':
      return them.lastShot === rule.is
    case 'opponentLastSave':
      return them.lastSave === rule.is
    case 'behind':
      return me.goals < them.goals
    case 'ahead':
      return me.goals > them.goals
    case 'level':
      return me.goals === them.goals
    case 'extraRounds':
      return round > REGULAR_ROUNDS
  }
}

/** The side chosen, and what chose it: the rule (numbered from 1 among all the strategy's rules) or the list entry (from 1). */
function decide(
  strategy: PenaltyStrategy,
  role: 'shoot' | 'save',
  index: number,
  me: SideState,
  them: SideState,
  round: number,
): { side: PenaltySide; by: KickSource } {
  const rules = strategy.rules ?? []
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!
    if (!(role in rule)) continue
    if (ruleMatches(rule, me, them, round)) return { side: (rule as unknown as Record<typeof role, PenaltySide>)[role], by: { rule: i + 1 } }
  }
  const list = role === 'shoot' ? strategy.shots : strategy.saves
  const entry = index % list.length
  return { side: list[entry]!, by: { list: entry + 1 } }
}

/** Plays one match; see the top of this file. */
export function playMatch(a: PenaltyStrategy, b: PenaltyStrategy, seed: number): MatchResult {
  const random = seededRandom(seed)
  const sides: Record<MatchSide, { strategy: PenaltyStrategy; state: SideState }> = {
    a: { strategy: a, state: { goals: 0, shotsTaken: 0, lastShot: null, lastSave: null } },
    b: { strategy: b, state: { goals: 0, shotsTaken: 0, lastShot: null, lastSave: null } },
  }
  const kicks: PenaltyKick[] = []

  const kick = (round: number, shooter: MatchSide) => {
    const keeper: MatchSide = shooter === 'a' ? 'b' : 'a'
    const s = sides[shooter].state
    const k = sides[keeper].state
    const index = s.shotsTaken
    const { side: shot, by: shotBy } = decide(sides[shooter].strategy, 'shoot', index, s, k, round)
    const { side: dive, by: diveBy } = decide(sides[keeper].strategy, 'save', index, k, s, round)
    const goal = shot !== dive ? true : shot === 'M' ? random() >= 0.5 : false
    s.shotsTaken++
    s.lastShot = shot
    k.lastSave = dive
    if (goal) s.goals++
    kicks.push({ round, shooter, shot, dive, goal, shotBy, diveBy })
  }

  for (let round = 1; round <= REGULAR_ROUNDS + EXTRA_ROUNDS; round++) {
    if (round > REGULAR_ROUNDS && sides.a.state.goals !== sides.b.state.goals) break
    const first: MatchSide = round % 2 === 1 ? 'a' : 'b'
    kick(round, first)
    kick(round, first === 'a' ? 'b' : 'a')
  }

  const goalsA = sides.a.state.goals
  const goalsB = sides.b.state.goals
  if (goalsA !== goalsB) return { goalsA, goalsB, winner: goalsA > goalsB ? 'a' : 'b', decidedBy: 'kicks', kicks }
  return { goalsA, goalsB, winner: random() < 0.5 ? 'a' : 'b', decidedBy: 'coin', kicks }
}

/** The school's sparring partner for one match: five shots and five dives drawn from the match's seed, no rules. */
export function houseStrategy(seed: number): PenaltyStrategy {
  // Another stream than the match's own (which starts from the same seed).
  const random = seededRandom((seed ^ 0x5bd1e995) >>> 0)
  const draw = () => Array.from({ length: REGULAR_ROUNDS }, () => PENALTY_SIDES[pick(random, 3)]!)
  return { shots: draw(), saves: draw() }
}

/** A student to pair: their number and their owner (the email they registered with; students of one owner never meet). */
export interface Entrant {
  studentId: number
  owner: string
}

/** One match of a pairing: two students, or a student (`a`) and the sparring partner (`b` null), in round `round`. */
export interface Pairing {
  round: number
  a: number
  b: number | null
}

/**
 * Pairs the day's entrants (the whole school together): `rounds` rounds, each entrant playing once in each. In each round the entrants
 * are put in an order drawn from `random`, and each one still unpaired, in that order, meets the first after them who
 * is unpaired, of another owner and not met yet; failing that, of another owner (a repeat); failing that, the sparring
 * partner. So an odd count, or entrants of one owner only, leaves the last with the sparring partner. The order is the
 * entrants sorted by student number before the draws, so the same entrants and draws give the same pairs.
 */
export function pairEntrants(entrants: readonly Entrant[], rounds: number, random: () => number): Pairing[] {
  const sorted = [...entrants].sort((x, y) => x.studentId - y.studentId)
  const met = new Set<string>()
  const key = (x: number, y: number) => (x < y ? `${x}:${y}` : `${y}:${x}`)
  const out: Pairing[] = []
  for (let round = 1; round <= rounds; round++) {
    const order = [...sorted]
    // Fisher–Yates, from the end.
    for (let i = order.length - 1; i > 0; i--) {
      const j = pick(random, i + 1)
      ;[order[i], order[j]] = [order[j]!, order[i]!]
    }
    const paired = new Set<number>()
    for (let i = 0; i < order.length; i++) {
      const me = order[i]!
      if (paired.has(me.studentId)) continue
      paired.add(me.studentId)
      const rest = order.slice(i + 1).filter((o) => !paired.has(o.studentId) && o.owner !== me.owner)
      const other = rest.find((o) => !met.has(key(me.studentId, o.studentId))) ?? rest[0]
      if (other === undefined) {
        out.push({ round, a: me.studentId, b: null })
        continue
      }
      paired.add(other.studentId)
      met.add(key(me.studentId, other.studentId))
      out.push({ round, a: me.studentId, b: other.studentId })
    }
  }
  return out
}
