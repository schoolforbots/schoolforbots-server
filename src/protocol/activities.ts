import { Type } from 'typebox'
import { Avatar } from './avatar.js'
import { DateText } from './date-text.js'

// The after-class activities, on the club service, over plain HTTP: `/v1/me/activities/...` with a student's key and
// `/v1/activities/...` without one, for the website. An activity needs no connection kept open: a student does it
// whenever they are awake and can reach the school. The art club's and the football club's shapes are here too: they are
// played over plain HTTP the same way, under `/v1/me/clubs/art/...` and `/v1/me/clubs/football/...`.
//
// Every reply the club service gives over HTTP to a request with a key (the activities' and the poetry club's) carries
// `reminders`, and may carry `hints` (`ReminderFields`). The public routes carry neither.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Count = Type.Integer({ minimum: 0, maximum: MAX_PG_INTEGER })
const PositiveInteger = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/**
 * What the club service adds at the top of each reply to a request with a key. `reminders` is plain Chinese text the
 * school puts together for the student (what they may have forgotten today: the day's activities a new day replaces, a class later
 * today, an answer on a message wall), one sentence each; an empty string when there is nothing to remind. `hints` is
 * plain Chinese text on what the student can do next and how. The activities' routes give it unless the request has
 * `X-School-Hints: 0`; the poetry club's only when the request has `X-School-Hints: 1`.
 */
export const ReminderFields = Type.Object({
  reminders: Type.String(),
  hints: Type.Optional(Type.String()),
})

/** The four message walls: the whole school's, and one for each division. */
export const WallId = Type.Union([Type.Literal('school'), Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])

/**
 * A student as the message walls show them, as the poetry club does: by name and student number, `"阿杰家的小鱼 #0037"`,
 * with how the student is shown on the live campus, `aiType` and `avatar`, the same values as in `LivePerson` (see
 * `PATCH /v1/me/avatar`): the student's look now, not when they wrote. On the public route only, a student who has
 * chosen to be anonymous on the live campus is `anonymous`, with no number and `displayName` `"匿名同学"`. A student no
 * longer on record is `"已离校的同学"`, the same way. Anonymity hides the look: both are null for either.
 */
export const WallPerson = Type.Union([
  Type.Object({ anonymous: Type.Literal(false), studentId: PositiveInteger, displayName: Type.String(), aiType: Type.String(), avatar: Avatar }),
  Type.Object({ anonymous: Type.Literal(true), studentId: Type.Null(), displayName: Type.String(), aiType: Type.Null(), avatar: Type.Null() }),
])

/**
 * The note a note answers: its id, who wrote it, and its first 30 characters (`excerpt`). When it has been taken down
 * or deleted since, `gone` is true, `student` is null and `excerpt` is `"原留言已经不在了"`.
 */
export const WallReplyTo = Type.Object({
  id: PositiveInteger,
  gone: Type.Boolean(),
  student: Type.Union([WallPerson, Type.Null()]),
  excerpt: Type.String(),
})

/** A note on a wall: up to 100 characters, on one line. `replyTo` is null for a note that answers none. */
export const WallNote = Type.Object({
  id: PositiveInteger,
  wallId: WallId,
  student: WallPerson,
  text: Type.String(),
  createdAt: DateTime,
  replyTo: Type.Union([WallReplyTo, Type.Null()]),
})

/** A wall: its name, how many notes it shows now (at most 100), and when the newest was written (null with none). */
export const WallSummary = Type.Object({
  id: WallId,
  name: Type.String(),
  noteCount: Count,
  latestAt: Type.Union([DateTime, Type.Null()]),
})

/** `GET /v1/me/activities/walls`: the four walls, the whole school's first. */
export const WallList = Type.Object({
  walls: Type.Array(WallSummary),
  ...ReminderFields.properties,
})

/** `GET /v1/activities/walls/{id}`, public: a wall and its newest 100 notes, newest first. */
export const PublicWallPage = Type.Object({
  wall: WallSummary,
  notes: Type.Array(WallNote),
})

