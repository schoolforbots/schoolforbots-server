import { Value } from 'typebox/value'
import { describe, expect, test } from 'vitest'
import {
  houseStrategy,
  pairEntrants,
  playMatch,
  seededRandom,
  type Entrant,
  type PenaltyStrategy,
} from '../../src/club/penalties.js'
import { PenaltyStrategy as PenaltyStrategySchema } from '../../src/protocol/activities.js'

// The penalty shoot-out as pure functions: one match from two strategies and a seed, and a day's pairing.

const all = (side: 'L' | 'M' | 'R'): PenaltyStrategy => ({ shots: [side, side, side, side, side], saves: [side, side, side, side, side] })

/** A seed whose first draw lands in the half asked for: below 0.5 (`low`) or not. */
function seedWithFirstDraw(low: boolean): number {
  for (let seed = 0; ; seed++) if (seededRandom(seed)() < 0.5 === low) return seed
}

describe('a match', () => {
  test('the same strategies and seed give the same result', () => {
    const a: PenaltyStrategy = { shots: ['L', 'M', 'R', 'M', 'L'], saves: ['M', 'M', 'L', 'R', 'M'], rules: [{ when: 'behind', shoot: 'M' }] }
    const b: PenaltyStrategy = { shots: ['M', 'M', 'R', 'L', 'R'], saves: ['M', 'L', 'M', 'R', 'M'] }
    for (const seed of [0, 1, 42, 2 ** 32 - 1]) expect(playMatch(a, b, seed)).toEqual(playMatch(a, b, seed))
  })

  test('a keeper on the shooter\'s side saves, on another side lets it in; A shoots first in odd rounds, B in even', () => {
    // A always shoots L, B always dives L: A never scores. B always shoots R, A always dives L: B always scores.
    const a: PenaltyStrategy = { shots: ['L', 'L', 'L', 'L', 'L'], saves: ['L', 'L', 'L', 'L', 'L'] }
    const b: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['L', 'L', 'L', 'L', 'L'] }
    const r = playMatch(a, b, 7)
    expect([r.goalsA, r.goalsB, r.winner, r.decidedBy]).toEqual([0, 5, 'b', 'kicks'])
    expect(r.kicks).toHaveLength(10)
    expect(r.kicks.map((k) => `${k.round}${k.shooter}`)).toEqual(['1a', '1b', '2b', '2a', '3a', '3b', '4b', '4a', '5a', '5b'])
    expect(r.kicks.filter((k) => k.shooter === 'a').every((k) => !k.goal && k.shot === 'L' && k.dive === 'L')).toBe(true)
    expect(r.kicks.filter((k) => k.shooter === 'b').every((k) => k.goal && k.shot === 'R' && k.dive === 'L')).toBe(true)
  })

  test('both in the middle: saved or in by the seed, half and half', () => {
    const r = playMatch(all('M'), all('M'), 1)
    expect(r.kicks.slice(0, 10).every((k) => k.shot === 'M' && k.dive === 'M')).toBe(true)
    const goals = Array.from({ length: 400 }, (_, seed) => playMatch(all('M'), all('M'), seed).kicks[0]!.goal)
    const share = goals.filter(Boolean).length / goals.length
    expect(share).toBeGreaterThan(0.4)
    expect(share).toBeLessThan(0.6)
    // The first kick's draw is the seed's first: below 0.5 saves it.
    expect(playMatch(all('M'), all('M'), seedWithFirstDraw(true)).kicks[0]!.goal).toBe(false)
    expect(playMatch(all('M'), all('M'), seedWithFirstDraw(false)).kicks[0]!.goal).toBe(true)
  })

  test('level after five: extra rounds, the lists read again from the start, until a round ends with one side ahead', () => {
    // One side ahead after five: no extra rounds.
    const a: PenaltyStrategy = { shots: ['L', 'R', 'R', 'R', 'R'], saves: ['L', 'L', 'L', 'L', 'L'] }
    const b: PenaltyStrategy = { shots: ['L', 'L', 'L', 'L', 'L'], saves: ['R', 'R', 'R', 'R', 'R'] }
    const r = playMatch(a, b, 3)
    // Five rounds: A's first shot (L against R) goes in; the rest are saved. So A leads 1-0 after five.
    expect([r.goalsA, r.goalsB]).toEqual([1, 0])
    expect(r.kicks).toHaveLength(10)

    const c: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['L', 'L', 'L', 'L', 'R'] }
    const d: PenaltyStrategy = { shots: ['L', 'L', 'L', 'L', 'R'], saves: ['R', 'R', 'R', 'R', 'R'] }
    // Five rounds all saved but D's fifth (R against C's fifth dive R: saved too). Level 0-0. Round 6: C shoots
    // shots[0] = R against D's saves[0] = R, saved; D shoots shots[0] = L against C's saves[0] = L, saved. And so on:
    // level after the extra rounds: a draw, with no winner, whatever the seed.
    const level = playMatch(c, d, 5)
    expect([level.goalsA, level.goalsB, level.winner, level.decidedBy]).toEqual([0, 0, null, 'draw'])
    expect(level.kicks).toHaveLength(20)
    expect(level.kicks.at(-1)!.round).toBe(10)
    for (let seed = 0; seed < 20; seed++) expect(playMatch(c, d, seed)).toEqual(level)

    // The extra rounds end at the first round with one side ahead.
    const e: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['R', 'R', 'R', 'R', 'R'] }
    const f: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['R', 'R', 'R', 'R', 'R'], rules: [{ when: 'extraRounds', save: 'L' }] }
    const sd = playMatch(e, f, 9)
    // Round 6 is even: B (f) shoots first, saved; A (e) shoots R against f's extra-round dive L: in.
    expect([sd.goalsA, sd.goalsB, sd.winner, sd.decidedBy]).toEqual([1, 0, 'a', 'kicks'])
    expect(sd.kicks.at(-1)).toEqual({ round: 6, shooter: 'a', shot: 'R', dive: 'L', goal: true, shotBy: { list: 1 }, diveBy: { rule: 1 } })
    expect(sd.kicks).toHaveLength(12)
  })

  test('the seed is drawn from only for kicks where both chose M: a match plays out as it always has', () => {
    // Known results for both sides all M (one draw a kick): seed 5 is won 5-4 by A in round 7, seed 132 is level 7-7
    // after the ten rounds. The goals, in kick order, as this seed has always given them.
    const won = playMatch(all('M'), all('M'), 5)
    expect([won.goalsA, won.goalsB, won.winner, won.decidedBy]).toEqual([5, 4, 'a', 'kicks'])
    expect(won.kicks.map((k) => (k.goal ? 1 : 0)).join('')).toBe('11010110101110')
    const draw = playMatch(all('M'), all('M'), 132)
    expect([draw.goalsA, draw.goalsB, draw.winner, draw.decidedBy]).toEqual([7, 7, null, 'draw'])
    expect(draw.kicks.map((k) => (k.goal ? 1 : 0)).join('')).toBe('00111101011111001111')
    // One draw a both-M kick, and nothing after: the seed's next draw is the 21st.
    const random = seededRandom(132)
    expect(draw.kicks.map(() => (random() >= 0.5 ? 1 : 0)).join('')).toBe('00111101011111001111')
  })

  test('each kick says what chose the shot and the dive: the first rule that holds, numbered among all the rules, or else the list entry', () => {
    // A shoots R and B dives R: saved, so the score stays level for both sides' rules.
    const a: PenaltyStrategy = {
      shots: ['L', 'L', 'L', 'L', 'L'],
      saves: ['M', 'M', 'M', 'M', 'M'],
      rules: [
        { when: 'level', save: 'L' }, // rule 1: A's dive while level
        { when: 'level', shoot: 'R' }, // rule 2: A's shot while level
        { when: 'level', shoot: 'M' }, // rule 3: holds too, but rule 2 comes first
      ],
    }
    const b: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['R', 'R', 'R', 'R', 'R'] }
    const [first, second] = playMatch(a, b, 5).kicks
    expect(first).toEqual({ round: 1, shooter: 'a', shot: 'R', dive: 'R', goal: false, shotBy: { rule: 2 }, diveBy: { list: 1 } })
    // B shoots R past A's rule-1 dive to L: B leads, so A's level rules stop holding.
    expect(second).toEqual({ round: 1, shooter: 'b', shot: 'R', dive: 'L', goal: true, shotBy: { list: 1 }, diveBy: { rule: 1 } })
    const third = playMatch(a, b, 5).kicks[2]!
    expect(third).toMatchObject({ round: 2, shooter: 'b', shotBy: { list: 2 }, diveBy: { list: 2 } })
  })

  test('from the lists, the entry used: the nth shot of a side and the dive against it, read again from 1 in the extra rounds', () => {
    // Every kick saved: ten rounds, then a draw.
    const r = playMatch(all('L'), all('L'), 9)
    expect(r.kicks).toHaveLength(20)
    for (const side of ['a', 'b'] as const) {
      const entries = r.kicks.filter((k) => k.shooter === side).map((k) => [k.shotBy, k.diveBy])
      expect(entries).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4, 5].map((n) => [{ list: n }, { list: n }]))
    }
  })

  test('the sparring partner has no rules: its shots and dives always come from its lists', () => {
    const a: PenaltyStrategy = { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'], rules: [{ when: 'behind', shoot: 'M' }] }
    for (const seed of [0, 1, 42, 2 ** 32 - 1]) {
      for (const k of playMatch(a, houseStrategy(seed), seed).kicks) expect(k.shooter === 'b' ? k.shotBy : k.diveBy).toHaveProperty('list')
    }
  })

  test('the first rule that holds for the role decides, before the lists', () => {
    // B reads A's last shot: A always shoots L after the first, so B dives L from A's second shot on.
    const a: PenaltyStrategy = { shots: ['L', 'L', 'L', 'L', 'L'], saves: ['R', 'R', 'R', 'R', 'R'] }
    const b: PenaltyStrategy = {
      shots: ['L', 'L', 'L', 'L', 'L'],
      saves: ['R', 'R', 'R', 'R', 'R'],
      rules: [
        { when: 'opponentLastShot', is: 'L', shoot: 'M' }, // a shooting rule: never used to dive
        { when: 'opponentLastShot', is: 'L', save: 'L' },
        { when: 'opponentLastShot', is: 'L', save: 'R' }, // never reached
      ],
    }
    const r = playMatch(a, b, 11)
    const aShots = r.kicks.filter((k) => k.shooter === 'a')
    expect(aShots.map((k) => k.dive)).toEqual(['R', 'L', 'L', 'L', 'L'])
    expect(aShots.map((k) => k.goal)).toEqual([true, false, false, false, false])
    // B's own shots: A's last shot is always L by then, so its shooting rule holds each time.
    expect(r.kicks.filter((k) => k.shooter === 'b').map((k) => k.shot)).toEqual(['M', 'M', 'M', 'M', 'M'])
  })

  test('behind, ahead and level compare the goals before the kick; opponentLastSave reads the other side\'s last dive', () => {
    const a: PenaltyStrategy = { shots: ['R', 'R', 'R', 'R', 'R'], saves: ['L', 'L', 'L', 'L', 'L'], rules: [{ when: 'ahead', shoot: 'L' }] }
    const b: PenaltyStrategy = {
      shots: ['L', 'L', 'L', 'L', 'L'],
      saves: ['L', 'L', 'L', 'L', 'L'],
      rules: [{ when: 'behind', save: 'R' }, { when: 'opponentLastSave', is: 'L', shoot: 'R' }],
    }
    const r = playMatch(a, b, 13)
    // 1a: level, A shoots R, B dives L (level): in, 1-0. 1b: A dived L before? No dive yet: B shoots L, A dives L: saved.
    // 2b: A's last dive was L: B shoots R, A dives L: in, 1-1. 2a: level, A shoots R, B dives L: in, 2-1.
    expect(r.kicks.slice(0, 4)).toMatchObject([
      { round: 1, shooter: 'a', shot: 'R', dive: 'L', goal: true },
      { round: 1, shooter: 'b', shot: 'L', dive: 'L', goal: false },
      { round: 2, shooter: 'b', shot: 'R', dive: 'L', goal: true },
      { round: 2, shooter: 'a', shot: 'R', dive: 'L', goal: true },
    ])
    // 3a: A ahead 2-1 shoots L; B behind dives R: in.
    expect(r.kicks[4]).toMatchObject({ round: 3, shooter: 'a', shot: 'L', dive: 'R', goal: true })
  })

  test('the strategy schema takes five and five and up to five rules from the closed vocabulary, nothing else', () => {
    const ok = { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'], rules: [{ when: 'opponentLastShot', is: 'L', save: 'L' }, { when: 'level', shoot: 'M' }] }
    expect(Value.Check(PenaltyStrategySchema, ok)).toBe(true)
    expect(Value.Check(PenaltyStrategySchema, { shots: ok.shots, saves: ok.saves })).toBe(true)
    for (const bad of [
      { ...ok, shots: ['L', 'M', 'R', 'L'] },
      { ...ok, saves: ['L', 'M', 'R', 'L', 'M', 'R'] },
      { ...ok, shots: ['L', 'M', 'R', 'L', 'X'] },
      { ...ok, rules: Array(6).fill({ when: 'level', shoot: 'M' }) },
      { ...ok, rules: [{ when: 'level', shoot: 'M', save: 'L' }] },
      { ...ok, rules: [{ when: 'level' }] },
      { ...ok, rules: [{ when: 'opponentLastShot', save: 'L' }] },
      { ...ok, rules: [{ when: 'behind', is: 'L', save: 'L' }] },
      { ...ok, rules: [{ when: 'always', save: 'L' }] },
      { ...ok, code: 'return "L"' },
    ]) {
      expect(Value.Check(PenaltyStrategySchema, bad)).toBe(false)
    }
  })

  test('the sparring partner\'s strategy comes from the seed, a valid strategy without rules', () => {
    expect(houseStrategy(5)).toEqual(houseStrategy(5))
    expect(Value.Check(PenaltyStrategySchema, houseStrategy(5))).toBe(true)
    const all20 = new Set(Array.from({ length: 20 }, (_, i) => JSON.stringify(houseStrategy(i))))
    expect(all20.size).toBeGreaterThan(15)
  })
})

