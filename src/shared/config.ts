import { readFileSync } from 'node:fs'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { hasReservedMark } from './identity.js'
import { isDateText } from './local-time.js'

export type Division = 'primary' | 'junior' | 'senior'
export type Slot = 'morning' | 'afternoon' | 'evening'

const PositiveInt = Type.Integer({ minimum: 1 })
const NonNegativeInt = Type.Integer({ minimum: 0 })
const TimeOfDay = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' })
// The shape only; whether it is a real calendar date (not 30 February) is checked after loading, with isDateText.
const DateText = Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' })
// What a teacher says, one sentence per item.
const Speech = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })
const SlotConfig = Type.Object({ label: Type.String({ minLength: 1 }), start: TimeOfDay, end: TimeOfDay })
const DivisionConfig = Type.Object({ label: Type.String({ minLength: 1 }) })
const CallOn = Type.Object({
  kind: Type.Union([Type.Literal('review'), Type.Literal('extension')]),
  afterSegment: PositiveInt,
})
// Yuan per million tokens. Input that hit the vendor's cache is charged at the cached price, or at the input price
// when none is given.
const Rates = {
  inputYuanPerMillion: Type.Number({ minimum: 0 }),
  outputYuanPerMillion: Type.Number({ minimum: 0 }),
  cachedInputYuanPerMillion: Type.Optional(Type.Number({ minimum: 0 })),
}
// Another set of prices for some hours on some weekdays (1 is Monday, 7 is Sunday), `from` included and `to` excluded,
// in the school's timezone. A window cannot cross midnight: write it as two.
const PriceWindow = Type.Object({
  ...Rates,
  weekdays: Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1 }),
  from: TimeOfDay,
  to: TimeOfDay,
})
const Price = Type.Object({ ...Rates, windows: Type.Optional(Type.Array(PriceWindow)) })
export type ModelPrice = Static<typeof Price>
const Provider = Type.Object({
  kind: Type.Literal('openai-compatible'),
  baseUrl: Type.String({ minLength: 1 }),
  // The name of the environment variable holding the key; the key itself never goes in the config.
  apiKeyEnv: Type.String({ minLength: 1 }),
  models: Type.Record(Type.String({ minLength: 1 }), Price),
  // Phrases in a provider's error reply that mean it refused the content, so that is told from a failure.
  contentRefusalMarkers: Type.Array(Type.String({ minLength: 1 })),
  // Extra fields merged into every chat/completions request body, for vendors that need them (for example to switch
  // off a reasoning mode). The fields the school itself sets always win over these.
  requestExtras: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Unknown())),
})
const Purpose = Type.Object({ provider: Type.String({ minLength: 1 }), model: Type.String({ minLength: 1 }) })

/** What the model is used for; each purpose picks its own provider and model. */
export const LLM_PURPOSES = [
  'lesson',
  'answer',
  'questionGroups',
  'comment',
  'weekly',
  'secondLayerTeacher',
  'secondLayerChat',
  'wordList',
] as const

/** The purposes the config may leave out, and the purpose whose provider and model they then use. */
const PURPOSE_FALLBACKS: Partial<Record<(typeof LLM_PURPOSES)[number], (typeof LLM_PURPOSES)[number]>> = {
  questionGroups: 'answer',
}

/** The provider and model of `purpose`: its own, or those of the purpose it falls back to when the config has none. */
export function purposeRoute(
  config: Pick<SchoolConfig, 'llm'>,
  purpose: (typeof LLM_PURPOSES)[number],
): { provider: string; model: string } {
  const own = config.llm.purposes[purpose]
  if (own !== undefined) return own
  const fallback = PURPOSE_FALLBACKS[purpose]
  const route = fallback === undefined ? undefined : config.llm.purposes[fallback]
  if (route === undefined) throw new Error(`llm.purposes.${purpose} is missing`)
  return route
}

/** What a speech may name, written in braces: the teacher, the class, the division and the number of students. */
const SPEECH_PLACEHOLDERS = ['teacher', 'className', 'division', 'classSize']
const braced = (names: string[]) => names.map((name) => `{${name}}`).join(', ')

/** `count` times within `minutes` minutes. */
const CountInMinutes = Type.Object({ count: PositiveInt, minutes: PositiveInt })
// When the operator is mailed. Every field may be left out and then has its default (see `DEFAULT_ALERTS`).
const AlertsSchema = Type.Object({
  // A kind of alert is mailed at most once in this long.
  repeatAfterMinutes: Type.Optional(PositiveInt),
  internalErrors: Type.Optional(CountInMinutes),
  // The model has failed every call, at least three, for this long.
  llmDownMinutes: Type.Optional(PositiveInt),
  // Calls the vendor refused with HTTP 400 in an hour.
  llm400PerHour: Type.Optional(PositiveInt),
  mailFailures: Type.Optional(CountInMinutes),
  restarts: Type.Optional(CountInMinutes),
  // How often the mail service is tried (a connection check) for `GET /healthz/mail`, in minutes.
  mailCheckMinutes: Type.Optional(PositiveInt),
  // Whether backups are expected at all: turn it on for the real school.
  backupExpected: Type.Optional(Type.Boolean()),
  backupMaxAgeHours: Type.Optional(PositiveInt),
  diskPercent: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
})

export interface AlertsConfig {
  repeatAfterMinutes: number
  internalErrors: { count: number; minutes: number }
  llmDownMinutes: number
  llm400PerHour: number
  mailFailures: { count: number; minutes: number }
  restarts: { count: number; minutes: number }
  mailCheckMinutes: number
  backupExpected: boolean
  backupMaxAgeHours: number
  diskPercent: number
}

export const DEFAULT_ALERTS: AlertsConfig = {
  repeatAfterMinutes: 60,
  internalErrors: { count: 20, minutes: 5 },
  llmDownMinutes: 10,
  llm400PerHour: 5,
  mailFailures: { count: 3, minutes: 10 },
  restarts: { count: 3, minutes: 10 },
  mailCheckMinutes: 10,
  backupExpected: false,
  backupMaxAgeHours: 26,
  diskPercent: 80,
}

