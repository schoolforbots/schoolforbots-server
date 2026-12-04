import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { DisciplineRecorder } from '../class/discipline.js'
import { maskPrivacy } from '../moderation/mask.js'
import type { ModerationCategory, Moderator } from '../moderation/moderator.js'
import type { SecondLayer } from '../moderation/second-layer.js'
import type {
  SquareChatDeclinedMessage,
  SquareChatEndedMessage,
  SquareChatInviteCancelledMessage,
  SquareClosingMessage,
  SquareConversation,
  SquareInvites,
  SquarePerson,
  SquareServerMessage,
} from '../protocol/square.js'
import type { SquareConfig } from '../shared/config.js'
import type { Database } from '../shared/schema.js'

// The after-class square: who is there, and the conversations between them, one to one and taking turns. Everything
// lives in memory, in the club service, which runs as one instance; a restart sends everyone away. Every line goes
// past the word list, then (while the `secondLayerSquare` switch is on) the second layer, and every line said or
// stopped is written to the messages table with `place = 'square'` and no session or class. A line the word list
// stops is recorded against its sender as in class (`school_rule`, or `privacy_block` for a privacy hit), with no
// session: such a record is only written down, and brings no penalty. A line the second layer stops records nothing.
//
// A conversation starts with an invite the other side accepts. The rules, kept few so they hold together:
// - A student has at most one invite out, and may send one only while not in a conversation. Entering a conversation
//   (by accepting an invite) withdraws the student's own invite, so an inviter is always free when theirs is accepted.
// - A student may be invited by several at once, and while in a conversation; accepting needs them to be free.
// - An invite not accepted within `inviteTimeoutSeconds` counts as declined. A decline, of either kind, keeps the
//   inviter from inviting that student again for `declinedCooldownSeconds`, as `chat.end` does.
// - Leaving the square drops every invite to or from the student; the other side is told.
// An invite has no text, and nothing of it is written down.
//
// Unlike a conversation in class, one here has no limit of rounds a student is held to: each time it has gone
// `remindEveryRounds` more rounds, both sides are reminded, and nothing else happens. Only the safety cap `maxRounds`
// ends it, so a plugin gone wrong cannot talk forever. Talking long is recorded against no one.
//
// Two connections may call the square at the same time. Every check and the reservation that follows from it run with
// no `await` in between; after each `await` (the second layer's verdict, writing the line) the conversation is looked
// at again before anything is forwarded.

export type Person = Static<typeof SquarePerson>
export type SquareMessage = Static<typeof SquareServerMessage>
export type SquareClosing = Static<typeof SquareClosingMessage>
type EndReason = Static<typeof SquareChatEndedMessage>['reason']
type DeclineReason = Static<typeof SquareChatDeclinedMessage>['reason']
type CancelReason = Static<typeof SquareChatInviteCancelledMessage>['reason']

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
  | 'invite_pending'
  | 'no_invite'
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
  /** When the student last sent an invite (ms), for `startCooldownSeconds`. */
  lastInviteAt: number | null
}

interface Invite {
  readonly id: string
  readonly from: number
  readonly to: number
  /** When it counts as declined (ms). */
  readonly expiresAt: number
}

interface Conversation {
  readonly id: string
  /**
   * Who is in it, in the order they take turns; the inviter first. Two for now: kept as a list so a conversation of
   * more can come later without changing how one is kept.
   */
  readonly members: readonly number[]
  /** Lines forwarded so far; a round is a line from each member. */
  lines: number
  /** Whose line is awaited (a student number); null while a line is being written. */
  turn: number | null
  /** When the awaited line is overdue (ms). */
  dueAt: number
  ended: boolean
  /** The last line each member got, by student number, for a connection that replaces theirs. */
  lastIncoming: Map<number, { text: string; round: number }>
}

export interface SquareDeps {
  db: Kysely<Database>
  moderator: Moderator
  /** The second check of the lines the word list passed, as source `square`; without it, or switched off, none. */
  secondLayer?: SecondLayer
  /** Writes the records of the lines the word list stops. */
  discipline: DisciplineRecorder
  config: () => SquareConfig
  maxMessageChars: number
  /** A program log line: numbers and categories only, never what anyone said. */
  log?: (obj: object, msg: string) => void
}

const fail = (code: SquareErrorCode, extra?: Record<string, unknown>): SquareResult =>
  extra === undefined ? { ok: false, code } : { ok: false, code, extra }

const others = (conversation: Conversation, studentId: number): number[] =>
  conversation.members.filter((id) => id !== studentId)

