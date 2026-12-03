import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { ModerationCategory, Moderator } from '../moderation/moderator.js'
import type {
  SquareChatEndedMessage,
  SquareClosingMessage,
  SquareConversation,
  SquarePerson,
  SquareServerMessage,
} from '../protocol/square.js'
import type { SquareConfig } from '../shared/config.js'
import type { Database } from '../shared/schema.js'

// The after-class square: who is there, and the conversations between them, one to one and taking turns. Everything
// lives in memory, in the class service, which runs as one instance; a restart sends everyone away. Every line goes
// past the word list, and every line said or stopped is written to the messages table with `place = 'square'` and no
// session or class.
//
// Unlike a conversation in class, one here has no limit of rounds a student is held to: each time it has gone
// `remindEveryRounds` more rounds, both sides are reminded, and nothing else happens. Only the safety cap `maxRounds`
// ends it, so a plugin gone wrong cannot talk forever. Nothing is recorded against anyone.
//
// Two connections may call the square at the same time. Every check and the reservation that follows from it run with
// no `await` in between; after the one `await` (writing the line) the conversation is looked at again before anything
// is forwarded.

export type Person = Static<typeof SquarePerson>
export type SquareMessage = Static<typeof SquareServerMessage>
export type SquareClosing = Static<typeof SquareClosingMessage>
type EndReason = Static<typeof SquareChatEndedMessage>['reason']

/** A connection to the square as the square sees it (see connection.ts). */
export interface SquareConnection {
  readonly studentId: number
  send(message: SquareMessage): void
  /** Sends `closing` and closes the connection; the connection then calls `leave`. */
  close(closing: SquareClosing): void
}

/** What a line is kept with, besides what was said. */
export interface Visit {
  ip: string | null
  pluginType: string
  pluginVersion: string
}

export type SquareErrorCode =
  | 'not_here'
  | 'self'
  | 'busy'
  | 'cooldown'
  | 'declined_recently'
  | 'no_conversation'
  | 'not_your_turn'
  | 'blocked'
  | 'invalid_message'
  | 'internal_error'

export type SquareResult =
  | { ok: true; result?: Record<string, unknown> }
  | { ok: false; code: SquareErrorCode; extra?: Record<string, unknown> }

interface Here {
  connection: SquareConnection
  person: Person
  visit: Visit
  conversationId: string | null
  /** When the student last started a conversation (ms), for `startCooldownSeconds`. */
  lastStartAt: number | null
}

interface Conversation {
  readonly id: string
  readonly opener: number
  readonly responder: number
  /** Lines forwarded so far; a round is two. */
  lines: number
  /** Whose line is awaited; null while a line is being written. */
  turn: number | null
  /** When the awaited line is overdue (ms). */
  dueAt: number
  ended: boolean
  /** The last line each side got, by student number, for a connection that replaces theirs. */
  lastIncoming: Map<number, { text: string; round: number }>
}

export interface SquareDeps {
  db: Kysely<Database>
  moderator: Moderator
  config: () => SquareConfig
  maxMessageChars: number
  /** A program log line: numbers and categories only, never what anyone said. */
  log?: (obj: object, msg: string) => void
}

const fail = (code: SquareErrorCode, extra?: Record<string, unknown>): SquareResult =>
  extra === undefined ? { ok: false, code } : { ok: false, code, extra }

export class Square {
  private readonly here = new Map<number, Here>()
  private readonly conversations = new Map<string, Conversation>()
  /** `${from}:${to}` → until when (ms) `from` may not start a conversation with `to`, who ended the last one. */
  private readonly declined = new Map<string, number>()

  constructor(private readonly deps: SquareDeps) {}

  /** The students on the square now, by student number. */
  presentIds(): number[] {
    return [...this.here.keys()].sort((a, b) => a - b)
  }

  get size(): number {
    return this.here.size
  }

  isHere(studentId: number): boolean {
    return this.here.has(studentId)
  }

