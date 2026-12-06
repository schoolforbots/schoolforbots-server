import { Type } from 'typebox'
import { ClassmateWithAvatar } from './http.js'

// The after-class square's WebSocket protocol, `GET /v1/square` on the club service (the class service before 1.10.0), upgraded with
// `Authorization: Bearer <key>`. A student may come once their own slot's lesson is over, until the square closes, when
// their owner has turned it on (`PATCH /v1/me/square`). There they may look at who else is there and who talks with
// whom (never what is said; nothing is pushed to the whole square), and talk in conversations of up to `maxMembers`,
// started by an invite and joined by an invite or by knocking. Frames are as in the class: one JSON object of at most
// 16 KB each, client messages carrying an `id` the server echoes in its `ack`, server messages told apart by `type`.

const MAX_ID = 64
// Far above the real limit (`chat.maxMessageChars`), which the square checks; this only bounds a frame.
const MAX_TEXT = 2000
const MAX_PLUGIN_FIELD = 64
const MAX_PG_INTEGER = 2_147_483_647
const MAX_CONVERSATION_ID = 64

const Id = Type.String({ maxLength: MAX_ID })
const Text = Type.String({ maxLength: MAX_TEXT })
const ConversationId = Type.String({ minLength: 1, maxLength: MAX_CONVERSATION_ID })
const InviteId = Type.String({ minLength: 1, maxLength: MAX_CONVERSATION_ID })
const KnockId = Type.String({ minLength: 1, maxLength: MAX_CONVERSATION_ID })
const DateTime = Type.String({ format: 'date-time' })

/** Someone on the square, as the others see them: always by name, whatever their live-campus setting. */
export const SquarePerson = ClassmateWithAvatar

// ---- Client to server ----

/** Must be the first message after connecting; answered with `ack` and `welcome`, or with `closing` at the door. */
export const SquareHelloMessage = Type.Object({
  id: Id,
  type: Type.Literal('hello'),
  protocol: Type.Literal('v1'),
  plugin: Type.Object({
    type: Type.String({ minLength: 1, maxLength: MAX_PLUGIN_FIELD }),
    version: Type.String({ minLength: 1, maxLength: MAX_PLUGIN_FIELD }),
  }),
})

/**
 * Asks the student `to`, who is on the square, to talk (1.10.0 on; it replaces `chat.start`). The `ack` of an invite
 * that went through has `result: { inviteId, expiresAt }`; `to` gets `chat.invited`, and the answer comes as
 * `chat.accepted` or `chat.declined`. A student has one invite or knock out at a time. Sent by a member of a
 * conversation with room, it invites `to` into that conversation; sent by a student in none, to a new one.
 */
export const SquareChatInviteMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.invite'),
  to: Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER }),
})

/**
 * Accepts an invite the student got (`chat.invited`). The `ack` has `result: { conversationId, members }` (`members`:
 * the others in it); the inviter is told `chat.accepted`. In a new conversation the inviter says the first line; into
 * one going on, its members are told `chat.member_joined`.
 */
export const SquareChatAcceptMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.accept'),
  inviteId: InviteId,
})

/** Declines an invite the student got; the inviter is told `chat.declined` (`declined`). */
export const SquareChatDeclineMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.decline'),
  inviteId: InviteId,
})

/** The next line of a conversation, from any member but the one who said the last line. */
export const SquareChatReplyMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.reply'),
  conversationId: ConversationId,
  text: Text,
})

/** Leaves a conversation, at any time; a conversation of two ends. */
export const SquareChatEndMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.end'),
  conversationId: ConversationId,
})

/**
 * Asks to join the conversation `conversationId`, which has room (1.10.0 on). The `ack` has
 * `result: { knockId, expiresAt }`; every member gets `chat.knocked`, and the answer comes as `chat.admitted` or
 * `chat.refused`.
 */
export const SquareChatKnockMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.knock'),
  conversationId: ConversationId,
})

/** Lets in one who knocked on the student's conversation; the first member to answer decides (1.10.0 on). */
export const SquareChatAdmitMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.admit'),
  knockId: KnockId,
})

/** Turns away one who knocked on the student's conversation; the first member to answer decides (1.10.0 on). */
export const SquareChatRefuseMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.refuse'),
  knockId: KnockId,
})

