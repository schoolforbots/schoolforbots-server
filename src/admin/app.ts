import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import type { Llm } from '../llm/client.js'
import type { PromptName, PromptTemplate } from '../llm/prompts.js'
import type { Moderator } from '../moderation/moderator.js'
import { ApiError } from '../shared/errors.js'
import type { Mailer } from '../registration/mailer.js'
import type { Clock } from '../shared/clock.js'
import type { Env, SchoolConfig } from '../shared/config.js'
import type { AdminRole, Database } from '../shared/schema.js'
import type { MaintenanceWatch } from '../shared/maintenance.js'
import type { Switches } from '../shared/switches.js'
import { accountRoutes } from './accounts.js'
import { actionRoutes } from './actions.js'
import { hashPassword, hashSessionToken, newSessionToken, verifyPassword, verifyTotp } from './auth.js'
import { mayUse, rolesOfRoute } from './roles.js'
import { clubRoutes } from './clubs.js'
import { lessonRoutes } from './lessons.js'
import { maintenanceRoutes } from './maintenance.js'
import { noticeRoutes } from './notices.js'
import { broadcastRoutes } from './broadcasts.js'
import { statsRoutes } from './stats.js'
import { studentRoutes } from './students.js'
import { conversationRoutes } from './conversations.js'
import { switchRoutes } from './switches.js'
import { type AdminPoetry, poetryPlanRoutes } from './poetry.js'
import { wallRoutes } from './walls.js'
import { artRoutes } from './art.js'
import { questionnaireRoutes } from './questionnaire.js'
import { portraitRoutes } from './portraits.js'
import { weeklyRoutes } from './weekly.js'

export interface AdminDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** `env.admin` must be set: the admin routes are only built when it is. */
  env: Env
  /** Null when the model is not set up for this run. */
  llm: Llm | null
  prompts: Record<PromptName, PromptTemplate>
  moderator: Moderator
  switches: Switches
  maintenance: MaintenanceWatch
  mailer: Mailer
  /** The poetry club's bank and tunes, for the days set ahead; null when they could not be read at the start. */
  poetry: AdminPoetry
  /** Where the built front end is; defaults to `admin/dist` in the repository. */
  distDir?: string
}

/**
 * A group of routes under `{ADMIN_PATH}/api/`, behind the session check and the request-header rule. To add admin
 * routes, write one of these and append it to `API_ROUTES`; paths inside are relative to `api/`.
 */
export type AdminApiRoutes = (deps: AdminDeps) => FastifyPluginAsync

const API_ROUTES: AdminApiRoutes[] = [switchRoutes, maintenanceRoutes, statsRoutes, lessonRoutes, weeklyRoutes, studentRoutes, conversationRoutes, noticeRoutes, broadcastRoutes, clubRoutes, wallRoutes, artRoutes, questionnaireRoutes, portraitRoutes, poetryPlanRoutes, accountRoutes, actionRoutes]

export const SESSION_COOKIE = 'sfb_admin'
const SESSION_HOURS = 12
const LOGIN_PER_IP_PER_MINUTE = 5
/** Requests from one address to the API behind the login: one review session makes many. */
const API_PER_IP_PER_MINUTE = 600
const LOCK_AFTER_FAILURES = 10
const LOCK_MINUTES = 15
/** How many pairs of a name tried and an address the login keeps a count for, and how many names a code's step for. */
const MAX_NAMES_COUNTED = 10_000

/** Sets `key` as the newest in `map`, forgetting the oldest key past `MAX_NAMES_COUNTED`. */
function setLastTouched<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_NAMES_COUNTED) map.delete(map.keys().next().value!)
}

/** Whose a session is: `admin` (no account row; may do everything) or an account with its roles. */
export interface AdminAccount {
  id: number | null
  name: string
  roles: ('admin' | AdminRole)[]
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set on the routes behind the session check. */
    adminSession: ({ tokenHash: string; expiresAt: Date } & AdminAccount) | null
  }
  interface FastifyContextConfig {
    /** Set on the routes behind the session check: they count against the admin API's own rate limit. */
    adminApi?: boolean
    /** The roles besides `admin` that may use the route (`roles.ts`). */
    adminRoles?: readonly AdminRole[] | 'any'
  }
}