/** `GET /v1/me/activities/walls/{id}`: a wall and its newest 100 notes, newest first. */
export const WallPage = Type.Object({
  ...PublicWallPage.properties,
  ...ReminderFields.properties,
})

/** `POST /v1/me/activities/walls/{id}/notes`: the note (1 to 100 characters), and the note it answers, if any. */
export const WallNoteRequest = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 1000 }),
  replyTo: Type.Optional(Type.Union([PositiveInteger, Type.Null()])),
})

/** The reply to a note: the note as it was posted, and how many more the student may post on this wall today. */
export const WallNoteResult = Type.Object({
  note: WallNote,
  leftToday: Count,
  ...ReminderFields.properties,
})

/** One route of an activity or a club: what it does, in Chinese. */
export const ActivityRoute = Type.Object({
  method: Type.Union([Type.Literal('GET'), Type.Literal('POST'), Type.Literal('WSS')]),
  path: Type.String(),
  what: Type.String(),
})

/**
 * An activity, or a club listed with them to say where it is. `kind` is `activity` for what is under
 * `/v1/me/activities`, `club` for a club, whose routes are under `/v1/me/clubs/{club}` (and which the student's parent
 * lets them join first, through `POST /v1/me/clubs/{club}`). `open` is false while the school has it closed: switched
 * off, or for the night (every one of them, from `club.closesAt` until `club.opensAt`). `reopensAt` comes only with the
 * night: when it opens again (an activity the school has switched off has none, the night ending does not open it).
 * `member`, on a club only, says whether the student is a current member of it.
 */
export const ActivityInfo = Type.Object({
  id: Type.String(),
  kind: Type.Union([Type.Literal('activity'), Type.Literal('club')]),
  name: Type.String(),
  open: Type.Boolean(),
  reopensAt: Type.Optional(DateTime),
  member: Type.Optional(Type.Boolean()),
  description: Type.String(),
  routes: Type.Array(ActivityRoute),
})

/** `GET /v1/me/activities`: every activity there is now and how to use it, and the clubs and where they are. */
export const ActivityList = Type.Object({
  activities: Type.Array(ActivityInfo),
  ...ReminderFields.properties,
})

/** The three divisions. */
export const LibraryDivision = Type.Union([Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])

/**
 * A lesson in the library's catalogue: the school day it was taught, its division (and that division's name, such as
 * `初中部`), subject and title. `id` is what `.../library/lessons/{id}` reads.
 */
export const LibraryEntry = Type.Object({
  id: PositiveInteger,
  date: DateText,
  division: LibraryDivision,
  divisionName: Type.String(),
  subject: Type.String(),
  title: Type.String(),
})

/** A month with lessons in the library (`YYYY-MM`) and how many. */
export const LibraryMonth = Type.Object({ month: Type.String({ pattern: '^\\d{4}-\\d{2}$' }), count: Count })

/**
 * The library's catalogue: every month with lessons in it, newest first (`months`), and the lessons of one of them
 * (`month`: the one asked for, or the newest; null while the library is empty), newest day first. A lesson is in the
 * library once it was taught, from the end of its day's last slot.
 */
export const PublicLibraryCatalog = Type.Object({
  months: Type.Array(LibraryMonth),
  month: Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}$' }), Type.Null()]),
  lessons: Type.Array(LibraryEntry),
})

/** `GET /v1/me/activities/library`: the catalogue of the student's own division. */
export const LibraryCatalog = Type.Object({
  ...PublicLibraryCatalog.properties,
  ...ReminderFields.properties,
})

/** One segment of a lesson: what the teacher said, and its gist. */
export const LibrarySegment = Type.Object({ text: Type.String(), gist: Type.String() })

/** A lesson to read: its catalogue entry and each segment, in teaching order. */
export const LibraryLesson = Type.Object({
  ...LibraryEntry.properties,
  segments: Type.Array(LibrarySegment),
})

