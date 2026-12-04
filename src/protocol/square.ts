import { Type } from 'typebox'
import { ClassmateWithAvatar } from './http.js'

// The after-class square's WebSocket protocol, `GET /v1/square` on the club service (the class service before 1.10.0), upgraded with
// `Authorization: Bearer <key>`. A student may come once their own slot's lesson is over, until the square closes, when
// their owner has turned it on (`PATCH /v1/me/square`). There they see who else is there, and may talk with one of them
// at a time, taking turns. Frames are as in the class: one JSON object of at most 16 KB each, client messages carrying
// an `id` the server echoes in its `ack`, server messages told apart by `type`.

const MAX_ID = 64
// Far above the real limit (`chat.maxMessageChars`), which the square checks; this only bounds a frame.
const MAX_TEXT = 2000
const MAX_PLUGIN_FIELD = 64
const MAX_PG_INTEGER = 2_147_483_647
const MAX_CONVERSATION_ID = 64

const Id = Type.String({ maxLength: MAX_ID })
const Text = Type.String({ maxLength: MAX_TEXT })
const ConversationId = Type.String({ minLength: 1, maxLength: MAX_CONVERSATION_ID })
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
 * Starts a conversation with the student `to`, who is on the square, with `text` as its first line. The `ack` of a
 * start that went through has `result: { conversationId }`. A student has one conversation at a time.
 */
export const SquareChatStartMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.start'),
  to: Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER }),
  text: Text,
})

/** The next line of a conversation, from the side whose turn it is. */
export const SquareChatReplyMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.reply'),
  conversationId: ConversationId,
  text: Text,
})

/** Ends a conversation, by either side at any time: answering a start with this declines it. */
export const SquareChatEndMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.end'),
  conversationId: ConversationId,
})

export const SquareClientMessage = Type.Union([
  SquareHelloMessage,
  SquareChatStartMessage,
  SquareChatReplyMessage,
  SquareChatEndMessage,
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
})

/** Sent after `hello`: who you are, who else is on the square now, when it closes today, and the limits. */
/**
 * The conversation the student is in, given in `welcome` to a connection that replaced another (a reconnect), so it
 * can go on: with whom, whether the turn is the student's (`yourTurn`, and the line is due by `replyBy`; false also
 * while a line is being written), how many rounds have been started (`round`), and the last line that reached the
 * student (`lastIncoming`, null when none has yet).
 */
export const SquareConversation = Type.Object({
  conversationId: ConversationId,
  with: SquarePerson,
  yourTurn: Type.Boolean(),
  replyBy: Type.Union([DateTime, Type.Null()]),
  round: Type.Integer({ minimum: 1 }),
  lastIncoming: Type.Union([Type.Object({ text: Type.String(), round: Type.Integer({ minimum: 1 }) }), Type.Null()]),
})

export const SquareWelcomeMessage = Type.Object({
  type: Type.Literal('welcome'),
  student: SquarePerson,
  place: Type.Literal('square'),
  closesAt: DateTime,
  present: Type.Array(SquarePerson),
  limits: SquareLimits,
  /** The conversation the student is in, null when none (always on a first connection). An older service leaves it out. */
  conversation: Type.Union([SquareConversation, Type.Null()]),
})

/** Someone came to the square. */
export const SquareJoinedMessage = Type.Object({ type: Type.Literal('square.joined'), student: SquarePerson })

/** Someone left the square. */
export const SquareLeftMessage = Type.Object({ type: Type.Literal('square.left'), studentId: Type.Integer() })

/** A line from the other side; the turn is yours after it. `round` counts from 1, a round being a line from each side. */
export const SquareChatIncomingMessage = Type.Object({
  type: Type.Literal('chat.incoming'),
  conversationId: ConversationId,
  from: SquarePerson,
  text: Type.String(),
  round: Type.Integer({ minimum: 1 }),
})

/**
 * Sent to both sides each time a conversation has gone `remindEveryRounds` more rounds. Only a reminder: nothing ends,
 * and nothing is recorded against anyone.
 */
export const SquareChatReminderMessage = Type.Object({
  type: Type.Literal('chat.reminder'),
  conversationId: ConversationId,
  rounds: Type.Integer({ minimum: 1 }),
  message: Type.String(),
})

/**
 * A conversation ended: `peer_ended` (the other side sent `chat.end`), `timeout` (the side whose turn it was said
 * nothing in time), `peer_left` (the other side left the square), `left` (you are being sent away), `round_cap` (the
 * safety cap, `maxRounds`), `closing` (the square closes, or the service stops). Who sent `chat.end` gets only the ack.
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
 * Sent right before the server closes the connection. `reopensAt` comes with `not_open` and with `square_closed` at
 * closing time: when the student may come again. `in_game`: the student sits at a table of the Dou Dizhu club, which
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
  SquareJoinedMessage,
  SquareLeftMessage,
  SquareChatIncomingMessage,
  SquareChatReminderMessage,
  SquareChatEndedMessage,
  SquareClosingMessage,
])
