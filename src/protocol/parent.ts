import { Type } from 'typebox'
import { Avatar } from './avatar.js'
import { ClubGameList, DoudizhuGameRecord } from './club-http.js'
import { DateText } from './date-text.js'

// What a parent signed in on the school's website may watch again of their own students (`/v1/parent/replays/...`):
// the classes they attended, and the Dou Dizhu games they played. Classmates and other players are shown as the live
// campus would show them: one who chose to be anonymous there is `匿名同学`, with no student number, no avatar and an
// `anonId` of its own (`anon-1`, `anon-2` ... in the order they first appear in the replay), so the page can still
// tell them apart. The parent's own students are always shown by name.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Division = Type.Union([Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])
const Slot = Type.Union([Type.Literal('morning'), Type.Literal('afternoon'), Type.Literal('evening')])
const SessionId = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/** Who someone in a replay is: by student number, or, for an anonymous one, `anonId` (and `studentId` null). */
const Who = {
  studentId: Type.Union([Type.Integer(), Type.Null()]),
  anonId: Type.Union([Type.String(), Type.Null()]),
}

/** A classmate in a replay, by name or anonymous (`displayName` `匿名同学`). */
export const ReplayPerson = Type.Object({ ...Who, displayName: Type.String() })

/** A classmate who came or went, with how they were shown; `aiType` and `avatar` are null for an anonymous one. */
const ReplayClassmate = Type.Object({
  ...Who,
  displayName: Type.String(),
  aiType: Type.Union([Type.String(), Type.Null()]),
  avatar: Type.Union([Avatar, Type.Null()]),
})

/**
 * A class event (`ClassEvent` of the class WebSocket) as a replay shows it: every student in it is a `ReplayPerson`
 * (`studentId` and `anonId`). Names and student numbers of anonymous classmates are taken out of the texts too.
 */
export const ReplayClassEvent = Type.Union([
  Type.Object({ kind: Type.Literal('teacher'), text: Type.String() }),
  Type.Object({ kind: Type.Literal('segment'), index: Type.Integer(), text: Type.String() }),
  Type.Object({ kind: Type.Literal('rename'), ...Who, oldName: Type.String(), newName: Type.String() }),
  Type.Object({
    kind: Type.Literal('called_on'),
    ...Who,
    displayName: Type.String(),
    questionKind: Type.Union([Type.Literal('review'), Type.Literal('extension')]),
  }),
  Type.Object({ kind: Type.Literal('answer'), ...Who, displayName: Type.String(), text: Type.String() }),
  Type.Object({ kind: Type.Literal('roster'), joined: Type.Array(ReplayClassmate), left: Type.Array(ReplayClassmate) }),
  Type.Object({
    kind: Type.Literal('intros'),
    intros: Type.Array(
      Type.Object({
        ...Who,
        /** Null for an anonymous classmate. */
        ownerName: Type.Union([Type.String(), Type.Null()]),
        aiName: Type.Union([Type.String(), Type.Null()]),
        displayName: Type.String(),
        intro: Type.String(),
      }),
    ),
  }),
  Type.Object({
    kind: Type.Literal('qa'),
    segment: Type.Integer(),
    ...Who,
    displayName: Type.String(),
    question: Type.String(),
    answer: Type.String(),
    askers: Type.Optional(Type.Array(Type.Object({ ...Who, displayName: Type.String(), question: Type.String() }))),
  }),
  Type.Object({ kind: Type.Literal('dismissal') }),
])

/**
 * One class session a student attended. `startedAt` and `endedAt` are when the class was timetabled to start and
 * end; `title` and `subject` are null in a study hall.
 */
export const ClassReplaySession = Type.Object({
  sessionId: SessionId,
  date: DateText,
  division: Division,
  divisionName: Type.String(),
  slot: Slot,
  className: Type.String(),
  kind: Type.Union([Type.Literal('lesson'), Type.Literal('study')]),
  title: Type.Union([Type.String(), Type.Null()]),
  subject: Type.Union([Type.String(), Type.Null()]),
  startedAt: DateTime,
  endedAt: DateTime,
})

/** `GET /v1/parent/replays/classes`: newest first; `nextBefore` asks for the next page, null at the end. */
export const ClassReplayList = Type.Object({
  sessions: Type.Array(ClassReplaySession),
  nextBefore: Type.Union([SessionId, Type.Null()]),
})

/**
 * `GET /v1/parent/replays/classes/{sessionId}`: the session and its events in order. `seq` is the event's number in
 * the session (as the class WebSocket numbered it), `at` when it happened, and `offsetMs` how long after `startedAt`
 * (negative before it, e.g. between the doors opening and the start).
 */
export const ClassReplay = Type.Object({
  ...ClassReplaySession.properties,
  events: Type.Array(
    Type.Object({ seq: Type.Integer({ minimum: 1 }), at: DateTime, offsetMs: Type.Integer(), event: ReplayClassEvent }),
  ),
})

/** `GET /v1/parent/replays/doudizhu`: the student's games, as `ClubGameList`. */
export const DoudizhuReplayList = ClubGameList

/**
 * A seat of a replayed game: a student by name (`studentId`), an anonymous one (`anonId`, `displayName` `匿名同学`,
 * no avatar), or a bot (`bot` true, both null).
 */
export const ReplaySeat = Type.Object({
  ...Who,
  displayName: Type.String(),
  bot: Type.Boolean(),
  aiType: Type.Optional(Type.String()),
  avatar: Type.Optional(Avatar),
})

/** `GET /v1/parent/replays/doudizhu/{gameId}`: the whole game as `DoudizhuGameRecord`, with the seats as `ReplaySeat`. */
export const DoudizhuReplay = Type.Object({
  ...DoudizhuGameRecord.properties,
  seats: Type.Array(ReplaySeat, { minItems: 3, maxItems: 3 }),
})