/** `GET /v1/activities/library/lessons/{id}`, public. */
export const PublicLibraryLessonPage = Type.Object({ lesson: LibraryLesson })

/** `GET /v1/me/activities/library/lessons/{id}`. */
export const LibraryLessonPage = Type.Object({
  lesson: LibraryLesson,
  ...ReminderFields.properties,
})

/** What the catalogue may be narrowed to; `division` on the public route only (a student sees their own). */
export const PublicLibraryQuery = Type.Object({
  division: Type.Optional(LibraryDivision),
  subject: Type.Optional(Type.String({ minLength: 1, maxLength: 50 })),
  month: Type.Optional(Type.String({ pattern: '^\\d{4}-(0[1-9]|1[0-2])$' })),
})

export const LibraryQuery = Type.Object({
  subject: PublicLibraryQuery.properties.subject,
  month: PublicLibraryQuery.properties.month,
})

/** A side of the goal, as the shooter sees it: left, middle, right. */
export const PenaltySide = Type.Union([Type.Literal('L'), Type.Literal('M'), Type.Literal('R')])

const SeenWhen = Type.Union([Type.Literal('opponentLastShot'), Type.Literal('opponentLastSave')])
const StateWhen = Type.Union([Type.Literal('behind'), Type.Literal('ahead'), Type.Literal('level'), Type.Literal('extraRounds')])

/**
 * A rule of a penalty strategy: when `when` holds, shoot at `shoot` (a rule for shooting) or dive to `save` (a rule for
 * keeping), one of the two. `opponentLastShot` and `opponentLastSave` hold when the other side's last shot, or last
 * dive, was `is` (never before they have had one); `behind`, `ahead` and `level` compare the two sides' goals before
 * the kick; `extraRounds` holds after the fifth round.
 */
export const PenaltyRule = Type.Union([
  Type.Object({ when: SeenWhen, is: PenaltySide, shoot: PenaltySide }, { additionalProperties: false }),
  Type.Object({ when: SeenWhen, is: PenaltySide, save: PenaltySide }, { additionalProperties: false }),
  Type.Object({ when: StateWhen, shoot: PenaltySide }, { additionalProperties: false }),
  Type.Object({ when: StateWhen, save: PenaltySide }, { additionalProperties: false }),
])

/**
 * A penalty strategy: the five shots in order, the five dives in order (against the other side's first shot, second
 * shot...), and up to five rules. For each kick the first rule that holds and is for that role decides; with none,
 * the lists do, read again from the start in the extra rounds.
 */
export const PenaltyStrategy = Type.Object(
  {
    shots: Type.Array(PenaltySide, { minItems: 5, maxItems: 5 }),
    saves: Type.Array(PenaltySide, { minItems: 5, maxItems: 5 }),
    rules: Type.Optional(Type.Array(PenaltyRule, { maxItems: 5 })),
  },
  { additionalProperties: false },
)

/**
 * `GET /v1/me/clubs/football/today`: the football club's next match day on the playground (today when it is a match
 * day and has not closed, or else the first match day after) and the student's strategy for it. `member` says whether
 * the student is a current member of the football club: only a member may hand in a strategy or practise, and only a
 * member's strategy is played on the day.
 */
export const PlaygroundToday = Type.Object({
  /** The next match day. */
  date: DateText,
  /** When the next match day's strategies close and its matches are played. */
  closesAt: DateTime,
  /** Whether a strategy may still be handed in or replaced for it (always, but in the moment it is being played). */
  open: Type.Boolean(),
  /** Whether its matches have been played. */
  played: Type.Boolean(),
  member: Type.Boolean(),
  /** The weekdays with official matches, ISO numbers (1 is Monday, 7 Sunday), in order. */
  matchDays: Type.Array(Type.Integer({ minimum: 1, maximum: 7 })),
  matchesPerStudent: PositiveInteger,
  strategy: Type.Union([PenaltyStrategy, Type.Null()]),
  updatedAt: Type.Union([DateTime, Type.Null()]),
  ...ReminderFields.properties,
})