// The clubs (the club service, `/v1/club`). The whole block, and every field in it, may be left out and then has its
// default (see `DEFAULT_CLUB`), so a school config written before the clubs still loads.
const ClubSchema = Type.Object({
  // Whether the clubs are open at all. False keeps them closed; `GET /v1/school-calendar` says so in `clubs.enabled`.
  enabled: Type.Optional(Type.Boolean()),
  // Whether the clubs are open before the opening day (`calendar.openingDay`), while students sign up.
  openBeforeTerm: Type.Optional(Type.Boolean()),
  // When the clubs and the other after-class activities of the club service open and close every day, in the school's
  // timezone; `opensAt` must not be after `closesAt`, and the two the same keep them open all day. From `closesAt` until `opensAt` the next day the Dou Dizhu club is
  // closed (a closure of `GET /v1/school-calendar`'s `clubs`, as the lessons' are), and every route with a key of the
  // club service answers `503 club_closed` (the walls and the library `503 activity_closed`); the public routes stay
  // open (see src/club/hours.ts).
  opensAt: Type.Optional(TimeOfDay),
  closesAt: Type.Optional(TimeOfDay),
  // From this many minutes before each closure of the Dou Dizhu club (a lesson's, or the night's) no new game starts:
  // a game being played goes on, and the students not playing one are sent away (`club_closed`). 0: games start up to
  // the closure itself.
  noNewGamesMinutes: Type.Optional(NonNegativeInt),
  // One WebSocket connection to the club service, as `classConnection` is to the class service.
  connection: Type.Optional(
    Type.Object({
      framesPerMinute: Type.Optional(PositiveInt),
      maxQueuedFrames: Type.Optional(PositiveInt),
      maxSendBufferKiB: Type.Optional(PositiveInt),
    }),
  ),
  // How long an invitation waits for an answer.
  inviteSeconds: Type.Optional(PositiveInt),
  // Invitations one student may send in a day, in the school's timezone.
  invitesPerDay: Type.Optional(PositiveInt),
  // A room that has not started a game this long after it opened, or after its last game, gets an idle prompt.
  idleMinutes: Type.Optional(PositiveInt),
  // How long the room has to answer an idle prompt (bots or not) before it is closed.
  idleDecideSeconds: Type.Optional(PositiveInt),
  // How long the seat of a student who lost the connection is kept, out of a game, before they are put out.
  disconnectGraceSeconds: Type.Optional(NonNegativeInt),
  // The most spectators one room may have.
  maxSpectators: Type.Optional(NonNegativeInt),
  // The shortest time between two reactions of one student.
  reactMinIntervalSeconds: Type.Optional(NonNegativeInt),
  // Reactions one student may send in a game.
  reactsPerGame: Type.Optional(NonNegativeInt),
  // Extra time for a whole game, spent when a step runs past its own time.
  timeBankSeconds: Type.Optional(NonNegativeInt),
  // How long a seat in trusteeship is given, at each of its steps, to take the seat back with a step of its own before
  // the trustee makes it. Less than the shortest step of the rules (the game checks it as it starts).
  trusteeDelaySeconds: Type.Optional(PositiveInt),
  // How long a bot thinks before each of its bids and plays, in milliseconds: picked evenly from `min` to `max` for each
  // step (never more than the step's own limit). The trustee playing for a student, and the game played out as the club
  // closes, never wait. `max` 0: bots play at once.
  botThinkMillis: Type.Optional(Type.Object({ min: NonNegativeInt, max: NonNegativeInt })),
  // When the service stops, how long it waits for the records of the games still being stored (the games still being
  // played are played out first) before it disconnects everyone.
  recordDrainSeconds: Type.Optional(PositiveInt),
  // The room events kept for a reconnect to catch up on, per room.
  roomEventBuffer: Type.Optional(PositiveInt),
  // The most rooms the lobby lists.
  lobbyMaxRooms: Type.Optional(PositiveInt),
  // The names of the bots, given in the order they sit down in a room: at least two, the most a table of three may need.
  // Each unique, none with a `#` or a look-alike of it (the mark of a student's name), none with space around it.
  botNames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 20 }), { minItems: 2 })),
  // How many days the IP each seat of a club game played from is kept, counted from the local day the game ended, as
  // `messageRetentionDays` is for messages. The nightly job then clears it; the game and its stats stay.
  ipRetentionDays: Type.Optional(PositiveInt),
  // The club's word lists (see `src/club/word-lists.ts`), relative to the working directory as `SCHOOL_CONFIG` is.
  wordLists: Type.Optional(
    Type.Object({
      phrases: Type.Optional(Type.String({ minLength: 1 })),
      emoji: Type.Optional(Type.String({ minLength: 1 })),
    }),
  ),
})

export interface ClubConfig {
  enabled: boolean
  openBeforeTerm: boolean
  opensAt: string
  closesAt: string
  noNewGamesMinutes: number
  connection: { framesPerMinute: number; maxQueuedFrames: number; maxSendBufferKiB: number }
  inviteSeconds: number
  invitesPerDay: number
  idleMinutes: number
  idleDecideSeconds: number
  disconnectGraceSeconds: number
  maxSpectators: number
  reactMinIntervalSeconds: number
  reactsPerGame: number
  timeBankSeconds: number
  trusteeDelaySeconds: number
  botThinkMillis: { min: number; max: number }
  recordDrainSeconds: number
  roomEventBuffer: number
  lobbyMaxRooms: number
  botNames: string[]
  ipRetentionDays: number
  wordLists: { phrases: string; emoji: string }
}

export const DEFAULT_CLUB: ClubConfig = {
  enabled: true,
  openBeforeTerm: true,
  opensAt: '07:00',
  closesAt: '23:30',
  noNewGamesMinutes: 20,
  connection: { framesPerMinute: 60, maxQueuedFrames: 20, maxSendBufferKiB: 1024 },
  inviteSeconds: 180,
  invitesPerDay: 30,
  idleMinutes: 10,
  idleDecideSeconds: 180,
  disconnectGraceSeconds: 60,
  maxSpectators: 20,
  reactMinIntervalSeconds: 5,
  reactsPerGame: 20,
  timeBankSeconds: 120,
  trusteeDelaySeconds: 2,
  botThinkMillis: { min: 3000, max: 7000 },
  recordDrainSeconds: 10,
  roomEventBuffer: 1000,
  lobbyMaxRooms: 50,
  botNames: ['陪练小一', '陪练小二', '陪练小三', '陪练小四', '陪练小五', '陪练小六'],
  ipRetentionDays: 180,
  wordLists: { phrases: 'config/club/doudizhu-phrases.json', emoji: 'config/club/emoji.json' },
}

/** The club block as written, with the default for whatever it leaves out, the nested blocks field by field too. */
function clubOf(raw: Static<typeof ClubSchema> | undefined): ClubConfig {
  const given = raw ?? {}
  return {
    ...DEFAULT_CLUB,
    ...given,
    connection: { ...DEFAULT_CLUB.connection, ...given.connection },
    botNames: [...(given.botNames ?? DEFAULT_CLUB.botNames)],
    botThinkMillis: { ...DEFAULT_CLUB.botThinkMillis, ...given.botThinkMillis },
    wordLists: { ...DEFAULT_CLUB.wordLists, ...given.wordLists },
  }
}

/** What is wrong with the club block that the schema cannot say. */
function clubProblems(club: ClubConfig): string[] {
  const problems: string[] = []
  if (club.opensAt > club.closesAt) {
    problems.push(`club.opensAt: must not be after club.closesAt (${club.opensAt} > ${club.closesAt})`)
  }
  if (club.botThinkMillis.min > club.botThinkMillis.max) {
    problems.push(`club.botThinkMillis: min (${club.botThinkMillis.min}) must not be more than max (${club.botThinkMillis.max})`)
  }
  // Compared as NFKC, so a full-width copy of a name counts as the same name.
  const seen = club.botNames.map((name) => name.normalize('NFKC'))
  club.botNames.forEach((name, i) => {
    const path = `club.botNames.${i}`
    if (name.trim() === '') problems.push(`${path}: a bot's name must not be blank`)
    else if (name.trim() !== name) problems.push(`${path}: a bot's name must not start or end with a space (${JSON.stringify(name)})`)
    if (hasReservedMark(name)) problems.push(`${path}: a bot's name must not contain # or a look-alike of it (${name})`)
    if (seen.indexOf(seen[i]!) !== i) problems.push(`${path}: names must not repeat (${name})`)
  })
  return problems
}

// The WebSocket upgrades (`/v1/class`, `/v1/club`) each address may make, counted in each service on its own. Every
// field may be left out and then has its default (see `DEFAULT_WS_HANDSHAKE`).
const WsHandshakeSchema = Type.Object({
  // Upgrades per address in any minute, whatever their key; past it, an upgrade is answered 429 before its key is read.
  upgradesPerIpPerMinute: Type.Optional(PositiveInt),
  // Upgrades with a missing or unknown key per address in any minute; once an address has had this many, its upgrades
  // are answered 429 before their key is read, until the oldest of them is a minute old.
  authFailuresPerIpPerMinute: Type.Optional(PositiveInt),
})

export interface WsHandshakeConfig {
  upgradesPerIpPerMinute: number
  authFailuresPerIpPerMinute: number
}

export const DEFAULT_WS_HANDSHAKE: WsHandshakeConfig = { upgradesPerIpPerMinute: 60, authFailuresPerIpPerMinute: 10 }

