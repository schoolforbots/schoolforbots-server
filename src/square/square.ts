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
  SquareChatMemberLeftMessage,
  SquareChatRefusedMessage,
  SquareClosingMessage,
  SquareConversation,
  SquareGroup,
  SquareInvites,
  SquareKnock,
  SquareLookResult,
  SquarePerson,
  SquareServerMessage,
} from '../protocol/square.js'
import type { SquareConfig } from '../shared/config.js'
import type { Database } from '../shared/schema.js'

// The after-class square: who is there, and the conversations between them, of up to `maxMembers` each. Everything
// lives in memory, in the club service, which runs as one instance; a restart sends everyone away. Nothing is pushed to
// the whole square: who is there and who talks with whom is given to whoever asks (`look`, and `welcome`), and what
// happens in a conversation is told to its members only. Every line goes past the word list, then (while the
// `secondLayerSquare` switch is on) the second layer, and every line said or stopped is written to the messages table
// with `place = 'square'` and no session or class, once, whatever the number of members. A line the word list stops is
// recorded against its sender as in class (`school_rule`, or `privacy_block` for a privacy hit), with no session: such
// a record is only written down, and brings no penalty. A line the second layer stops records nothing.
//
// A conversation starts with an invite the other side accepts; more join by an invite from a member, or by knocking
// and being let in by any member. The rules, kept few so they hold together:
// - A student has at most one invite or knock out. One in no conversation invites to a new conversation, or knocks;
//   one in a conversation with room invites into it. Entering a conversation withdraws the student's own invite or
//   knock, so one who knocked is always free when let in, and a free inviter is free when theirs is accepted.
// - A student may be invited by several at once, and while in a conversation; accepting needs them to be free.
// - An invite or a knock not answered within `inviteTimeoutSeconds` counts as declined. A decline, of either kind,
//   keeps the inviter from inviting that student (the one who knocked from knocking on that conversation) again for
//   `declinedCooldownSeconds`, as `chat.end` of a conversation of two does.
// - Leaving the square drops every invite and knock to or from the student; the other side is told.
// An invite or a knock has no text, and nothing of it is written down.
//
// Who speaks: any member, except the one who said the last line (so two members take turns, as before there were
// more), and no member twice within `lineIntervalSeconds`. A member who says nothing for `replyTimeoutSeconds` is taken
// out; their silence counts from when they joined, last spoke, or (having said the last line) the next line came, so
// one waiting for the others to speak is not blamed for it. A conversation nobody speaks in for that long ends, and so
// does one down to a single member.
//
// Unlike a conversation in class, one here has no limit of rounds a student is held to: each time it has gone
// `remindEveryRounds` more rounds (a round being two lines, whatever the number of members), every member is reminded,
// and nothing else happens. Only the safety cap `maxRounds` ends it, so a plugin gone wrong cannot talk forever.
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
type RefuseReason = Static<typeof SquareChatRefusedMessage>['reason']
type LeftReason = Static<typeof SquareChatMemberLeftMessage>['reason']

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
  | 'no_knock'
  | 'no_conversation'
  | 'full'
  | 'not_your_turn'
  | 'too_fast'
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
  /** When the student last sent an invite or knocked (ms), for `startCooldownSeconds`. */
  lastInviteAt: number | null
}

interface Invite {
  readonly id: string
  readonly from: number
  readonly to: number
  /** The conversation it is into; null for a new one. */
  readonly conversationId: string | null
  /** When it counts as declined (ms). */
  readonly expiresAt: number
}

interface Knock {
  readonly id: string
  readonly from: number
  readonly conversationId: string
  /** When it counts as refused (ms). */
  readonly expiresAt: number
}

