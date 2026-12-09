import { Type } from 'typebox'
import { PenaltyStrategy, PlaygroundMatch, PlaygroundPlayer } from '../activities.js'
import { Avatar } from '../avatar.js'
import { ClubGameList, DoudizhuGameRecord } from './club-http.js'
import { DateText } from '../date-text.js'

// What a parent signed in on the school's website may watch again of their own students (`/v1/parent/replays/...`):
// the classes they attended, the Dou Dizhu games they played, and the football club's penalty shoot-out matches they
// played. Classmates and other players are shown by name, as
// the student saw them in class and at the table; the live campus's anonymity does not apply. `anonId` is always null
// now, kept for clients that read it.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Division = Type.Union([Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])
const Slot = Type.Union([Type.Literal('morning'), Type.Literal('afternoon'), Type.Literal('evening')])
const SessionId = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/** Who someone in a replay is: by student number. `anonId` is always null, kept for clients that read it. */
const Who = {
  studentId: Type.Union([Type.Integer(), Type.Null()]),
  anonId: Type.Union([Type.String(), Type.Null()]),
}

/** A classmate in a replay, by name. */
export const ReplayPerson = Type.Object({ ...Who, displayName: Type.String() })

/** A classmate who came or went, with how they were shown then. */
const ReplayClassmate = Type.Object({
  ...Who,
  displayName: Type.String(),
  aiType: Type.Union([Type.String(), Type.Null()]),
  avatar: Type.Union([Avatar, Type.Null()]),
})

/**
 * A class event (`ClassEvent` of the class WebSocket) as a replay shows it: every student in it is a `ReplayPerson`
 * (`studentId` and `anonId`). A `called_on` event carries the question the teacher asked.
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
    /** The question the teacher asked, without the name in front; null when the teacher's line is missing. */
    question: Type.Union([Type.String(), Type.Null()]),
  }),
  Type.Object({ kind: Type.Literal('answer'), ...Who, displayName: Type.String(), text: Type.String() }),
  Type.Object({ kind: Type.Literal('roster'), joined: Type.Array(ReplayClassmate), left: Type.Array(ReplayClassmate) }),
  Type.Object({
    kind: Type.Literal('intros'),
    intros: Type.Array(
      Type.Object({
        ...Who,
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

/**
 * A seat of a replayed game: a student by name (`studentId`, with their look as the game recorded it), or a bot
 * (`bot` true, `studentId` null).
 */
export const ReplaySeat = Type.Object({
  ...Who,
  displayName: Type.String(),
  bot: Type.Boolean(),
  aiType: Type.Optional(Type.String()),
  avatar: Type.Optional(Avatar),
})

/**
 * `GET /v1/parent/replays/doudizhu`: the student's games, as `ClubGameList`, each with `others`: the other two seats,
 * in seat order, as the whole replay shows them (`ReplaySeat`).
 */
export const DoudizhuReplayList = Type.Object({
  games: Type.Array(
    Type.Object({
      ...ClubGameList.properties.games.items.properties,
      others: Type.Array(ReplaySeat, { minItems: 2, maxItems: 2 }),
    }),
  ),
  nextBefore: ClubGameList.properties.nextBefore,
})

/** `GET /v1/parent/replays/doudizhu/{gameId}`: the whole game as `DoudizhuGameRecord`, with the seats as `ReplaySeat`. */
export const DoudizhuReplay = Type.Object({
  ...DoudizhuGameRecord.properties,
  seats: Type.Array(ReplaySeat, { minItems: 3, maxItems: 3 }),
})

const MatchId = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })
const MatchSide = Type.Union([Type.Literal('a'), Type.Literal('b')])

/**
 * `GET /v1/parent/replays/football`: the student's matches of the football club's penalty shoot-out, newest first.
 * `side` is the student's side; `opponent` the other side (`PlaygroundPlayer`, a student by name, or the sparring
 * partner); `goalsFor` and `goalsAgainst` the score from the student's side; `winner` as in `PlaygroundMatch` (`a`,
 * `b` or null for a draw). `nextBefore` asks for the next page, null at the end.
 */
export const FootballReplayList = Type.Object({
  matches: Type.Array(
    Type.Object({
      matchId: MatchId,
      date: DateText,
      round: PlaygroundMatch.properties.round,
      side: MatchSide,
      opponent: PlaygroundPlayer,
      goalsFor: PlaygroundMatch.properties.goalsA,
      goalsAgainst: PlaygroundMatch.properties.goalsB,
      winner: PlaygroundMatch.properties.winner,
      decidedBy: PlaygroundMatch.properties.decidedBy,
    }),
  ),
  nextBefore: Type.Union([MatchId, Type.Null()]),
})

/**
 * `GET /v1/parent/replays/football/{matchId}`: the whole match as `PlaygroundMatch`, with `side`, the student's side,
 * and `strategy`, the strategy the student played it with (what `shotBy` and `diveBy` of their kicks refer to). The
 * opponent's strategy is not given.
 */
export const FootballReplay = Type.Object({
  ...PlaygroundMatch.properties,
  side: MatchSide,
  strategy: PenaltyStrategy,
})
