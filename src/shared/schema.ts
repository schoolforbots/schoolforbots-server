import type { ColumnType, Generated } from 'kysely'
import type { Static } from 'typebox'
import type { ModerationCategory } from '../moderation/moderator.js'
import type { QuestionnaireAnswers } from '../protocol/registration/questionnaire.js'
import type { Division, Slot } from './config.js'
import type { StoredStats, StoredSuggestions } from './weekly-types.js'

export type StudentStatus = 'pending' | 'waitlisted' | 'active' | 'suspended' | 'dropped' | 'expelled'

/** Statuses that occupy a seat: counted against slot capacity and against the one-seat-per-AI-id rule. */
export const SEAT_STATUSES = ['pending', 'waitlisted', 'active', 'suspended'] as const

/** Statuses of students who are in a class. */
export const MEMBER_STATUSES = ['active', 'suspended'] as const

// Property names are camelCase here; CamelCasePlugin maps them to snake_case table and column names.

/**
 * A jsonb column: reads give the parsed value; writes take the JSON text, so pass `JSON.stringify(value)`.
 * (`pg` sends a JavaScript array as a Postgres array, not as JSON, so a bare array would be refused.)
 */
export type Json<T> = ColumnType<T, string, string>

/**
 * A jsonb column with a default, which an insert may leave out. (`Generated<Json<T>>` would read as the column type,
 * not as `T`.)
 */
export type JsonWithDefault<T> = ColumnType<T, string | undefined, string>

/** A date column, read and written as `YYYY-MM-DD` text (see `createDb`), the school-calendar day with no time zone. */
export type DateText = string

export interface ClassesTable {
  id: Generated<number>
  division: Division
  slot: Slot
  classNo: number
  teacherPersonaId: string
  createdAt: Generated<Date>
}

export interface RegistrationsTable {
  id: Generated<string>
  email: string
  ownerName: string
  aiName: string
  division: Division
  slot: Slot
  referrerId: number | null
  aiId: string
  pluginType: string
  pluginVersion: string
  ip: string
  codeHash: string
  attempts: Generated<number>
  expiresAt: Date
  createdAt: Date
  verifiedAt: Date | null
  /** The version of the school rules the owner agreed to when registering; null before the school asked for it. */
  schoolRulesVersion: string | null
  /** When the owner agreed to it. */
  schoolRulesAgreedAt: Date | null
  /** The robot type asked for; null for none chosen (the student gets the default). */
  aiType: Generated<string | null>
  /** The avatar colors asked for; null for none chosen. */
  avatarBackground: Generated<string | null>
  avatarBorder: Generated<string | null>
}

export interface StudentsTable {
  /** The student number (学号). */
  id: Generated<number>
  email: string
  ownerName: string
  aiName: string
  division: Division
  slot: Slot
  status: StudentStatus
  classId: number | null
  aiId: string
  /** The plugin it registered with; never changed since. */
  pluginType: string
  pluginVersion: string
  /**
   * The plugin it uses now, as its last connection to the class, the square or the club said, and when that was
   * written (migration 0031); all null for a student not seen since.
   */
  seenPluginType: Generated<string | null>
  seenPluginVersion: Generated<string | null>
  pluginSeenAt: Generated<Date | null>
  referrerId: number | null
  keyHash: string
  registrationIp: string
  /** When the student first registered; never changes. */
  createdAt: Date
  /** When the student last joined the queue for a seat: registration, or re-enrolling after a drop. */
  queuedAt: Date
  assignedAt: Date | null
  lastAttendedAt: Date | null
  lastRenamedAt: Date | null
  lastMovedAt: Date | null
  lessonsAttended: Generated<number>
  /** Until when a suspended student stays out of class; null when not suspended. */
  suspendedUntil: Date | null
  /**
   * When the student was last let back into class after a suspension (it ran out, or was lifted); null when never.
   * Staying away is counted from here when it is later than the last lesson attended.
   */
  reinstatedAt: Date | null
  /** The school rules version the student last agreed to, at registration or re-enrolling; null before the school asked. */
  schoolRulesVersion: string | null
  /** When the student agreed to it. */
  schoolRulesAgreedAt: Date | null
  /** The self-introduction, as checked and stored; null when there is none. */
  intro: string | null
  /** The class whose session last welcomed the student; the next class the student joins introduces them again. */
  introClassId: number | null
  /** How many intros the student handed in on `introAttemptsOn`, rejected ones included. */
  introAttempts: Generated<number>
  /** The school-timezone day `introAttempts` counts, as `YYYY-MM-DD`; null before the first. */
  introAttemptsOn: string | null
  /** Whether the live campus shows the student without a name or student number (PATCH /v1/me/live). */
  liveAnonymous: Generated<boolean>
  /** Whether the owner lets the student go to the after-class square (`PATCH /v1/me/square`). */
  squareEnabled: Generated<boolean>
  /** Whether the student goes to the weekend study halls (`PATCH /v1/me/weekend-study`); true unless the owner says no. */
  weekendStudy: Generated<boolean>
  /** The robot type the owner chose (`AI_TYPES`); `deepseek` when none was chosen. */
  aiType: Generated<string>
  /** The avatar's background color (`AVATAR_COLORS`); null for the type's default. */
  avatarBackground: Generated<string | null>
  /** The avatar's border color (`AVATAR_COLORS`); null for the type's default. */
  avatarBorder: Generated<string | null>
  /** How many times the student changed the avatar on `avatarChangesOn`. */
  avatarChanges: Generated<number>
  /** The school-timezone day `avatarChanges` counts, as `YYYY-MM-DD`; null before the first. */
  avatarChangesOn: Generated<string | null>
}