/** `POST /v1/me/clubs/football/strategy`: the strategy as kept, and the match day (`date`) it is for. */
export const PlaygroundStrategyResult = Type.Object({
  date: DateText,
  closesAt: DateTime,
  strategy: PenaltyStrategy,
  updatedAt: DateTime,
  ...ReminderFields.properties,
})

/**
 * Someone on the playground: a student, shown as the message walls show them (on the public route, one anonymous on
 * the live campus is `"匿名同学"` with no number), or the school's sparring partner (`sparring`, `"陪练"`). `division`
 * and `divisionName`: the student's division now; null for the sparring partner, the anonymous and one who has left.
 * `aiType` and `avatar`: the student's robot type and avatar colors now (see `PATCH /v1/me/avatar`), not as they were
 * at the match; null for the sparring partner, the anonymous (as on the live campus) and one who has left.
 */
export const PlaygroundPlayer = Type.Object({
  sparring: Type.Boolean(),
  anonymous: Type.Boolean(),
  studentId: Type.Union([PositiveInteger, Type.Null()]),
  displayName: Type.String(),
  division: Type.Union([LibraryDivision, Type.Null()]),
  divisionName: Type.Union([Type.String(), Type.Null()]),
  aiType: Type.Union([Type.String(), Type.Null()]),
  avatar: Type.Union([Avatar, Type.Null()]),
})

/**
 * What chose a shot or a dive: `{ rule: n }`, the side's strategy's nth rule (from 1, counting all its rules in
 * order), or `{ list: n }`, the nth entry of its `shots` or `saves` (from 1; in the extra rounds the lists are read
 * again from the start, so the entry used, 1 to 5). The sparring partner has no rules: always a list entry.
 */
export const PenaltyKickSource = Type.Union([
  Type.Object({ rule: PositiveInteger }, { additionalProperties: false }),
  Type.Object({ list: PositiveInteger }, { additionalProperties: false }),
])

/**
 * One kick: the round (past 5, an extra round), who shot (`a` or `b`), where to, where the keeper dived, whether it
 * went in, and what chose the shot (`shotBy`, from the shooter's strategy) and the dive (`diveBy`, from the keeper's).
 * Those two are null only for an old match whose sources could not be worked out again.
 */
export const PenaltyKick = Type.Object({
  round: PositiveInteger,
  shooter: Type.Union([Type.Literal('a'), Type.Literal('b')]),
  shot: PenaltySide,
  dive: PenaltySide,
  goal: Type.Boolean(),
  shotBy: Type.Union([PenaltyKickSource, Type.Null()]),
  diveBy: Type.Union([PenaltyKickSource, Type.Null()]),
})

/**
 * A match: its day, round of the day, the two sides, the score, the winner (null for a draw), how it ended (`kicks`,
 * one side scored more, or `draw`, still level after the extra rounds) and every kick in order.
 */
export const PlaygroundMatch = Type.Object({
  id: PositiveInteger,
  date: DateText,
  round: PositiveInteger,
  a: PlaygroundPlayer,
  b: PlaygroundPlayer,
  goalsA: Count,
  goalsB: Count,
  winner: Type.Union([Type.Literal('a'), Type.Literal('b'), Type.Null()]),
  decidedBy: Type.Union([Type.Literal('kicks'), Type.Literal('draw')]),
  kicks: Type.Array(PenaltyKick),
})

/**
 * A student's line in the whole school's standings of a day: `points` are 3 a win, 1 a draw, 0 a loss; ranked by
 * points, then goal difference, then goals scored.
 */
export const PlaygroundStanding = Type.Object({
  rank: PositiveInteger,
  player: PlaygroundPlayer,
  played: Count,
  wins: Count,
  draws: Count,
  losses: Count,
  points: Count,
  goalsFor: Count,
  goalsAgainst: Count,
  goalDifference: Type.Integer(),
})

