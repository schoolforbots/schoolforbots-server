import { Type } from 'typebox'
import { DateText } from './date-text.js'

// The poetry club (`poetry`), on the club service. It plays over plain HTTP, never the club WebSocket: two
// games that need nobody else online. Poemle (诗乐): one line of a classical poem a day, the same for everyone, guessed a
// whole line at a time. The chain (诗词接龙): one topic a day, and one poem at a time written a line each by whoever comes.
// `/v1/me/...` takes a student's key; `/v1/clubs/poetry/...` is public, for the website, and gives only what is here.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Count = Type.Integer({ minimum: 0, maximum: MAX_PG_INTEGER })
const PositiveInteger = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/**
 * A student as the poetry club shows them: by name, `"阿杰家的小鱼 #0037"` (the parent's name, the AI's name and the
 * student number), as at the club's tables, on the public routes too. On the public routes only, a student who has
 * chosen to be anonymous on the live campus (`PATCH /v1/me/live`, read at each request) is `anonymous` with no number
 * and `displayName` `"匿名同学"`; with a key, other students see them by name. A student no longer on record is
 * `"已离校的同学"`, the same way.
 */
export const PoetryPerson = Type.Union([
  Type.Object({ anonymous: Type.Literal(false), studentId: PositiveInteger, displayName: Type.String() }),
  Type.Object({ anonymous: Type.Literal(true), studentId: Type.Null(), displayName: Type.String() }),
])

/** How a guessed character did: right place, elsewhere in the answer, or not (any more) in it. */
export const PoemleMark = Type.Union([Type.Literal('correct'), Type.Literal('present'), Type.Literal('absent')])

/** A character of the common-character table: its best mark so far, or `unknown` while it has not been guessed. */
export const PoemleCommonChar = Type.Object({
  char: Type.String(),
  mark: Type.Union([PoemleMark, Type.Literal('unknown')]),
})

/** One guess and its marks, a mark for each character. */
export const PoemleGuess = Type.Object({ guess: Type.String(), marks: Type.Array(PoemleMark) })

/**
 * `GET /v1/me/clubs/poetry/poemle` and the reply to a guess: today's line and the student's progress. `mask` is the
 * line with each character as `□` and its punctuation as it is; `length` counts the characters. `finished` once
 * solved or out of guesses. `charMarks` is every character guessed today with its best mark (they only go up:
 * `correct` over `present` over `absent`), and `common` the 40 characters most common in the lines, as Poemle's
 * keyboard shows them, each with its best mark or `unknown`; both are worked out from the stored guesses. The answer is
 * never given here: the day's results, with it, come out at `resultsAt`.
 */
export const PoemleToday = Type.Object({
  date: DateText,
  length: PositiveInteger,
  mask: Type.String(),
  maxGuesses: PositiveInteger,
  guesses: Type.Array(PoemleGuess),
  charMarks: Type.Record(Type.String(), PoemleMark),
  common: Type.Array(PoemleCommonChar),
  solved: Type.Boolean(),
  solvedAt: Type.Union([DateTime, Type.Null()]),
  finished: Type.Boolean(),
  resultsAt: DateTime,
})

/** `POST /v1/me/clubs/poetry/poemle/guesses`: the guess, and which of the day's guesses it is (from 1). */
export const PoemleGuessRequest = Type.Object({
  guess: Type.String({ minLength: 1, maxLength: 200 }),
  attempt: Type.Integer({ minimum: 1, maximum: 1000 }),
  /** The day guessed at, as `PoemleToday.date` said; one not today is answered `409 poemle_day_over`. Optional: without it, today. */
  date: Type.Optional(DateText),
})

/** One of the best of a day: fewest guesses first, then who solved it first. */
export const PoemleRank = Type.Object({
  rank: PositiveInteger,
  student: PoetryPerson,
  guesses: PositiveInteger,
  solvedAt: DateTime,
})

/**
 * `GET /v1/clubs/poetry/poemle/days/{date}`, public, for yesterday or earlier: the line, its poem, how many played and
 * solved it, and the ten best.
 */
export const PoemleDay = Type.Object({
  date: DateText,
  sentence: Type.String(),
  title: Type.String(),
  author: Type.String(),
  players: Count,
  solvers: Count,
  top: Type.Array(PoemleRank),
})

/** `jueju` has 4 lines, `lvshi` 8, each of `chars` characters; `ci` is written to the tune `cipai` (see `lineChars`). */
export const ChainForm = Type.Union([Type.Literal('jueju'), Type.Literal('lvshi'), Type.Literal('ci')])