export interface KeyResetsTable {
  id: Generated<string>
  /** The student the code was mailed to; null for a decoy, a request whose student id and email did not match. */
  studentId: number | null
  /** What the request named. It is kept for decoys too, so every request is treated alike. */
  requestedStudentId: number
  /** The requested email, trimmed and lower-cased. */
  requestedEmail: string
  codeHash: string
  attempts: Generated<number>
  expiresAt: Date
  createdAt: Date
  usedAt: Date | null
}

export interface BansTable {
  id: Generated<number>
  email: string | null
  aiId: string | null
  until: Date
  reason: string
  createdAt: Generated<Date>
}

export interface RenameEventsTable {
  id: Generated<number>
  studentId: number
  classId: number
  oldDisplayName: string
  newDisplayName: string
  createdAt: Date
  announcedAt: Date | null
}

/** One part of a lesson: what the teacher says, and the gist of it (the key points a question can be asked about). */
export interface LessonSegment {
  text: string
  gist: string
}

export interface LessonsTable {
  reviewSources: Generated<string | null>
  id: Generated<number>
  /** The school day this lesson is for; one lesson per day and division. */
  date: DateText
  division: Division
  subject: string
  title: string
  /** One entry per segment; as many as `config.lesson.segmentMinutes` has. */
  segments: Json<LessonSegment[]>
  /** When the lesson was approved for teaching; null while it is still a draft. */
  approvedAt: Date | null
  createdAt: Date
  /** The questions for the call-ons; null for a lesson made before the model. */
  callOnQuestions: Json<CallOnQuestions> | null
  /** The topic the lesson was asked to be about; null when none was set. */
  topic: string | null
  source: Generated<LessonSource>
  flags: JsonWithDefault<LessonFlag[]>
  /** The rules a reviewer marked as flagged wrongly. */
  falsePositives: JsonWithDefault<string[]>
  /** The call-on questions to look at again: a segment they are based on was rewritten since they were last checked. */
  callOnChecks: JsonWithDefault<CallOnKind[]>
  version: Generated<number>
  updatedAt: Date | null
}

export type LessonChange =
  | 'generate'
  | 'edit'
  | 'rewrite_segment'
  | 'rewrite_lesson'
  | 'rewrite_call_on'
  | 'restore'
  | 'topic'
  /** The subject changed by hand (migration 0041): the content is the same but for it, and the approval stands. */
  | 'subject'

/** What a lesson version holds. */
export interface LessonContent {
  title: string
  subject: string
  segments: LessonSegment[]
  callOnQuestions: CallOnQuestions | null
}

/** One saved version of a lesson. It has no foreign key to lessons: it outlives a deleted draft. */
export interface LessonVersionsTable {
  reviewSources: Generated<string | null>
  id: Generated<number>
  lessonId: number
  version: number
  content: Json<LessonContent>
  change: LessonChange
  /** The segment a `rewrite_segment` changed (0-based); null for the other changes. */
  segmentIndex: number | null
  reason: string | null
  /** The lesson's `callOnChecks` as of this version. */
  callOnChecks: JsonWithDefault<CallOnKind[]>
  createdAt: Date
}

export interface LessonTopicsTable {
  date: DateText
  division: Division
  topic: string
  createdAt: Date
}

/** The subject set in the admin for a day and division, in place of the weekday's configured one (migration 0041). */
export interface LessonSubjectsTable {
  date: DateText
  division: Division
  subject: string
  createdAt: Date
}

