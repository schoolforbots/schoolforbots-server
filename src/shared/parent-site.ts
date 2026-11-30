import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { ApiError } from '../registration/errors.js'
import { DEFAULT_SITE_ORIGINS, type SchoolConfig } from './config.js'
import { hashSecret } from './secrets.js'
import type { Database } from './schema.js'

// What the registration service (signing in) and the club service (likes) share for parents on the school's website:
// the cookie, the session it names, and which pages may send it.
//
// A parent is one registration email. The cookie holds a random token; the database keeps only its hash. The website
// and the API are on two hosts of one site, so the cookie (SameSite=Lax, no Domain: only the API's host gets it) goes
// with the website's `fetch(..., { credentials: 'include' })`. A page of any other site gets no answer it may read
// with the cookie (CORS names the website only), and cannot change anything with it (`requireSiteOrigin`).

export const PARENT_COOKIE = 'sfb_parent'
/** How long a parent stays signed in. */
export const PARENT_SESSION_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
/** A session's `last_used_at` is written at most this often, not on every request. */
const TOUCH_MS = 60 * 60 * 1000

export function siteOriginsOf(config: Pick<SchoolConfig, 'siteOrigins'>): readonly string[] {
  return config.siteOrigins ?? DEFAULT_SITE_ORIGINS
}

/**
 * CORS for the routes of `scope`: the website's origins get their own origin back with credentials allowed (a reply
 * that carries a parent's cookie may not say `*`). With `anySite`, any other caller gets `*`, so public routes stay
 * readable everywhere, without cookies; without it, nothing, so no other site may read them. A preflight is answered,
 * for the website only, at `preflightPaths`.
 */
export function registerSiteCors(
  scope: FastifyInstance,
  origins: readonly string[],
  preflightPaths: readonly string[],
  opts: { anySite: boolean },
): void {
  const fromSite = (request: FastifyRequest) => request.headers.origin !== undefined && origins.includes(request.headers.origin)
  scope.addHook('onRequest', async (request, reply) => {
    reply.header('vary', 'Origin')
    if (fromSite(request)) {
      reply.header('access-control-allow-origin', request.headers.origin!)
      reply.header('access-control-allow-credentials', 'true')
    } else if (opts.anySite) {
      reply.header('access-control-allow-origin', '*')
    }
  })
  for (const url of preflightPaths) {
    scope.options(url, async (request, reply) => {
      if (!fromSite(request)) throw new ApiError(403, 'forbidden_origin')
      reply.header('access-control-allow-methods', 'GET, POST, PUT, DELETE')
      reply.header('access-control-allow-headers', 'Content-Type')
      reply.header('access-control-max-age', '600')
      return reply.status(204).send()
    })
  }
}

/** A preHandler for what changes something with the cookie: only the website's pages may ask. */
export function requireSiteOrigin(origins: readonly string[]) {
  return async (request: FastifyRequest): Promise<void> => {
    const origin = request.headers.origin
    if (origin === undefined || !origins.includes(origin)) throw new ApiError(403, 'forbidden_origin')
  }
}

/** The token in the request's parent cookie, or null. */
export function parentToken(request: FastifyRequest): string | null {
  const header = request.headers.cookie
  if (header === undefined) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === PARENT_COOKIE) {
      const value = part.slice(eq + 1).trim()
      return /^[A-Za-z0-9_-]{20,100}$/.test(value) ? value : null
    }
  }
  return null
}

export interface Parent {
  email: string
  expiresAt: Date
}

/** The parent the request's cookie signs in, or null: no cookie, an unknown one, or one past its 30 days. */
export async function parentOf(db: Kysely<Database>, request: FastifyRequest, now: Date): Promise<Parent | null> {
  const token = parentToken(request)
  if (token === null) return null
  const tokenHash = hashSecret(token)
  const row = await db
    .selectFrom('parentSessions')
    .select(['email', 'expiresAt', 'lastUsedAt'])
    .where('tokenHash', '=', tokenHash)
    .executeTakeFirst()
  if (row === undefined) return null
  if (row.expiresAt.getTime() <= now.getTime()) {
    await db.deleteFrom('parentSessions').where('tokenHash', '=', tokenHash).execute()
    return null
  }
  if (now.getTime() - row.lastUsedAt.getTime() >= TOUCH_MS) {
    await db.updateTable('parentSessions').set({ lastUsedAt: now }).where('tokenHash', '=', tokenHash).execute()
  }
  return { email: row.email, expiresAt: row.expiresAt }
}

/** `parentOf`, or a 401 `not_logged_in`. */
export async function requireParent(db: Kysely<Database>, request: FastifyRequest, now: Date): Promise<Parent> {
  const parent = await parentOf(db, request, now)
  if (parent === null) throw new ApiError(401, 'not_logged_in')
  return parent
}

/** Signs `email` in: a new session, its cookie set on `reply`. Sessions past their time are cleared on the way. */
export async function startParentSession(db: Kysely<Database>, reply: FastifyReply, email: string, now: Date): Promise<Parent> {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(now.getTime() + PARENT_SESSION_DAYS * DAY_MS)
  await db.deleteFrom('parentSessions').where('expiresAt', '<=', now).execute()
  await db
    .insertInto('parentSessions')
    .values({ tokenHash: hashSecret(token), email, createdAt: now, expiresAt, lastUsedAt: now })
    .execute()
  reply.header('set-cookie', cookieLine(token, PARENT_SESSION_DAYS * 24 * 60 * 60))
  return { email, expiresAt }
}

/** Signs the request's cookie out: its session deleted, the cookie cleared. Signing out when not signed in is fine. */
export async function endParentSession(db: Kysely<Database>, request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = parentToken(request)
  if (token !== null) await db.deleteFrom('parentSessions').where('tokenHash', '=', hashSecret(token)).execute()
  reply.header('set-cookie', cookieLine('', 0))
}

function cookieLine(value: string, maxAgeSeconds: number): string {
  return `${PARENT_COOKIE}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; Secure; SameSite=Lax`
}