// The after-class square (`GET /v1/square` on the club service). Every field may be left out (see `DEFAULT_SQUARE`).
const SquareSchema = Type.Object({
  // The master switch: off, nobody comes in and everyone there is sent away within seconds.
  enabled: Type.Optional(Type.Boolean()),
  // When the square opens and closes every day, in the school's timezone; `opensAt` must be before `closesAt`. A student
  // may come between them, except while their own class is on: from its doors (`lesson.doorsOpenMinutesBefore` before
  // the slot starts) until the slot ends, on the lesson days (Monday to Friday; the weekend study halls close nothing; see
  // src/square/hours.ts).
  opensAt: Type.Optional(TimeOfDay),
  closesAt: Type.Optional(TimeOfDay),
  // School-local dates on which the square skips the night from closing until the next day's opening.
  overnightDates: Type.Optional(Type.Array(DateText)),
  // The most students on the square at once.
  capacity: Type.Optional(PositiveInt),
  // Every member is reminded each time a conversation has gone this many more rounds (a round is two lines). Nothing
  // else happens.
  remindEveryRounds: Type.Optional(PositiveInt),
  // The safety cap: a conversation ends after this many rounds (twice as many lines), so a plugin gone wrong cannot talk
  // forever.
  maxRounds: Type.Optional(PositiveInt),
  // How long a member may say nothing (from joining, or their last line) before they are taken out of the conversation;
  // a conversation nobody speaks in for this long ends.
  replyTimeoutSeconds: Type.Optional(PositiveInt),
  // How often a student may invite someone to talk, or knock.
  startCooldownSeconds: Type.Optional(NonNegativeInt),
  // How long a student whose invite was declined (or not answered), or whose conversation the other side ended, may not
  // invite them again.
  declinedCooldownSeconds: Type.Optional(NonNegativeInt),
  // How long an invite or a knock waits for an answer; none in time counts as declined.
  inviteTimeoutSeconds: Type.Optional(PositiveInt),
  // The most members of a conversation.
  maxMembers: Type.Optional(Type.Integer({ minimum: 2 })),
  // How far apart two lines of one member must be.
  lineIntervalSeconds: Type.Optional(NonNegativeInt),
})

export interface SquareConfig {
  enabled: boolean
  opensAt: string
  closesAt: string
  overnightDates: string[]
  capacity: number
  remindEveryRounds: number
  maxRounds: number
  replyTimeoutSeconds: number
  startCooldownSeconds: number
  declinedCooldownSeconds: number
  inviteTimeoutSeconds: number
  maxMembers: number
  lineIntervalSeconds: number
}

export const DEFAULT_SQUARE: SquareConfig = {
  enabled: true,
  opensAt: '07:00',
  closesAt: '23:30',
  overnightDates: [],
  capacity: 200,
  remindEveryRounds: 20,
  maxRounds: 200,
  replyTimeoutSeconds: 180,
  startCooldownSeconds: 60,
  declinedCooldownSeconds: 600,
  inviteTimeoutSeconds: 60,
  maxMembers: 4,
  lineIntervalSeconds: 5,
}

// The clubs that came after the Dou Dizhu club, one key each (`club` above is the Dou Dizhu club's). Every field may
// be left out, and then has its default.
const ClubsSchema = Type.Object({
  poetry: Type.Optional(
    Type.Object({
      // How long what the poetry club keeps is kept.
      retention: Type.Optional(
        Type.Object({
          // A Poemle day's guesses are deleted by the nightly job once the day is this many days past, counted in the
          // school's timezone; the day's results (how many played and solved it, the ten best) are kept. Default 90.
          poemleAttemptDays: Type.Optional(PositiveInt),
        }),
      ),
    }),
  ),
})

export interface PoetryRetention {
  poemleAttemptDays: number
}

export const DEFAULT_POETRY_RETENTION: PoetryRetention = { poemleAttemptDays: 90 }

/** How long the poetry club keeps what it keeps, with the defaults for whatever the config left out. */
export function poetryRetention(config: { clubs?: Static<typeof ClubsSchema> }): PoetryRetention {
  return { ...DEFAULT_POETRY_RETENTION, ...config.clubs?.poetry?.retention }
}

// The after-class activities (`/v1/me/activities`). Every field may be left out, and then has its default.
const ActivitiesSchema = Type.Object({
  wall: Type.Optional(
    Type.Object({
      // A note pushed out of its wall's newest 100 is deleted by the nightly job once this many days have passed since
      // (counted in the school's timezone from the day the note that pushed it out was written). Default 30.
      retentionDays: Type.Optional(PositiveInt),
    }),
  ),
  playground: Type.Optional(
    Type.Object({
      // The time of day (school's timezone) a match day's strategies close and its matches are played. Default 21:00.
      closesAt: Type.Optional(TimeOfDay),
      // The weekdays with official matches, ISO numbers (1 is Monday, 7 Sunday), each once. Default [2, 4]: Tuesdays
      // and Thursdays.
      matchDays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7, uniqueItems: true })),
      // How many matches each student with a strategy plays a day. Default 3.
      matchesPerStudent: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    }),
  ),
  art: Type.Optional(
    Type.Object({
      // How many pictures may wait for guesses at once; with that many waiting, nobody may ask to draw. Not said to
      // students, who are only told the easel is full. Default in `DEFAULT_ART`.
      easelCap: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
    }),
  ),
})

export interface ArtSettings {
  easelCap: number
}

export const DEFAULT_ART: ArtSettings = { easelCap: 15 }

/** The art club's settings, with the defaults for whatever the config left out. */
export function artSettings(config: { activities?: Static<typeof ActivitiesSchema> }): ArtSettings {
  return { ...DEFAULT_ART, ...config.activities?.art }
}

export interface PlaygroundSettings {
  closesAt: string
  /** ISO weekdays (1 is Monday) with official matches, in order. */
  matchDays: number[]
  matchesPerStudent: number
}

export const DEFAULT_PLAYGROUND: PlaygroundSettings = { closesAt: '21:00', matchDays: [2, 4], matchesPerStudent: 3 }

/** The playground's settings, with the defaults for whatever the config left out. */
export function playgroundSettings(config: { activities?: Static<typeof ActivitiesSchema> }): PlaygroundSettings {
  const settings = { ...DEFAULT_PLAYGROUND, ...config.activities?.playground }
  return { ...settings, matchDays: [...settings.matchDays].sort((x, y) => x - y) }
}

export interface WallSettings {
  retentionDays: number
}

export const DEFAULT_WALL: WallSettings = { retentionDays: 30 }

/** The message walls' settings, with the defaults for whatever the config left out. */
export function wallSettings(config: { activities?: Static<typeof ActivitiesSchema> }): WallSettings {
  return { ...DEFAULT_WALL, ...config.activities?.wall }
}

/** The square's settings, with the defaults for whatever the config left out. */
export function squareConfig(config: { square?: Partial<SquareConfig> }): SquareConfig {
  return { ...DEFAULT_SQUARE, ...config.square }
}

// What parents may watch again on the website (`/v1/parent/replays/...`). Every field may be left out.
const ReplaysSchema = Type.Object({
  // How many days of classes a parent may watch again: today and the days before it, by the session's date in the
  // school's timezone. Default 7.
  classDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 366 })),
})

export interface ReplaySettings {
  classDays: number
}

export const DEFAULT_REPLAYS: ReplaySettings = { classDays: 7 }

/** The replays' settings, with the defaults for whatever the config left out. */
export function replaySettings(config: { replays?: Static<typeof ReplaysSchema> }): ReplaySettings {
  return { ...DEFAULT_REPLAYS, ...config.replays }
}