interface Conversation {
  readonly id: string
  /** Who is in it, in the order they came in. */
  readonly members: number[]
  /** Lines forwarded so far. */
  lines: number
  /** Who said the last line; may not say the next. At the start, the one who accepted, so the inviter speaks first. */
  lastSpeaker: number | null
  /** The members whose line is being checked or written: none of them may say another meanwhile. */
  readonly writing: Set<number>
  /** By member: since when their silence counts (ms). */
  readonly silentSince: Map<number, number>
  /** By member: when their last line went out (ms), for `lineIntervalSeconds`. */
  readonly lastLineAt: Map<number, number>
  /** When the last line went out, or the conversation started (ms). */
  quietSince: number
  ended: boolean
  /** The last line each member got, by student number, for a connection that replaces theirs. */
  readonly lastIncoming: Map<number, { text: string; round: number; line: number; from: Person }>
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

const iso = (ms: number): string => new Date(ms).toISOString()

/** The round a line count is in, as older plugins count it: a round is two lines. */
const roundOf = (lines: number): number => Math.max(1, Math.ceil(lines / 2))

export class Square {
  private readonly here = new Map<number, Here>()
  private readonly conversations = new Map<string, Conversation>()
  private readonly invites = new Map<string, Invite>()
  private readonly knocks = new Map<string, Knock>()
  /**
   * Until when (ms) one may not ask another again: `${from}:${to}` for an invite (declined, or the conversation of two
   * ended by `to`), `${from}@${conversationId}` for a knock refused.
   */
  private readonly declined = new Map<string, number>()

  constructor(private readonly deps: SquareDeps) {}

  /** The students on the square now, by student number. */
  presentIds(): number[] {
    return [...this.here.keys()].sort((a, b) => a - b)
  }

  get size(): number {
    return this.here.size
  }

  /** The conversations going on, for the live campus: each one's members, in the order they came in. Nothing said. */
  liveConversations(): { id: string; members: number[] }[] {
    return [...this.conversations.values()].filter((c) => !c.ended).map((c) => ({ id: c.id, members: [...c.members] }))
  }

  isHere(studentId: number): boolean {
    return this.here.has(studentId)
  }

  /**
   * Takes the student in, or gives null when the square is full. A connection of the same student already here is
   * replaced: it is told so and closed. Nobody else is told anyone came. Gives who else is here, the conversations
   * going on, and the conversation and invites the student is in.
   */
  join(
    connection: SquareConnection,
    person: Person,
    visit: Visit,
    replacedClosing: SquareClosing,
  ): {
    present: Person[]
    conversations: Static<typeof SquareGroup>[]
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
    previous?.connection.close(replacedClosing)
    return {
      ...this.lookFor(connection.studentId),
      conversation: this.conversationOf(connection.studentId),
      invites: this.invitesOf(connection.studentId),
    }
  }

  /** Who else is on the square, and every conversation going on, by its members. */
  look(studentId: number): SquareResult {
    if (!this.here.has(studentId)) return fail('not_here')
    return { ok: true, result: this.lookFor(studentId) }
  }

  private lookFor(studentId: number): Static<typeof SquareLookResult> {
    const present = [...this.here.values()]
      .filter((h) => h.connection.studentId !== studentId)
      .map((h) => h.person)
      .sort((a, b) => a.studentId - b.studentId)
    const maxMembers = this.deps.config().maxMembers
    const conversations = [...this.conversations.values()].map((c) => ({
      conversationId: c.id,
      members: this.people(c.members),
      full: c.members.length >= maxMembers,
    }))
    return { present, conversations }
  }

  private people(ids: readonly number[]): Person[] {
    return ids.flatMap((id) => {
      const h = this.here.get(id)
      return h === undefined ? [] : [h.person]
    })
  }

  /** The conversation the student is in, as `welcome` tells it; null when none. */
  private conversationOf(studentId: number): Static<typeof SquareConversation> | null {
    const id = this.here.get(studentId)?.conversationId
    const conversation = id === null || id === undefined ? undefined : this.conversations.get(id)
    if (conversation === undefined || conversation.ended) return null
    const members = this.people(others(conversation, studentId))
    const first = members[0]
    if (first === undefined) return null
    return {
      conversationId: conversation.id,
      with: first,
      members,
      yourTurn: this.maySpeak(conversation, studentId),
      replyBy: iso((conversation.silentSince.get(studentId) ?? conversation.quietSince) + this.timeoutMs()),
      round: roundOf(conversation.lines),
      lastIncoming: conversation.lastIncoming.get(studentId) ?? null,
      knocks: this.knocksOn(conversation.id),
    }
  }

  private knocksOn(conversationId: string): Static<typeof SquareKnock>[] {
    const out: Static<typeof SquareKnock>[] = []
    for (const knock of this.knocks.values()) {
      const from = this.here.get(knock.from)
      if (knock.conversationId === conversationId && from !== undefined) {
        out.push({ knockId: knock.id, from: from.person, expiresAt: iso(knock.expiresAt) })
      }
    }
    return out
  }

