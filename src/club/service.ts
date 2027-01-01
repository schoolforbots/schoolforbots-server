import type { LiveListener } from '../shared/live-source.js'
import type { FastifyInstance, FastifyServerOptions } from 'fastify'
import type { Kysely } from 'kysely'
import { startTicker, type Ticker } from '../shared/ticker.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { databaseAlive } from '../shared/healthz.js'
import type { MaintenanceWatch } from '../shared/maintenance.js'
import type { Switches } from '../shared/switches.js'
import type { Database } from '../shared/schema.js'
import { squareConfig } from '../shared/config.js'
import type { Moderator } from '../moderation/moderator.js'
import type { SecondLayer } from '../moderation/second-layer.js'
import { disciplineRecorder } from '../class/discipline.js'
import { SQUARE_IN_GAME, SQUARE_STOPPING, squareMaintenanceClosing, squareRefusal, squareStandings } from '../square/connection.js'
import { Square } from '../square/square.js'
import { buildClubApp, type ClubDeps } from './app.js'
import { Club, type ClubOptions, type DoorClosing, SERVICE_STOPPING, studentRefusal } from './club.js'
import { clubDoor, clubLastCallClosing } from './connection.js'
import type { GameModule } from './game.js'
import { GONE_STANDING, standingsAmong } from './members.js'
import { playDueDays, startStandingStrategies } from './playground.js'
import type { WordLists } from './reactions.js'

// The club service assembled: the club (club.ts), its WebSocket app (app.ts), and what runs on time.
//
// - The tick, every second: first the doors (below), then the club's own tick (the games, the graces of the students
//   who lost the connection, the idle prompts and their end, the invitations' expiry), and every
//   `switchRefreshSeconds` the rounds of the students online.
// - The doors. Whether anyone may come in is decided at the door (`clubDoor`: the clubs switched off, the timetable,
//   maintenance), from what is true at that moment: the clock, `club.enabled` of the config, and the club's runtime
//   switch and the maintenance switch as last read. So the door is closed from the very moment the club closes, before anything here has noticed;
//   no hello that comes after it gets in. The tick (and a change of the maintenance switch, at once) then finds the
//   club closed where it was open and closes it for those inside: every game played out, every room closed, everyone
//   sent `closing` (`club_closed` with `reopensAt`, none when the clubs are switched off; or `maintenance`).
//   From `club.noNewGamesMinutes` before a closure of the timetable (a lesson's, the night's) no new game starts: the
//   door lets in only a student who plays in a game being played (back after losing the connection), and each tick
//   closes the rooms with no game being played and sends away everyone who plays in none (`club_closed` with when the
//   club opens again; see `Club.lastCall`). The games being played go on to their end, played by the students; one
//   still going when the club closes is played out by the trustee, as above.
// - The rounds: one query for the standing and the membership of everyone online; whoever may no longer be in
//   (suspended, expelled, no longer a member) is sent `closing` saying so and disconnected, their seat then handled as
//   for any disconnect. The standing is the one read by the query: a student whose standing changes again in the
//   moment between the query and the disconnect is judged by the one read.
// - The football club's matches, when the activities are served and the football club is open: every
//   `PLAYGROUND_CHECK_MS` (and at the first tick) the days due and not played yet are played (see playground.ts), in
//   the background; a run still going is not started again.
// - Stopping (`stop`): from that moment nobody comes in; every game being played is played out at once by the trustee
//   (`auto: "closing"`), its room events sent as usual, and no game starts after; the records of the games are waited
//   for (`GameModule.drain`, at most the time given); then everyone is sent `service_stopping` and disconnected. The
//   rooms are not closed (no `closed` event): they go with the process.
//
// `club.enabled` of the config is the master switch of every club: while it is false every club is closed, whatever
// the runtime switches say. Each club also has a runtime switch of its own (src/shared/switches.ts), read every
// `switchRefreshSeconds`: `clubDoudizhu` for the club played here over the WebSocket, `clubPoetry` for the poetry
// club's HTTP routes (see poetry.ts).

