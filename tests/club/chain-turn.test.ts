import { describe, expect, test } from 'vitest'
import { afterDay, isReplaceDay, nextInTurn, nextTopicPosition, type TurnDay, type TurnState } from '../../src/club/chain-turn.js'
import { poemTopic, type ChainTopic, type PoetryBank } from '../../src/club/poetry-bank.js'

// The chain topics in turn, as both the club and the admin's plan work them out: a day set in place of its topic keeps
// the days after it where they were; one set as a day of its own moves them on a day; a topic put aside is never taken
// again, in any shape; a topic set by hand is passed over the next time the turn comes to it, once.

const ci = (topic: string): ChainTopic => ({ topic, chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] })
const poem = (topic: string) => poemTopic(topic, 7, 'jueju')
const bank = (...topics: ChainTopic[]): PoetryBank => ({ poemle: [], topics })
const FIVE = bank(...['甲', '乙', '丙', '丁', '戊'].map(poem))

type Step = 'turn' | { insert: string } | { replace: string } | { old: string }

/** The topics of the days, a day after the one at the start (甲, the first line), as the club or the plan sets them. */
function walk(b: PoetryBank, steps: Step[], from: Partial<TurnState> = {}): string[] {
  let state: TurnState = { cursor: { previous: b.topics[0]!, position: 0 }, banned: new Set(), pending: new Map(), ...from }
  const said: string[] = []
  for (const step of steps) {
    let day: TurnDay
    const plain = { setByAdmin: false, kind: null, replacedTopic: null, skippedTopics: [] as string[] }
    if (step === 'turn') {
      const { position, skipped } = nextInTurn(b, state, `2026-12-${String(said.length + 1).padStart(2, '0')}`)
      day = { ...b.topics[position]!, lineChars: [...b.topics[position]!.lineChars], position, ...plain, skippedTopics: skipped }
    } else if ('replace' in step) {
      // As the admin does: the day takes the place the turn gives it, and puts its topic aside.
      const { position, skipped } = nextInTurn(b, state, '2026-12-01')
      const replaced = b.topics[position]!.topic
      state = { ...state, banned: new Set([...state.banned, replaced]) }
      day = { ...poem(step.replace), lineChars: [7, 7, 7, 7], position, setByAdmin: true, kind: 'replace', replacedTopic: replaced, skippedTopics: skipped }
    } else {
      const words = 'insert' in step ? step.insert : step.old
      day = { ...poem(words), lineChars: [7, 7, 7, 7], position: null, ...plain, setByAdmin: true, kind: 'insert' in step ? 'insert' : null }
    }
    said.push(day.topic)
    state = afterDay(b, state, day)
  }
  return said
}