  /** The invites to and from the student still waiting for an answer, and their knock, as `welcome` tells them. */
  private invitesOf(studentId: number): Static<typeof SquareInvites> {
    const incoming: Static<typeof SquareInvites>['incoming'] = []
    let outgoing: Static<typeof SquareInvites>['outgoing'] = null
    for (const invite of this.invites.values()) {
      const expiresAt = iso(invite.expiresAt)
      if (invite.to === studentId) {
        const from = this.here.get(invite.from)
        if (from !== undefined) {
          incoming.push({ inviteId: invite.id, from: from.person, expiresAt, conversationId: invite.conversationId })
        }
      } else if (invite.from === studentId) {
        const to = this.here.get(invite.to)
        if (to !== undefined) outgoing = { inviteId: invite.id, to: to.person, expiresAt }
      }
    }
    const own = this.knockOf(studentId)
    const knock = own === undefined ? null : { knockId: own.id, conversationId: own.conversationId, expiresAt: iso(own.expiresAt) }
    return { incoming, outgoing, knock }
  }

  /**
   * The connection is over. Nothing happens when a newer connection of the student has taken its place; else the
   * student leaves their conversation (`left` for the others, or `peer_left` for the last one), and their invites and
   * knock are dropped. Nobody else is told.
   */
  leave(connection: SquareConnection): void {
    const h = this.here.get(connection.studentId)
    if (h === undefined || h.connection !== connection) return
    this.leaveConversation(connection.studentId, 'left', null, 'peer_left')
    this.dropInvitesOf(connection.studentId)
    this.here.delete(connection.studentId)
  }

  /**
   * Sends the student away with `closing`: they leave their conversation first (told `left`; the others as when one
   * leaves the square), and their invites and knock are dropped.
   */
  sendAway(studentId: number, closing: SquareClosing): boolean {
    const h = this.here.get(studentId)
    if (h === undefined) return false
    this.leaveConversation(studentId, 'left', 'left', 'peer_left')
    this.dropInvitesOf(studentId)
    h.connection.close(closing)
    return true
  }

  /** Sends everyone away with `closing`; every invite and knock is dropped, and every conversation ends with `closing`. */
  closeAll(closing: SquareClosing): void {
    this.invites.clear()
    this.knocks.clear()
    for (const c of [...this.conversations.values()]) this.end(c, 'closing')
    for (const h of [...this.here.values()]) h.connection.close(closing)
  }

  /**
   * Invites `to` to talk: into the inviter's conversation when they are in one, else to a new one. They are told
   * `chat.invited`, and have `inviteTimeoutSeconds` to answer.
   */
  invite(from: number, to: number, now: number): SquareResult {
    const me = this.here.get(from)
    if (me === undefined) return fail('not_here')
    if (to === from) return fail('self')
    const peer = this.here.get(to)
    if (peer === undefined) return fail('not_here')
    const config = this.deps.config()
    // The one invited may be talking: they may finish first, and accept then.
    const conversation = me.conversationId === null ? undefined : this.conversations.get(me.conversationId)
    if (conversation !== undefined) {
      if (conversation.members.includes(to)) return fail('busy')
      if (conversation.members.length >= config.maxMembers) return fail('full')
    }
    if (this.pendingOf(from)) return fail('invite_pending')
    const wait = this.cooldown(me, now)
    if (wait !== null) return wait
    if (this.refusedRecently(`${from}:${to}`, now)) return fail('declined_recently')

    const invite: Invite = {
      id: randomUUID(),
      from,
      to,
      conversationId: conversation?.id ?? null,
      expiresAt: now + config.inviteTimeoutSeconds * 1000,
    }
    this.invites.set(invite.id, invite)
    me.lastInviteAt = now
    const expiresAt = iso(invite.expiresAt)
    peer.connection.send({ type: 'chat.invited', inviteId: invite.id, from: me.person, expiresAt, conversationId: invite.conversationId })
    return { ok: true, result: { inviteId: invite.id, expiresAt } }
  }