export interface ClubServiceDeps {
  liveListener?: LiveListener
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  game: GameModule
  wordLists: WordLists
  /** Picks the room numbers (see `RoomsOptions.randomInt`); `crypto.randomInt` when unset. */
  randomInt?: ClubOptions['randomInt']
  /**
   * The maintenance switch, as the database says it is (see `startMaintenanceWatch`). While it is on nobody comes in;
   * when it comes on, the club closes for those inside (`maintenance`). Unset: never on.
   */
  maintenance?: MaintenanceWatch
  /**
   * The runtime switches, as last read (see `startSwitches`): `clubDoudizhu` and `clubPoetry` close their club while
   * off. Unset: both on.
   */
  switches?: Pick<Switches, 'isOn'>
  /** Whether X-Forwarded-For names the client (see `ClubDeps.trustProxy`). Unset: false. */
  trustProxy?: boolean
  /** Fastify logger options; unset means no logging. */
  logger?: FastifyServerOptions['logger']
  /** See `ClubDeps.helloTimeoutMs`. */
  helloTimeoutMs?: number
  /** See `ClubDeps.pingIntervalMs`. */
  pingIntervalMs?: number
  /** See `ClubDeps.rateWindowMs`. */
  rateWindowMs?: number
  /**
   * Called for each unexpected error: in a connection (see `ClubDeps.onInternalError`), in a room's tick, and a round
   * of the students online that failed. To count it for the alert mails.
   */
  onInternalError?: () => void
  /** The poetry club's routes, served when set (see `ClubDeps.poetry`). */
  poetry?: ClubDeps['poetry']
  /** The activities' routes, served when set (see `ClubDeps.activities`). */
  activities?: ClubDeps['activities']
  /**
   * The after-class square, served when set, its lines checked with `moderator` (see `ClubDeps.square`), and with
   * `secondLayer` too while the `secondLayerSquare` switch is on (none without a model).
   */
  square?: { moderator: Moderator; secondLayer?: SecondLayer }
}

export interface ClubService {
  app: FastifyInstance
  club: Club
  /** The after-class square, when the service serves it. */
  square: Square | null
  /** What runs every `intervalMs`: the doors, the club's tick, and the rounds when they are due (not waited for). */
  tick(): Promise<void>
  /** How often the service ticks, in real milliseconds. */
  intervalMs: number
  /** A round of the students online now (see the top of this file); the one going on when there is one already. */
  rounds(): Promise<void>
  /** Plays the playground's days that are due (see playground.ts); the run going on when there is one already. Never rejects. */
  playground(): Promise<void>
  /** Resolves when the round going on, if any, has finished. */
  roundsDone(): Promise<void>
  /**
   * The service is stopping (see the top of this file): nobody comes in from now on, the games being played are
   * played out, their records waited for (`drainTimeoutMs` at most), and then everyone is disconnected. Never rejects.
   */
  stop(drainTimeoutMs: number): Promise<void>
  /**
   * Hands the service the ticker that runs `tick()`, so `/healthz` can tell a stuck clock: until it is handed over,
   * or when its last run ended more than `max(30 s, 3 intervals)` ago, the service is unhealthy.
   */
  watchTicker(ticker: Pick<Ticker, 'lastFinishedAt'>, intervalMs: number): void
}

/** The club's tick: a second, which is the finest any of its timers is (graces, idle prompts, invitations). */
export const CLUB_TICK_MS = 1000

/** How often the tick looks for playground days to play. */
export const PLAYGROUND_CHECK_MS = 60_000

/** The least time without a finished tick that makes `/healthz` fail, as in the class service. */
export const STUCK_TICK_FLOOR_MS = 30_000

const errorName = (err: unknown) => (err instanceof Error ? err.name : 'unknown')