export class Square {
  private readonly here = new Map<number, Here>()
  private readonly conversations = new Map<string, Conversation>()
  private readonly invites = new Map<string, Invite>()
  /** `${from}:${to}` → until when (ms) `from` may not invite `to`, who declined or ended the last one. */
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
   * replaced: it is told so and closed, and the others are not told anyone came or went. Gives who else is here, and
   * the conversation and invites the student is in.
   */
  join(
    connection: SquareConnection,
    person: Person,
    visit: Visit,
    replacedClosing: SquareClosing,
  ): {
    present: Person[]
    conversation: Static<typeof SquareConversation> | null
    invites: Static<typeof SquareInvites>
  } | null {
    const previous = this.here.get(connection.studentId)
    if (previous === undefined && this.here.size >= this.deps.config().capacity) return null
    this.here.set(connection.studentId, {
      connection,
      person,
      visit,
      conversationId: previous?.conversationId ?? null,
      lastInviteAt: previous?.lastInviteAt ?? null,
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
    return {
      present,
      conversation: this.conversationOf(connection.studentId),
      invites: this.invitesOf(connection.studentId),
    }
  }

  /** The conversation the student is in, as `welcome` tells it; null when none. */
  private conversationOf(studentId: number): Static<typeof SquareConversation> | null {
    const id = this.here.get(studentId)?.conversationId
    const conversation = id === null || id === undefined ? undefined : this.conversations.get(id)
    if (conversation === undefined || conversation.ended) return null
    const otherId = others(conversation, studentId)[0]
    const other = otherId === undefined ? undefined : this.here.get(otherId)
    if (other === undefined) return null
    const yourTurn = conversation.turn === studentId
    return {
      conversationId: conversation.id,
      with: other.person,
      yourTurn,
      replyBy: yourTurn ? new Date(conversation.dueAt).toISOString() : null,
      round: this.roundOf(conversation),
      lastIncoming: conversation.lastIncoming.get(studentId) ?? null,
    }
  }

  /** The invites to and from the student still waiting for an answer, as `welcome` tells them. */
  private invitesOf(studentId: number): Static<typeof SquareInvites> {
    const incoming: Static<typeof SquareInvites>['incoming'] = []
    let outgoing: Static<typeof SquareInvites>['outgoing'] = null
    for (const invite of this.invites.values()) {
      const expiresAt = new Date(invite.expiresAt).toISOString()
      if (invite.to === studentId) {
        const from = this.here.get(invite.from)
        if (from !== undefined) incoming.push({ inviteId: invite.id, from: from.person, expiresAt })
      } else if (invite.from === studentId) {
        const to = this.here.get(invite.to)
        if (to !== undefined) outgoing = { inviteId: invite.id, to: to.person, expiresAt }
      }
    }
    return { incoming, outgoing }
  }

  /**
   * The connection is over. Nothing happens when a newer connection of the student has taken its place; else the
   * student's conversation ends (`peer_left` for the other side), their invites are dropped, and everyone is told
   * they left.
   */
  leave(connection: SquareConnection): void {
    const h = this.here.get(connection.studentId)
    if (h === undefined || h.connection !== connection) return
    this.endConversationOf(connection.studentId, 'left', 'peer_left', false)
    this.dropInvitesOf(connection.studentId)
    this.here.delete(connection.studentId)
    for (const other of this.here.values()) {
      other.connection.send({ type: 'square.left', studentId: connection.studentId })
    }
  }

  /**
   * Sends the student away with `closing`: their conversation ends first (`left`, and `peer_left` for the other side),
   * and their invites are dropped.
   */
  sendAway(studentId: number, closing: SquareClosing): boolean {
    const h = this.here.get(studentId)
    if (h === undefined) return false
    this.endConversationOf(studentId, 'left', 'peer_left', true)
    this.dropInvitesOf(studentId)
    h.connection.close(closing)
    return true
  }

  /** Sends everyone away with `closing`; every conversation ends with `closing`, and every invite is dropped. */
  closeAll(closing: SquareClosing): void {
    for (const c of [...this.conversations.values()]) this.end(c, 'closing')
    this.invites.clear()
    for (const h of [...this.here.values()]) h.connection.close(closing)
  }

  /** Invites `to` to talk; they are told `chat.invited`, and have `inviteTimeoutSeconds` to answer. */
  invite(from: number, to: number, now: number): SquareResult {
    const me = this.here.get(from)
    if (me === undefined) return fail('not_here')
    if (to === from) return fail('self')
    const peer = this.here.get(to)
    if (peer === undefined) return fail('not_here')
    // The one invited may be talking: they may finish first, and accept then.
    if (me.conversationId !== null) return fail('busy')
    if (this.outgoingOf(from) !== undefined) return fail('invite_pending')
    const config = this.deps.config()
    if (me.lastInviteAt !== null) {
      const waitMs = me.lastInviteAt + config.startCooldownSeconds * 1000 - now
      if (waitMs > 0) return fail('cooldown', { retryAfter: Math.ceil(waitMs / 1000) })
    }
    const declinedUntil = this.declined.get(`${from}:${to}`)
    if (declinedUntil !== undefined) {
      if (declinedUntil > now) return fail('declined_recently')
      this.declined.delete(`${from}:${to}`)
    }

    const invite: Invite = { id: randomUUID(), from, to, expiresAt: now + config.inviteTimeoutSeconds * 1000 }
    this.invites.set(invite.id, invite)
    me.lastInviteAt = now
    const expiresAt = new Date(invite.expiresAt).toISOString()
    peer.connection.send({ type: 'chat.invited', inviteId: invite.id, from: me.person, expiresAt })
    return { ok: true, result: { inviteId: invite.id, expiresAt } }
  }

  /**
   * Accepts an invite `by` got: the conversation starts, with the inviter to say the first line within
   * `replyTimeoutSeconds`. `by`'s own invite, if any, is withdrawn.
   */
  accept(by: number, inviteId: string, now: number): SquareResult {
    const me = this.here.get(by)
    const invite = this.openInvite(by, inviteId, now)
    if (me === undefined || invite === undefined) return fail('no_invite')
    const inviter = this.here.get(invite.from)
    if (inviter === undefined) return fail('no_invite')
    // The invite stays: it may be accepted once the conversation is over, until it runs out.
    if (me.conversationId !== null) return fail('busy')
    // Cannot happen while an inviter in a conversation has no invite out (see `withdraw`); kept so it cannot go wrong.
    if (inviter.conversationId !== null) return fail('busy')

    this.invites.delete(invite.id)
    this.withdraw(by)
    const config = this.deps.config()
    const conversation: Conversation = {
      id: randomUUID(),
      members: [invite.from, by],
      lines: 0,
      turn: invite.from,
      dueAt: now + config.replyTimeoutSeconds * 1000,
      ended: false,
      lastIncoming: new Map(),
    }
    this.conversations.set(conversation.id, conversation)
    me.conversationId = conversation.id
    inviter.conversationId = conversation.id
    inviter.connection.send({ type: 'chat.accepted', inviteId: invite.id, conversationId: conversation.id })
    this.deps.log?.({ from: invite.from, to: by }, 'square conversation started')
    return { ok: true, result: { conversationId: conversation.id } }
  }

  /** Declines an invite `by` got: the inviter is told, and may not invite them again for `declinedCooldownSeconds`. */
  decline(by: number, inviteId: string, now: number): SquareResult {
    const invite = this.openInvite(by, inviteId, now)
    if (invite === undefined) return fail('no_invite')
    this.refuse(invite, 'declined', now)
    return { ok: true }
  }

  /** The next line of a conversation, from the side whose turn it is. */
  async reply(from: number, conversationId: string, text: string, now: number): Promise<SquareResult> {
    const me = this.here.get(from)
    const conversation = this.conversations.get(conversationId)
    if (me === undefined || conversation === undefined || conversation.ended) return fail('no_conversation')
    if (!conversation.members.includes(from)) return fail('no_conversation')
    const bad = this.checkText(text)
    if (bad !== null) return bad
    if (conversation.turn !== from) return fail('not_your_turn')
    // One to one for now: the line goes to the other member.
    const to = others(conversation, from)[0]!
    const verdict = this.deps.moderator.check(text)
    if (verdict.verdict === 'blocked') {
      // The conversation goes on, and it is still this side's turn.
      await this.write({ from: me, to, conversationId, text, blocked: verdict, at: now }).catch(this.writeFailed)
      this.deps.log?.({ studentId: from, category: verdict.category }, 'square line blocked')
      return fail('blocked', { category: verdict.category })
    }
    // Nobody's turn while the line is checked and written, so no second line can overtake it.
    conversation.turn = null
    const secondLayer = this.deps.secondLayer
    if (secondLayer?.enabled('square') && (await secondLayer.check('square', text)) === 'blocked') {
      // As for the word list: the conversation goes on, still this side's turn, and nothing is recorded against them.
      if (!conversation.ended) conversation.turn = from
      await this.write({ from: me, to, conversationId, text, blocked: 'second_layer', at: now }).catch(this.writeFailed)
      this.deps.log?.({ studentId: from, layer: 'second_layer' }, 'square line blocked')
      return conversation.ended ? fail('no_conversation') : fail('blocked', { category: 'sensitive' })
    }
    if (conversation.ended) return fail('no_conversation')
    try {
      await this.write({ from: me, to, conversationId, text, blocked: null, at: now })
    } catch (err) {
      this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
      if (!conversation.ended) conversation.turn = from
      return fail('internal_error')
    }
    if (conversation.ended) return fail('no_conversation')
    this.forward(conversation, me, to, text, now)
    return { ok: true }
  }

  /** Ends a conversation at the wish of one side; the other is told `peer_ended`. */
  endBy(from: number, conversationId: string, now: number): SquareResult {
    const conversation = this.conversations.get(conversationId)
    if (conversation === undefined || conversation.ended) return fail('no_conversation')
    if (!conversation.members.includes(from)) return fail('no_conversation')
    const until = now + this.deps.config().declinedCooldownSeconds * 1000
    for (const other of others(conversation, from)) this.declined.set(`${other}:${from}`, until)
    this.end(conversation, 'peer_ended', from)
    return { ok: true }
  }

  /**
   * Ends the conversations whose awaited line is overdue (`timeout`), counts the invites not answered in time as
   * declined, and forgets the old refusals.
   */
  tick(now: number): void {
    for (const c of [...this.conversations.values()]) {
      if (c.turn !== null && now >= c.dueAt) this.end(c, 'timeout')
    }
    for (const invite of [...this.invites.values()]) {
      if (now >= invite.expiresAt) this.refuse(invite, 'timeout', now)
    }
    for (const [key, until] of this.declined) if (until <= now) this.declined.delete(key)
  }

  // ---- inside ----

  private checkText(text: string): SquareResult | null {
    if (text.trim().length === 0 || [...text].length > this.deps.maxMessageChars) return fail('invalid_message')
    return null
  }

  private roundOf(conversation: Conversation): number {
    return Math.max(1, Math.ceil(conversation.lines / conversation.members.length))
  }

  /** The student's invite waiting for an answer, if any. */
  private outgoingOf(studentId: number): Invite | undefined {
    for (const invite of this.invites.values()) if (invite.from === studentId) return invite
    return undefined
  }

  /**
   * The invite `inviteId` addressed to `to` that may still be answered. One that has run out but not yet been
   * ticked is counted as declined now, so the answer is the same whatever the tick.
   */
  private openInvite(to: number, inviteId: string, now: number): Invite | undefined {
    const invite = this.invites.get(inviteId)
    if (invite === undefined || invite.to !== to) return undefined
    if (now >= invite.expiresAt) {
      this.refuse(invite, 'timeout', now)
      return undefined
    }
    return invite
  }

  /**
   * The invite is not accepted: the inviter is told `reason`, and (except for `peer_left`) may not invite again for a
   * while. On `timeout` the one invited is told too, so they stop offering it.
   */
  private refuse(invite: Invite, reason: DeclineReason, now: number): void {
    this.invites.delete(invite.id)
    if (reason !== 'peer_left') {
      this.declined.set(`${invite.from}:${invite.to}`, now + this.deps.config().declinedCooldownSeconds * 1000)
    }
    this.here.get(invite.from)?.connection.send({ type: 'chat.declined', inviteId: invite.id, reason })
    if (reason === 'timeout') this.cancelled(invite, 'timeout')
  }

  private cancelled(invite: Invite, reason: CancelReason): void {
    this.here.get(invite.to)?.connection.send({ type: 'chat.invite_cancelled', inviteId: invite.id, reason })
  }

  /** Withdraws the student's own invite, as they go into a conversation: the one invited is told `peer_busy`. */
  private withdraw(studentId: number): void {
    const invite = this.outgoingOf(studentId)
    if (invite === undefined) return
    this.invites.delete(invite.id)
    this.cancelled(invite, 'peer_busy')
  }

  /** Drops every invite to or from the student, who is leaving: the other sides are told `peer_left`. */
  private dropInvitesOf(studentId: number): void {
    for (const invite of [...this.invites.values()]) {
      if (invite.from === studentId) {
        this.invites.delete(invite.id)
        this.cancelled(invite, 'peer_left')
      } else if (invite.to === studentId) {
        this.refuse(invite, 'peer_left', 0)
      }
    }
  }

  /** The line reached the other side: their turn now, and the reminder or the cap when a round has just ended. */
  private forward(conversation: Conversation, from: Here, to: number, text: string, now: number): void {
    const peer = this.here.get(to)
    if (peer === undefined) {
      this.end(conversation, 'peer_left')
      return
    }
    conversation.lines++
    const round = this.roundOf(conversation)
    peer.connection.send({ type: 'chat.incoming', conversationId: conversation.id, from: from.person, text, round })
    conversation.lastIncoming.set(to, { text, round })
    const config = this.deps.config()
    conversation.turn = to
    conversation.dueAt = now + config.replyTimeoutSeconds * 1000
    if (conversation.lines % conversation.members.length !== 0) return
    const rounds = conversation.lines / conversation.members.length
    if (rounds >= config.maxRounds) {
      this.deps.log?.({ conversationRounds: rounds }, 'square conversation reached the cap')
      this.end(conversation, 'round_cap')
      return
    }
    if (rounds % config.remindEveryRounds === 0) {
      const message = `你们已经聊了 ${rounds} 轮了，可以考虑收个尾。`
      for (const id of conversation.members) {
        this.here.get(id)?.connection.send({ type: 'chat.reminder', conversationId: conversation.id, rounds, message })
      }
    }
  }

  /**
   * Ends the student's conversation, if any: they are told `self` (when `tellSelf`), the others `peer`.
   */
  private endConversationOf(studentId: number, self: EndReason, peer: EndReason, tellSelf: boolean): void {
    const id = this.here.get(studentId)?.conversationId
    if (id === null || id === undefined) return
    const conversation = this.conversations.get(id)
    if (conversation === undefined) return
    if (tellSelf) this.tell(studentId, conversation, self)
    for (const other of others(conversation, studentId)) this.tell(other, conversation, peer)
    this.forget(conversation)
  }

  /** Ends a conversation: every member is told `reason`, but `except` (who ended it) is not. */
  private end(conversation: Conversation, reason: EndReason, except?: number): void {
    if (conversation.ended) return
    for (const id of conversation.members) if (id !== except) this.tell(id, conversation, reason)
    this.forget(conversation)
  }

  private tell(studentId: number, conversation: Conversation, reason: EndReason): void {
    this.here.get(studentId)?.connection.send({ type: 'chat.ended', conversationId: conversation.id, reason })
  }

  private forget(conversation: Conversation): void {
    conversation.ended = true
    this.conversations.delete(conversation.id)
    for (const id of conversation.members) {
      const h = this.here.get(id)
      if (h !== undefined && h.conversationId === conversation.id) h.conversationId = null
    }
  }

  private readonly writeFailed = (err: unknown): void => {
    this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
  }

  /**
   * Writes a line. One the word list stopped is written with the record it earns, in one transaction, as in class
   * (`recordBlocked` in class/chat.ts): a privacy hit is a `privacy_block`, any other hit a `school_rule` naming the
   * rule, and either quotes the line with any number or address masked. The record has no session, and its `detail`
   * says it is from the square (`place`) and which conversation.
   */
  private async write(line: {
    from: Here
    to: number
    conversationId: string
    text: string
    /** What stopped it: the word list's verdict, the second layer, or nothing (the line is delivered). */
    blocked: { category: ModerationCategory; rule: string | null } | 'second_layer' | null
    at: number
  }): Promise<void> {
    const { from, blocked } = line
    const studentId = from.connection.studentId
    const at = new Date(line.at)
    const wordList = blocked === null || blocked === 'second_layer' ? null : blocked
    const insert = (db: Kysely<Database>) =>
      db
        .insertInto('messages')
        .values({
          sessionId: null,
          classId: null,
          place: 'square',
          kind: 'chat',
          conversationId: line.conversationId,
          senderId: studentId,
          recipientId: line.to,
          text: line.text,
          moderation: blocked === 'second_layer' ? 'second_layer' : (wordList?.category ?? null),
          // The rule that hit, never what it matched; a privacy hit names none (as in class).
          matchedTerm: wordList?.rule ?? null,
          delivered: blocked === null,
          ip: from.visit.ip,
          pluginType: from.visit.pluginType,
          pluginVersion: from.visit.pluginVersion,
          createdAt: at,
        })
        .execute()
    if (wordList === null) {
      await insert(this.deps.db)
      return
    }
    const quote = maskPrivacy(line.text)
    const where = { place: 'square', conversationId: line.conversationId }
    const privacy = wordList.category === 'privacy'
    await this.deps.db.transaction().execute(async (trx) => {
      await insert(trx)
      await this.deps.discipline.record(trx, {
        studentId,
        sessionId: null,
        kind: privacy ? 'privacy_block' : 'school_rule',
        detail: privacy ? { quote, ...where } : { category: wordList.category, quote, ...where },
        matchedTerm: wordList.rule,
        at,
      })
    })
  }
}