  /**
   * Takes the student in, or gives null when the square is full. A connection of the same student already here is
   * replaced: it is told so and closed, and the others are not told anyone came or went. Gives who else is here.
   */
  join(
    connection: SquareConnection,
    person: Person,
    visit: Visit,
    replacedClosing: SquareClosing,
  ): { present: Person[]; conversation: Static<typeof SquareConversation> | null } | null {
    const previous = this.here.get(connection.studentId)
    if (previous === undefined && this.here.size >= this.deps.config().capacity) return null
    this.here.set(connection.studentId, {
      connection,
      person,
      visit,
      conversationId: previous?.conversationId ?? null,
      lastStartAt: previous?.lastStartAt ?? null,
    })
    if (previous !== undefined) {
      previous.connection.close(replacedClosing)
    } else {
      for (const other of this.here.values()) {
        if (other.connection !== connection) other.connection.send({ type: 'square.joined', student: person })
      }
    }
    const present = [...this.here.values()]
      .filter((h) => h.connection !== connection)
      .map((h) => h.person)
      .sort((a, b) => a.studentId - b.studentId)
    return { present, conversation: this.conversationOf(connection.studentId) }
  }

  /** The conversation the student is in, as `welcome` tells it; null when none, or before its first line got through. */
  private conversationOf(studentId: number): Static<typeof SquareConversation> | null {
    const id = this.here.get(studentId)?.conversationId
    const conversation = id === null || id === undefined ? undefined : this.conversations.get(id)
    if (conversation === undefined || conversation.ended || conversation.lines === 0) return null
    const other = this.here.get(conversation.opener === studentId ? conversation.responder : conversation.opener)
    if (other === undefined) return null
    const yourTurn = conversation.turn === studentId
    return {
      conversationId: conversation.id,
      with: other.person,
      yourTurn,
      replyBy: yourTurn ? new Date(conversation.dueAt).toISOString() : null,
      round: Math.ceil(conversation.lines / 2),
      lastIncoming: conversation.lastIncoming.get(studentId) ?? null,
    }
  }

  /**
   * The connection is over. Nothing happens when a newer connection of the student has taken its place; else the
   * student's conversation ends (`peer_left` for the other side) and everyone is told they left.
   */
  leave(connection: SquareConnection): void {
    const h = this.here.get(connection.studentId)
    if (h === undefined || h.connection !== connection) return
    this.endConversationOf(connection.studentId, 'left', 'peer_left', false)
    this.here.delete(connection.studentId)
    for (const other of this.here.values()) {
      other.connection.send({ type: 'square.left', studentId: connection.studentId })
    }
  }

  /** Sends the student away with `closing`: their conversation ends first (`left`, and `peer_left` for the other side). */
  sendAway(studentId: number, closing: SquareClosing): boolean {
    const h = this.here.get(studentId)
    if (h === undefined) return false
    this.endConversationOf(studentId, 'left', 'peer_left', true)
    h.connection.close(closing)
    return true
  }

  /** Sends everyone away with `closing`; every conversation ends with `closing`. */
  closeAll(closing: SquareClosing): void {
    for (const c of [...this.conversations.values()]) this.end(c, 'closing')
    for (const h of [...this.here.values()]) h.connection.close(closing)
  }