export function createClubService(deps: ClubServiceDeps): ClubService {
  const { db, config, clock, game } = deps
  // Set by `stop`, for good.
  let stopping = false
  let watched: { ticker: Pick<Ticker, 'lastFinishedAt'>; intervalMs: number } | null = null

  const noteInternalError = () => {
    try {
      deps.onInternalError?.()
    } catch {
      // Counting an error must not change what happens.
    }
  }

  const club = new Club({
    config,
    game,
    wordLists: deps.wordLists,
    ...(deps.randomInt === undefined ? {} : { randomInt: deps.randomInt }),
    onError(roomId, err) {
      app.log.error({ err, roomId }, 'club room failed')
      noteInternalError()
    },
  })

  const healthy = async () => {
    if (watched === null) return false
    const finishedAt = watched.ticker.lastFinishedAt()
    if (finishedAt === null) return false
    if (Date.now() - finishedAt > Math.max(STUCK_TICK_FLOOR_MS, 3 * watched.intervalMs)) return false
    return databaseAlive(db)
  }

  // The after-class square, an activity with a connection. A student sitting at a table of the club is not on it: the
  // game comes first, then the square, then the lobby (a student may be in the lobby and on the square at once, and is
  // shown on the square). One who sits down at a table is sent off the square at the next tick (`in_game`).
  const squareOn = () => squareConfig(config).enabled && (deps.switches?.isOn('square') ?? true)
  const square =
    deps.square === undefined
      ? null
      : new Square({
          db,
          moderator: deps.square.moderator,
          ...(deps.square.secondLayer === undefined ? {} : { secondLayer: deps.square.secondLayer }),
          discipline: disciplineRecorder,
          config: () => squareConfig(config),
          maxMessageChars: config.chat.maxMessageChars,
          log: (obj, msg) => app.log.info(obj, msg),
        })
  const seated = (): Set<number> =>
    new Set(club.rooms.live().flatMap((r) => r.seats.flatMap((s) => (s === null || s.bot ? [] : [s.studentId]))))

  const appDeps: ClubDeps = {
    liveListener: deps.liveListener,
    db,
    config,
    clock,
    club,
    stopping: () => stopping,
    maintenance: () => deps.maintenance?.current() ?? null,
    clubEnabled: () => config.club.enabled && (deps.switches?.isOn('clubDoudizhu') ?? true),
    poetryOpen: () => config.club.enabled && (deps.switches?.isOn('clubPoetry') ?? true),
    artOpen: () => config.club.enabled && (deps.switches?.isOn('clubArt') ?? true),
    footballOpen: () => config.club.enabled && (deps.switches?.isOn('clubFootball') ?? true),
    // An activity, not a club: `club.enabled` does not close it.
    wallOpen: () => deps.switches?.isOn('activityWall') ?? true,
    healthCheck: healthy,
    onInternalError: noteInternalError,
    ...(deps.trustProxy === undefined ? {} : { trustProxy: deps.trustProxy }),
    ...(deps.helloTimeoutMs === undefined ? {} : { helloTimeoutMs: deps.helloTimeoutMs }),
    ...(deps.pingIntervalMs === undefined ? {} : { pingIntervalMs: deps.pingIntervalMs }),
    ...(deps.rateWindowMs === undefined ? {} : { rateWindowMs: deps.rateWindowMs }),
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    ...(deps.poetry === undefined ? {} : { poetry: deps.poetry }),
    ...(deps.activities === undefined ? {} : { activities: deps.activities }),
    ...(square === null ? {} : { square, squareOn, squareElsewhere: (studentId: number) => (seated().has(studentId) ? SQUARE_IN_GAME : null) }),
  }
  const app = buildClubApp(appDeps)
  // The first tick can precede listen(). Share the same initialization with app.ready() and later ticks.
  let activation: Promise<void> | undefined
  const activate = () => (activation ??= startStandingStrategies(db, config, clock.now()))
  if (deps.activities !== undefined) app.addHook('onReady', activate)

  // ---- The doors ----

  // Whether the last look found the club closed. False at first: a service started while the club is closed closes
  // it at its first tick, which finds nobody inside.
  let wasClosed = false
  // Whether the last look found the club in its last minutes before a closure, no new game starting.
  let lastCalled = false

  /** Closes the club for those inside when it has closed since the last look (see the top of this file). */
  function checkDoors(now: Date): void {
    if (stopping) return
    const door = clubDoor(appDeps, now)
    if (door === null) {
      if (wasClosed) app.log.info({}, 'club open')
      wasClosed = false
      // The last minutes before a closure: no new game, and whoever plays in none is sent away (see `Club.lastCall`).
      const last = clubLastCallClosing(appDeps, now)
      if (last === null) {
        lastCalled = false
        return
      }
      if (!lastCalled) app.log.info({ online: club.online().length, rooms: club.rooms.size }, 'club closing soon, no new games')
      lastCalled = true
      club.lastCall(last, now)
      return
    }
    if (door.reason !== 'club_closed' && door.reason !== 'maintenance') return
    // Closed already, nobody can have come in since; anyone (or any room) found inside all the same is closed too.
    if (!wasClosed || club.online().length > 0 || club.rooms.size > 0) {
      app.log.info({ reason: door.reason, online: club.online().length, rooms: club.rooms.size }, 'club closed')
      club.closeDoors(door as DoorClosing, now)
    }
    wasClosed = true
  }

  // The watch has its new value by the time it calls this, so the door already says so.
  deps.maintenance?.onChange((now) => {
    if (now !== null && square !== null) {
      app.log.info({}, 'maintenance on, everyone sent off the square')
      square.closeAll(squareMaintenanceClosing(now))
    }
    try {
      checkDoors(clock.now())
    } catch (err) {
      app.log.error({ err }, 'club close for maintenance failed')
      noteInternalError()
    }
  })

  // ---- The rounds ----

  const roundMs = config.switchRefreshSeconds * 1000
  let lastRoundAt = clock.now().getTime()
  let round: Promise<void> | null = null

  async function squareRound(): Promise<void> {
    if (square === null) return
    const present = square.presentIds()
    if (present.length === 0) return
    const standings = await squareStandings(db, present)
    if (stopping) return
    const now = clock.now()
    for (const studentId of present) {
      const refusal = squareRefusal(config, standings.get(studentId), now, squareOn())
      if (refusal === null) continue
      if (square.sendAway(studentId, refusal)) app.log.info({ studentId, reason: refusal.reason }, 'student sent off the square')
    }
  }

  /** Sends off the square whoever sits at a table now: the game comes first. */
  function squareSeated(): void {
    if (square === null || square.size === 0) return
    const atTables = seated()
    for (const studentId of square.presentIds()) {
      if (atTables.has(studentId) && square.sendAway(studentId, SQUARE_IN_GAME)) app.log.info({ studentId }, 'student at a table sent off the square')
    }
  }

  async function oneRound(): Promise<void> {
    await squareRound()
    const online = club.online()
    if (online.length === 0) return
    const standings = await standingsAmong(db, online, game.club)
    if (stopping) return
    const now = clock.now()
    for (const studentId of online) {
      const refusal = studentRefusal(standings.get(studentId) ?? GONE_STANDING, game, config, now)
      if (refusal === null) continue
      if (club.disconnect(studentId, refusal)) app.log.info({ studentId, reason: refusal.reason }, 'student sent out of club')
    }
  }

  function rounds(): Promise<void> {
    round ??= oneRound()
      .catch((err: unknown) => {
        // Only the error's name: its message can carry connection details.
        app.log.error({ err: errorName(err) }, 'club rounds failed')
        noteInternalError()
      })
      .finally(() => {
        round = null
      })
    return round
  }

  // ---- The playground ----

  let lastPlaygroundAt = Number.NEGATIVE_INFINITY
  let playing: Promise<void> | null = null

  function playground(): Promise<void> {
    playing ??= (async () => {
      await activate()
      const played = await playDueDays({ db, config }, clock.now())
      if (played.length > 0) app.log.info({ days: played }, 'playground matches played')
    })()
      .catch((err: unknown) => {
        app.log.error({ err: errorName(err) }, 'playground matches failed')
        noteInternalError()
      })
      .finally(() => {
        playing = null
      })
    return playing
  }

  return {
    app,
    club,
    square,
    intervalMs: CLUB_TICK_MS,
    async tick() {
      const now = clock.now()
      checkDoors(now)
      club.tick(now)
      if (square !== null) {
        square.tick(now.getTime())
        squareSeated()
      }
      if (now.getTime() - lastRoundAt >= roundMs) {
        lastRoundAt = now.getTime()
        void rounds()
      }
      if (deps.activities !== undefined && appDeps.footballOpen!() && !stopping && now.getTime() - lastPlaygroundAt >= PLAYGROUND_CHECK_MS) {
        lastPlaygroundAt = now.getTime()
        void playground()
      }
    },
    rounds,
    playground,
    roundsDone: () => round ?? Promise.resolve(),
    async stop(drainTimeoutMs) {
      stopping = true
      try {
        club.finishGames(clock.now())
      } catch (err) {
        app.log.error({ err }, 'club games could not be finished')
        noteInternalError()
      }
      await game.drain(drainTimeoutMs).catch(() => {})
      club.disconnectAll(SERVICE_STOPPING)
      square?.closeAll(SQUARE_STOPPING)
      // The ticker starts settlement asynchronously. Its transaction still needs the pool until it finishes.
      await playing
    },
    watchTicker(ticker, intervalMs) {
      watched = { ticker, intervalMs }
    },
  }
}

/**
 * Starts the service: one tick (a failure fails the start, and nothing listens), then listening, then a tick on every
 * interval, the ticker handed to `/healthz`. A later tick that fails is logged and reported to `onTickFailure`, and the
 * next one still happens.
 */
export async function startClubService(
  service: Pick<ClubService, 'app' | 'tick' | 'intervalMs'> & Partial<Pick<ClubService, 'watchTicker'>>,
  p: { port: number; host?: string; onTickFailure?: () => void },
): Promise<Ticker> {
  const { app, tick, intervalMs } = service
  await tick()
  await app.listen({ port: p.port, host: p.host ?? '0.0.0.0' })
  const ticker = startTicker(tick, intervalMs, (err) => {
    app.log.error({ err }, 'club tick failed')
    try {
      p.onTickFailure?.()
    } catch {
      // Counting must not stop the next tick.
    }
  })
  service.watchTicker?.(ticker, intervalMs)
  return ticker
}