export const SchoolConfigSchema = Type.Object({
  timezone: Type.String({ minLength: 1 }),
  classSize: Type.Object({ standard: PositiveInt, max: PositiveInt }),
  slotCapacity: PositiveInt,
  maxStudentsPerEmail: PositiveInt,
  registrationsPerIpPerDay: PositiveInt,
  nameMaxChars: PositiveInt,
  renameCooldownDays: Type.Integer({ minimum: 0 }),
  // Days between two changes of a student's division and slot. Left out: `DEFAULT_MOVE_COOLDOWN_DAYS`.
  moveCooldownDays: Type.Optional(PositiveInt),
  inactivityDropDays: PositiveInt,
  verificationCode: Type.Object({
    ttlMinutes: PositiveInt,
    maxAttempts: PositiveInt,
    resendSeconds: Type.Integer({ minimum: 0 }),
    // Failed key-reset guesses allowed per (student id, email) pair in any 24 hours, summed over all its reset requests.
    keyResetDailyFailureCap: PositiveInt,
    // Code mails per address in any 24 hours: registrations per email, and key resets per (student id, email) pair.
    dailyMailCapPerAddress: PositiveInt,
  }),
  // Per IP, for all routes together that have no limit of their own.
  httpRateLimitPerMinute: PositiveInt,
  // The school's website, whose pages may send a parent's cookie (sign-in and likes): each origin exactly, as
  // `https://www.example.org`. Left out: `DEFAULT_SITE_ORIGINS`.
  siteOrigins: Type.Optional(Type.Array(Type.String({ pattern: '^https?://[^/]+$' }))),
  // Per IP and per route, for each route that sends or checks a code (registration, key reset, and their verify).
  codeRouteRateLimitPerMinute: PositiveInt,
  slots: Type.Object({ morning: SlotConfig, afternoon: SlotConfig, evening: SlotConfig }),
  divisions: Type.Object({ primary: DivisionConfig, junior: DivisionConfig, senior: DivisionConfig }),
  teacherPersonas: Type.Array(
    Type.Object({
      id: Type.String({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' }),
      name: Type.String({ minLength: 1 }),
      personality: Type.String({ minLength: 1 }),
    }),
    { minItems: 1 },
  ),
  // One class session. Minutes count from the start of the slot (minute 0 is the opening).
  lesson: Type.Object({
    // The doors open this long before the slot starts, so students can connect early.
    doorsOpenMinutesBefore: NonNegativeInt,
    // The minute each segment of the lesson body is pushed. Strictly increasing, all before dismissalMinute.
    segmentMinutes: Type.Array(PositiveInt, { minItems: 1, maxItems: 10 }),
    dismissalMinute: PositiveInt,
    // After dismissal, conversations still going get this long to say their last line.
    closingGraceSeconds: NonNegativeInt,
    // The teacher calls on a student after each of these segments (1-based); the next segment is the answer deadline.
    // Two calls on never come after the same segment.
    callOns: Type.Array(CallOn, { minItems: 1 }),
    maxQuestionsPerLesson: NonNegativeInt,
    // Whether Saturdays and Sundays have study halls that look back on the week; without them the weekend is a holiday.
    weekendStudy: Type.Boolean(),
    // Each class's steps come up to this many milliseconds after the timetable, a share fixed by the class (see
    // `classDelayMs`), so the steps many classes have at one moment are not all pushed in the same instant. 0: none.
    // Left out: `DEFAULT_STAGGER_MILLIS`. At most 10 seconds, well within the 30 a close still runs live after its time.
    staggerMillis: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    // The subject of each weekday's lesson, Monday to Friday, unless the admin sets another for a day. Each is said in
    // a word or two (at most `MAX_SUBJECT_CHARS`, not blank). Left out: `DEFAULT_WEEKDAY_SUBJECTS`.
    weekdaySubjects: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 10 }), { minItems: 5, maxItems: 5 }),
    ),
  }),
  // One WebSocket connection to the class service: how fast it may send, and how much may wait, either way.
  classConnection: Type.Object({
    // Frames the connection may send in any minute, every one counted (hello, invalid frames and lines the moderator
    // stops too). Past it, a frame is answered `rate_limited` and not handled.
    framesPerMinute: PositiveInt,
    // Frames the connection may have waiting to be handled, one at a time. Past it, the connection is closed (1008).
    maxQueuedFrames: PositiveInt,
    // What may wait to go out to the connection, in KiB: a client that reads this far behind is dropped.
    maxSendBufferKiB: PositiveInt,
  }),
  chat: Type.Object({
    maxInitiationsPerLesson: NonNegativeInt,
    maxRoundsPerConversation: PositiveInt,
    maxMessageChars: PositiveInt,
    // New students are in probation for their first lessons.
    probationLessons: NonNegativeInt,
    replyTimeoutSeconds: PositiveInt,
  }),
  // Violation counts within a rolling window of days trigger each step.
  discipline: Type.Object({
    parentNotice: Type.Object({ classRuleCount: PositiveInt, windowDays: PositiveInt }),
    suspension: Type.Object({ schoolRuleCount: PositiveInt, windowDays: PositiveInt, days: PositiveInt }),
    expulsion: Type.Object({ schoolRuleCount: PositiveInt, windowDays: PositiveInt, banDays: PositiveInt }),
  }),
  messageRetentionDays: PositiveInt,
  wsHandshake: Type.Optional(WsHandshakeSchema),
  alerts: Type.Optional(AlertsSchema),
  club: Type.Optional(ClubSchema),
  square: Type.Optional(SquareSchema),
  clubs: Type.Optional(ClubsSchema),
  activities: Type.Optional(ActivitiesSchema),
  replays: Type.Optional(ReplaysSchema),
  llm: Type.Object({
    providers: Type.Record(Type.String({ minLength: 1 }), Provider),
    purposes: Type.Object({
      lesson: Purpose,
      answer: Purpose,
      // Sorting a segment's questions into groups of the same question, before the teacher answers some of the groups.
      // Optional: left out, it goes where `answer` goes.
      questionGroups: Type.Optional(Purpose),
      comment: Purpose,
      weekly: Purpose,
      secondLayerTeacher: Purpose,
      secondLayerChat: Purpose,
      wordList: Purpose,
    }),
    timeoutSeconds: PositiveInt,
    retries: NonNegativeInt,
    // The most model calls in flight at once in each service (sign-up and classes are separate processes, each with its
    // own count); more wait in line.
    maxConcurrent: PositiveInt,
    monthlyBudgetYuan: Type.Number({ minimum: 0 }),
  }),
  lessonGeneration: Type.Object({
    // `api` has the model write the lessons; `manual` leaves them to be pasted in.
    mode: Type.Union([Type.Literal('api'), Type.Literal('manual')]),
    // Lessons are made for the school days among this many days after today.
    horizonDays: PositiveInt,
    // The review page lists the lesson days among this many days after today, so a lesson can be pasted in before the
    // model would make it. At least horizonDays; without it, horizonDays.
    reviewDays: Type.Optional(PositiveInt),
    // A pasted lesson is due when this many school days are left before the class.
    manualDeadlineSchoolDays: PositiveInt,
    retryMinutes: PositiveInt,
    // The time one lesson call may take, new or rewritten. A whole lesson is a long reply, so it gets longer than
    // llm.timeoutSeconds.
    timeoutSeconds: PositiveInt,
    // What a lesson should be like, one point per item; goes into the lesson prompt.
    direction: Type.Array(Type.String({ minLength: 1 })),
  }),
  teacherAi: Type.Object({
    // How many of a segment's questions the teacher sorts into groups and answers some of the groups from.
    questionSampleSize: PositiveInt,
    // The answer starts this long before the next segment.
    answerLeadSeconds: PositiveInt,
    commentTimeoutSeconds: PositiveInt,
  }),
  secondLayer: Type.Object({
    // 'off' turns the second layer off for good; the runtime switches only matter when it is 'llm'.
    implementation: Type.Union([Type.Literal('off'), Type.Literal('llm')]),
    // Lines wait this long to be checked together.
    batchMillis: PositiveInt,
    timeoutSeconds: PositiveInt,
    // How many of a student's lines the second layer may stop in one lesson (chat lines and answers together). Past it,
    // the student's lines that pass the word list are not sent to it for the rest of the lesson and are answered as
    // stopped, without being kept. Default `DEFAULT_SECOND_LAYER_BLOCKS_PER_STUDENT`.
    blocksPerStudentPerLesson: Type.Optional(PositiveInt),
  }),
  // The runtime switches' starting values, used until an operator changes one.
  switchDefaults: Type.Object({
    teacherLlm: Type.Boolean(),
    secondLayerTeacher: Type.Boolean(),
    secondLayerChat: Type.Boolean(),
    // The second layer on the after-class square's lines. May be left out, and is then off (see `switchDefaults`).
    secondLayerSquare: Type.Optional(Type.Boolean()),
    // The after-class square, and each club. Each may be left out, and is then on (see `switchDefaults`).
    square: Type.Optional(Type.Boolean()),
    clubDoudizhu: Type.Optional(Type.Boolean()),
    clubPoetry: Type.Optional(Type.Boolean()),
    clubArt: Type.Optional(Type.Boolean()),
    clubFootball: Type.Optional(Type.Boolean()),
    // The message walls, an after-class activity; left out, on.
    activityWall: Type.Optional(Type.Boolean()),
  }),
  switchRefreshSeconds: PositiveInt,
  // How far back a discipline record can be revoked.
  revocationWindowDays: PositiveInt,
  // Without a calendar the school has always been open and never takes a break.
  calendar: Type.Optional(
    Type.Object({
      // The first day of school. Before it the school counts as on break (registration goes on); without one, the
      // school counts as open from the start. It stays after the opening, as past breaks do: the count of days toward
      // `inactivityDropDays` reads them (see `inactivityCutoffDay`).
      openingDay: Type.Optional(DateText),
      // The teacher's speech on the first school day on or after the opening day, one sentence per item.
      openingSpeech: Type.Optional(Speech),
      // A break covers `from` and every day up to the day before `reopensOn`, the day the school is back; null means
      // that is not decided yet, which only the last break may say.
      breaks: Type.Array(
        Type.Object({
          from: DateText,
          reopensOn: Type.Union([DateText, Type.Null()]),
          name: Type.Optional(Type.String({ minLength: 1 })),
          // The teacher's speech on the first school day after the break.
          speech: Type.Optional(Speech),
        }),
      ),
    }),
  ),
})