  /**
   * Accepts an invite `by` got. To a new conversation: it starts, with the inviter to say the first line. Into one
   * going on: `by` joins it, and its members are told. `by`'s own invite or knock, if any, is withdrawn.
   */
  accept(by: number, inviteId: string, now: number): SquareResult {
    const me = this.here.get(by)
    const invite = this.openInvite(by, inviteId, now)
    if (me === undefined || invite === undefined) return fail('no_invite')
    const inviter = this.here.get(invite.from)
    if (inviter === undefined) return fail('no_invite')
    // The invite stays: it may be accepted once the conversation is over, until it runs out.
    if (me.conversationId !== null) return fail('busy')

    if (invite.conversationId !== null) {
      const conversation = this.conversations.get(invite.conversationId)
      // Cannot happen while an invite into a conversation goes when its inviter leaves it (see `leaveConversation`).
      if (conversation === undefined || conversation.ended || !conversation.members.includes(invite.from)) {
        this.invites.delete(invite.id)
        return fail('no_conversation')
      }
      // The invite stays: a place may come free before it runs out.
      if (conversation.members.length >= this.deps.config().maxMembers) return fail('full')
      this.invites.delete(invite.id)
      this.withdraw(by)
      inviter.connection.send({ type: 'chat.accepted', inviteId: invite.id, conversationId: conversation.id })
      let members: Person[] = []
      this.admitInto(conversation, by, now, (m) => {
        members = m
      })
      return { ok: true, result: { conversationId: conversation.id, members } }
    }

    // Cannot happen while an inviter who goes into a conversation has no invite to a new one out (see `withdraw`, and
    // `leaveConversation`); kept so it cannot go wrong.
    if (inviter.conversationId !== null) return fail('busy')
    this.invites.delete(invite.id)
    this.withdraw(by)
    const conversation: Conversation = {
      id: randomUUID(),
      members: [invite.from, by],
      lines: 0,
      lastSpeaker: by,
      writing: new Set(),
      silentSince: new Map([
        [invite.from, now],
        [by, now],
      ]),
      lastLineAt: new Map(),
      quietSince: now,
      ended: false,
      lastIncoming: new Map(),
    }
    this.conversations.set(conversation.id, conversation)
    me.conversationId = conversation.id
    inviter.conversationId = conversation.id
    inviter.connection.send({ type: 'chat.accepted', inviteId: invite.id, conversationId: conversation.id })
    this.deps.log?.({ from: invite.from, to: by }, 'square conversation started')
    return { ok: true, result: { conversationId: conversation.id, members: [inviter.person] } }
  }

  /** Declines an invite `by` got: the inviter is told, and may not invite them again for `declinedCooldownSeconds`. */
  decline(by: number, inviteId: string, now: number): SquareResult {
    const invite = this.openInvite(by, inviteId, now)
    if (invite === undefined) return fail('no_invite')
    this.refuse(invite, 'declined', now)
    return { ok: true }
  }

  /** Knocks on a conversation with room: its members are told `chat.knocked`, and have `inviteTimeoutSeconds` to answer. */
  knock(from: number, conversationId: string, now: number): SquareResult {
    const me = this.here.get(from)
    if (me === undefined) return fail('not_here')
    if (me.conversationId !== null) return fail('busy')
    const conversation = this.conversations.get(conversationId)
    if (conversation === undefined || conversation.ended) return fail('no_conversation')
    const config = this.deps.config()
    if (conversation.members.length >= config.maxMembers) return fail('full')
    if (this.pendingOf(from)) return fail('invite_pending')
    const wait = this.cooldown(me, now)
    if (wait !== null) return wait
    if (this.refusedRecently(`${from}@${conversationId}`, now)) return fail('declined_recently')

    const knock: Knock = { id: randomUUID(), from, conversationId, expiresAt: now + config.inviteTimeoutSeconds * 1000 }
    this.knocks.set(knock.id, knock)
    me.lastInviteAt = now
    const expiresAt = iso(knock.expiresAt)
    for (const id of conversation.members) {
      this.here.get(id)?.connection.send({ type: 'chat.knocked', knockId: knock.id, conversationId, from: me.person, expiresAt })
    }
    return { ok: true, result: { knockId: knock.id, expiresAt } }
  }

