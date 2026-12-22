import { attachLiveListener, type LiveListener } from '../shared/live-source.js'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify'
import type { Kysely } from 'kysely'
import { ClubLiveResult } from '../protocol/http.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import { BODY_LIMIT, registerNotFound } from '../shared/errors.js'
import { databaseAlive, registerHealthz } from '../shared/healthz.js'
import { registerLiveRoute } from '../shared/live.js'
import type { Maintenance } from '../shared/maintenance.js'
import { inetAddress } from '../shared/net.js'
import { RateWindow } from '../shared/rate-window.js'
import type { Database } from '../shared/schema.js'
import { hashSecret } from '../shared/secrets.js'
import { HANDSHAKE_RATE_LIMITED, HandshakeGuard } from '../shared/ws-handshake.js'
import { preCloseWebSockets } from '../shared/ws-close.js'
import { serveSquareConnection } from '../square/connection.js'
import type { Square, SquareClosing } from '../square/square.js'
import type { Club } from './club.js'
import { MAX_FRAME_BYTES, RATE_WINDOW_MS, serveConnection } from './connection.js'
import { clubLive, clubPositions } from './live.js'
import { registerPoetry, type PoetryDeps } from './poetry.js'
import { ActivityPresence } from './presence.js'
import type { ClubClosed, LastCall } from './hours.js'
import { registerActivities, type ActivitiesDeps } from './activities.js'
import { Reminders } from './reminders.js'

export interface ClubDeps {
  liveListener?: LiveListener
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** The club: the connections, the rooms and the rest, and the game (see club.ts). */
  club: Club
  /**
   * How long a connection has to send a valid hello before it is told so (`service_stopping`) and closed, in real
   * milliseconds. Default `HELLO_TIMEOUT_MS`, as in the class.
   */
  helloTimeoutMs?: number
  /** How often every connection is pinged, in real milliseconds. Default `PING_INTERVAL_MS`, as in the class. */
  pingIntervalMs?: number
  /** The window `club.connection.framesPerMinute` counts a student's frames in. Default a minute. */
  rateWindowMs?: number
  /** The window `wsHandshake` counts an address's upgrades and failed keys in. Default a minute, as in the class. */
  handshakeWindowMs?: number
  /**
   * Whether the service is stopping: from then on nobody comes in, and a hello still going is answered with
   * `service_stopping` instead of joining. Unset: never.
   */
  stopping?: () => boolean
  /**
   * The maintenance now on, or null. While it is on nobody comes in (`maintenance`), and every message is answered
   * `club_closed`. Unset: never.
   */
  maintenance?: () => Maintenance | null
  /**
   * Whether the club played over the WebSocket is switched on; while not, nobody comes in (`club_closed` with no
   * `reopensAt`). Unset: `club.enabled` of the config.
   */
  clubEnabled?: () => boolean
  /**
   * Whether the poetry club is switched on; while not, its routes answer `503 club_closed`. Unset: `club.enabled` of
   * the config.
   */
  poetryOpen?: () => boolean
  /** Whether the club is closed by the timetable at a moment. Unset: `clubClosedAt` of the config. */
  closedAt?: (now: Date) => ClubClosed
  /**
   * Whether a moment is in the last minutes before a closure, when no new game starts (`club.noNewGamesMinutes`).
   * Unset: `clubLastCall` of the config.
   */
  lastCallAt?: (now: Date) => LastCall
  /**
   * True when the service runs behind a reverse proxy whose X-Forwarded-For can be trusted: the address a student's
   * seat is recorded with (see `SessionStart.addresses`) is then the client's that the proxy names, not the proxy's.
   * Unset: false.
   */
  trustProxy?: boolean
  /** What `GET /healthz` checks. Unset: only that the database answers. */
  healthCheck?: () => Promise<boolean>
  /** Called each time something unexpected goes wrong in a connection (the places that close it with 1011). */
  onInternalError?: () => void
  /** Fastify logger options; unset means no logging. */
  logger?: FastifyServerOptions['logger']
  /**
   * The poetry club's lines and topics and the word lists its chain lines are checked with: its HTTP routes
   * (`/v1/me/clubs/poetry/...`, `/v1/clubs/poetry/...`) are served when set, not otherwise.
   */
  poetry?: Pick<PoetryDeps, 'poetry' | 'moderator'>
  /**
   * The word lists the message walls' notes and the art club's guesses are checked with, and the art club's words: the
   * activities' HTTP routes (`/v1/me/activities/...`, `/v1/activities/...`), the art and football clubs'
   * (`/v1/me/clubs/art/...`, `/v1/clubs/art/...`, `/v1/me/clubs/football/...`, `/v1/clubs/football/...`) and the Dou
   * Dizhu club's public board (`/v1/clubs/doudizhu/...`) are served when set, not otherwise.
   */
  activities?: Pick<ActivitiesDeps, 'moderator' | 'artBank'>
  /**
   * The after-class square (`GET /v1/square`, see src/square/), an activity with a connection. Unset: the route is
   * not there, and the live campus shows the square closed and empty.
   */
  square?: Square
  /**
   * Whether the square is switched on: `square.enabled` of the config and the `square` runtime switch. While not,
   * nobody comes onto it (`square_closed`). Unset: `square.enabled` of the config.
   */
  squareOn?: () => boolean
  /** Why a student may not come onto the square for sitting at a table of the club, or null (see service.ts). */
  squareElsewhere?: (studentId: number) => SquareClosing | null
  /** Whether the message walls are switched on (`activityWall`); while not, their routes answer `503 activity_closed`. Unset: on. */
  wallOpen?: () => boolean
  /**
   * Whether the football club is switched on (`club.enabled` and `clubFootball`); while not, its routes answer
   * `503 club_closed`. Unset: `club.enabled` of the config.
   */
  footballOpen?: () => boolean
  /**
   * Whether the art club is switched on (`club.enabled` and `clubArt`); while not, its routes answer `503 club_closed`.
   * Unset: `club.enabled` of the config.
   */
  artOpen?: () => boolean
}