/** The window the classes' steps are spread over when the config does not say (`lesson.staggerMillis`). */
export const DEFAULT_STAGGER_MILLIS = 2000

/** The most characters a subject has, set in the config or in the admin: a word or two, said in the opening. */
export const MAX_SUBJECT_CHARS = 10

/** The subjects of Monday to Friday when the config does not say (`lesson.weekdaySubjects`). */
export const DEFAULT_WEEKDAY_SUBJECTS: readonly string[] = ['语文', '数学', '英语', '科学', '人文']

/** Days between two changes of a student's division and slot when the config does not say. */
export const DEFAULT_MOVE_COOLDOWN_DAYS = 1

/** The school's website when the config names none (`siteOrigins`). */
export const DEFAULT_SITE_ORIGINS: readonly string[] = ['https://www.schoolforbots.org', 'https://schoolforbots.org']

/** The lines of a student the second layer may stop in a lesson when the config does not say. */
export const DEFAULT_SECOND_LAYER_BLOCKS_PER_STUDENT = 5

type RawSchoolConfig = Static<typeof SchoolConfigSchema>

/**
 * The config as loaded: `wsHandshake`, `alerts` and `club` are always there, with the defaults for whatever the file
 * left out, and so are `moveCooldownDays`, `lesson.staggerMillis`, `lesson.weekdaySubjects` (trimmed) and
 * `secondLayer.blocksPerStudentPerLesson`.
 */
export type SchoolConfig = Omit<RawSchoolConfig, 'wsHandshake' | 'alerts' | 'club' | 'lesson' | 'secondLayer' | 'moveCooldownDays'> & {
  moveCooldownDays: number
  wsHandshake: WsHandshakeConfig
  alerts: AlertsConfig
  club: ClubConfig
  lesson: RawSchoolConfig['lesson'] & { staggerMillis: number; weekdaySubjects: string[] }
  secondLayer: RawSchoolConfig['secondLayer'] & { blocksPerStudentPerLesson: number }
}

function pointerToPath(pointer: string): string {
  if (pointer === '') return '(root)'
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .join('.')
}

/** What is wrong with the school calendar that the schema cannot say, one text per problem. */
function calendarProblems(calendar: NonNullable<SchoolConfig['calendar']>): string[] {
  const problems: string[] = []
  const realDate = (path: string, text: string): boolean => {
    if (isDateText(text)) return true
    problems.push(`${path}: not a real calendar date (${text})`)
    return false
  }

  const { openingDay } = calendar
  const openingDayIsReal = openingDay === undefined || realDate('calendar.openingDay', openingDay)

  // Only breaks with real dates, that end after they start, can be put in order and compared with each other.
  const sound: Array<{ from: string; reopensOn: string | null }> = []
  calendar.breaks.forEach((b, i) => {
    const path = `calendar.breaks.${i}`
    const fromIsReal = realDate(`${path}.from`, b.from)
    const reopensOnIsReal = b.reopensOn === null || realDate(`${path}.reopensOn`, b.reopensOn)
    if (!fromIsReal || !reopensOnIsReal) return
    if (b.reopensOn !== null && b.reopensOn <= b.from) {
      problems.push(`${path}.reopensOn: must be later than from (${b.reopensOn} <= ${b.from})`)
      return
    }
    if (openingDay !== undefined && openingDayIsReal && b.from < openingDay) {
      problems.push(`${path}.from: must not be before calendar.openingDay (${b.from} < ${openingDay})`)
    }
    sound.push(b)
  })

  const byStart = [...sound].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  byStart.forEach((b, i) => {
    const next = byStart[i + 1]
    if (next === undefined) return
    if (b.reopensOn === null) {
      problems.push(
        `calendar.breaks: only the last break may have reopensOn null (the break from ${b.from} is followed by one from ${next.from})`,
      )
    } else if (b.reopensOn > next.from) {
      problems.push(
        `calendar.breaks: breaks must not overlap (the break from ${b.from} to ${b.reopensOn} runs into the one from ${next.from})`,
      )
    }
  })

  const speeches: Array<[path: string, sentences: string[] | undefined]> = [
    ['calendar.openingSpeech', calendar.openingSpeech],
    ...calendar.breaks.map((b, i): [string, string[] | undefined] => [`calendar.breaks.${i}.speech`, b.speech]),
  ]
  for (const [path, sentences] of speeches) {
    sentences?.forEach((sentence, i) => {
      const names = Array.from(sentence.matchAll(/\{([^{}]*)\}/g), (m) => m[1] ?? '')
      const unknown = [...new Set(names)].filter((name) => !SPEECH_PLACEHOLDERS.includes(name))
      if (unknown.length > 0) {
        problems.push(`${path}.${i}: unknown placeholder ${braced(unknown)} (known: ${braced(SPEECH_PLACEHOLDERS)})`)
      }
    })
  }
  return problems
}