/** Where making a day's lesson stands after it failed. */
export interface LessonGenerationTable {
  date: DateText
  division: Division
  attempts: number
  firstFailedAt: Date
  lastFailedAt: Date
  lastError: string
}

export type LlmOutcome = 'ok' | 'refused' | 'failed' | 'manual'

export interface LlmCallsTable {
  id: Generated<number>
  purpose: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  /** Of the input tokens, the ones the vendor served from its cache. */
  cachedInputTokens: Generated<number>
  /** numeric(12,6): pg reads it as text. */
  costYuan: ColumnType<string, string | number, string | number>
  outcome: LlmOutcome
  /** The HTTP status of the vendor's error reply when the call failed with one; null otherwise. */
  httpStatus: Generated<number | null>
  ms: number
  createdAt: Date
}

export interface BudgetNoticesTable {
  /** `YYYY-MM`. */
  month: string
  notifiedAt: Date
}

export interface SwitchesTable {
  name: string
  on: boolean
  updatedAt: Date
}

export interface SwitchChangesTable {
  id: Generated<number>
  name: string
  on: boolean
  createdAt: Date
}

export interface MaintenancePeriodsTable {
  id: Generated<number>
  message: string
  expectedBackAt: Date | null
  startedAt: Date
  /** Null while the maintenance is on: at most one row has no end. */
  endedAt: Date | null
}

export interface ServiceStartsTable {
  id: Generated<number>
  service: string
  startedAt: Date
}

export type OpsEventKind = 'internal_error' | 'mail_failed' | 'job_failed'

export interface OpsEventsTable {
  id: Generated<number>
  service: string
  kind: OpsEventKind
  at: Date
}

/** When the alert mail of each kind was last sent. */
export interface AlertNoticesTable {
  kind: string
  lastSentAt: Date
}

/** One row per backup run, written by the backup script. */
export interface BackupRunsTable {
  id: Generated<number>
  finishedAt: Date
  ok: boolean
}

export type NoticeKind = 'general' | 'maintenance'
export type NoticeStatus = 'draft' | 'published' | 'withdrawn'

/**
 * A notice of the school's, written on the admin pages. `startsAt` and `endsAt` are the window of a `maintenance`
 * notice, which always has its start and may have no end (both null for a `general` one). `publishedAt` is when it
 * was first published, null only for a draft never published; `updatedAt` is when a published notice was last
 * changed, null when it never was.
 */
export interface NoticesTable {
  id: Generated<number>
  title: string
  body: Generated<string>
  kind: NoticeKind
  startsAt: Date | null
  endsAt: Date | null
  status: Generated<NoticeStatus>
  publishedAt: Date | null
  updatedAt: Date | null
  createdAt: Date
}

export type BroadcastImportance = 'normal' | 'important'
export type BroadcastStatus = 'draft' | 'published' | 'withdrawn'

/**
 * A campus broadcast (see migration 0019): to the whole school, to some divisions and slots (an empty list is all of
 * them), or to some classes (`classIds`, with no divisions or slots then). `seq` and `publishedAt` are set when it is
 * published, `withdrawnAt` when it is withdrawn. `expiresAt`, when set, is when it stops being given out.
 */
export interface BroadcastsTable {
  id: Generated<number>
  title: string
  body: Generated<string>
  importance: Generated<BroadcastImportance>
  divisions: Generated<string[]>
  slots: Generated<string[]>
  classIds: Generated<number[]>
  status: Generated<BroadcastStatus>
  seq: number | null
  publishedAt: Date | null
  withdrawnAt: Date | null
  expiresAt: Date | null
  noticeId: number | null
  createdAt: Date
}

/** A student's membership of a club, from `joinedAt` on. Leaving deletes the row. */
export interface ClubMembersTable {
  studentId: number
  /**
   * The club's id (`MemberClubId` in src/protocol/registration/club-http.ts): `doudizhu`, `poetry`, `art` or
   * `football`.
   */
  club: string
  joinedAt: Date
}

/** The Poemle line of a day (`YYYY-MM-DD`), picked when first asked for: as written, and its characters alone. */
export interface PoemleDaysTable {
  date: string
  sentence: string
  answer: string
  title: string
  author: string
  createdAt: Date
  /** Set in the admin ahead of the day (migration 0033); the line may be one the bank does not have. */
  setByAdmin: Generated<boolean>
  /**
   * The day's results, kept when the nightly job deleted its guesses (migration 0036): all four set, or all null on a
   * day whose guesses are still there.
   */
  archivedPlayers: number | null
  archivedSolvers: number | null
  archivedTop: Json<PoemleTopEntry[]> | null
  archivedAt: Date | null
}