describe('the chain topics in turn', () => {
  test('each day takes the line after the day before, from the start again after the last', () => {
    expect(walk(FIVE, ['turn', 'turn', 'turn', 'turn', 'turn', 'turn'])).toEqual(['乙', '丙', '丁', '戊', '甲', '乙'])
  })

  test('a day set as an insert moves the topic it would have had, and all after it, on a day', () => {
    expect(walk(FIVE, ['turn', { insert: '春节' }, 'turn', 'turn'])).toEqual(['乙', '春节', '丙', '丁'])
  })

  test('a day set in place of its topic keeps the days after it where they were, and its topic is never taken again', () => {
    expect(walk(FIVE, ['turn', { replace: '显卡' }, 'turn', 'turn', 'turn', 'turn', 'turn', 'turn'])).toEqual(['乙', '显卡', '丁', '戊', '甲', '乙', '丁', '戊'])
  })

  test('a day set before the kinds came is an insert', () => {
    expect(walk(FIVE, ['turn', { old: '春节' }, 'turn'])).toEqual(['乙', '春节', '丙'])
    expect(isReplaceDay({ setByAdmin: true, kind: null, position: null })).toBe(false)
    // A replace an older version wrote over (no place any more) is not one either.
    expect(isReplaceDay({ setByAdmin: true, kind: 'replace', position: null })).toBe(false)
  })

  test('a topic put aside is passed over in every shape it has in the file', () => {
    const b = bank(poem('甲'), poem('乙'), ci('乙'), poem('丙'), ci('丙'), poem('丁'))
    expect(walk(b, ['turn', 'turn', 'turn', 'turn'], { banned: new Set(['乙']) })).toEqual(['丙', '丙', '丁', '甲'])
    // Put aside on a day: its other shape a few lines later is passed over too.
    expect(walk(b, [{ replace: '显卡' }, 'turn', 'turn', 'turn', 'turn'])).toEqual(['显卡', '丙', '丙', '丁', '甲'])
  })

  test('a topic set by hand is passed over the next time the turn comes to it, and only that once', () => {
    expect(walk(FIVE, [{ insert: '丁' }, 'turn', 'turn', 'turn', 'turn', 'turn', 'turn', 'turn'])).toEqual(['丁', '乙', '丙', '戊', '甲', '乙', '丙', '丁'])
    // Set in place of a day, the same.
    expect(walk(FIVE, ['turn', { replace: '丁' }, 'turn', 'turn', 'turn', 'turn', 'turn'])).toEqual(['乙', '丁', '戊', '甲', '乙', '丁', '戊'])
    // In all its shapes on that day, the lines of it right after one another.
    const b = bank(poem('甲'), poem('乙'), poem('丁'), ci('丁'), poem('戊'))
    expect(walk(b, [{ insert: '丁' }, 'turn', 'turn', 'turn', 'turn', 'turn', 'turn'])).toEqual(['丁', '乙', '戊', '甲', '乙', '丁', '丁'])
  })

  test('the day that passes a topic over keeps it, so the days after can tell it was passed over', () => {
    const state: TurnState = { cursor: { previous: FIVE.topics[0]!, position: 0 }, banned: new Set(['乙']), pending: new Map([['丙', 0]]) }
    expect(nextInTurn(FIVE, state, '2026-12-01')).toEqual({ position: 3, skipped: ['丙'] })
  })

  test('a topic set by hand that is not in the file is forgotten after a whole turn of days', () => {
    let state: TurnState = { cursor: { previous: FIVE.topics[0]!, position: 0 }, banned: new Set(), pending: new Map([['春节', 0]]) }
    for (let i = 0; i < 4; i++) {
      const { position, skipped } = nextInTurn(FIVE, state, '2026-12-01')
      state = afterDay(FIVE, state, { ...FIVE.topics[position]!, position, setByAdmin: false, kind: null, replacedTopic: null, skippedTopics: skipped })
    }
    expect(state.pending.has('春节')).toBe(true)
    const { position } = nextInTurn(FIVE, state, '2026-12-01')
    state = afterDay(FIVE, state, { ...FIVE.topics[position]!, position, setByAdmin: false, kind: null, replacedTopic: null, skippedTopics: [] })
    expect(state.pending.has('春节')).toBe(false)
  })

  test('with every line passed over, the turn takes the ones set by hand again, then the ones put aside: it never stops', () => {
    const cursor = { previous: FIVE.topics[0]!, position: 0 }
    const all = new Set(['甲', '乙', '丙', '丁', '戊'])
    expect(nextInTurn(FIVE, { cursor, banned: new Set(['甲', '乙', '丁', '戊']), pending: new Map([['丙', 0]]) }, '2026-12-01')).toEqual({ position: 2, skipped: [] })
    expect(nextInTurn(FIVE, { cursor, banned: all, pending: new Map() }, '2026-12-01')).toEqual({ position: 1, skipped: [] })
    expect(nextInTurn(FIVE, { cursor, banned: all, pending: new Map([['乙', 0]]) }, '2026-12-01')).toEqual({ position: 1, skipped: [] })
    // The turn came to it after all: no longer waiting to be passed over.
    const state = afterDay(FIVE, { cursor, banned: all, pending: new Map([['乙', 0]]) }, { ...poem('乙'), position: 1, setByAdmin: false, kind: null, replacedTopic: null, skippedTopics: [] })
    expect(state.pending.size).toBe(0)
  })

  test('the day after a replace goes on from the topic it put aside, found by its words where the file has it now', () => {
    expect(nextTopicPosition(FIVE, '乙', 1)).toBe(2)
    // Lines added above: found further down.
    expect(nextTopicPosition(bank(poem('新'), ...FIVE.topics), '乙', 1)).toBe(3)
    // Taken out of the file: the line now at its place is the one after it.
    expect(nextTopicPosition(bank(poem('甲'), poem('丙'), poem('丁')), '乙', 1)).toBe(1)
  })
})