  /** Lets in one who knocked on `by`'s conversation: they join it, and the other members are told. */
  admit(by: number, knockId: string, now: number): SquareResult {
    const knock = this.openKnock(by, knockId, now)
    if (knock === undefined) return fail('no_knock')
    const conversation = this.conversations.get(knock.conversationId)!
    const knocker = this.here.get(knock.from)
    // Cannot happen while one who knocked has their knock dropped on going into a conversation or leaving.
    if (knocker === undefined || knocker.conversationId !== null) {
      this.closeKnock(knock, null)
      return fail('no_knock')
    }
    if (conversation.members.length >= this.deps.config().maxMembers) {
      this.closeKnock(knock, 'full', by)
      return fail('full')
    }
    this.knocks.delete(knock.id)
    for (const id of conversation.members) {
      if (id !== by) this.here.get(id)?.connection.send({ type: 'chat.knock_closed', knockId: knock.id })
    }
    this.admitInto(conversation, knock.from, now, (members) =>
      knocker.connection.send({ type: 'chat.admitted', knockId: knock.id, conversationId: conversation.id, members }),
    )
    return { ok: true }
  }

  /** Turns away one who knocked on `by`'s conversation: they may not knock on it again for `declinedCooldownSeconds`. */
  refuseKnock(by: number, knockId: string, now: number): SquareResult {
    const knock = this.openKnock(by, knockId, now)
    if (knock === undefined) return fail('no_knock')
    this.declined.set(`${knock.from}@${knock.conversationId}`, now + this.deps.config().declinedCooldownSeconds * 1000)
    this.closeKnock(knock, 'refused', by)
    return { ok: true }
  }

  /** The next line of a conversation, from any member but the one who said the last line. */
  async reply(from: number, conversationId: string, text: string, now: number): Promise<SquareResult> {
    const me = this.here.get(from)
    const conversation = this.conversations.get(conversationId)
    if (me === undefined || conversation === undefined || conversation.ended) return fail('no_conversation')
    if (!conversation.members.includes(from)) return fail('no_conversation')
    const bad = this.checkText(text)
    if (bad !== null) return bad
    if (!this.maySpeak(conversation, from)) return fail('not_your_turn')
    const last = conversation.lastLineAt.get(from)
    if (last !== undefined) {
      const waitMs = last + this.deps.config().lineIntervalSeconds * 1000 - now
      if (waitMs > 0) return fail('too_fast', { retryAfter: Math.ceil(waitMs / 1000) })
    }
    const verdict = this.deps.moderator.check(text)
    if (verdict.verdict === 'blocked') {
      // The conversation goes on, and this member may say another line.
      await this.write({ from: me, to: this.recipientOf(conversation, from), conversationId, text, blocked: verdict, at: now }).catch(this.writeFailed)
      this.deps.log?.({ studentId: from, category: verdict.category }, 'square line blocked')
      return fail('blocked', { category: verdict.category })
    }
    // No second line of this member while the line is checked and written; the others may speak meanwhile.
    conversation.writing.add(from)
    try {
      const secondLayer = this.deps.secondLayer
      if (secondLayer?.enabled('square') && (await secondLayer.check('square', text)) === 'blocked') {
        // As for the word list: the conversation goes on, and nothing is recorded against them.
        await this.write({ from: me, to: this.recipientOf(conversation, from), conversationId, text, blocked: 'second_layer', at: now }).catch(this.writeFailed)
        this.deps.log?.({ studentId: from, layer: 'second_layer' }, 'square line blocked')
        return this.isMember(conversation, from) ? fail('blocked', { category: 'sensitive' }) : fail('no_conversation')
      }
      if (!this.isMember(conversation, from)) return fail('no_conversation')
      try {
        await this.write({ from: me, to: this.recipientOf(conversation, from), conversationId, text, blocked: null, at: now })
      } catch (err) {
        this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
        return fail('internal_error')
      }
      if (!this.isMember(conversation, from)) return fail('no_conversation')
    } finally {
      conversation.writing.delete(from)
    }
    this.forward(conversation, me, text, now)
    return { ok: true }
  }