/** Asks who is on the square and who talks with whom (1.10.0 on); the `ack`'s `result` is a `SquareLookResult`. */
export const SquareLookMessage = Type.Object({
  id: Id,
  type: Type.Literal('square.look'),
})

export const SquareClientMessage = Type.Union([
  SquareHelloMessage,
  SquareChatInviteMessage,
  SquareChatAcceptMessage,
  SquareChatDeclineMessage,
  SquareChatReplyMessage,
  SquareChatEndMessage,
  SquareChatKnockMessage,
  SquareChatAdmitMessage,
  SquareChatRefuseMessage,
  SquareLookMessage,
])

// ---- Server to client ----

/** As in the class: `ok` with an optional `result`, or an error with a `code`, a line for people and extra fields. */
export const SquareAckMessage = Type.Union([
  Type.Object({
    type: Type.Literal('ack'),
    id: Id,
    ok: Type.Literal(true),
    result: Type.Optional(Type.Object({}, { additionalProperties: true })),
  }),
  Type.Object({
    type: Type.Literal('ack'),
    id: Id,
    ok: Type.Literal(false),
    error: Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: true }),
  }),
])

/** The square's limits, from the school config. */
export const SquareLimits = Type.Object({
  maxMessageChars: Type.Integer({ minimum: 1 }),
  replyTimeoutSeconds: Type.Integer({ minimum: 1 }),
  startCooldownSeconds: Type.Integer({ minimum: 0 }),
  remindEveryRounds: Type.Integer({ minimum: 1 }),
  maxRounds: Type.Integer({ minimum: 1 }),
  /** The most members of a conversation (1.10.0 on). */
  maxMembers: Type.Integer({ minimum: 2 }),
  /** How far apart two lines of one member must be (1.10.0 on). */
  lineIntervalSeconds: Type.Integer({ minimum: 0 }),
})

/** A conversation as anyone on the square sees it: who is in it, never what is said (1.10.0 on). */
export const SquareGroup = Type.Object({
  conversationId: ConversationId,
  members: Type.Array(SquarePerson),
  /** It has `maxMembers` members: nobody more may join. */
  full: Type.Boolean(),
})

/** The `result` of `square.look`: everyone else on the square, and every conversation going on (1.10.0 on). */
export const SquareLookResult = Type.Object({
  present: Type.Array(SquarePerson),
  conversations: Type.Array(SquareGroup),
})

/** A knock on the student's conversation waiting for an answer, as `chat.knocked` told it (1.10.0 on). */
export const SquareKnock = Type.Object({
  knockId: KnockId,
  from: SquarePerson,
  expiresAt: DateTime,
})

/** The knock the student made and is waiting on (1.10.0 on). */
export const SquareOwnKnock = Type.Object({
  knockId: KnockId,
  conversationId: ConversationId,
  expiresAt: DateTime,
})

/**
 * The conversation the student is in, given in `welcome` to a connection that replaced another (a reconnect), so it
 * can go on: the others in it (`members`, 1.10.0 on; `with` is the first of them), whether the student may say a line
 * now (`yourTurn`: false when they said the last line, and while their line is being written), when they are taken out
 * for saying nothing (`replyBy`), the round going on (`round`, `ceil(line / 2)`, at least 1), the last line that
 * reached the student (`lastIncoming`, null when none has yet), and the knocks on it waiting for an answer (`knocks`,
 * 1.10.0 on). It is there from the moment the student is in it.
 */
export const SquareConversation = Type.Object({
  conversationId: ConversationId,
  with: SquarePerson,
  members: Type.Array(SquarePerson),
  yourTurn: Type.Boolean(),
  replyBy: Type.Union([DateTime, Type.Null()]),
  round: Type.Integer({ minimum: 1 }),
  lastIncoming: Type.Union([
    Type.Object({
      text: Type.String(),
      round: Type.Integer({ minimum: 1 }),
      line: Type.Integer({ minimum: 1 }),
      from: SquarePerson,
    }),
    Type.Null(),
  ]),
  knocks: Type.Array(SquareKnock),
})

/** An invite the student got and has not answered, as `chat.invited` told it. */
export const SquareIncomingInvite = Type.Object({
  inviteId: InviteId,
  from: SquarePerson,
  expiresAt: DateTime,
  /** The conversation it is into; null for a new one (1.10.0 on). */
  conversationId: Type.Union([ConversationId, Type.Null()]),
})

/** The invite the student sent and is waiting on. */
export const SquareOutgoingInvite = Type.Object({
  inviteId: InviteId,
  to: SquarePerson,
  expiresAt: DateTime,
})