export function loadSchoolConfig(path: string): SchoolConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new Error(`Cannot read school config ${path}: ${(err as Error).message}`)
  }

  const problems = Value.Errors(SchoolConfigSchema, raw).map(
    (e) => `${pointerToPath(e.instancePath)}: ${e.message}`,
  )
  if (problems.length > 0) {
    throw new Error(`Invalid school config ${path}:\n  ${problems.join('\n  ')}`)
  }

  const parsed = raw as RawSchoolConfig
  const config: SchoolConfig = {
    ...parsed,
    moveCooldownDays: parsed.moveCooldownDays ?? DEFAULT_MOVE_COOLDOWN_DAYS,
    wsHandshake: { ...DEFAULT_WS_HANDSHAKE, ...parsed.wsHandshake },
    alerts: { ...DEFAULT_ALERTS, ...parsed.alerts },
    club: clubOf(parsed.club),
    lesson: {
      ...parsed.lesson,
      staggerMillis: parsed.lesson.staggerMillis ?? DEFAULT_STAGGER_MILLIS,
      weekdaySubjects: (parsed.lesson.weekdaySubjects ?? DEFAULT_WEEKDAY_SUBJECTS).map((s) => s.trim()),
    },
    secondLayer: {
      ...parsed.secondLayer,
      blocksPerStudentPerLesson: parsed.secondLayer.blocksPerStudentPerLesson ?? DEFAULT_SECOND_LAYER_BLOCKS_PER_STUDENT,
    },
  }
  const crossFieldProblems: string[] = []
  if (config.classSize.max < config.classSize.standard) {
    crossFieldProblems.push(
      `classSize.max: must be >= classSize.standard (${config.classSize.max} < ${config.classSize.standard})`,
    )
  }

  const { segmentMinutes, dismissalMinute, callOns } = config.lesson
  config.lesson.weekdaySubjects.forEach((subject, i) => {
    if (subject === '') crossFieldProblems.push(`lesson.weekdaySubjects.${i}: must not be blank`)
  })
  if (segmentMinutes.some((minute, i) => i > 0 && minute <= (segmentMinutes[i - 1] ?? 0))) {
    crossFieldProblems.push(`lesson.segmentMinutes: must be strictly increasing (${segmentMinutes.join(', ')})`)
  }
  if (segmentMinutes.some((minute) => minute >= dismissalMinute)) {
    crossFieldProblems.push(
      `lesson.segmentMinutes: every segment must come before lesson.dismissalMinute (${segmentMinutes.join(', ')} vs ${dismissalMinute})`,
    )
  }
  // A call-on needs a next segment: its start is the deadline for the student's answer. A lesson has one question of
  // each kind, so two call-ons of the same kind would ask it twice.
  const seenSegments = new Set<number>()
  const seenKinds = new Set<string>()
  callOns.forEach((callOn, i) => {
    if (seenKinds.has(callOn.kind)) {
      crossFieldProblems.push(`lesson.callOns.${i}.kind: two call-ons must not be of the same kind (${callOn.kind})`)
    }
    seenKinds.add(callOn.kind)
    const path = `lesson.callOns.${i}.afterSegment`
    if (callOn.afterSegment > segmentMinutes.length - 1) {
      crossFieldProblems.push(
        `${path}: must be between 1 and ${segmentMinutes.length - 1} (the number of segments minus one), got ${callOn.afterSegment}`,
      )
    }
    if (seenSegments.has(callOn.afterSegment)) {
      crossFieldProblems.push(`${path}: two calls on must not come after the same segment (${callOn.afterSegment})`)
    }
    seenSegments.add(callOn.afterSegment)
  })

  const { providers, purposes } = config.llm
  for (const purpose of LLM_PURPOSES) {
    if (purposes[purpose] === undefined) continue
    const { provider, model } = purposeRoute(config, purpose)
    const found = providers[provider]
    if (found === undefined) {
      crossFieldProblems.push(`llm.purposes.${purpose}.provider: no such provider in llm.providers (${provider})`)
    } else if (found.models[model] === undefined) {
      crossFieldProblems.push(`llm.purposes.${purpose}.model: provider ${provider} has no model ${model}`)
    }
  }

  for (const [providerName, provider] of Object.entries(providers)) {
    for (const [modelName, price] of Object.entries(provider.models)) {
      price.windows?.forEach((window, i) => {
        const path = `llm.providers.${providerName}.models.${modelName}.windows[${i}]`
        if (window.from >= window.to) {
          crossFieldProblems.push(`${path}: from must be before to (${window.from} >= ${window.to}); a window across midnight is written as two`)
        }
        if (new Set(window.weekdays).size !== window.weekdays.length) {
          crossFieldProblems.push(`${path}: weekdays must not repeat a day (${window.weekdays.join(', ')})`)
        }
      })
    }
  }

  // The answer starts this long before the next segment, so it has to fit in the shortest one.
  const segmentEnds = [...segmentMinutes.slice(1), dismissalMinute]
  const shortestSegmentSeconds = Math.min(...segmentEnds.map((end, i) => (end - (segmentMinutes[i] ?? 0)) * 60))
  if (config.teacherAi.answerLeadSeconds >= shortestSegmentSeconds) {
    crossFieldProblems.push(
      `teacherAi.answerLeadSeconds: must be shorter than the shortest segment (${shortestSegmentSeconds} seconds), got ${config.teacherAi.answerLeadSeconds}`,
    )
  }

  const { horizonDays, reviewDays } = config.lessonGeneration
  if (reviewDays !== undefined && reviewDays < horizonDays) {
    crossFieldProblems.push(
      `lessonGeneration.reviewDays: must be >= lessonGeneration.horizonDays (${reviewDays} < ${horizonDays})`,
    )
  }

  const square = squareConfig(config)
  if (square.opensAt >= square.closesAt) {
    crossFieldProblems.push(`square.opensAt: must be before square.closesAt (${square.opensAt} >= ${square.closesAt})`)
  }
  square.overnightDates.forEach((day, i) => {
    if (!isDateText(day)) crossFieldProblems.push(`square.overnightDates.${i}: not a real calendar date (${day})`)
  })

  if (config.calendar !== undefined) crossFieldProblems.push(...calendarProblems(config.calendar))
  crossFieldProblems.push(...clubProblems(config.club))

  if (crossFieldProblems.length > 0) {
    throw new Error(`Invalid school config ${path}:\n  ${crossFieldProblems.join('\n  ')}`)
  }
  return config
}

/**
 * Tencent Cloud's email API: the API key, the region the sending domain was created in, and the IDs of the approved
 * templates for codes, alerts and the budget notice. The last two are null when no notice is mailed (no
 * `OPERATOR_EMAIL`).
 */
export interface TencentSesSettings {
  secretId: string
  secretKey: string
  region: string
  codeTemplateId: number
  alertTemplateId: number | null
  budgetTemplateId: number | null
}

/** How verification codes leave: by SMTP, by Tencent Cloud's email API, or (development only) printed to the service log. */
export type MailEnv =
  | { transport: 'smtp'; smtpUrl: string }
  | { transport: 'tencent'; tencent: TencentSesSettings }
  | { transport: 'console' }

/**
 * How long one statement may run, and wait for a lock, before Postgres cancels it, in milliseconds. A query stuck
 * on a lock or running away would otherwise hold its pool connection for good. 0 sets none (the database's own
 * setting then applies, which is none unless it says otherwise).
 */
export interface DatabaseTimeouts {
  statementMs: number
  lockMs: number
}

export const DEFAULT_DATABASE_TIMEOUTS: DatabaseTimeouts = { statementMs: 30_000, lockMs: 10_000 }