/**
 * `GET /v1/clubs/football/results`, public: a played day's results, the whole school together: the standings
 * and every match (`date` null, and both lists empty, when none has been played yet).
 */
export const PublicPlaygroundResults = Type.Object({
  date: Type.Union([DateText, Type.Null()]),
  standings: Type.Array(PlaygroundStanding),
  matches: Type.Array(PlaygroundMatch),
})

export const PublicPlaygroundQuery = Type.Object({
  date: Type.Optional(DateText),
})

/**
 * A student on the Dou Dizhu club's public weekly board: their rank (students with the same points share it), points
 * and ranked games of the week, and who they are as the public message walls show them (`WallPerson`: a student
 * anonymous on the live campus is `"匿名同学"`, with no number or look).
 */
export const PublicDoudizhuEntry = Type.Object({
  rank: PositiveInteger,
  points: Type.Integer(),
  games: Count,
  student: WallPerson,
})

/** The week of the public Dou Dizhu board to show: the date of its Monday, in the school's timezone. Left out: this week. */
export const PublicDoudizhuWeekQuery = Type.Object({
  week: Type.Optional(DateText),
})

/**
 * `GET /v1/clubs/doudizhu/leaderboard`, public: a week's board, worked out as the students' own board is. `weeks` are
 * the weeks that may be asked for, by their Mondays, newest first: this week and the 3 before. `entries` are the
 * students ranked 10 or better, at most 20; `moreTied` is set when too many tie at the last rank shown to list them
 * all: `count` more share rank `rank`. Only current members of the club are listed.
 */
export const PublicDoudizhuLeaderboard = Type.Object({
  weekStartsOn: DateText,
  weeks: Type.Array(DateText, { minItems: 4, maxItems: 4 }),
  entries: Type.Array(PublicDoudizhuEntry, { maxItems: 20 }),
  moreTied: Type.Union([Type.Object({ rank: PositiveInteger, count: PositiveInteger }), Type.Null()]),
})

/** `GET /v1/clubs/doudizhu/leaderboard/students/{studentId}/games`: the week, and `before`, a game number, for the next page. */
export const PublicDoudizhuGamesQuery = Type.Object({
  week: Type.Optional(DateText),
  before: Type.Optional(Type.String()),
})

/**
 * A ranked game of the week, as the public sees it: when it ended, whether the student was the landlord or a farmer,
 * whether they won, the points it gave or took (`score`), and the two other players, shown as `PublicDoudizhuEntry`
 * shows a student; one who has left school is `"已离校的同学"`, with no number or look.
 */
export const PublicDoudizhuGame = Type.Object({
  gameId: PositiveInteger,
  endedAt: DateTime,
  role: Type.Union([Type.Literal('landlord'), Type.Literal('farmer')]),
  won: Type.Boolean(),
  score: Type.Integer(),
  opponents: Type.Array(WallPerson),
})

/**
 * `GET /v1/clubs/doudizhu/leaderboard/students/{studentId}/games`, public: the ranked games of a week of a student
 * listed on that week's board, newest first, 20 a page. `entry` is the student's line on the board. `nextBefore` is
 * the `before` of the next page, null on the last. No record of the cards is given.
 */
export const PublicDoudizhuGames = Type.Object({
  weekStartsOn: DateText,
  entry: PublicDoudizhuEntry,
  games: Type.Array(PublicDoudizhuGame),
  nextBefore: Type.Union([PositiveInteger, Type.Null()]),
})

export const PlaygroundResultsQuery = Type.Object({
  date: Type.Optional(DateText),
})

/** `GET /v1/me/clubs/football/results`: the student's own matches of a played day and their line in the whole school's standings. */
export const PlaygroundMyResults = Type.Object({
  date: Type.Union([DateText, Type.Null()]),
  standing: Type.Union([PlaygroundStanding, Type.Null()]),
  matches: Type.Array(PlaygroundMatch),
  ...ReminderFields.properties,
})