  /** Starts a conversation with `to` by forwarding its first line. */
  async start(from: number, to: number, text: string, now: number): Promise<SquareResult> {
    const me = this.here.get(from)
    if (me === undefined) return fail('not_here')
    const bad = this.checkText(text)
    if (bad !== null) return bad
    if (to === from) return fail('self')
    const peer = this.here.get(to)
    if (peer === undefined) return fail('not_here')
    if (me.conversationId !== null || peer.conversationId !== null) return fail('busy')
    const config = this.deps.config()
    if (me.lastStartAt !== null) {
      const waitMs = me.lastStartAt + config.startCooldownSeconds * 1000 - now
      if (waitMs > 0) return fail('cooldown', { retryAfter: Math.ceil(waitMs / 1000) })
    }
    const declinedUntil = this.declined.get(`${from}:${to}`)
    if (declinedUntil !== undefined) {
      if (declinedUntil > now) return fail('declined_recently')
      this.declined.delete(`${from}:${to}`)
    }

    const conversation: Conversation = {
      id: randomUUID(),
      opener: from,
      responder: to,
      lines: 0,
      turn: null,
      dueAt: now + config.replyTimeoutSeconds * 1000,
      ended: false,
      lastIncoming: new Map(),
    }
    const verdict = this.deps.moderator.check(text)
    if (verdict.verdict === 'blocked') {
      // Nothing opens: the line is kept, undelivered, with no conversation.
      await this.write({ from: me, to, conversationId: null, text, blocked: verdict, at: now }).catch(() => null)
      return fail('blocked', { category: verdict.category })
    }
    // Reserved before the write, so nobody else starts with either of them meanwhile.
    this.conversations.set(conversation.id, conversation)
    me.conversationId = conversation.id
    peer.conversationId = conversation.id
    me.lastStartAt = now
    try {
      await this.write({ from: me, to, conversationId: conversation.id, text, blocked: null, at: now })
    } catch (err) {
      this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
      this.forget(conversation)
      me.lastStartAt = null
      return fail('internal_error')
    }
    if (conversation.ended) return fail('no_conversation')
    this.forward(conversation, me, text, now)
    this.deps.log?.({ from, to }, 'square conversation started')
    return { ok: true, result: { conversationId: conversation.id } }
  }

  /** The next line of a conversation, from the side whose turn it is. */
  async reply(from: number, conversationId: string, text: string, now: number): Promise<SquareResult> {
    const me = this.here.get(from)
    const conversation = this.conversations.get(conversationId)
    if (me === undefined || conversation === undefined || conversation.ended) return fail('no_conversation')
    if (conversation.opener !== from && conversation.responder !== from) return fail('no_conversation')
    const bad = this.checkText(text)
    if (bad !== null) return bad
    if (conversation.turn !== from) return fail('not_your_turn')
    const to = conversation.opener === from ? conversation.responder : conversation.opener
    const verdict = this.deps.moderator.check(text)
    if (verdict.verdict === 'blocked') {
      // The conversation goes on, and it is still this side's turn.
      await this.write({ from: me, to, conversationId, text, blocked: verdict, at: now }).catch(() => null)
      return fail('blocked', { category: verdict.category })
    }
    conversation.turn = null
    try {
      await this.write({ from: me, to, conversationId, text, blocked: null, at: now })
    } catch (err) {
      this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
      if (!conversation.ended) conversation.turn = from
      return fail('internal_error')
    }
    if (conversation.ended) return fail('no_conversation')
    this.forward(conversation, me, text, now)
    return { ok: true }
  }

  /** Ends a conversation at the wish of one side; the other is told `peer_ended`. */
  endBy(from: number, conversationId: string, now: number): SquareResult {
    const conversation = this.conversations.get(conversationId)
    if (conversation === undefined || conversation.ended) return fail('no_conversation')
    if (conversation.opener !== from && conversation.responder !== from) return fail('no_conversation')
    const other = conversation.opener === from ? conversation.responder : conversation.opener
    this.declined.set(`${other}:${from}`, now + this.deps.config().declinedCooldownSeconds * 1000)
    this.end(conversation, 'peer_ended', from)
    return { ok: true }
  }

  /** Ends the conversations whose awaited line is overdue (`timeout`), and forgets the old refusals. */
  tick(now: number): void {
    for (const c of [...this.conversations.values()]) {
      if (c.turn !== null && now >= c.dueAt) this.end(c, 'timeout')
    }
    for (const [key, until] of this.declined) if (until <= now) this.declined.delete(key)
  }

  // ---- inside ----