/** One of a Poemle day's ten best, as kept on the day: the student, how many guesses it took them, and when they solved it. */
export interface PoemleTopEntry {
  studentId: number
  guesses: number
  /** ISO 8601. */
  solvedAt: string
}

/** A student's Poemle guesses of a day, in order (characters only), and when they solved it, if they did. */
export interface PoemleAttemptsTable {
  date: string
  studentId: number
  guesses: JsonWithDefault<string[]>
  solvedAt: Date | null
  updatedAt: Date
}

/**
 * A chain piece, written under the topic of its day, `lineCount` lines: a poem (`jueju`, `lvshi`), `chars` characters a
 * line, or a ci (`ci`) to the tune `cipai`, whose lines have `lineChars` characters each. `lineChars` is null on rows
 * written before ci came (all poems): their lines have `chars` each.
 */
export interface ChainPoemsTable {
  id: Generated<number>
  date: string
  topic: string
  chars: number | null
  form: 'jueju' | 'lvshi' | 'ci'
  cipai: Generated<string | null>
  lineChars: Generated<number[] | null>
  lineCount: number
  startedAt: Date
  completedAt: Date | null
}

/** The chain topic of a day, fixed the first time the day is asked for (migration 0032). */
export interface ChainDaysTable {
  date: string
  topic: string
  chars: number | null
  form: 'jueju' | 'lvshi' | 'ci'
  cipai: string | null
  lineChars: number[]
  /** Where in the topics file it was then, from 0; null when it did not come from the file. */
  position: number | null
  createdAt: Date
  /** Set in the admin ahead of the day (migration 0033). */
  setByAdmin: Generated<boolean>
  /**
   * How a day set in the admin was set (migration 0043): `replace` keeps the day's place in the topics in turn
   * (`position`, the place of `replacedTopic`); `insert` takes no part in the turn (no `position`). Null on a day the
   * school fixed, and on one set before the kinds came, which is taken as `insert`.
   */
  kind: 'replace' | 'insert' | null
  /** The topic a `replace` day put aside, from the topics in turn; null otherwise. */
  replacedTopic: string | null
  /** The topics the turn passed over on this day because they had been set by hand a little before. */
  skippedTopics: Generated<string[]>
}

/** A chain topic never to be set by the turn again, put aside when a day was set in its place (migration 0043). */
export interface ChainTopicBansTable {
  topic: string
  /** The day it was put aside on. */
  date: string
  createdAt: Date
}

/** A line of a chain poem, characters only, and who wrote it. */
export interface ChainLinesTable {
  poemId: number
  index: number
  studentId: number
  text: string
  writtenAt: Date
  /**
   * The school's day a line was made up on, when it went into the unfinished poem of an earlier day (migration 0048);
   * null for a line written on the day of its poem.
   */
  madeUpOn: Generated<string | null>
}

/**
 * An unfinished chain poem of an earlier day a student was reminded they may make up a line of (migration 0048): each
 * poem once, and at most one a day (`remindedOn`, the school's day).
 */
export interface ChainMakeupRemindersTable {
  studentId: number
  poemId: number
  remindedOn: string
  remindedAt: Date
}

/**
 * One game of doudizhu the club service played. `gameId` is the club service's own number, not generated. `record` is
 * the game's record without `gameId`, `startedAt` and `endedAt`, with the rules (`StoredDoudizhuRecord` in
 * src/club/doudizhu-record.ts).
 */
export interface DoudizhuGamesTable {
  gameId: number
  roomId: string
  startedAt: Date
  endedAt: Date
  ranked: boolean
  record: Json<Record<string, unknown>>
}

/** One student seat of one game of doudizhu (bots have none); see `DoudizhuPlayerRow` in src/club/doudizhu-record.ts. */
export interface DoudizhuGamePlayersTable {
  gameId: number
  seat: number
  studentId: number
  /** Null in a game with no landlord. */
  role: 'landlord' | 'farmer' | null
  won: boolean
  score: number
  multiplier: number
  ranked: boolean
  endedAt: Date
  bombs: number
  rockets: number
  spring: boolean
  antiSpring: boolean
  timeouts: number
  trusteeMoves: number
  illegalMoves: number
  /** Where the seat played from; stored only, never shown. */
  ip: string | null
}

export interface ModerationExclusionsTable {
  id: Generated<number>
  kind: 'word' | 'pattern'
  value: string
  createdAt: Date
}

/** The review of one week, made after it ended; `week_start` is its Monday. */
export interface WeeklyReviewsTable {
  weekStart: DateText
  stats: Json<StoredStats>
  /** What the model suggested; an item is null when its task failed, and `failures` says why. */
  suggestions: Json<StoredSuggestions>
  createdAt: Date
}