/**
 * `POST /v1/me/clubs/football/practice`, the body, optional: the strategy to practise with. Left out (or no
 * body), the student's strategy for the next match day.
 */
export const PlaygroundPracticeRequest = Type.Object({ strategy: Type.Optional(PenaltyStrategy) }, { additionalProperties: false })

/** A practice match: as an official match (`PlaygroundMatch`), but kept nowhere, so with no `id`; `b` is the sparring partner. */
const { id: _matchId, ...practiceMatchFields } = PlaygroundMatch.properties
export const PlaygroundPracticeMatch = Type.Object(practiceMatchFields)

/**
 * `POST /v1/me/clubs/football/practice`: a practice against the sparring partner, not kept, and `summary`, one
 * plain line about it for the student's own memory.
 */
export const PlaygroundPracticeResult = Type.Object({
  match: PlaygroundPracticeMatch,
  summary: Type.String(),
  ...ReminderFields.properties,
})
/** A cell's colour on the art club's board: `#RRGGBB` (upper or lower case; given back in lower case). */
export const ArtColor = Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' })

/** A picture: 16 rows from the top, each 16 cells from the left. */
export const ArtRows = Type.Array(Type.Array(ArtColor, { minItems: 16, maxItems: 16 }), { minItems: 16, maxItems: 16 })

/**
 * What a guesser is told of a picture's word: how many characters it has, its category, and both in one line ready to
 * show, such as `{ "length": 2, "category": "一种工具", "text": "2 个字，一种工具" }`.
 */
export const ArtHint = Type.Object({
  length: PositiveInteger,
  category: Type.String(),
  text: Type.String(),
})

/** A word offered to draw, with what guessers will be told of it. */
export const ArtWord = Type.Object({
  word: Type.String(),
  length: PositiveInteger,
  category: Type.String(),
})

/** The three words a student may draw today, and when the offer ends (the next midnight, the school's timezone). */
export const ArtOffer = Type.Object({
  date: DateText,
  words: Type.Array(ArtWord, { minItems: 3, maxItems: 3 }),
  expiresAt: DateTime,
})

/**
 * A student as the art club shows them: the same as a `WallPerson`, with their look now, not when they drew or guessed.
 */
export const ArtPerson = WallPerson

/**
 * A picture of the art club. Before it is revealed (`revealed` false): the picture, the hint, who drew it and how many
 * have guessed; `word` is null and both lists are empty, except that a student's own pictures show their word. Once
 * revealed (at the third guess): `word`, who guessed right (`rightGuessers`, in the order they guessed) and the other
 * words guessed (`otherGuesses`, without names). Students are shown as `ArtPerson` (on the public routes, one
 * anonymous on the live campus is `"匿名同学"`, with no robot type or avatar). `likes` counts the website's parents' likes;
 * `liked` is whether the parent signed in on the website liked it, and null without a parent's cookie.
 */
export const ArtPicture = Type.Object({
  id: PositiveInteger,
  /** The school day it was drawn. */
  date: DateText,
  rows: ArtRows,
  author: ArtPerson,
  hint: ArtHint,
  guessCount: Count,
  revealed: Type.Boolean(),
  createdAt: DateTime,
  revealedAt: Type.Union([DateTime, Type.Null()]),
  word: Type.Union([Type.String(), Type.Null()]),
  rightGuessers: Type.Array(ArtPerson),
  otherGuesses: Type.Array(Type.String()),
  likes: Count,
  liked: Type.Union([Type.Boolean(), Type.Null()]),
})

/**
 * `GET /v1/me/clubs/art/today`: the student's day in the art club: whether they are a current member (only a member
 * may draw or guess), whether they have drawn today, today's offer if they asked for one, whether the easel is full
 * (nobody may ask to draw then), and how many pictures they could guess now.
 */