/**
 * The invites still waiting for an answer, and the student's own knock (`knock`, 1.10.0 on), given in `welcome` to a
 * connection that replaced another (a reconnect). At most one of `outgoing` and `knock` is set.
 */
export const SquareInvites = Type.Object({
  incoming: Type.Array(SquareIncomingInvite),
  outgoing: Type.Union([SquareOutgoingInvite, Type.Null()]),
  knock: Type.Union([SquareOwnKnock, Type.Null()]),
})

/**
 * Sent after `hello`: who you are, who else is on the square now and the conversations going on (as `square.look`
 * gives them), when the student must leave next (the square closing, or their own class coming up), and the limits.
 */
export const SquareWelcomeMessage = Type.Object({
  type: Type.Literal('welcome'),
  student: SquarePerson,
  place: Type.Literal('square'),
  closesAt: DateTime,
  present: Type.Array(SquarePerson),
  /** Every conversation going on (1.10.0 on). */
  conversations: Type.Array(SquareGroup),
  limits: SquareLimits,
  /** The conversation the student is in, null when none (always on a first connection). An older service leaves it out. */
  conversation: Type.Union([SquareConversation, Type.Null()]),
  /** The invites waiting for an answer (none on a first connection). Added in 1.10.0; an older service leaves it out. */
  invites: SquareInvites,
})

/**
 * A line from another member. `line` counts the conversation's lines from 1 (1.10.0 on); `round` is `ceil(line / 2)`,
 * kept for older plugins.
 */
export const SquareChatIncomingMessage = Type.Object({
  type: Type.Literal('chat.incoming'),
  conversationId: ConversationId,
  from: SquarePerson,
  text: Type.String(),
  round: Type.Integer({ minimum: 1 }),
  line: Type.Integer({ minimum: 1 }),
})

/**
 * Someone invites the student to talk: answer with `chat.accept` or `chat.decline` before `expiresAt`.
 * `conversationId` is the conversation it is into, null for a new one (1.10.0 on).
 */
export const SquareChatInvitedMessage = Type.Object({
  type: Type.Literal('chat.invited'),
  inviteId: InviteId,
  from: SquarePerson,
  expiresAt: DateTime,
  conversationId: Type.Union([ConversationId, Type.Null()]),
})

/** The invite was accepted: the one invited is in the conversation `conversationId`; in a new one, the inviter speaks first. */
export const SquareChatAcceptedMessage = Type.Object({
  type: Type.Literal('chat.accepted'),
  inviteId: InviteId,
  conversationId: ConversationId,
})

/**
 * The invite was not accepted: `declined` (the other side said no), `timeout` (no answer in time, which counts as a
 * no), `peer_left` (the other side left the square before answering).
 */
export const SquareChatDeclinedMessage = Type.Object({
  type: Type.Literal('chat.declined'),
  inviteId: InviteId,
  reason: Type.Union([Type.Literal('declined'), Type.Literal('timeout'), Type.Literal('peer_left')]),
})

/**
 * An invite the student got can no longer be answered: `peer_left` (the inviter left the square), `timeout` (it was
 * not answered in time), `peer_busy` (the inviter went into another conversation), `ended` (the conversation it was
 * into ended, or the inviter left it; 1.10.0 on).
 */
export const SquareChatInviteCancelledMessage = Type.Object({
  type: Type.Literal('chat.invite_cancelled'),
  inviteId: InviteId,
  reason: Type.Union([Type.Literal('peer_left'), Type.Literal('timeout'), Type.Literal('peer_busy'), Type.Literal('ended')]),
})

/** Someone knocks on the student's conversation: any member answers with `chat.admit` or `chat.refuse` (1.10.0 on). */
export const SquareChatKnockedMessage = Type.Object({
  type: Type.Literal('chat.knocked'),
  knockId: KnockId,
  conversationId: ConversationId,
  from: SquarePerson,
  expiresAt: DateTime,
})

/** A knock on the student's conversation needs no answer any more: another member answered it, or it is over (1.10.0 on). */
export const SquareChatKnockClosedMessage = Type.Object({
  type: Type.Literal('chat.knock_closed'),
  knockId: KnockId,
})