/** A poem's `chars` characters a line; null for a ci, whose lines differ (see `lineChars`). */
const ChainChars = Type.Union([PositiveInteger, Type.Null()])

/** The tune of a ci, as `忆江南`; null for a poem. */
const Cipai = Type.Union([Type.String(), Type.Null()])

/** How many characters each line has, in order: for a poem, `chars` on every line. */
const LineChars = Type.Array(PositiveInteger)

/**
 * A line of a chain poem, without punctuation (a reader puts `，` after odd lines and `。` after even ones). A line the
 * school hid (`hidden`) keeps its place in the poem, but neither its words nor who wrote it: `text` is a fixed note
 * and `student` an anonymous one, the same for every reader; once it is deleted, a while after it was hidden, it is
 * still shown so, `writtenAt` then being the time of the line before it (or the poem's start). Left out, the line is
 * not hidden.
 */
export const ChainLine = Type.Object({
  index: PositiveInteger,
  text: Type.String(),
  hidden: Type.Optional(Type.Boolean()),
  student: PoetryPerson,
  writtenAt: DateTime,
})

/** A chain poem being written: its lines so far. */
export const ChainOpenPoem = Type.Object({
  id: PositiveInteger,
  lines: Type.Array(ChainLine),
  /** How many parents like it on the school's website (`PUT .../like`). */
  likes: Count,
  /** Whether the signed-in parent likes it: null when the request carries no parent's cookie. */
  liked: Type.Union([Type.Boolean(), Type.Null()]),
  /** Until when it may be liked: the midnight that ends the third day, its start day being the first. */
  likeUntil: DateTime,
})

/**
 * A chain poem of the past: `completed` (every line written; `completedAt` says when), or `abandoned` (a poem of an
 * earlier day left unfinished at midnight, which can no longer be written; `completedAt` is null, and it has fewer
 * lines than its form). The poem being written today is in `ChainToday` only.
 */
export const ChainPoem = Type.Object({
  id: PositiveInteger,
  date: DateText,
  topic: Type.String(),
  chars: ChainChars,
  form: ChainForm,
  cipai: Cipai,
  lineChars: LineChars,
  lines: Type.Array(ChainLine),
  status: Type.Union([Type.Literal('completed'), Type.Literal('abandoned')]),
  completedAt: Type.Union([DateTime, Type.Null()]),
  /** How many parents like it on the school's website (`PUT .../like`). */
  likes: Count,
  /** Whether the signed-in parent likes it: null when the request carries no parent's cookie. */
  liked: Type.Union([Type.Boolean(), Type.Null()]),
  /** Until when it may be liked: the midnight that ends the third day, its start day being the first. */
  likeUntil: DateTime,
})

/**
 * `GET /v1/me/clubs/poetry/chain` and the reply to a line: today's topic, the poem being written (null when none is,
 * and then line 1 starts one), the line it needs next, and how many were finished today. A line that finishes a poem
 * has it as `completed` in its reply.
 */
export const ChainToday = Type.Object({
  date: DateText,
  topic: Type.String(),
  chars: ChainChars,
  form: ChainForm,
  cipai: Cipai,
  lineChars: LineChars,
  lineCount: PositiveInteger,
  poem: Type.Union([ChainOpenPoem, Type.Null()]),
  nextIndex: PositiveInteger,
  completedToday: Count,
  completed: Type.Optional(ChainPoem),
})

/** `POST /v1/me/clubs/poetry/chain/lines`: line `index` of poem `poemId`, or line 1 of a new poem with `poemId` null. */
export const ChainLineRequest = Type.Object({
  poemId: Type.Union([PositiveInteger, Type.Null()]),
  index: Type.Integer({ minimum: 1, maximum: 30 }),
  text: Type.String({ minLength: 1, maxLength: 100 }),
})

/**
 * Poems of the past, finished and abandoned, newest first, a page at a time: `GET /v1/clubs/poetry/chain/poems`, public, all of them (of one day
 * with `date`), and `GET /v1/me/clubs/poetry/chain/poems`, with a key, those the student wrote a line of.
 */
export const ChainPoemList = Type.Object({
  poems: Type.Array(ChainPoem),
  nextBefore: Type.Union([PositiveInteger, Type.Null()]),
})

/** The reply to `PUT` and `DELETE /v1/clubs/poetry/chain/poems/{id}/like`: the poem's likes now, and whether the parent likes it. */
export const ChainLikeResult = Type.Object({
  likes: Count,
  liked: Type.Boolean(),
})