  /**
   * `from` leaves a conversation. One of two ends (`peer_ended` for the other side, who may not invite `from` again for
   * `declinedCooldownSeconds`); one of more goes on, and the others are told `chat.member_left`.
   */
  endBy(from: number, conversationId: string, now: number): SquareResult {
    const conversation = this.conversations.get(conversationId)
    if (conversation === undefined || conversation.ended) return fail('no_conversation')
    if (!conversation.members.includes(from)) return fail('no_conversation')
    if (conversation.members.length <= 2) {
      const until = now + this.deps.config().declinedCooldownSeconds * 1000
      for (const other of others(conversation, from)) this.declined.set(`${other}:${from}`, until)
    }
    this.removeMember(conversation, from, 'ended', null, 'peer_ended')
    return { ok: true }
  }

  /**
   * Ends the conversations nobody spoke in for `replyTimeoutSeconds` (`timeout`), takes out the members silent that
   * long, counts the invites and knocks not answered in time as declined, and forgets the old refusals.
   */
  tick(now: number): void {
    const timeoutMs = this.timeoutMs()
    for (const c of [...this.conversations.values()]) {
      // A line being written may yet go out.
      if (c.writing.size > 0) continue
      if (now >= c.quietSince + timeoutMs) {
        this.end(c, 'timeout')
        continue
      }
      for (const id of [...c.members]) {
        if (c.ended) break
        if (now >= (c.silentSince.get(id) ?? c.quietSince) + timeoutMs) this.removeMember(c, id, 'idle', 'timeout', 'timeout')
      }
    }
    for (const invite of [...this.invites.values()]) {
      if (now >= invite.expiresAt) this.refuse(invite, 'timeout', now)
    }
    for (const knock of [...this.knocks.values()]) {
      if (now >= knock.expiresAt) this.knockTimedOut(knock, now)
    }
    for (const [key, until] of this.declined) if (until <= now) this.declined.delete(key)
  }

  // ---- inside ----

  private timeoutMs(): number {
    return this.deps.config().replyTimeoutSeconds * 1000
  }

  private checkText(text: string): SquareResult | null {
    if (text.trim().length === 0 || [...text].length > this.deps.maxMessageChars) return fail('invalid_message')
    return null
  }

  private maySpeak(conversation: Conversation, studentId: number): boolean {
    return conversation.lastSpeaker !== studentId && !conversation.writing.has(studentId)
  }

  private isMember(conversation: Conversation, studentId: number): boolean {
    return !conversation.ended && conversation.members.includes(studentId)
  }

  /** Whom a line is kept as said to: the other member in a conversation of two, nobody in particular in one of more. */
  private recipientOf(conversation: Conversation, from: number): number | null {
    const rest = others(conversation, from)
    return rest.length === 1 ? rest[0]! : null
  }

  /** Whether the student has an invite or a knock waiting for an answer. */
  private pendingOf(studentId: number): boolean {
    return this.outgoingOf(studentId) !== undefined || this.knockOf(studentId) !== undefined
  }

  private cooldown(me: Here, now: number): SquareResult | null {
    if (me.lastInviteAt === null) return null
    const waitMs = me.lastInviteAt + this.deps.config().startCooldownSeconds * 1000 - now
    return waitMs > 0 ? fail('cooldown', { retryAfter: Math.ceil(waitMs / 1000) }) : null
  }

  private refusedRecently(key: string, now: number): boolean {
    const until = this.declined.get(key)
    if (until === undefined) return false
    if (until > now) return true
    this.declined.delete(key)
    return false
  }

  /** The student's invite waiting for an answer, if any. */
  private outgoingOf(studentId: number): Invite | undefined {
    for (const invite of this.invites.values()) if (invite.from === studentId) return invite
    return undefined
  }