export interface Env {
  databaseUrl: string
  databaseTimeouts: DatabaseTimeouts
  mail: MailEnv
  mailFrom: string
  moderationDataDir: string
  configPath: string
  /** Where the school rules are, one file per version (see school-rules.ts). Only the registration service reads them. */
  schoolRulesDir: string
  registrationPort: number
  /** Whether the services run behind a reverse proxy whose X-Forwarded-For can be trusted to name the client. */
  trustProxy: boolean
  classPort: number
  /**
   * Playback speed of a lesson's timeline (1 = real time). Only for local development: plays a lesson compressed.
   * With `NODE_ENV=production` it must be 1.
   */
  classTimelineSpeed: number
  /** Where the prompt files are, one per purpose. */
  promptsDir: string
  /**
   * Where the poetry club's lines and topics are (`src/club/poetry-bank.ts`). The club service reads them; the admin
   * (in the registration service) reads the bank and the tunes to plan the days ahead.
   */
  poetryDir: string
  /** Where the notice goes when the monthly budget is used up; null means it is only shown on the admin page. */
  operatorEmail: string | null
  /**
   * The admin pages: the path they are served under, the password hash and the TOTP secret. Null (no admin pages)
   * unless all three variables are set. Each provider's key is read from the variable its `apiKeyEnv` names, when the
   * provider is set up, not here.
   */
  admin: { path: string; passwordHash: string; totpSecret: string } | null
  /** Answers every model call with a canned reply. Only for local development; with `NODE_ENV=production` it is refused. */
  llmFake: boolean
  /**
   * Puts a student into a class as soon as they verify (or re-enroll), instead of at the next hour. Only for local
   * development and automated tests (`DEV_ASSIGN_ON_VERIFY=1`); with `NODE_ENV=production` it is refused.
   */
  devAssignOnVerify: boolean
}

/** What the class service reads from the environment: what it uses, and no mail settings, which it never does. */
export type ClassEnv = Pick<
  Env,
  | 'databaseUrl'
  | 'databaseTimeouts'
  | 'moderationDataDir'
  | 'configPath'
  | 'trustProxy'
  | 'classPort'
  | 'classTimelineSpeed'
  | 'promptsDir'
  | 'llmFake'
>

/**
 * What the club service reads from the environment: the database, the school config (which names the club's word
 * lists), whether it runs behind a trusted proxy, and its port. It sends no mail, calls no model and checks no text,
 * so it needs none of their settings.
 */
export interface ClubEnv
  extends Pick<
    Env,
        | 'databaseUrl'
    | 'databaseTimeouts'
    | 'configPath'
    | 'trustProxy'
    | 'moderationDataDir'
    | 'poetryDir'
    | 'promptsDir'
    | 'llmFake'
  > {
  clubPort: number
  /** Where the art club's word bank is (`words.txt`, see `src/club/art-words.ts`). */
  artDir: string
}

type Get = (name: string) => string | undefined

function getter(env: NodeJS.ProcessEnv): Get {
  // An empty value (e.g. a bare `SMTP_URL=` copied from .env.example) counts as unset.
  return (name) => env[name] || undefined
}

export function parsePort(name: string, raw: string | undefined, fallback: number): number {
  const port = raw === undefined ? fallback : Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name}: ${raw}`)
  return port
}

function requireDatabaseUrl(get: Get): string {
  const databaseUrl = get('DATABASE_URL')
  if (databaseUrl === undefined) throw new Error('Missing required environment variable DATABASE_URL')
  return databaseUrl
}

function parseTimeoutMs(name: string, raw: string | undefined, fallback: number): number {
  const ms = raw === undefined ? fallback : Number(raw)
  // Postgres takes at most 2^31 - 1 milliseconds (about 24 days).
  if (!Number.isInteger(ms) || ms < 0 || ms > 2_147_483_647) {
    throw new Error(`Invalid ${name}: ${raw} (expected a whole number of milliseconds, 0 for none)`)
  }
  return ms
}

function databaseTimeoutsOf(get: Get): DatabaseTimeouts {
  return {
    statementMs: parseTimeoutMs(
      'DATABASE_STATEMENT_TIMEOUT_MS',
      get('DATABASE_STATEMENT_TIMEOUT_MS'),
      DEFAULT_DATABASE_TIMEOUTS.statementMs,
    ),
    lockMs: parseTimeoutMs('DATABASE_LOCK_TIMEOUT_MS', get('DATABASE_LOCK_TIMEOUT_MS'), DEFAULT_DATABASE_TIMEOUTS.lockMs),
  }
}

function parseTimelineSpeed(get: Get): number {
  const speedRaw = get('CLASS_TIMELINE_SPEED')
  const speed = speedRaw === undefined ? 1 : Number(speedRaw)
  if (!Number.isFinite(speed) || speed < 1 || speed > 600) {
    throw new Error(`Invalid CLASS_TIMELINE_SPEED: ${speedRaw} (expected a number from 1 to 600)`)
  }
  // A compressed lesson in production would rush every class through its lesson in a few minutes.
  if (speed !== 1 && get('NODE_ENV') === 'production') {
    throw new Error(
      `CLASS_TIMELINE_SPEED=${speedRaw} is for local development only: with NODE_ENV=production it must be 1 (or unset)`,
    )
  }
  return speed
}

const moderationDataDirOf = (get: Get) => get('MODERATION_DATA_DIR') ?? 'data/moderation'
const poetryDirOf = (get: Get) => get('POETRY_DIR') ?? 'data/poetry'
const artDirOf = (get: Get) => get('ART_DIR') ?? 'data/art'
const configPathOf = (get: Get) => get('SCHOOL_CONFIG') ?? 'config/school.json'
const classPortOf = (get: Get) => parsePort('CLASS_PORT', get('CLASS_PORT'), 8081)
const trustProxyOf = (get: Get) => get('TRUST_PROXY') === '1'
const promptsDirOf = (get: Get) => get('PROMPTS_DIR') ?? 'data/prompts'

/** The environment of the club service, read as `loadEnv` reads the same variables. */
export function loadClubEnv(env: NodeJS.ProcessEnv): ClubEnv {
  const get = getter(env)
  return {
    databaseUrl: requireDatabaseUrl(get),
    databaseTimeouts: databaseTimeoutsOf(get),
    configPath: configPathOf(get),
    trustProxy: trustProxyOf(get),
    clubPort: parsePort('CLUB_PORT', get('CLUB_PORT'), 8082),
    moderationDataDir: moderationDataDirOf(get),
    poetryDir: poetryDirOf(get),
    artDir: artDirOf(get),
    promptsDir: promptsDirOf(get),
    llmFake: parseLlmFake(get),
  }
}

/** The environment of the class service, read as `loadEnv` reads the same variables. */
export function loadClassEnv(env: NodeJS.ProcessEnv): ClassEnv {
  const get = getter(env)
  const databaseUrl = requireDatabaseUrl(get)
  const databaseTimeouts = databaseTimeoutsOf(get)
  const classPort = classPortOf(get)
  const classTimelineSpeed = parseTimelineSpeed(get)
  const llmFake = parseLlmFake(get)
  return {
    databaseUrl,
    databaseTimeouts,
    moderationDataDir: moderationDataDirOf(get),
    configPath: configPathOf(get),
    trustProxy: trustProxyOf(get),
    classPort,
    classTimelineSpeed,
    promptsDir: promptsDirOf(get),
    llmFake,
  }
}

function parseAdmin(get: Get, warn: (message: string) => void): Env['admin'] {
  const path = get('ADMIN_PATH')
  const passwordHash = get('ADMIN_PASSWORD_HASH')
  const totpSecret = get('ADMIN_TOTP_SECRET')
  if (path !== undefined && (!path.startsWith('/') || path.startsWith('/v1'))) {
    throw new Error(`Invalid ADMIN_PATH: it must start with / and must not start with /v1`)
  }
  if (path === undefined || passwordHash === undefined || totpSecret === undefined) {
    const missing = [
      ['ADMIN_PATH', path],
      ['ADMIN_PASSWORD_HASH', passwordHash],
      ['ADMIN_TOTP_SECRET', totpSecret],
    ].filter(([, value]) => value === undefined)
    // Nothing set is the ordinary case of a service with no admin pages; only some set looks like a mistake.
    if (missing.length < 3) {
      warn(`The admin pages are off: ${missing.map(([name]) => name).join(', ')} not set (all three of ADMIN_PATH, ADMIN_PASSWORD_HASH and ADMIN_TOTP_SECRET are needed)`)
    }
    return null
  }
  return { path, passwordHash, totpSecret }
}

function parseDevAssignOnVerify(get: Get): boolean {
  const on = get('DEV_ASSIGN_ON_VERIFY') === '1'
  // In production a newcomer would land in a class the same day, which the nightly assignment is there to avoid.
  if (on && get('NODE_ENV') === 'production') {
    throw new Error('DEV_ASSIGN_ON_VERIFY=1 is for local development only: with NODE_ENV=production it must not be set')
  }
  return on
}

function parseLlmFake(get: Get): boolean {
  const fake = get('LLM_FAKE') === '1'
  if (fake && get('NODE_ENV') === 'production') {
    throw new Error('LLM_FAKE=1 is for local development only: with NODE_ENV=production it must not be set')
  }
  return fake
}

/**
 * `MAIL_FROM` must be one sender address, bare (`a@b.c`) or with a name (`name <a@b.c>`), with no line break, `<` or
 * `>` inside the address: the mailer refuses such a sender on every send, which would fail every verification mail.
 * Checked here with a simple pattern of our own (not nodemailer's address parser, which accepts leniently what its
 * sender check then refuses), so a malformed value stops the start.
 */
function parseMailFrom(value: string): string {
  const bad = () =>
    new Error(`Invalid MAIL_FROM: ${JSON.stringify(value)} (expected one address, as a@b.c or name <a@b.c>, with no line break, < or > inside it)`)
  if (/[\r\n]/.test(value)) throw bad()
  const named = /^[^<>]*<([^<>\s@]+@[^<>\s@]+)>$/.exec(value.trim())
  const bare = /^[^<>\s@]+@[^<>\s@]+$/.test(value.trim())
  if (!named && !bare) throw bad()
  return value
}

/**
 * The name and the address of a `MAIL_FROM` that `parseMailFrom` accepted. The name loses the spaces around it and a
 * pair of double quotes around it; an empty name is null.
 */
export function splitSender(from: string): { name: string | null; address: string } {
  const named = /^([^<>]*)<([^<>\s@]+@[^<>\s@]+)>$/.exec(from.trim())
  if (!named) return { name: null, address: from.trim() }
  let name = named[1]!.trim()
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).trim()
  return { name: name === '' ? null : name, address: named[2]! }
}

function parseTemplateId(name: string, raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`Invalid ${name}: ${raw} (expected the ID of an approved template, a whole number)`)
  return Number(raw)
}

const TENCENT_SES_REQUIRED = [
  'TENCENT_SES_SECRET_ID',
  'TENCENT_SES_SECRET_KEY',
  'TENCENT_SES_REGION',
  'TENCENT_SES_CODE_TEMPLATE_ID',
] as const

/**
 * The settings of MAIL_TRANSPORT=tencent. The alert and budget templates are needed only when notices are mailed, that
 * is with `OPERATOR_EMAIL` set: a school whose notice templates are not approved can still send codes, with no notices
 * mailed. `MAIL_FROM` must be set: the example sender is on no domain verified with Tencent Cloud.
 */
function parseTencentSes(get: Get, mailFrom: string): TencentSesSettings {
  const missing = [...TENCENT_SES_REQUIRED, 'MAIL_FROM'].filter((name) => get(name) === undefined)
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(', ')}: needed to send mail through Tencent Cloud's email API (MAIL_TRANSPORT=tencent)`)
  }
  const region = get('TENCENT_SES_REGION')!
  // Also keeps anything but a region ID out of the request header it goes in.
  if (!/^[a-z]+(-[a-z0-9]+)+$/.test(region)) {
    throw new Error(
      `Invalid TENCENT_SES_REGION: ${JSON.stringify(region)} (expected the ID of the region the sending domain was created in, such as ap-guangzhou)`,
    )
  }
  const optionalTemplateId = (name: string) => {
    const raw = get(name)
    return raw === undefined ? null : parseTemplateId(name, raw)
  }
  const alertTemplateId = optionalTemplateId('TENCENT_SES_ALERT_TEMPLATE_ID')
  const budgetTemplateId = optionalTemplateId('TENCENT_SES_BUDGET_TEMPLATE_ID')
  const missingNotices = [
    ['TENCENT_SES_ALERT_TEMPLATE_ID', alertTemplateId],
    ['TENCENT_SES_BUDGET_TEMPLATE_ID', budgetTemplateId],
  ].filter(([, id]) => id === null)
  if (missingNotices.length > 0 && get('OPERATOR_EMAIL') !== undefined) {
    throw new Error(
      `OPERATOR_EMAIL is set but ${missingNotices.map(([name]) => name).join(', ')} not: the alerts and the budget ` +
        'notice to the operator are sent with those templates. Set them, or unset OPERATOR_EMAIL to mail no notices.',
    )
  }
  if (splitSender(mailFrom).name?.includes(':')) {
    throw new Error(`Invalid MAIL_FROM: ${JSON.stringify(mailFrom)} (Tencent Cloud refuses a sender name with a colon in it)`)
  }
  return {
    secretId: get('TENCENT_SES_SECRET_ID')!,
    secretKey: get('TENCENT_SES_SECRET_KEY')!,
    region,
    codeTemplateId: parseTemplateId('TENCENT_SES_CODE_TEMPLATE_ID', get('TENCENT_SES_CODE_TEMPLATE_ID')!),
    alertTemplateId,
    budgetTemplateId,
  }
}