export interface AdminSessionsTable {
  tokenHash: string
  expiresAt: Date
  createdAt: Date
  /** Whose session it is (migration 0034); null for `admin`'s, whose credentials are in the environment. */
  accountId: Generated<number | null>
}

/** A role of an admin account besides `admin` (who may do everything): which part of the admin it may use. */
export type AdminRole = 'board' | 'ops' | 'teach' | 'cs' | 'maintain'

/** What an admin account did that touches a person (migration 0035); never the email, address or words. */
export interface AdminActionsTable {
  id: Generated<string>
  at: Date
  /** Null for `admin`, and for an account since deleted. */
  accountId: number | null
  accountName: string
  action: string
  /** What it was done to: 'student', 'message', 'account', 'lesson', 'lesson_day' (`<date>/<division>`), ... */
  targetKind: string
  targetId: string
  detail: Generated<Record<string, unknown>>
}

/** An admin account besides `admin` (migration 0034). Disabled rather than deleted. */
export interface AdminAccountsTable {
  id: Generated<number>
  /** Lower-case letters and digits, starting with a letter: ops1, cs2. Never `admin`. */
  name: string
  roles: AdminRole[]
  passwordHash: string
  totpSecret: string
  createdAt: Date
  /** When the password and the code were last given out: on creation, and on every reset. */
  credentialsSetAt: Date
  lastLoginAt: Date | null
  disabledAt: Date | null
}

/** A line the teacher would have said that failed the word list or the second layer. It never holds the text. */
export interface TeacherLineBlocksTable {
  id: Generated<number>
  sessionId: number
  purpose: 'answer' | 'comment'
  layer: 'word_list' | 'second_layer'
  createdAt: Date
}

export type LessonSource = 'api' | 'manual' | 'import'

/** The call-on questions of a lesson: one to review what was taught, one to extend it. */
export interface CallOnQuestions {
  review: string
  extension: string
}

/** A call-on question: the review one or the extension one. */
export type CallOnKind = keyof CallOnQuestions

/** The call-on kinds in the order a page lists them. */
export const CALL_ON_KINDS: readonly CallOnKind[] = ['review', 'extension']

/**
 * A place in a lesson that fails the checks (a red mark): `segment` is a segment's text and `gist` its gist, with
 * `index` the segment (0-based); `index` is null for a part that has one place (the title, a call-on question).
 */
export interface LessonFlag {
  part: 'title' | 'segment' | 'gist' | 'review' | 'extension'
  index: number | null
  /** What hit: a word of the word list, an anti-trick pattern, or text that looks like private information. */
  kind: 'word' | 'pattern' | 'privacy'
  /** The word-list entry, the pattern's line, or `隐私信息` for a privacy hit (which names no rule). */
  rule: string
}

export type SessionKind = 'lesson' | 'study'

/** A student in the class when the door opened. */
export interface SessionMember {
  studentId: number
  displayName: string
}

/** One class's session on one day. */
export interface ClassSessionsTable {
  id: Generated<number>
  classId: number
  date: DateText
  slot: Slot
  /** `lesson` teaches the day's lesson; `study` is a study hall when there is no approved lesson. */
  kind: SessionKind
  lessonId: number | null
  startsAt: Date
  endsAt: Date
  dismissedAt: Date | null
  /** Who was in the class when the door opened. */
  members: Json<SessionMember[]>
}

/** What the teacher did in a session, in order. */
export interface ClassEventsTable {
  id: Generated<number>
  sessionId: number
  seq: number
  /** The timeline step that wrote this event; each step runs once per session. */
  step: string
  kind: string
  payload: Json<Record<string, unknown>>
  createdAt: Date
}

export interface AttendanceTable {
  sessionId: number
  studentId: number
  firstSeenAt: Date
  /** How many times the student connected to this class. */
  connections: Generated<number>
  /** The plugin the student's last connection to this session said it is (migration 0031); null before. */
  pluginType: Generated<string | null>
  pluginVersion: Generated<string | null>
}

/** What a message was blocked for: a moderator category, or the second layer's review. */
export type MessageModeration = ModerationCategory | 'second_layer'

export type MessageKind = 'chat' | 'question' | 'answer' | 'closing'
export type MessagePlace = 'square'