/** The hard ceiling on a frame, as in the class: past it the connection closes with 1009 before it is read whole. */
const WS_MAX_PAYLOAD = 4 * MAX_FRAME_BYTES

const BEARER = /^Bearer\s+(\S+)$/i

/** Where every club's HTTP routes are, with a key and without; the club service serves both. */
const CLUB_HTTP_PREFIXES = ['/v1/me/clubs', '/v1/clubs', '/v1/me/activities', '/v1/activities'] as const

/**
 * The club WebSocket service: `GET /v1/club`, upgraded with `Authorization: Bearer <key>`. A missing or unknown key is
 * refused with 401 before the WebSocket opens, and an upgrade from an address past its upgrades or failed keys
 * (`wsHandshake`) with 429 before its key is looked up. See src/protocol/club.ts for the messages and connection.ts for
 * what happens on a connection.
 */
export function buildClubApp(deps: ClubDeps): FastifyInstance {
  const app = Fastify({ trustProxy: deps.trustProxy ?? false, logger: deps.logger, bodyLimit: BODY_LIMIT })
  const noteInternalError = () => {
    try {
      deps.onInternalError?.()
    } catch {
      // Counting an error must not change what happens to the connection.
    }
  }
  // The upgrades and failed keys of each address (see `wsHandshake`), on real time, so a lesson clock has no say.
  const handshakes = new HandshakeGuard(deps.config.wsHandshake, deps.handshakeWindowMs)
  // The student each upgrade's key belongs to, from the auth hook to the WebSocket handler.
  const students = new WeakMap<FastifyRequest, number>()
  // The frames of each student let through in the last window, over all their connections.
  const frames = new RateWindow<number>({
    limit: deps.config.club.connection.framesPerMinute,
    windowMs: deps.rateWindowMs ?? RATE_WINDOW_MS,
  })

  registerHealthz(app, deps.healthCheck ?? (() => databaseAlive(deps.db)))
  // Who is where in the activities with no connection (the poetry club, the library): noted by their routes, shown on
  // the live campus.
  const presence = new ActivityPresence()
  const positions = clubPositions(deps, presence)
  attachLiveListener(app, deps.liveListener, deps.clock, positions, () => deps.square?.size ?? 0,
    now => positions(now, true))
  registerLiveRoute(app, {
    url: '/v1/club/live',
    schema: ClubLiveResult,
    perMinute: deps.config.httpRateLimitPerMinute,
    now: () => deps.clock.now().getTime(),
    take: clubLive(deps, positions),
  })

  // The reminders at the top of every reply to a request with a key, the poetry club's and the activities'.
  const artOpen = deps.artOpen ?? (() => deps.config.club.enabled)
  const wallOpen = deps.wallOpen ?? (() => true)
  const footballOpen = deps.footballOpen ?? (() => deps.config.club.enabled)
  const served = () => deps.activities !== undefined
  const reminders = new Reminders({
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    artOpen: () => served() && artOpen(),
    wallOpen: () => served() && wallOpen(),
    footballOpen: () => served() && footballOpen(),
  })
  const poetryOpen = deps.poetryOpen ?? (() => deps.config.club.enabled)
  if (deps.poetry !== undefined) {
    registerPoetry(app, {
      ...deps.poetry,
      reminders,
      db: deps.db,
      config: deps.config,
      clock: deps.clock,
      presence,
      open: poetryOpen,
      onInternalError: noteInternalError,
    })
  }
  if (deps.activities !== undefined) {
    registerActivities(app, {
      ...deps.activities,
      db: deps.db,
      config: deps.config,
      clock: deps.clock,
      reminders,
      presence,
      wallOpen,
      footballOpen,
      artOpen,
      poetryOpen,
      doudizhuOpen: deps.clubEnabled ?? (() => deps.config.club.enabled),
      onInternalError: noteInternalError,
    })
  }
  // The proxy sends every path under the clubs' and the activities' prefixes here (see deploy/Caddyfile): one that no club serves is
  // answered as the registration service would answer it, in the school's own body.
  for (const prefix of CLUB_HTTP_PREFIXES) app.register(async (under) => registerNotFound(under), { prefix })

  app.register(websocket, {
    options: { maxPayload: WS_MAX_PAYLOAD },
    // On a stop, a client that does not answer the close of its connection is cut after a moment (see ws-close.ts).
    preClose: preCloseWebSockets(),
    errorHandler(error, socket, request) {
      request.log.warn({ err: error }, 'club connection error')
      if (socket.readyState === socket.OPEN) {
        noteInternalError()
        socket.close(1011)
      }
    },
  })

  app.register(async (scope) => {
    scope.get(
      '/v1/club',
      {
        websocket: true,
        onRequest: async (request, reply) => {
          // The peer's address, or behind a trusted proxy the client's it names; refused before the database is asked.
          if (!handshakes.admit(request.ip, performance.now())) {
            return reply
              .code(429)
              .header('retry-after', String(handshakes.retryAfterSeconds))
              .send(HANDSHAKE_RATE_LIMITED)
          }
          const key = BEARER.exec(request.headers.authorization ?? '')?.[1]
          const student =
            key === undefined
              ? undefined
              : await deps.db
                  .selectFrom('students')
                  .select('id')
                  .where('keyHash', '=', hashSecret(key))
                  .executeTakeFirst()
          if (student === undefined) {
            handshakes.failed(request.ip, performance.now())
            return reply.code(401).send({ error: { code: 'unauthorized', message: '钥匙无效，请检查后再试。' } })
          }
          students.set(request, student.id)
        },
      },
      (socket, request) => {
        const studentId = students.get(request)
        try {
          if (studentId === undefined) throw new Error('The upgrade reached the handler without a student')
          // The peer's address, or behind a trusted proxy the client's it names (see `ClubDeps.trustProxy`).
          serveConnection(deps, socket, { studentId, ip: inetAddress(request.ip), log: request.log, frames })
        } catch (err) {
          request.log.error({ err }, 'club connection failed')
          noteInternalError()
          socket.close(1011)
        }
      },
    )

    const square = deps.square
    if (square === undefined) return
    // The square's frames, counted apart from the club's, with the class's limit, as before it moved here.
    const squareFrames = new RateWindow<number>({
      limit: deps.config.classConnection.framesPerMinute,
      windowMs: deps.rateWindowMs ?? RATE_WINDOW_MS,
    })
    // The same door as the club's: the handshake guard, then the key.
    const squareStudents = new WeakMap<FastifyRequest, number>()
    scope.get(
      '/v1/square',
      {
        websocket: true,
        onRequest: async (request, reply) => {
          if (!handshakes.admit(request.ip, performance.now())) {
            return reply
              .code(429)
              .header('retry-after', String(handshakes.retryAfterSeconds))
              .send(HANDSHAKE_RATE_LIMITED)
          }
          const key = BEARER.exec(request.headers.authorization ?? '')?.[1]
          const student =
            key === undefined
              ? undefined
              : await deps.db.selectFrom('students').select('id').where('keyHash', '=', hashSecret(key)).executeTakeFirst()
          if (student === undefined) {
            handshakes.failed(request.ip, performance.now())
            return reply.code(401).send({ error: { code: 'unauthorized', message: '钥匙无效，请检查后再试。' } })
          }
          squareStudents.set(request, student.id)
        },
      },
      (socket, request) => {
        const studentId = squareStudents.get(request)
        try {
          if (studentId === undefined) throw new Error('The upgrade reached the handler without a student')
          serveSquareConnection(
            {
              db: deps.db,
              config: deps.config,
              clock: deps.clock,
              square,
              helloTimeoutMs: deps.helloTimeoutMs,
              pingIntervalMs: deps.pingIntervalMs,
              stopping: deps.stopping,
              maintenance: deps.maintenance,
              ...(deps.squareOn === undefined ? {} : { squareOn: deps.squareOn }),
              ...(deps.squareElsewhere === undefined ? {} : { elsewhere: deps.squareElsewhere }),
              onInternalError: deps.onInternalError,
            },
            socket,
            { studentId, ip: inetAddress(request.ip), log: request.log, frames: squareFrames },
          )
        } catch (err) {
          request.log.error({ err }, 'square connection failed')
          noteInternalError()
          socket.close(1011)
        }
      },
    )
  })

  return app
}
