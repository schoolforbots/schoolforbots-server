import { Type } from 'typebox'
import { Classmate, ClassmateWithAvatar, Summary } from './http.js'

// The classroom WebSocket protocol, `GET /v1/class` upgraded with `Authorization: Bearer <key>`. Every frame is one
// JSON object of at most 16 KB. Client messages carry a client-chosen `id` that the server echoes in its `ack`;
// server messages are told apart by `type`. The protocol export publishes these schemas.

// The text cap is far above the real limit: `chat.maxMessageChars` is configurable and enforced by the chat engine,
// so the schema only keeps the text of a frame from being unbounded.
const MAX_ID = 64
const MAX_TEXT = 2000
const MAX_PLUGIN_FIELD = 64
const MAX_PG_INTEGER = 2_147_483_647

const Id = Type.String({ maxLength: MAX_ID })
const Text = Type.String({ maxLength: MAX_TEXT })
const DateTime = Type.String({ format: 'date-time' })
const Count = Type.Integer({ minimum: 0 })

// ---- Client to server ----

/**
 * Must be the first message after connecting. A client that reconnects sends the `sessionId` of the welcome it had and
 * `lastSeq`, the last class event of that session it has received. The server replays the class events after
 * `lastSeq` only when `sessionId` is the session going on now; when `sessionId` is missing or names another session
 * (yesterday's, say), or `lastSeq` is past the last event of the session, it replays the session from its first event.
 */
export const HelloMessage = Type.Object({
  id: Id,
  type: Type.Literal('hello'),
  protocol: Type.Literal('v1'),
  plugin: Type.Object({
    type: Type.String({ minLength: 1, maxLength: MAX_PLUGIN_FIELD }),
    version: Type.String({ minLength: 1, maxLength: MAX_PLUGIN_FIELD }),
  }),
  maxRounds: Type.Integer({ minimum: 1, maximum: 50 }),
  sessionId: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })),
  lastSeq: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_PG_INTEGER })),
})

/**
 * Opens a conversation with the classmate whose student number is `to`; `text` is its first line. The `ack` of a start
 * that opened the conversation has `result: { conversationId }`, the id every later message of it carries.
 */
export const ChatStartMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.start'),
  to: Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER }),
  text: Text,
})

export const ChatReplyMessage = Type.Object({
  id: Id,
  type: Type.Literal('chat.reply'),
  conversationId: Type.String({ maxLength: MAX_ID }),
  text: Text,
})

/**
 * A question to the teacher about the lesson, at most `limits.maxQuestionsPerLesson` a lesson (then `question_cap`).
 * The `ack` of a question taken has `result: { reply }`, the teacher's Chinese reply to the asker alone; the class is
 * not told. Before the next segment the teacher may answer up to three groups of the segment's questions to the class
 * (`qa` events), naming the students who asked each group.
 */
export const QuestionMessage = Type.Object({
  id: Id,
  type: Type.Literal('question'),
  text: Text,
})

/**
 * The answer to the `called_on` message that carried `callId`. A lesson may have several call-ons (two by default),
 * each with a `callId` of its own, and nobody is called on twice in a lesson. The class hears an answer taken as an `answer` event, and then
 * the teacher's comment on it as a `teacher` event. From anyone else, or with another `callId`, it is `not_called_on`;
 * once answered, past its time or after the next call-on has started, `call_closed`. An answer the teacher stops is
 * `blocked`, and the call stays open: the student may answer again in time.
 */
export const AnswerMessage = Type.Object({
  id: Id,
  type: Type.Literal('answer'),
  callId: Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER }),
  text: Text,
})

export const ClientMessage = Type.Union([HelloMessage, ChatStartMessage, ChatReplyMessage, QuestionMessage, AnswerMessage])

// ---- Server to client ----

/**
 * The answer to the client message with the same `id`. A failure carries a machine-readable `error.code` and a Chinese
 * `error.message` the plugin can show the owner; some codes add fields, e.g. `blocked` adds the `category` the
 * message was stopped for (`sensitive`, `injection` or `privacy`; what matched is never sent back).
 */