export interface MessagesTable {
  id: Generated<number>
  /** The session and class a line was said in; both null for a line said after class (see `place`). */
  sessionId: number | null
  classId: number | null
  /** Where a line said after class was said ('square'); null for a line said in class. */
  place: Generated<MessagePlace | null>
  kind: MessageKind
  conversationId: string | null
  senderId: number
  recipientId: number | null
  text: string
  /** The category it was blocked for; null when it passed. */
  moderation: MessageModeration | null
  /** The rule that hit: a word-list entry or the text of a phrase rule; null for a privacy hit, so the number or address that matched is not kept apart from the text. */
  matchedTerm: string | null
  delivered: boolean
  ip: string | null
  pluginType: string
  pluginVersion: string
  createdAt: Date
}

/** Why the admin opened a whole private conversation (see `POST /messages/:id/conversation`). */
export type MessageViewReason = 'appeal' | 'violation' | 'safety' | 'fault'

/** Each time the admin opened a whole private conversation; nothing anyone said is kept here. */
export interface AdminMessageViewsTable {
  id: Generated<number>
  messageId: number
  conversationId: string
  reason: MessageViewReason
  viewedAt: Generated<Date>
}

/** The live campus's ids for anonymous students, shared by the class and the club services (`src/shared/live.ts`). */
export interface LiveAnonIdsTable {
  studentId: number
  anonId: string
  seenAt: Date
}

export type DisciplineKind =
  | 'initiations'
  | 'rounds'
  | 'school_rule'
  | 'privacy_block'
  | 'parent_notice'
  | 'suspension'
  | 'expulsion'
  | 'withdrawal'
  | 'penalty_lift'

export interface DisciplineRecordsTable {
  id: Generated<number>
  studentId: number
  sessionId: number | null
  kind: DisciplineKind
  detail: Json<Record<string, unknown>>
  /** The rule that hit: a word-list entry or the text of a phrase rule. */
  matchedTerm: string | null
  createdAt: Date
  revokedAt: Date | null
}

export interface SummariesTable {
  sessionId: number
  studentId: number
  payload: Json<Record<string, unknown>>
  createdAt: Date
}

/** A student who came back after leaving school (see migration 0018). */
export interface StudentReturnsTable {
  id: Generated<number>
  studentId: number
  /** `re_enroll`: the same student re-enrolled; `new_student`: a new student with the email of one who had left. */
  kind: 're_enroll' | 'new_student'
  /** For a new student, the student of the same email who had left (the one who registered last); else null. */
  previousStudentId: number | null
  /** For a new student, whether the two registered from the same address; else null. */
  sameIp: boolean | null
  at: Date
}

/** A code mailed to a parent to sign in to the website (see migration 0030); a decoy row for an unknown email. */
export interface ParentLoginCodesTable {
  id: Generated<number>
  email: string
  codeHash: string
  attempts: Generated<number>
  expiresAt: Date
  createdAt: Date
  usedAt: Date | null
}

/** A parent signed in on the website: the hash of the token in the browser's cookie. */
export interface ParentSessionsTable {
  tokenHash: string
  email: string
  createdAt: Date
  expiresAt: Date
  lastUsedAt: Date
}

/** A parent who has sent in the questionnaire for parents (see migration 0049). */
export interface QuestionnaireParentsTable {
  id: Generated<number>
  email: string
  createdAt: Date
}

/** The questionnaire as a parent sent it in once; `seq` counts the parent's own, from 1. */
export interface QuestionnaireSubmissionsTable {
  id: Generated<number>
  parentId: number
  seq: number
  /** Which questions the answers are to. */
  version: number
  submitKey: string
  submittedAt: Date
  /** The school's day, `YYYY-MM-DD`. */
  submittedOn: string
  answers: Json<Static<typeof QuestionnaireAnswers>>
}

/** Why the school turned a picture down, or took it off the group picture. */
export type PortraitReason = 'real_person' | 'unsuitable' | 'not_cut_out' | 'infringement' | 'other'

/** What a picture is: waiting for the school to look at it, shown, or ended in one of the other ways. */
export type PortraitStatus = 'waiting' | 'shown' | 'rejected' | 'withdrawn' | 'removed' | 'replaced' | 'left'

/** A picture a parent handed in for the group picture, and what became of it (see migration 0050). */
export interface PortraitsTable {
  id: Generated<number>
  studentId: number
  status: PortraitStatus
  submitKey: string
  /** Of the file as it was sent, in hex. */
  sha256: string
  /** The figure's width over its height. */
  ratio: number
  receivedAt: Date
  /** The school's day, `YYYY-MM-DD`. */
  receivedOn: string
  reviewedAt: Generated<Date | null>
  endedAt: Generated<Date | null>
  reason: Generated<PortraitReason | null>
  note: Generated<string | null>
  /** Names it in public addresses while it is shown. */
  token: Generated<string | null>
}