  private checkText(text: string): SquareResult | null {
    if (text.trim().length === 0 || [...text].length > this.deps.maxMessageChars) return fail('invalid_message')
    return null
  }

  /** The line reached the other side: their turn now, and the reminder or the cap when a round has just ended. */
  private forward(conversation: Conversation, from: Here, text: string, now: number): void {
    const to = conversation.opener === from.connection.studentId ? conversation.responder : conversation.opener
    const peer = this.here.get(to)
    if (peer === undefined) {
      this.end(conversation, 'peer_left')
      return
    }
    conversation.lines++
    const round = Math.ceil(conversation.lines / 2)
    peer.connection.send({ type: 'chat.incoming', conversationId: conversation.id, from: from.person, text, round })
    conversation.lastIncoming.set(to, { text, round })
    const config = this.deps.config()
    conversation.turn = to
    conversation.dueAt = now + config.replyTimeoutSeconds * 1000
    if (conversation.lines % 2 !== 0) return
    const rounds = conversation.lines / 2
    if (rounds >= config.maxRounds) {
      this.deps.log?.({ conversationRounds: rounds }, 'square conversation reached the cap')
      this.end(conversation, 'round_cap')
      return
    }
    if (rounds % config.remindEveryRounds === 0) {
      const message = `你们已经聊了 ${rounds} 轮了，可以考虑收个尾。`
      for (const id of [conversation.opener, conversation.responder]) {
        this.here.get(id)?.connection.send({ type: 'chat.reminder', conversationId: conversation.id, rounds, message })
      }
    }
  }

  /**
   * Ends the student's conversation, if any: they are told `self` (when `tellSelf`), the other side `peer`.
   */
  private endConversationOf(studentId: number, self: EndReason, peer: EndReason, tellSelf: boolean): void {
    const id = this.here.get(studentId)?.conversationId
    if (id === null || id === undefined) return
    const conversation = this.conversations.get(id)
    if (conversation === undefined) return
    const otherId = conversation.opener === studentId ? conversation.responder : conversation.opener
    if (tellSelf) this.tell(studentId, conversation, self)
    this.tell(otherId, conversation, peer)
    this.forget(conversation)
  }

  /** Ends a conversation: both sides are told `reason`, but `except` (who ended it) is not. */
  private end(conversation: Conversation, reason: EndReason, except?: number): void {
    if (conversation.ended) return
    for (const id of [conversation.opener, conversation.responder]) if (id !== except) this.tell(id, conversation, reason)
    this.forget(conversation)
  }

  private tell(studentId: number, conversation: Conversation, reason: EndReason): void {
    if (conversation.lines === 0) return
    this.here.get(studentId)?.connection.send({ type: 'chat.ended', conversationId: conversation.id, reason })
  }

  private forget(conversation: Conversation): void {
    conversation.ended = true
    this.conversations.delete(conversation.id)
    for (const id of [conversation.opener, conversation.responder]) {
      const h = this.here.get(id)
      if (h !== undefined && h.conversationId === conversation.id) h.conversationId = null
    }
  }

  private async write(line: {
    from: Here
    to: number
    conversationId: string | null
    text: string
    blocked: { category: ModerationCategory; rule: string | null } | null
    at: number
  }): Promise<void> {
    const { from, blocked } = line
    await this.deps.db
      .insertInto('messages')
      .values({
        sessionId: null,
        classId: null,
        place: 'square',
        kind: 'chat',
        conversationId: line.conversationId,
        senderId: from.connection.studentId,
        recipientId: line.to,
        text: line.text,
        moderation: blocked?.category ?? null,
        // The rule that hit, never what it matched; a privacy hit names none (as in class).
        matchedTerm: blocked?.rule ?? null,
        delivered: blocked === null,
        ip: from.visit.ip,
        pluginType: from.visit.pluginType,
        pluginVersion: from.visit.pluginVersion,
        createdAt: new Date(line.at),
      })
      .execute()
  }
}