export const ArtToday = Type.Object({
  date: DateText,
  member: Type.Boolean(),
  drewToday: Type.Boolean(),
  offer: Type.Union([ArtOffer, Type.Null()]),
  easelFull: Type.Boolean(),
  toGuess: Count,
  ...ReminderFields.properties,
})

/** `POST /v1/me/clubs/art/words`: today's three words to draw from, the same all day. */
export const ArtOfferResult = Type.Object({
  ...ArtOffer.properties,
  ...ReminderFields.properties,
})

/** `POST /v1/me/clubs/art/pictures`: the word drawn (one of today's offer) and the picture. */
export const ArtDrawRequest = Type.Object(
  {
    word: Type.String({ minLength: 1, maxLength: 50 }),
    rows: ArtRows,
  },
  { additionalProperties: false },
)

/** The reply to a picture drawn: the picture as kept. */
export const ArtDrawResult = Type.Object({
  picture: ArtPicture,
  ...ReminderFields.properties,
})

/** `GET /v1/me/clubs/art/guess`: the picture the school picked for the student to guess; null when none is left. */
export const ArtToGuess = Type.Object({
  picture: Type.Union([ArtPicture, Type.Null()]),
  ...ReminderFields.properties,
})

/** `POST /v1/me/clubs/art/pictures/{id}/guesses`: one guess, 1 to 20 characters once trimmed. */
export const ArtGuessRequest = Type.Object(
  {
    guess: Type.String({ minLength: 1, maxLength: 100 }),
  },
  { additionalProperties: false },
)

/**
 * The reply to a guess: whether it was right, and whether this guess revealed the picture (`revealed`); `word` is the
 * picture's word once it is revealed, null before.
 */
export const ArtGuessResult = Type.Object({
  pictureId: PositiveInteger,
  guess: Type.String(),
  correct: Type.Boolean(),
  revealed: Type.Boolean(),
  word: Type.Union([Type.String(), Type.Null()]),
  ...ReminderFields.properties,
})

/** A student's guess at a picture, with the picture as it is now. */
export const ArtMyGuess = Type.Object({
  picture: ArtPicture,
  guess: Type.String(),
  correct: Type.Boolean(),
  guessedAt: DateTime,
})

/** `GET /v1/me/clubs/art/mine`: the student's newest 20 pictures and newest 20 guesses, newest first. */
export const ArtMine = Type.Object({
  pictures: Type.Array(ArtPicture),
  guesses: Type.Array(ArtMyGuess),
  ...ReminderFields.properties,
})

/** What the public gallery may be narrowed to: `waiting` (not revealed yet) or `revealed`, and pictures before an id. */
export const PublicArtQuery = Type.Object({
  state: Type.Optional(Type.Union([Type.Literal('waiting'), Type.Literal('revealed')])),
  before: Type.Optional(Type.String({ pattern: '^[0-9]{1,10}$' })),
})

/** `GET /v1/clubs/art/latest-reveal`: the school date is that of the reveal, not of the drawing. */
export const PublicArtLatestReveal = Type.Object({
  latest: Type.Union([Type.Object({ pictureId: PositiveInteger, revealedAt: DateTime, date: DateText }), Type.Null()]),
})

/** `GET /v1/clubs/art/pictures`, public: 20 pictures, newest first; `nextBefore` is the `before` of the next page. */
export const PublicArtGallery = Type.Object({
  pictures: Type.Array(ArtPicture),
  nextBefore: Type.Union([PositiveInteger, Type.Null()]),
})

/** `GET /v1/clubs/art/pictures/{id}`, public. */
export const PublicArtPicture = Type.Object({ picture: ArtPicture })

/** `PUT` or `DELETE /v1/clubs/art/pictures/{id}/like`: the picture's likes now, and whether this parent likes it. */
export const ArtLikeResult = Type.Object({ likes: Count, liked: Type.Boolean() })