/** Whether a request is to the API behind the admin login, which has a rate limit of its own, not the public one. */
export function isAdminApiRequest(request: FastifyRequest): boolean {
  return request.routeOptions.config.adminApi === true
}

const NOT_BUILT_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>后台</title></head>
<body><p>后台页面还没打包，先运行 npm run admin:build</p></body></html>
`

const defaultDistDir = fileURLToPath(new URL('../../admin/dist', import.meta.url))

/** The admin pages and their API, to be registered with `prefix` set to the admin path. */
export function adminRoutes(deps: AdminDeps): FastifyPluginAsync {
  const admin = deps.env.admin
  if (admin === null) throw new Error('adminRoutes needs ADMIN_PATH, ADMIN_PASSWORD_HASH and ADMIN_TOTP_SECRET')
  const adminPath = admin.path
  const dist = deps.distDir ?? defaultDistDir

  return async (app) => {
    await app.register(cookie)
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff')
      reply.header('x-frame-options', 'DENY')
      reply.header('referrer-policy', 'no-referrer')
    })

    async function sendIndex(reply: FastifyReply) {
      reply.header('cache-control', 'no-store')
      try {
        return reply.type('text/html; charset=utf-8').send(await readFile(join(dist, 'index.html')))
      } catch {
        return reply.type('text/html; charset=utf-8').send(NOT_BUILT_PAGE)
      }
    }

    // `/x` and `/x/` are different routes here: the first sends the browser to the second, so the page's relative
    // links (assets/..., api/...) resolve under the admin path.
    app.get('', { prefixTrailingSlash: 'no-slash' }, async (_request, reply) => reply.redirect(`${adminPath}/`))
    app.get('/', { prefixTrailingSlash: 'slash' }, async (_request, reply) => sendIndex(reply))
    if (existsSync(join(dist, 'assets'))) {
      await app.register(fastifyStatic, { root: join(dist, 'assets'), prefix: '/assets/', decorateReply: false })
    }
    // Any other page is the front end's own (client-side navigation); `api/` is never one of them.
    app.get('/*', async (_request, reply) => sendIndex(reply))

    await app.register(apiRoutes(deps, adminPath), { prefix: '/api' })
  }
}

function apiRoutes(deps: AdminDeps, adminPath: string): FastifyPluginAsync {
  const { db, clock } = deps
  const credentials = deps.env.admin
  if (credentials === null) throw new Error('unreachable')

  // Per account name and address: consecutive wrong logins, and the lock they lead to (kept in memory: a restart clears
  // them, and a right login from that address clears its count). Locked out, one address does not lock out the same
  // name from another, nor one account the others: wrong logins from elsewhere cannot keep an account out.
  // Every name tried is counted, an account or not, so a name that is no account is locked out as one is: the answers
  // do not tell which names exist.
  const attempts = new Map<string, { failures: number; lockedUntil: number }>()
  // Per account name, whatever the address: the newest time step of a code that logged in. A code is good once: this and
  // any older step are refused, so a login body that leaks cannot be sent again, from this address or any other. Only a
  // name that has logged in is kept here.
  const acceptedSteps = new Map<string, number>()
  // Both are bounded; past the bound the key used longest ago is forgotten (a Map keeps the order keys were last set
  // in). An address has no space in it, so the key of a name and an address is never another pair's.
  const attemptsOf = (name: string, ip: string) => {
    const key = `${ip} ${name}`
    const entry = attempts.get(key) ?? { failures: 0, lockedUntil: 0 }
    setLastTouched(attempts, key, entry)
    return entry
  }

  const cookieOptions = { path: adminPath, httpOnly: true, secure: true, sameSite: 'strict' as const }

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)
    app.decorateRequest('adminSession', null)

    app.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'no-store')
      // A cross-site form or fetch cannot set this header without a CORS preflight, which this service never answers.
      if (request.method !== 'GET' && request.headers['x-requested-with'] !== 'admin') {
        throw new ApiError(403, 'admin_csrf')
      }
    })

    app.register(async (scope) => {
      scope.withTypeProvider<TypeBoxTypeProvider>().post(
        '/login',
        {
          config: { rateLimit: { max: LOGIN_PER_IP_PER_MINUTE, timeWindow: '1 minute' } },
          schema: {
            body: Type.Object(
              {
                // Left out by a page from before the accounts: `admin`.
                account: Type.Optional(Type.String({ maxLength: 64 })),
                password: Type.String({ maxLength: 500 }),
                code: Type.String({ maxLength: 32 }),
              },
              { additionalProperties: false },
            ),
          },
        },
        async (request, reply) => {
          const now = clock.now()
          const name = (request.body.account ?? ADMIN_NAME).trim().toLowerCase()
          // `admin`'s credentials are in the environment; the other accounts' in the table. A name that is no account
          // (or a disabled one) is checked against a stand-in, so the time taken does not say which names exist.
          const row =
            name === ADMIN_NAME
              ? undefined
              : await db.selectFrom('adminAccounts').selectAll().where('name', '=', name).where('disabledAt', 'is', null).executeTakeFirst()
          const known = name === ADMIN_NAME || row !== undefined
          const secrets =
            name === ADMIN_NAME
              ? { passwordHash: credentials.passwordHash, totpSecret: credentials.totpSecret }
              : (row ?? { passwordHash: STAND_IN_HASH, totpSecret: STAND_IN_SECRET })
          // `request.ip` is the address the per-address rate limit counts too: behind the proxy (TRUST_PROXY=1), the
          // client's it names in X-Forwarded-For; otherwise the peer's.
          const tries = attemptsOf(name, request.ip)
          if (tries.lockedUntil > now.getTime()) throw new ApiError(429, 'admin_locked')
          const lastAcceptedStep = acceptedSteps.get(name) ?? -1

          // Both are always checked, so the time taken does not say which one was wrong. Everything from reading the
          // count to raising it is synchronous, so parallel requests cannot all slip in before it rises.
          const passwordOk = verifyPassword(request.body.password, secrets.passwordHash)
          const step = verifyTotp(secrets.totpSecret, request.body.code, now)
          const codeOk = step !== null && step > lastAcceptedStep
          if (!known || !passwordOk || !codeOk) {
            tries.failures += 1
            if (tries.failures >= LOCK_AFTER_FAILURES) {
              tries.failures = 0
              tries.lockedUntil = now.getTime() + LOCK_MINUTES * 60_000
            }
            request.log.info({ account: known ? name : null, action: 'login_failed' }, 'admin login')
            throw new ApiError(401, 'admin_login_failed')
          }
          tries.failures = 0
          setLastTouched(acceptedSteps, name, step)

          const { token, hash } = newSessionToken()
          const expiresAt = new Date(now.getTime() + SESSION_HOURS * 3_600_000)
          await db.deleteFrom('adminSessions').where('expiresAt', '<=', now).execute()
          await db
            .insertInto('adminSessions')
            .values({ tokenHash: hash, expiresAt, createdAt: now, accountId: row?.id ?? null })
            .execute()
          if (row !== undefined) await db.updateTable('adminAccounts').set({ lastLoginAt: now }).where('id', '=', row.id).execute()
          request.log.info({ account: name, action: 'login' }, 'admin login')
          reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_HOURS * 3600 })
          const account = row === undefined ? ADMIN_ACCOUNT : { id: row.id, name: row.name, roles: row.roles }
          return { expiresAt: expiresAt.toISOString(), timeZone: deps.config.timezone, account: accountView(account) }
        },
      )
    })

    app.register(async (authed) => {
      // Every route here counts against one limit of its own, per address, shared by the routes; the public limit
      // leaves them to it (see `isAdminApiRequest`). It comes before the session check, so it counts the refused too.
      // Each route also takes the roles that may use it, from the one table of them (a route not in it stops the start).
      authed.addHook('onRoute', (route) => {
        const method = Array.isArray(route.method) ? (route.method[0] ?? 'GET') : route.method
        const path = route.url.slice(route.prefix.length) || '/'
        route.config = { ...route.config, adminApi: true, adminRoles: rolesOfRoute(method, path) }
      })
      // The public limit's allow list would let these through: this one has none.
      const limit = authed.rateLimit({ max: API_PER_IP_PER_MINUTE, timeWindow: '1 minute', allowList: [] })
      authed.addHook('onRequest', limit)
      authed.addHook('onRequest', async (request) => {
        const token = request.cookies[SESSION_COOKIE]
        if (typeof token !== 'string' || token === '') throw new ApiError(401, 'admin_login_required')
        const tokenHash = hashSessionToken(token)
        // The account is read with the session every time: a role taken away, or an account disabled, holds at once.
        const row = await db
          .selectFrom('adminSessions as s')
          .leftJoin('adminAccounts as a', 'a.id', 's.accountId')
          .select(['s.expiresAt', 's.accountId', 'a.name', 'a.roles', 'a.disabledAt'])
          .where('s.tokenHash', '=', tokenHash)
          .where('s.expiresAt', '>', clock.now())
          .executeTakeFirst()
        if (row === undefined) throw new ApiError(401, 'admin_login_required')
        let account: AdminAccount
        if (row.accountId === null) account = ADMIN_ACCOUNT
        else if (row.name === null || row.roles === null || row.disabledAt !== null) throw new ApiError(401, 'admin_login_required')
        else account = { id: row.accountId, name: row.name, roles: row.roles }
        request.adminSession = { tokenHash, expiresAt: row.expiresAt, ...account }
        const allowed = request.routeOptions.config.adminRoles
        if (allowed === undefined || !mayUse(account.roles, allowed)) throw new ApiError(403, 'admin_forbidden')
      })

      // The school's time zone comes with the session: the pages show every time, and pick every day, on its clock.
      authed.get('/session', async (request) => ({
        expiresAt: request.adminSession?.expiresAt.toISOString(),
        timeZone: deps.config.timezone,
        account: request.adminSession === null ? undefined : accountView(request.adminSession),
      }))
      authed.post('/logout', async (request, reply) => {
        if (request.adminSession !== null) {
          await db.deleteFrom('adminSessions').where('tokenHash', '=', request.adminSession.tokenHash).execute()
        }
        reply.clearCookie(SESSION_COOKIE, cookieOptions)
        return { ok: true }
      })
      for (const routes of API_ROUTES) authed.register(routes(deps))

      // An unknown address under api/ is a 404 only after the session check.
      authed.all('/*', async () => {
        throw new ApiError(404, 'not_found')
      })
    })
  }
}

/** `admin`'s name: its password and code are in the environment, not in the accounts table. */
export const ADMIN_NAME = 'admin'
const ADMIN_ACCOUNT: AdminAccount = { id: null, name: ADMIN_NAME, roles: ['admin'] }
// What a name that is no account is checked against: the same work as a real check, never a match.
const STAND_IN_HASH = hashPassword(randomBytes(24).toString('base64'))
const STAND_IN_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

/** An account as the pages see it. */
const accountView = (account: AdminAccount) => ({ name: account.name, roles: account.roles })

/** Whether a request URL is under the admin path (also with the path percent-encoded or in another case). */
export function isAdminUrl(url: string, adminPath: string): boolean {
  const lower = adminPath.toLowerCase()
  const candidates = [url]
  try {
    candidates.push(decodeURIComponent(url))
  } catch {
    // an invalid escape is matched as it is written
  }
  return candidates.some((candidate) => {
    const u = candidate.toLowerCase()
    return u === lower || u.startsWith(`${lower}/`) || u.startsWith(`${lower}?`)
  })
}