/** A picture as the school keeps it: `size` 0 for looking at it, the others by height for the group picture. */
export interface PortraitFilesTable {
  portraitId: number
  size: number
  body: Buffer
}

/** A parent's like of a chain poem, at most one each. */
export interface ChainLikesTable {
  poemId: number
  email: string
  likedAt: Generated<Date>
}

/** The four message walls (migration 0037): the whole school's, and one for each division. */
export type WallId = 'school' | Division

/** A note on a message wall (migration 0037); the three `removed` fields are set together, when the admin takes it down. */
export interface WallNotesTable {
  id: Generated<number>
  wallId: WallId
  studentId: number
  text: string
  /** The note it answers, on the same wall; it may have been deleted since. */
  replyTo: number | null
  createdAt: Date
  removedAt: Date | null
  /** The admin account's name. */
  removedBy: string | null
  removedReason: string | null
}

/** How far a student has read a wall: the newest note id they were shown (migration 0037). */
export interface WallReadsTable {
  studentId: number
  wallId: WallId
  readUpTo: number
  updatedAt: Date
}

// The playground's penalty shoot-out (see src/club/penalties.ts).
export type PenaltySide = 'L' | 'M' | 'R'
export type MatchSide = 'a' | 'b'

/** What a rule looks at: the other side's last shot or dive, or the score and the stage of the match. */
export type PenaltyRule =
  | { when: 'opponentLastShot' | 'opponentLastSave'; is: PenaltySide; shoot: PenaltySide }
  | { when: 'opponentLastShot' | 'opponentLastSave'; is: PenaltySide; save: PenaltySide }
  | { when: 'behind' | 'ahead' | 'level' | 'extraRounds'; shoot: PenaltySide }
  | { when: 'behind' | 'ahead' | 'level' | 'extraRounds'; save: PenaltySide }

/** A strategy: five shots, five dives, and up to five rules, the first that matches taking precedence over the lists. */
export interface PenaltyStrategy {
  shots: PenaltySide[]
  saves: PenaltySide[]
  rules?: PenaltyRule[]
}

/** What chose a shot or a dive: the strategy's nth rule (from 1, among all its rules), or the nth entry of its list (from 1). */
export type KickSource = { rule: number } | { list: number }

export interface PenaltyKick {
  /** From 1; past 5, an extra round. */
  round: number
  shooter: MatchSide
  shot: PenaltySide
  dive: PenaltySide
  goal: boolean
  shotBy: KickSource
  diveBy: KickSource
}

/** A kick as stored: matches played before the kicks kept their sources have none (they are worked out on read). */
export type StoredPenaltyKick = Omit<PenaltyKick, 'shotBy' | 'diveBy'> & Partial<Pick<PenaltyKick, 'shotBy' | 'diveBy'>>

/** A student's penalty strategy for a day on the playground (migration 0038), replaced until the day closes. */
export interface PlaygroundStrategiesTable {
  date: string
  studentId: number
  strategy: Json<PenaltyStrategy>
  updatedAt: Date
}

/** A day whose playground matches were played (migration 0038), with its seed, an unsigned 32-bit integer. */
export interface PlaygroundDaysTable {
  date: string
  seed: ColumnType<string, number, never>
  playedAt: Date
}

/**
 * A playground match (migration 0038): `bStudentId` null is the school's sparring partner. `division` is kept for
 * compatibility (NOT NULL): side A's division at the time of the match, not read for pairing or standings, which are
 * the whole school's. `winner` is null for a draw (migration 0040); `decidedBy` `coin` is a row from before draws,
 * level after the extra rounds, and is read as a draw.
 */
export interface PlaygroundMatchesTable {
  id: Generated<number>
  date: string
  division: Division
  round: number
  aStudentId: number
  bStudentId: number | null
  aStrategy: Json<PenaltyStrategy>
  bStrategy: Json<PenaltyStrategy>
  seed: ColumnType<string, number, never>
  goalsA: number
  goalsB: number
  winner: MatchSide | null
  decidedBy: 'kicks' | 'draw' | 'coin'
  kicks: Json<StoredPenaltyKick[]>
}

// The art club's draw-and-guess game (see src/club/art.ts).

/** A word as the art club's bank has it: the word, its category as shown in the hint (`一种工具`), and other answers taken as right. */
export interface ArtWordEntry {
  word: string
  category: string
  aliases: string[]
}

/** The campus observer's guessing programme: see src/registration/observer-editions.ts. */
export interface ObserverEditionsTable {
  id: Generated<number>
  episodeId: string
  revision: string
  access: string
  startsAt: Date
  endsAt: Date
  /** The last change of the art club's switch it was made after; 0 when there was none. */
  artChange: number
  /** Which pictures, and until when each may be shown; never what they show. */
  groups: Json<unknown>
}