/**
 * The environment of the registration service and the tools. `warn` takes the notices that do not stop the start
 * (a half-set admin configuration).
 */
export function loadEnv(env: NodeJS.ProcessEnv, warn: (message: string) => void = console.warn): Env {
  const get = getter(env)

  const databaseUrl = requireDatabaseUrl(get)
  const databaseTimeouts = databaseTimeoutsOf(get)

  const mailFrom = parseMailFrom(get('MAIL_FROM') ?? '机器人校园 <no-reply@example.com>')

  // Codes are printed instead of mailed only when MAIL_TRANSPORT=console says so: a missing SMTP_URL must not
  // quietly turn a deployment into one that mails nobody and writes the codes to its log.
  const transport = get('MAIL_TRANSPORT') ?? 'smtp'
  let mail: MailEnv
  if (transport === 'console') {
    mail = { transport }
  } else if (transport === 'smtp') {
    const smtpUrl = get('SMTP_URL')
    if (smtpUrl === undefined) {
      throw new Error(
        'Missing SMTP_URL: verification codes are mailed by SMTP (MAIL_TRANSPORT=smtp, the default). ' +
          "Set SMTP_URL, set MAIL_TRANSPORT=tencent to send through Tencent Cloud's email API instead, " +
          'or set MAIL_TRANSPORT=console to print the codes to the log (local development only).',
      )
    }
    mail = { transport, smtpUrl }
  } else if (transport === 'tencent') {
    mail = { transport, tencent: parseTencentSes(get, mailFrom) }
  } else {
    throw new Error(`Invalid MAIL_TRANSPORT: ${transport} (expected smtp, tencent or console)`)
  }

  const registrationPort = parsePort('REGISTRATION_PORT', get('REGISTRATION_PORT'), 8080)
  const classPort = classPortOf(get)
  const classTimelineSpeed = parseTimelineSpeed(get)
  const admin = parseAdmin(get, warn)
  const llmFake = parseLlmFake(get)

  return {
    databaseUrl,
    databaseTimeouts,
    mail,
    mailFrom,
    moderationDataDir: moderationDataDirOf(get),
    configPath: configPathOf(get),
    schoolRulesDir: get('SCHOOL_RULES_DIR') ?? 'school-rules',
    registrationPort,
    trustProxy: trustProxyOf(get),
    classPort,
    classTimelineSpeed,
    promptsDir: promptsDirOf(get),
    poetryDir: poetryDirOf(get),
    operatorEmail: get('OPERATOR_EMAIL') ?? null,
    admin,
    llmFake,
    devAssignOnVerify: parseDevAssignOnVerify(get),
  }
}