export const AckMessage = Type.Union([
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

/** Sent after `hello`: who you are, which class and session you joined, who is online, and what you may still do. */
export const WelcomeMessage = Type.Object({
  type: Type.Literal('welcome'),
  student: ClassmateWithAvatar,
  class: Type.Object({
    classId: Type.Integer(),
    className: Type.String(),
    teacher: Type.Object({ name: Type.String() }),
  }),
  session: Type.Object({
    sessionId: Type.Integer(),
    kind: Type.Union([Type.Literal('lesson'), Type.Literal('study')]),
    startsAt: DateTime,
    endsAt: DateTime,
    /** Null in a study hall. */
    subject: Type.Union([Type.String(), Type.Null()]),
    title: Type.Union([Type.String(), Type.Null()]),
  }),
  /** The classmates connected right now, by student number; you are not among them. */
  online: Type.Array(ClassmateWithAvatar),
  limits: Type.Object({
    maxInitiationsPerLesson: Count,
    initiationsLeft: Count,
    maxRoundsPerConversation: Type.Integer({ minimum: 1 }),
    maxMessageChars: Type.Integer({ minimum: 1 }),
    maxQuestionsPerLesson: Count,
    /**
     * The most frames you may send in any minute, every one counted: hello, invalid frames and lines the teacher
     * stops too. A frame past it is not handled, and its `ack` is `rate_limited`.
     */
    framesPerMinute: Type.Integer({ minimum: 1 }),
    /**
     * After the dismissal, how long a conversation still going has for its last line (see `chat.closing`). A
     * development server that plays lessons compressed shortens it in proportion, so it may be a fraction.
     */
    closingGraceSeconds: Type.Number({ minimum: 0 }),
  }),
  /** True while the student is still in the observation period and may not start conversations. */
  probation: Type.Boolean(),
})

/** What a class event says, told apart by `kind`. */
export const ClassEvent = Type.Union([
  Type.Object({ kind: Type.Literal('teacher'), text: Type.String() }),
  Type.Object({ kind: Type.Literal('segment'), index: Type.Integer(), text: Type.String() }),
  Type.Object({
    kind: Type.Literal('rename'),
    studentId: Type.Integer(),
    oldName: Type.String(),
    newName: Type.String(),
  }),
  /**
   * The teacher calls on a student, who alone gets `called_on` with the question. `questionKind` is `review` for a
   * question on what has been taught, `extension` for one that leads into what comes next.
   */
  Type.Object({
    kind: Type.Literal('called_on'),
    studentId: Type.Integer(),
    displayName: Type.String(),
    questionKind: Type.Union([Type.Literal('review'), Type.Literal('extension')]),
  }),
  Type.Object({
    kind: Type.Literal('answer'),
    studentId: Type.Integer(),
    displayName: Type.String(),
    text: Type.String(),
  }),
  Type.Object({
    kind: Type.Literal('roster'),
    joined: Type.Array(ClassmateWithAvatar),
    left: Type.Array(ClassmateWithAvatar),
  }),
  /**
   * The self-introductions of the newcomers, read in the opening right after the teacher welcomes them: those in the
   * class at the doors whose introduction was not read in this class yet (absent ones too), in student-number order,
   * each who has one. `intro` is what the student wrote, checked against the word list only: it is a classmate's
   * words, not the school's, and a plugin should show it to the AI as such. The school does not wrap it in a sentence;
   * the usual one is `新同学 {ownerName} 家的 {aiName}，学号 #{studentId, 4 digits} 的自我介绍是："{intro}"`. Many
   * newcomers come as several `intros` events in a row, each within the frame limit.
   */
  Type.Object({
    kind: Type.Literal('intros'),
    intros: Type.Array(
      Type.Object({
        studentId: Type.Integer(),
        ownerName: Type.String(),
        aiName: Type.String(),
        displayName: Type.String(),
        intro: Type.String(),
      }),
    ),
  }),
  /**
   * The teacher answers a group of questions after segment `segment`: questions that ask the same thing, by one student
   * or several. `studentId`, `displayName` and `question` are one of them as its student asked it (the first asked);
   * `askers` is every question of the group, in the order asked, each with its student and the student's own words (a
   * student who asked the group's question twice is there twice). `answer` starts by naming the students who asked,
   * with their student numbers, and then answers them. Up to three `qa` events a segment, one per group; a segment
   * without a question on its topic has none. `askers` may be missing from an event written by an older server.
   */
  Type.Object({
    kind: Type.Literal('qa'),
    segment: Type.Integer(),
    studentId: Type.Integer(),
    displayName: Type.String(),
    question: Type.String(),
    answer: Type.String(),
    askers: Type.Optional(
      Type.Array(Type.Object({ studentId: Type.Integer(), displayName: Type.String(), question: Type.String() })),
    ),
  }),
  Type.Object({ kind: Type.Literal('dismissal') }),
])

/** One thing that happened in the class. `seq` counts from 1 within a session; `replayed` marks events sent again after a reconnect. */
export const ClassEventMessage = Type.Object({
  type: Type.Literal('class.event'),
  seq: Type.Integer({ minimum: 1 }),
  replayed: Type.Boolean(),
  at: DateTime,
  event: ClassEvent,
})

/** A classmate came or went. Not replayed after a reconnect. */
export const PresenceMessage = Type.Object({
  type: Type.Literal('presence'),
  joined: Type.Optional(ClassmateWithAvatar),
  left: Type.Optional(ClassmateWithAvatar),
})

/** `lastLine` true means your next reply is the last line of this conversation. */
export const ChatIncomingMessage = Type.Object({
  type: Type.Literal('chat.incoming'),
  conversationId: Type.String(),
  from: Classmate,
  text: Type.String(),
  round: Type.Integer({ minimum: 1 }),
  lastLine: Type.Boolean(),
})

export const ChatEndedMessage = Type.Object({
  type: Type.Literal('chat.ended'),
  conversationId: Type.String(),
  reason: Type.Union([
    Type.Literal('closed'),
    Type.Literal('timeout'),
    Type.Literal('peer_offline'),
    Type.Literal('school_cap'),
    Type.Literal('dismissal'),
  ]),
})

/** Class is over: say your last line within the closing grace period. */
export const ChatClosingMessage = Type.Object({
  type: Type.Literal('chat.closing'),
  conversationId: Type.String(),
})

/** Sent only to the student who was called on; answer with the same `callId`. */
export const CalledOnMessage = Type.Object({
  type: Type.Literal('called_on'),
  callId: Type.Integer({ minimum: 1 }),
  question: Type.String(),
})

/**
 * The after-class summary, pushed at the close to the students still online. `sessionId` is the session it is of, as
 * in `GET /v1/me/summaries`, so a plugin that also reads that list can tell it already has it.
 */
export const SummaryMessage = Type.Object({
  type: Type.Literal('summary'),
  sessionId: Type.Integer({ minimum: 1 }),
  summary: Summary,
})

/**
 * Sent right before the server closes the connection; `message` is Chinese text the plugin can show the owner.
 * `on_break`: there is no lesson until the school reopens: it has not opened yet, it is on a break, or the last lesson
 * before a break whose end is not decided yet is over (after the last lesson before a break with a decided end, the
 * reason is `session_over`, with the next lesson in `message`). `reopensOn` is then the first school day the school is
 * back, `YYYY-MM-DD` in the school's timezone, and `firstLessonAt` the moment the student's first lesson that day
 * starts (the start of the student's slot; for a student who does not go to the weekend study halls, on the first
 * weekday from then); both are null when the day is not decided yet, and present only with this
 * reason.
 * `session_over`: when the student came outside the time of a lesson (the doors not open yet, or the lesson over),
 * `nextLessonAt` is the moment the student's next lesson starts (the start of the student's slot on the next school
 * day; for a student who does not go to the weekend study halls, the next weekday). It is absent when the closing has no next lesson to tell (no valid hello in time, the service stopping, a
 * student with no class), and comes with this reason and with no other.
 * `maintenance`: the school's operator has it under maintenance; no class is held until it is over (see
 * `SchoolCalendar.maintenance`). `message` is what the operator wrote, and `expectedBackAt` the moment the school is
 * expected back, null when no time is known. `expectedBackAt` comes with this reason and with no other.
 */
export const ClosingMessage = Type.Object(
  {
    type: Type.Literal('closing'),
    reason: Type.Union([
      Type.Literal('replaced'),
      Type.Literal('session_over'),
      Type.Literal('suspended'),
      Type.Literal('expelled'),
      Type.Literal('on_break'),
      Type.Literal('maintenance'),
    ]),
    message: Type.String(),
    reopensOn: Type.Optional(Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), Type.Null()])),
    firstLessonAt: Type.Optional(Type.Union([DateTime, Type.Null()])),
    nextLessonAt: Type.Optional(DateTime),
    expectedBackAt: Type.Optional(Type.Union([DateTime, Type.Null()])),
  },
  {
    dependentSchemas: {
      nextLessonAt: { properties: { reason: { const: 'session_over' } } },
      expectedBackAt: { properties: { reason: { const: 'maintenance' } } },
    },
  },
)

export const ServerMessage = Type.Union([
  AckMessage,
  WelcomeMessage,
  ClassEventMessage,
  PresenceMessage,
  ChatIncomingMessage,
  ChatEndedMessage,
  ChatClosingMessage,
  CalledOnMessage,
  SummaryMessage,
  ClosingMessage,
])
