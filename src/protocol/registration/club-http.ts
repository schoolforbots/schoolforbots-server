import { Type } from 'typebox'
import { Absent, Auto, BidValue, Cards, ClubId, ClubPerson, ClubStatsSummary, DoudizhuResult, GameId, Move, Seat, Turn } from '../club.js'
import { DateText } from '../date-text.js'

// The replies of the clubs' HTTP API that the registration service answers: joining and leaving a club, and the Dou
// Dizhu club's records, leaderboard and past games. Playing Dou Dizhu goes over the club WebSocket
// (`src/protocol/club.ts`). Every other club route, the poetry, art and football clubs' and any new club's, is the club
// service's.
// Joining and leaving, and the routes for records, the leaderboard and past games, answer with the shapes here. The
// protocol export publishes them all with the rest of the HTTP API.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Count = Type.Integer({ minimum: 0, maximum: MAX_PG_INTEGER })
const PositiveInteger = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/**
 * A club one can join: the clubs played over the club WebSocket (`ClubId`), and the ones played over HTTP: the poetry
 * club (`src/protocol/poetry.ts`), the art club (`art`) and the football club (`football`, its penalty shoot-out on the
 * playground; both in `src/protocol/activities.ts`). A plugin skips a club it does not know.
 */
export const MemberClubId = Type.Union([ClubId, Type.Literal('poetry'), Type.Literal('art'), Type.Literal('football')])

/**
 * `GET /v1/me/clubs/{club}`, `POST` to join and `DELETE` to leave: whether the student is a member of the club, and
 * since when; `joinedAt` is null when they are not.
 */
export const ClubMembership = Type.Object({
  club: MemberClubId,
  member: Type.Boolean(),
  joinedAt: Type.Union([DateTime, Type.Null()]),
})

/**
 * Times something is closed, in order, from the start of today in the school's timezone to 24 hours from now: each with
 * its own start and end, cut only at the two ends of that span (one that started before today's 00:00 starts then, and
 * one going on 24 hours from now ends then). Those over already today are among them.
 */
const Closures = Type.Array(Type.Object({ startsAt: DateTime, endsAt: DateTime }))

/**
 * When the clubs are closed: `enabled` is false when the school has turned every club off (one club turned off alone
 * leaves it true, and that club answers `club_closed`), and `closures` lists the times the clubs are closed from the
 * start of today to 24 hours from now (see `Closures`), the lessons' and the night's. It is the `clubs` field of
 * `SchoolCalendar`.
 */
export const ClubHours = Type.Object({
  enabled: Type.Boolean(),
  closures: Closures,
})

/**
 * When the poetry, art and football clubs, the library and the message walls are closed: `closures`, their nights
 * (`club.closesAt` to `club.opensAt`), over the same span as `ClubHours`; empty when the school has no night. The
 * switches and maintenance are not among them. It is the `activities` field of `SchoolCalendar`.
 */
export const ActivityHours = Type.Object({ closures: Closures })

/**
 * When the after-class square is closed for the whole school: `closures`, the times outside `square.opensAt` to
 * `square.closesAt`, over the same span as `ClubHours`. A student's own class shuts it for them too, and is not among
 * them; nor are the switches and maintenance. It is the `square` field of `SchoolCalendar`.
 */
export const SquareHours = Type.Object({ closures: Closures })

/**
 * `GET /v1/me/clubs/doudizhu/stats`: the student's doudizhu record. `games` and `wins` count every
 * game, bots or not; `landlordGames` and `landlordWins` those they were the landlord in. `points` are the points of the
 * ranked games in all and this week (the leaderboard's week), and may be below zero; `rankedGames` is how many ranked
 * games there were. `springs` and `antiSprings` count the games won with a spring or anti-spring, `bombs` and `rockets`
 * the ones the student played, and `maxMultiplier` is the highest multiplier of their games (0 with none). `timeouts`
 * counts the steps that timed out, `trusteeMoves` the steps the trustee made for them, and `illegalMoves` the steps sent
 * back as `illegal_move`. No win rate is sent: work it out from the counts.
 */