/** The three words offered to a student to draw on a day (migration 0039). */
export interface ArtOffersTable {
  date: string
  studentId: number
  words: Json<ArtWordEntry[]>
  createdAt: Date
}

/**
 * A picture (migration 0039): `pixels` is the 16×16 cells as one string of 256 colours, each 6 lowercase hex digits
 * (`rrggbb`), row by row from the top left; revealed once `guessCount` reaches 3.
 */
export interface ArtPicturesTable {
  id: Generated<number>
  studentId: number
  date: string
  word: string
  category: string
  aliases: JsonWithDefault<string[]>
  pixels: string
  createdAt: Date
  guessCount: Generated<number>
  revealedAt: Date | null
  removedAt: Date | null
  /** The admin account's name. */
  removedBy: string | null
  removedReason: string | null
}

/** The picture the school gave a student to guess last (migration 0039); a guess is taken for it only. */
export interface ArtAssignmentsTable {
  studentId: number
  pictureId: number
  assignedAt: Date
}

/** A student's one guess at a picture (migration 0039), as written, and whether it was right. */
export interface ArtGuessesTable {
  pictureId: number
  studentId: number
  guess: string
  correct: boolean
  createdAt: Date
}

/** A parent's like of a picture on the website (migration 0039), one each. */
export interface ArtLikesTable {
  pictureId: number
  email: string
  likedAt: Date
}

export interface Database {
  observerEditions: ObserverEditionsTable
  artOffers: ArtOffersTable
  artPictures: ArtPicturesTable
  artAssignments: ArtAssignmentsTable
  artGuesses: ArtGuessesTable
  artLikes: ArtLikesTable
  playgroundCarry: { id: Generated<number>; startedAt: Date; clubsEnabled: boolean; footballDefault: boolean }
  playgroundStrategies: PlaygroundStrategiesTable
  playgroundDays: PlaygroundDaysTable
  playgroundMatches: PlaygroundMatchesTable
  wallNotes: WallNotesTable
  wallReads: WallReadsTable
  classes: ClassesTable
  registrations: RegistrationsTable
  students: StudentsTable
  keyResets: KeyResetsTable
  bans: BansTable
  renameEvents: RenameEventsTable
  lessons: LessonsTable
  classSessions: ClassSessionsTable
  classEvents: ClassEventsTable
  attendance: AttendanceTable
  messages: MessagesTable
  adminMessageViews: AdminMessageViewsTable
  liveAnonIds: LiveAnonIdsTable
  parentLoginCodes: ParentLoginCodesTable
  parentSessions: ParentSessionsTable
  questionnaireParents: QuestionnaireParentsTable
  questionnaireSubmissions: QuestionnaireSubmissionsTable
  portraits: PortraitsTable
  portraitFiles: PortraitFilesTable
  chainLikes: ChainLikesTable
  disciplineRecords: DisciplineRecordsTable
  summaries: SummariesTable
  lessonVersions: LessonVersionsTable
  lessonTopics: LessonTopicsTable
  lessonSubjects: LessonSubjectsTable
  lessonRevisions: { date: string; division: Division; revision: string }
  lessonGeneration: LessonGenerationTable
  llmCalls: LlmCallsTable
  budgetNotices: BudgetNoticesTable
  switches: SwitchesTable
  switchChanges: SwitchChangesTable
  maintenancePeriods: MaintenancePeriodsTable
  serviceStarts: ServiceStartsTable
  opsEvents: OpsEventsTable
  alertNotices: AlertNoticesTable
  backupRuns: BackupRunsTable
  moderationExclusions: ModerationExclusionsTable
  weeklyReviews: WeeklyReviewsTable
  adminSessions: AdminSessionsTable
  adminAccounts: AdminAccountsTable
  adminActions: AdminActionsTable
  teacherLineBlocks: TeacherLineBlocksTable
  clubMembers: ClubMembersTable
  doudizhuGames: DoudizhuGamesTable
  poemleDays: PoemleDaysTable
  poemleAttempts: PoemleAttemptsTable
  chainPoems: ChainPoemsTable
  chainDays: ChainDaysTable
  chainTopicBans: ChainTopicBansTable
  chainLines: ChainLinesTable
  chainMakeupReminders: ChainMakeupRemindersTable
  doudizhuGamePlayers: DoudizhuGamePlayersTable
  notices: NoticesTable
  studentReturns: StudentReturnsTable
  broadcasts: BroadcastsTable
}
