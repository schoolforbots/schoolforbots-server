import type { Kysely } from 'kysely'
import type { ChainDaysTable, Database } from '../shared/schema.js'
import type { ChainTopic, PoetryBank } from './poetry-bank.js'

// The chain topics in turn: which line of `chain-topics.txt` a day not fixed yet takes. The club (`chainTopicOf`, when
// a day is first asked for) and the admin's plan (the days ahead as they would be) both go by this file, so what the
// plan shows is what the club then sets.
//
// - Each day of the turn takes the line after the one of the last day of the turn before it (`nextTopicPosition`);
//   with no such day, the line the date gives (`firstTopicPosition`).
// - A day set in the admin as `replace` is a day of the turn: it keeps the place of the topic it put aside, and the day
//   after goes on from there. One set as `insert` (or before the kinds came) takes no part in the turn.
// - A topic is its words alone: 显卡 as a jueju and as a ci are the same topic.
// - A topic put aside by a `replace` (`chain_topic_bans`) is never taken again, in any shape.
// - A topic set in the admin (either way) is passed over the next time the turn comes to it, once. It is forgotten
//   after a whole turn of days without coming to it (it is not in the file then).
// - When every line would be passed over, the turn takes the topics that were set by hand again, then the ones put
//   aside too: it never stops.

/**
 * Where in the topics a day's topic is when there is no day before it to go on from (the first day after this came):
 * the topics in turn, one a day, counted from 1970-01-01, as all days were before.
 */
export function firstTopicPosition(bank: PoetryBank, date: string): number {
  const day = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000)
  return ((day % bank.topics.length) + bank.topics.length) % bank.topics.length
}

const sameTopic = (a: ChainTopic, b: ChainTopic): boolean =>
  a.topic === b.topic && a.form === b.form && a.chars === b.chars && a.cipai === b.cipai

/**
 * Where the topic after `previous` is, `previous` having been at `position` in the topics then: the line after it,
 * found where it is now (the one at `position` if it is still there, else the first like it), from the start again
 * after the last. Taken out of the file, the line now at `position` is the one that came after it. `previous` given as
 * words alone (the topic a `replace` day put aside) is found by its words.
 */
export function nextTopicPosition(bank: PoetryBank, previous: ChainTopic | string, position: number): number {
  const n = bank.topics.length
  const like = typeof previous === 'string' ? (t: ChainTopic) => t.topic === previous : (t: ChainTopic) => sameTopic(t, previous)
  const at = bank.topics[position] !== undefined && like(bank.topics[position]!) ? position : bank.topics.findIndex(like)
  return at === -1 ? position % n : (at + 1) % n
}

/** Where the turn stands before a day. */
export interface TurnState {
  /** The last day of the turn: its topic (words alone for a `replace` day) and its place; null when there is none. */
  cursor: { previous: ChainTopic | string; position: number } | null
  /** The topics never to be taken. */
  banned: ReadonlySet<string>
  /** The topics set by hand, to be passed over the next time the turn comes to them: how many days of the turn since. */
  pending: ReadonlyMap<string, number>
}

/** A day as the turn reads it: a row of `chain_days`, or a day the plan works out. */
export type TurnDay = Pick<ChainDaysTable, 'topic' | 'chars' | 'form' | 'cipai' | 'position' | 'kind' | 'replacedTopic'> & {
  lineChars: readonly number[]
  setByAdmin: boolean
  skippedTopics: readonly string[]
}

/** A day set in the admin in place of the topic of its turn (one that came before the kinds is an `insert`). */
export const isReplaceDay = (day: Pick<TurnDay, 'setByAdmin' | 'kind' | 'position'>): boolean =>
  day.setByAdmin && day.kind === 'replace' && day.position !== null

/** The topic of the turn for a day not fixed yet, where it is, and the topics passed over as set by hand. */
export function nextInTurn(bank: PoetryBank, state: TurnState, date: string): { position: number; skipped: string[] } {
  const n = bank.topics.length
  const start = state.cursor === null ? firstTopicPosition(bank, date) : nextTopicPosition(bank, state.cursor.previous, state.cursor.position)
  for (const passOver of [{ banned: true, pending: true }, { banned: true, pending: false }]) {
    const skipped: string[] = []
    for (let i = 0; i < n; i++) {
      const position = (start + i) % n
      const words = bank.topics[position]!.topic
      if (passOver.banned && state.banned.has(words)) continue
      // A topic set by hand is passed over on this day in all its shapes, so a line of it right after is too.
      if (passOver.pending && (state.pending.has(words) || skipped.includes(words))) {
        if (!skipped.includes(words)) skipped.push(words)
        continue
      }
      return { position, skipped }
    }
  }
  return { position: start, skipped: [] }
}

/** Where the turn stands after a day, fixed or worked out. */
export function afterDay(bank: PoetryBank, state: TurnState, day: TurnDay): TurnState {
  const replace = isReplaceDay(day)
  const inTurn = replace || (!day.setByAdmin && day.position !== null)
  let cursor = state.cursor
  let pending = state.pending
  if (inTurn) {
    const next = new Map<string, number>()
    for (const [words, days] of pending) if (days + 1 < bank.topics.length) next.set(words, days + 1)
    for (const words of day.skippedTopics) next.delete(words)
    // The turn came to it after all (every other line passed over): done with.
    if (!replace) next.delete(day.topic)
    pending = next
    cursor = { previous: replace ? (day.replacedTopic ?? '') : topicOf(day), position: day.position! }
  }
  if (day.setByAdmin) pending = new Map([...pending, [day.topic, 0]])
  return { cursor, banned: state.banned, pending }
}

export const topicOf = (r: Pick<TurnDay, 'topic' | 'chars' | 'form' | 'cipai' | 'lineChars'>): ChainTopic => ({
  topic: r.topic,
  chars: r.chars as 5 | 7 | null,
  form: r.form,
  cipai: r.cipai,
  lineChars: r.lineChars,
})

const TURN_COLUMNS = ['date', 'topic', 'chars', 'form', 'cipai', 'lineChars', 'position', 'setByAdmin', 'kind', 'replacedTopic', 'skippedTopics'] as const

/** Where the turn stands before `date`: every day before it, in order, and the topics put aside as they are now. */
export async function turnBefore(db: Kysely<Database>, bank: PoetryBank, date: string): Promise<TurnState> {
  const days = await db.selectFrom('chainDays').select(TURN_COLUMNS).where('date', '<', date).orderBy('date').execute()
  let state: TurnState = { cursor: null, banned: await bannedTopics(db), pending: new Map() }
  for (const day of days) state = afterDay(bank, state, day)
  return state
}

export async function bannedTopics(db: Kysely<Database>): Promise<Set<string>> {
  return new Set((await db.selectFrom('chainTopicBans').select('topic').execute()).map((r) => r.topic))
}