export const DoudizhuStats = Type.Object({
  ...ClubStatsSummary.properties,
  landlordGames: Count,
  landlordWins: Count,
  rankedGames: Count,
  springs: Count,
  antiSprings: Count,
  bombs: Count,
  rockets: Count,
  maxMultiplier: Count,
  timeouts: Count,
  trusteeMoves: Count,
  illegalMoves: Count,
})

/** A student on a leaderboard: their rank (students with the same points share it), points and games played. */
export const LeaderboardEntry = Type.Object({
  rank: PositiveInteger,
  studentId: PositiveInteger,
  displayName: Type.String(),
  className: Type.String(),
  points: Type.Integer(),
  games: Count,
})

/**
 * `GET /v1/me/clubs/doudizhu/leaderboard?board=week`: the week's board, the only one (`board` may be left out).
 * `weekStartsOn` is the first day of the week the board is of. `entries` is the top of the board, at most 20. `me` is
 * the student's own entry when they are on the board but not in `entries`, null otherwise.
 * `moreTied` is set when too many tie at the last rank shown to list them all: `count` more share rank `rank`.
 */
export const ClubLeaderboard = Type.Object({
  board: Type.Literal('week'),
  weekStartsOn: DateText,
  entries: Type.Array(LeaderboardEntry, { maxItems: 20 }),
  me: Type.Union([LeaderboardEntry, Type.Null()]),
  moreTied: Type.Union([Type.Object({ rank: PositiveInteger, count: PositiveInteger }), Type.Null()]),
})

/**
 * `GET /v1/me/clubs/doudizhu/games?before=<gameId>`: the student's games, newest first, a page at
 * a time. `role` is null for a game with no landlord; `score` is the student's score in it. `nextBefore` is the
 * `before` of the next page, null on the last one.
 */
export const ClubGameList = Type.Object({
  games: Type.Array(
    Type.Object({
      gameId: GameId,
      endedAt: DateTime,
      outcome: DoudizhuResult.properties.outcome,
      role: Type.Union([Type.Literal('landlord'), Type.Literal('farmer'), Type.Null()]),
      score: Type.Integer(),
      multiplier: PositiveInteger,
      ranked: Type.Boolean(),
    }),
  ),
  nextBefore: Type.Union([GameId, Type.Null()]),
})

/** When a recorded step was made; null in a game recorded before steps had their times. */
const ActionAt = Type.Union([DateTime, Type.Null()])

/**
 * One step of a recorded game: a `TableAction` with `at`, when it was made (null in a game recorded before steps had
 * their times).
 */
export const RecordedAction = Type.Union([
  Type.Object({ turn: Turn, seat: Seat, action: Type.Literal('bid'), bid: BidValue, move: Absent, auto: Auto, at: ActionAt }),
  Type.Object({ turn: Turn, seat: Seat, action: Type.Literal('play'), move: Move, bid: Absent, auto: Auto, at: ActionAt }),
  Type.Object({ turn: Turn, seat: Seat, action: Type.Literal('pass'), bid: Absent, move: Absent, auto: Auto, at: ActionAt }),
])

/**
 * `GET /v1/me/clubs/doudizhu/games/{gameId}`: the whole of one game, for the three who played it
 * only. `seats` is who sat where and `dealt` the cards each seat was dealt, both by seat; `bottom` is the bottom cards.
 * `actions` is every step by `turn`, each with `at`, when it was made (null in a game recorded before steps had their
 * times). `reacts` are the reactions the whole table saw, with seats for who sent them and
 * whom they named (`to` null for nobody), and `text` what was shown. `result` is how the game ended.
 */
export const DoudizhuGameRecord = Type.Object({
  gameId: GameId,
  startedAt: DateTime,
  endedAt: DateTime,
  seats: Type.Array(ClubPerson, { minItems: 3, maxItems: 3 }),
  dealt: Type.Array(Cards, { minItems: 3, maxItems: 3 }),
  bottom: Cards,
  actions: Type.Array(RecordedAction),
  reacts: Type.Array(
    Type.Object({
      at: DateTime,
      from: Seat,
      to: Type.Union([Seat, Type.Null()]),
      kind: Type.Union([Type.Literal('emoji'), Type.Literal('phrase'), Type.Literal('text')]),
      content: Type.String(),
      text: Type.String(),
    }),
  ),
  result: DoudizhuResult,
})
