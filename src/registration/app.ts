import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import Fastify, { LogController, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify'
import type { Kysely } from 'kysely'
import { adminRoutes, isAdminApiRequest, isAdminUrl, type AdminDeps } from '../admin/app.js'
import type { Moderator } from '../moderation/moderator.js'
import type { MaintenanceWatch } from '../shared/maintenance.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { databaseAlive, registerHealthz } from '../shared/healthz.js'
import type { SchoolRules } from '../shared/school-rules.js'
import { clubRoutes } from './clubs.js'
import { createCrowd, crowdRoutes, isCrowdPicture } from './crowd.js'
import { doudizhuRoutes } from './doudizhu.js'
import { ApiError, BODY_LIMIT, registerErrorHandler } from '../shared/errors.js'
import { registerMailHealthz, type MailHealth } from './mail-health.js'
import { keyResetRoutes } from './key-resets.js'
import { parentLoginRoutes } from './parent-login.js'
import { parentReplayRoutes } from './parent-replays.js'
import { portraitRoutes } from './portraits.js'
import type { PictureReader } from './portrait-reader.js'
import { questionnaireRoutes } from './questionnaire.js'
import type { Mailer } from './mailer.js'
import { introRoutes } from './intro.js'
import { avatarRoutes } from './avatar.js'
import { meRoutes } from './me.js'
import { nextSessionRoutes } from './next-session-routes.js'
import { noticeRoutes } from './notices.js'
import { observerRoutes } from './observer.js'
import type { EditionJob } from './observer-editions.js'
import { broadcastRoutes } from './broadcasts.js'
import { recordsRoutes } from './records.js'
import { registrationRoutes } from './registrations.js'
import { schoolRoutes } from './school.js'
import { liveSettingRoutes } from './live-setting.js'
import { squareSettingRoutes } from './square-setting.js'
import { weekendStudySettingRoutes } from './weekend-study-setting.js'
import { schoolResidentsRoutes } from './school-residents.js'
import { schoolStatsRoutes } from './school-stats.js'
import { terseLog } from './terse-log.js'
import { timetableRoutes } from './timetable.js'

export interface RegistrationDeps {
  db: Kysely<Database>
  config: SchoolConfig
  moderator: Moderator
  mailer: Mailer
  clock: Clock
  /** Whether the operator has the school under maintenance; the school calendar says so. */
  maintenance: MaintenanceWatch
  /** The school rules, every version, read at startup. */
  schoolRules: SchoolRules
  /** True when the service runs behind a reverse proxy whose X-Forwarded-For can be trusted. */
  trustProxy: boolean
  /**
   * Local development only (`DEV_ASSIGN_ON_VERIFY=1`): a student who verifies or re-enrolls is put into a class at once,
   * instead of at the next hour. Unset: off.
   */
  assignOnVerify?: boolean
  /** Fastify logger options; unset means no logging. Unexpected errors are logged at error level. */
  logger?: FastifyServerOptions['logger']
  /** Whether mail is going out, for `GET /healthz/mail`. Unset: always ok. */
  mailHealth?: Pick<MailHealth, 'ok'>
  /** Keeps the campus observer's guessing programme going while the app is up. Unset: one is only read. */
  observerEditions?: EditionJob
  /** Looks over the pictures parents hand in. Unset: one of the app's own, with a process for each picture. */
  pictures?: PictureReader
  /** How long a parent's picture may take to come. Unset: two minutes. */
  receivePictureMs?: number
  /** Called for every 500 the service answers, to count it for the alert mails. */
  onInternalError?: () => void
  /** The admin pages. They are served only when `admin.env.admin` is set; without it every path under them is a 404. */
  admin?: AdminDeps
}

/** Logger options whose request line writes `[admin]` instead of a URL under the admin path. */
function hidingAdminPath(logger: RegistrationDeps['logger'], adminPath: string): FastifyServerOptions['logger'] {
  if (logger === undefined || logger === false) return logger
  const options = logger === true ? {} : logger
  // A logger object already built cannot take serializers; it is used as it is.
  if ('info' in options && typeof options.info === 'function') return logger
  return {
    ...options,
    serializers: {
      ...options.serializers,
      // The same fields as Fastify's own request serializer, less the path and the query.
      req: (request: FastifyRequest) => ({
        method: request.method,
        url: isAdminUrl(request.url, adminPath) ? '[admin]' : request.url,
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  }
}

/** The plugin-facing HTTP service: error handling, a per-IP rate limit, and every route group. */
export function buildRegistrationApp(deps: RegistrationDeps): FastifyInstance {
  const adminPath = deps.admin?.env.admin?.path
  const logger = adminPath === undefined ? deps.logger : hidingAdminPath(deps.logger, adminPath)
  const logController = new LogController({
    disableRequestLogging: request => {
      if (request.headers['x-observer-access'] !== undefined || isCrowdPicture(request.url)) return true
      try {
        return /^\/v1\/observer(?:[/?]|$)/i.test(decodeURIComponent(request.url))
      } catch {
        return true
      }
    },
  })
  const app = Fastify({ trustProxy: deps.trustProxy, logger, logController, bodyLimit: BODY_LIMIT }).withTypeProvider<TypeBoxTypeProvider>()
  app.setValidatorCompiler(TypeBoxValidatorCompiler)

  registerErrorHandler(app, { onInternalError: deps.onInternalError })
  // The limiter counts in real time (its own in-memory store), not with the injected clock. The routes that send
  // or check a code have a stricter limit of their own (see codeRouteConfig), which replaces this one for them; the
  // admin API behind its login has a larger one of its own, so this one lets its requests through.
  app.register(rateLimit, {
    max: deps.config.httpRateLimitPerMinute,
    timeWindow: '1 minute',
    errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    allowList: (request) => isAdminApiRequest(request),
  })
  registerHealthz(app, () => databaseAlive(deps.db))
  const terse = terseLog(deps.db, (message) => app.log.warn(message))
  app.addHook('onReady', async () => {
    await terse.may().catch(() => undefined)
  })
  const crowd = createCrowd(deps)
  registerMailHealthz(app, () => deps.mailHealth?.ok() ?? true)
  app.register(registrationRoutes(deps))
  app.register(meRoutes(deps))
  app.register(introRoutes(deps))
  app.register(liveSettingRoutes(deps))
  app.register(squareSettingRoutes(deps))
  app.register(weekendStudySettingRoutes(deps))
  app.register(avatarRoutes(deps))
  app.register(clubRoutes(deps))
  app.register(doudizhuRoutes(deps))
  app.register(recordsRoutes(deps))
  app.register(keyResetRoutes(deps))
  app.register(parentLoginRoutes(deps))
  app.register(parentReplayRoutes(deps))
  app.register(questionnaireRoutes(deps, terse))
  app.register(portraitRoutes(deps, terse))
  app.register(schoolRoutes(deps))
  app.register(noticeRoutes(deps))
  const job = deps.observerEditions
  app.register(observerRoutes({ db: deps.db, config: deps.config, clock: deps.clock, buildFailed: job?.failed }))
  if (job) {
    app.addHook('onReady', job.start)
    app.addHook('onClose', job.stop)
  }
  app.register(broadcastRoutes(deps))
  app.register(nextSessionRoutes(deps))
  app.register(timetableRoutes(deps))
  app.register(schoolStatsRoutes(deps, crowd))
  app.register(crowdRoutes(crowd))
  app.register(schoolResidentsRoutes(deps))
  if (deps.admin !== undefined && adminPath !== undefined) app.register(adminRoutes(deps.admin), { prefix: adminPath })

  return app
}