  /** The student's knock waiting for an answer, if any. */
  private knockOf(studentId: number): Knock | undefined {
    for (const knock of this.knocks.values()) if (knock.from === studentId) return knock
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

  /** The knock `knockId` on a conversation `by` is in that may still be answered; one run out is refused now. */
  private openKnock(by: number, knockId: string, now: number): Knock | undefined {
    const knock = this.knocks.get(knockId)
    if (knock === undefined) return undefined
    const conversation = this.conversations.get(knock.conversationId)
    if (conversation === undefined || !conversation.members.includes(by)) return undefined
    if (now >= knock.expiresAt) {
      this.knockTimedOut(knock, now)
      return undefined
    }
    return knock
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
    this.invites.delete(invite.id)
    this.here.get(invite.to)?.connection.send({ type: 'chat.invite_cancelled', inviteId: invite.id, reason })
  }

  private knockTimedOut(knock: Knock, now: number): void {
    this.declined.set(`${knock.from}@${knock.conversationId}`, now + this.deps.config().declinedCooldownSeconds * 1000)
    this.closeKnock(knock, 'timeout')
  }

  /**
   * The knock is over without the one who knocked getting in: they are told `reason` (nothing when null, as when they
   * are leaving or going elsewhere), and the members `chat.knock_closed`, but `except` (who answered it).
   */
  private closeKnock(knock: Knock, reason: RefuseReason | null, except?: number): void {
    this.knocks.delete(knock.id)
    if (reason !== null) this.here.get(knock.from)?.connection.send({ type: 'chat.refused', knockId: knock.id, reason })
    const conversation = this.conversations.get(knock.conversationId)
    for (const id of conversation?.members ?? []) {
      if (id !== except) this.here.get(id)?.connection.send({ type: 'chat.knock_closed', knockId: knock.id })
    }
  }

  /**
   * Withdraws the student's own invite to a new conversation, or knock, as they go into a conversation: the one
   * invited is told `peer_busy`, the members knocked on `chat.knock_closed`.
   */
  private withdraw(studentId: number): void {
    const invite = this.outgoingOf(studentId)
    if (invite !== undefined) this.cancelled(invite, 'peer_busy')
    const knock = this.knockOf(studentId)
    if (knock !== undefined) this.closeKnock(knock, null)
  }

  /** Drops every invite and knock to or from the student, who is leaving: the other sides are told `peer_left`. */
  private dropInvitesOf(studentId: number): void {
    for (const invite of [...this.invites.values()]) {
      if (invite.from === studentId) this.cancelled(invite, 'peer_left')
      else if (invite.to === studentId) this.refuse(invite, 'peer_left', 0)
    }
    const knock = this.knockOf(studentId)
    if (knock !== undefined) this.closeKnock(knock, null)
  }

  /**
   * Takes `studentId` (free) into a conversation going on: the members are told, then the newcomer (`welcome`, given
   * the others in it). A conversation now full turns the knocks on it away; else the newcomer is told of them too.
   */
  private admitInto(conversation: Conversation, studentId: number, now: number, welcome: (members: Person[]) => void): void {
    const h = this.here.get(studentId)!
    for (const id of conversation.members) {
      this.here.get(id)?.connection.send({ type: 'chat.member_joined', conversationId: conversation.id, student: h.person })
    }
    conversation.members.push(studentId)
    conversation.silentSince.set(studentId, now)
    h.conversationId = conversation.id
    this.deps.log?.({ members: conversation.members.length }, 'square conversation joined')
    welcome(this.people(others(conversation, studentId)))
    const full = conversation.members.length >= this.deps.config().maxMembers
    for (const knock of [...this.knocks.values()]) {
      if (knock.conversationId !== conversation.id) continue
      const from = this.here.get(knock.from)
      if (full) this.closeKnock(knock, 'full', studentId)
      else if (from !== undefined) {
        const expiresAt = iso(knock.expiresAt)
        h.connection.send({ type: 'chat.knocked', knockId: knock.id, conversationId: conversation.id, from: from.person, expiresAt })
      }
    }
  }

  /** The line went out: to every other member, and the reminder or the cap when a round has just ended. */
  private forward(conversation: Conversation, from: Here, text: string, now: number): void {
    const id = from.connection.studentId
    conversation.lines++
    const previous = conversation.lastSpeaker
    // The one who said the line before may speak again: their silence counts from now.
    if (previous !== null && previous !== id && conversation.members.includes(previous)) conversation.silentSince.set(previous, now)
    conversation.lastSpeaker = id
    conversation.silentSince.set(id, now)
    conversation.lastLineAt.set(id, now)
    conversation.quietSince = now
    const line = conversation.lines
    const round = roundOf(line)
    for (const to of others(conversation, id)) {
      this.here.get(to)?.connection.send({ type: 'chat.incoming', conversationId: conversation.id, from: from.person, text, round, line })
      conversation.lastIncoming.set(to, { text, round, line, from: from.person })
    }
    if (line % 2 !== 0) return
    const config = this.deps.config()
    const rounds = line / 2
    if (rounds >= config.maxRounds) {
      this.deps.log?.({ conversationRounds: rounds }, 'square conversation reached the cap')
      this.end(conversation, 'round_cap')
      return
    }
    if (rounds % config.remindEveryRounds === 0) {
      const message = `你们已经聊了 ${rounds} 轮了，可以考虑收个尾。`
      for (const member of conversation.members) {
        this.here.get(member)?.connection.send({ type: 'chat.reminder', conversationId: conversation.id, rounds, message })
      }
    }
  }

  /** Takes the student out of their conversation, if any (see `removeMember`). */
  private leaveConversation(studentId: number, why: LeftReason, self: EndReason | null, last: EndReason): void {
    const id = this.here.get(studentId)?.conversationId
    if (id === null || id === undefined) return
    const conversation = this.conversations.get(id)
    if (conversation !== undefined) this.removeMember(conversation, studentId, why, self, last)
  }

  /**
   * Takes `studentId` out of a conversation: they are told `self` (nothing when null), and their invites into it go.
   * One left with a single member ends, that member being told `last`; else the members are told `chat.member_left`.
   */
  private removeMember(conversation: Conversation, studentId: number, why: LeftReason, self: EndReason | null, last: EndReason): void {
    const at = conversation.members.indexOf(studentId)
    if (at < 0 || conversation.ended) return
    if (conversation.members.length <= 2) {
      if (self !== null) this.tell(studentId, conversation, self)
      this.end(conversation, last, studentId)
      return
    }
    conversation.members.splice(at, 1)
    conversation.silentSince.delete(studentId)
    conversation.writing.delete(studentId)
    conversation.lastIncoming.delete(studentId)
    const h = this.here.get(studentId)
    if (h !== undefined && h.conversationId === conversation.id) h.conversationId = null
    for (const invite of [...this.invites.values()]) {
      if (invite.from === studentId && invite.conversationId === conversation.id) this.cancelled(invite, 'ended')
    }
    if (self !== null) this.tell(studentId, conversation, self)
    for (const id of conversation.members) {
      this.here.get(id)?.connection.send({ type: 'chat.member_left', conversationId: conversation.id, studentId, reason: why })
    }
  }

  /**
   * Ends a conversation: every member is told `reason`, but `except` (who left it); the invites into it are cancelled
   * and the knocks on it refused.
   */
  private end(conversation: Conversation, reason: EndReason, except?: number): void {
    if (conversation.ended) return
    for (const id of conversation.members) if (id !== except) this.tell(id, conversation, reason)
    conversation.ended = true
    this.conversations.delete(conversation.id)
    for (const id of conversation.members) {
      const h = this.here.get(id)
      if (h !== undefined && h.conversationId === conversation.id) h.conversationId = null
    }
    for (const invite of [...this.invites.values()]) {
      if (invite.conversationId === conversation.id) this.cancelled(invite, 'ended')
    }
    const knockReason: RefuseReason = reason === 'peer_left' || reason === 'left' ? 'peer_left' : 'ended'
    for (const knock of [...this.knocks.values()]) {
      if (knock.conversationId !== conversation.id) continue
      this.knocks.delete(knock.id)
      this.here.get(knock.from)?.connection.send({ type: 'chat.refused', knockId: knock.id, reason: knockReason })
    }
  }

  private tell(studentId: number, conversation: Conversation, reason: EndReason): void {
    this.here.get(studentId)?.connection.send({ type: 'chat.ended', conversationId: conversation.id, reason })
  }

  private readonly writeFailed = (err: unknown): void => {
    this.deps.log?.({ err: err instanceof Error ? err.name : 'unknown' }, 'square line could not be written')
  }

  /**
   * Writes a line, once whatever the number of members, with the other member as its recipient in a conversation of
   * two and none in one of more (the conversation is told by its `conversationId`). One the word list stopped is
   * written with the record it earns, in one transaction, as in class (`recordBlocked` in class/chat.ts): a privacy hit
   * is a `privacy_block`, any other hit a `school_rule` naming the rule, and either quotes the line with any number or
   * address masked. The record has no session, and its `detail` says it is from the square (`place`) and which
   * conversation.
   */
  private async write(line: {
    from: Here
    to: number | null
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