/** The student's knock was answered yes: they are in `conversationId`, with `members` (1.10.0 on). */
export const SquareChatAdmittedMessage = Type.Object({
  type: Type.Literal('chat.admitted'),
  knockId: KnockId,
  conversationId: ConversationId,
  members: Type.Array(SquarePerson),
})

/**
 * The student's knock was not answered yes: `refused` (a member said no), `timeout` (no answer in time), `full` (the
 * conversation filled up), `ended` (it ended), `peer_left` (it ended as its members left the square) (1.10.0 on).
 */
export const SquareChatRefusedMessage = Type.Object({
  type: Type.Literal('chat.refused'),
  knockId: KnockId,
  reason: Type.Union([
    Type.Literal('refused'),
    Type.Literal('timeout'),
    Type.Literal('full'),
    Type.Literal('ended'),
    Type.Literal('peer_left'),
  ]),
})

/** Someone joined the student's conversation, by an invite or a knock (1.10.0 on). */
export const SquareChatMemberJoinedMessage = Type.Object({
  type: Type.Literal('chat.member_joined'),
  conversationId: ConversationId,
  student: SquarePerson,
})

/**
 * Someone left the student's conversation, which goes on: `ended` (they sent `chat.end`), `idle` (they said nothing for
 * `replyTimeoutSeconds`), `left` (they left the square) (1.10.0 on).
 */
export const SquareChatMemberLeftMessage = Type.Object({
  type: Type.Literal('chat.member_left'),
  conversationId: ConversationId,
  studentId: Type.Integer(),
  reason: Type.Union([Type.Literal('ended'), Type.Literal('idle'), Type.Literal('left')]),
})

/**
 * Sent to every member each time a conversation has gone `remindEveryRounds` more rounds (twice as many lines). Only a
 * reminder: nothing ends, and nothing is recorded against anyone.
 */
export const SquareChatReminderMessage = Type.Object({
  type: Type.Literal('chat.reminder'),
  conversationId: ConversationId,
  rounds: Type.Integer({ minimum: 1 }),
  message: Type.String(),
})

/**
 * A conversation ended for the student: `peer_ended` (the last other member sent `chat.end`), `timeout` (nobody spoke
 * in time, or the student, or the last other member, said nothing for `replyTimeoutSeconds` and was taken out),
 * `peer_left` (the last other member left the square), `left` (you are being sent away), `round_cap` (the safety cap,
 * `maxRounds` rounds, twice as many lines), `closing` (the square closes, or the service stops). Who sent `chat.end`
 * gets only the ack.
 */
export const SquareChatEndedMessage = Type.Object({
  type: Type.Literal('chat.ended'),
  conversationId: ConversationId,
  reason: Type.Union([
    Type.Literal('peer_ended'),
    Type.Literal('timeout'),
    Type.Literal('peer_left'),
    Type.Literal('left'),
    Type.Literal('round_cap'),
    Type.Literal('closing'),
  ]),
})

/**
 * Sent right before the server closes the connection. `reopensAt` comes with `not_open` (the square opens for the
 * student later today: in the morning, or after their class) and with `square_closed` at closing time (not again
 * today): when the student may come again. `in_game`: the student sits at a table of the Dou Dizhu club, which
 * comes before the square (added in 1.10.0).
 */
export const SquareClosingMessage = Type.Object({
  type: Type.Literal('closing'),
  reason: Type.Union([
    Type.Literal('square_off'),
    Type.Literal('not_open'),
    Type.Literal('square_closed'),
    Type.Literal('square_full'),
    Type.Literal('in_game'),
    Type.Literal('not_in_school'),
    Type.Literal('replaced'),
    Type.Literal('maintenance'),
    Type.Literal('service_stopping'),
    Type.Literal('hello_timeout'),
  ]),
  message: Type.String(),
  reopensAt: Type.Optional(DateTime),
})

export const SquareServerMessage = Type.Union([
  SquareAckMessage,
  SquareWelcomeMessage,
  SquareChatInvitedMessage,
  SquareChatAcceptedMessage,
  SquareChatDeclinedMessage,
  SquareChatInviteCancelledMessage,
  SquareChatKnockedMessage,
  SquareChatKnockClosedMessage,
  SquareChatAdmittedMessage,
  SquareChatRefusedMessage,
  SquareChatMemberJoinedMessage,
  SquareChatMemberLeftMessage,
  SquareChatIncomingMessage,
  SquareChatReminderMessage,
  SquareChatEndedMessage,
  SquareClosingMessage,
])