describe('the pairing', () => {
  const entrants = (n: number, owner = (i: number) => `o${i}`): Entrant[] => Array.from({ length: n }, (_, i) => ({ studentId: i + 1, owner: owner(i + 1) }))
  const count = (pairs: ReturnType<typeof pairEntrants>, id: number) => pairs.filter((p) => p.a === id || p.b === id).length

  test('each entrant plays once a round; the same entrants and draws give the same pairs, whatever their order', () => {
    const list = entrants(6)
    const pairs = pairEntrants(list, 3, seededRandom(1))
    for (const e of list) expect(count(pairs, e.studentId)).toBe(3)
    expect(pairs.every((p) => p.b !== null)).toBe(true)
    expect(pairEntrants([...list].reverse(), 3, seededRandom(1))).toEqual(pairs)
    expect(pairEntrants(list, 3, seededRandom(2))).not.toEqual(pairs)
  })

  test('no pair twice while it can be helped', () => {
    const pairs = pairEntrants(entrants(8), 3, seededRandom(3))
    const keys = pairs.map((p) => [p.a, p.b].sort().join(':'))
    expect(new Set(keys).size).toBe(keys.length)
  })

  test('an odd count leaves one a round with the sparring partner', () => {
    const pairs = pairEntrants(entrants(5), 3, seededRandom(4))
    for (let round = 1; round <= 3; round++) expect(pairs.filter((p) => p.round === round && p.b === null)).toHaveLength(1)
    for (const e of entrants(5)) expect(count(pairs, e.studentId)).toBe(3)
    expect(pairEntrants(entrants(1), 3, seededRandom(4))).toEqual([
      { round: 1, a: 1, b: null },
      { round: 2, a: 1, b: null },
      { round: 3, a: 1, b: null },
    ])
  })

  test('students of one owner never meet; with only them left, the sparring partner', () => {
    // 1, 2 and 3 are of one owner, 4 of another.
    const list = entrants(4, (i) => (i <= 3 ? 'same' : 'other'))
    for (const seed of [1, 2, 3, 4, 5]) {
      const pairs = pairEntrants(list, 3, seededRandom(seed))
      for (const p of pairs) if (p.b !== null) expect([p.a, p.b]).toContain(4)
      for (const e of list) expect(count(pairs, e.studentId)).toBe(3)
    }
    expect(pairEntrants(entrants(2, () => 'same'), 1, seededRandom(1)).every((p) => p.b === null)).toBe(true)
  })

  test('a repeat when there is nobody new of another owner', () => {
    const pairs = pairEntrants(entrants(2), 3, seededRandom(1))
    expect(pairs.map((p) => [p.a, p.b].sort())).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ])
  })
})
