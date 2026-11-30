import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { FastifyBaseLogger } from 'fastify'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import { ParentLoginCodeRequest, ParentLoginCodeSent, ParentLoginRequest, ParentMe } from '../protocol/http.js'
import { lock, type Database } from '../shared/db.js'
import {
  endParentSession,
  registerSiteCors,
  requireParent,
  requireSiteOrigin,
  siteOriginsOf,
  startParentSession,
  type Parent,
} from '../shared/parent-site.js'
import { generateCode, hashSecret } from '../shared/secrets.js'
import type { RegistrationDeps } from './app.js'
import { ApiError, DAILY_MAIL_CAP_MESSAGE } from './errors.js'
import { isMailServiceFault, mailErrorKind } from './mail-errors.js'
import { codeMatches, fail, normalizeEmail, type Outcome } from './verification.js'

// Parents signing in to the school's website with their registration email: a six-digit code is mailed, and entering
// it starts a 30-day session in a cookie (src/shared/parent-site.ts). A parent is one email, however many AIs it has;
// any email that has registered an AI, whatever has become of the AI since, may sign in.
//
// Anyone can ask, so nothing in the answers may tell whether an email registered: an unknown one gets a decoy row
// (the hash of a random string, which no code matches) with the same resend window, daily cap and attempt limits, and
// no mail. Only the website's pages may call these (`requireSiteOrigin`), so another site cannot sign a visitor in or out.

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const PATHS = ['/v1/parent/login/code', '/v1/parent/login', '/v1/parent/me', '/v1/parent/logout'] as const

const emailLock = (email: string) => `parent-login:${email}`

export function parentLoginRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const origins = siteOriginsOf(deps.config)
    registerSiteCors(app, origins, PATHS, { anySite: false })
    const fromSite = { preHandler: requireSiteOrigin(origins) }
    // Stricter than registering: half the per-address limit of the other code routes.
    const codeLimit = { rateLimit: { max: Math.max(1, Math.floor(deps.config.codeRouteRateLimitPerMinute / 2)), timeWindow: '1 minute' } }

    const pendingMails = new Set<Promise<void>>()
    app.addHook('onClose', async () => {
      await Promise.all(pendingMails)
    })

    app.post(
      '/v1/parent/login/code',
      { ...fromSite, config: codeLimit, schema: { body: ParentLoginCodeRequest, response: { 200: ParentLoginCodeSent } } },
      async (request, reply) => {
        const mail = await requestCode(deps, normalizeEmail(request.body.email))
        reply.send({ sent: true })
        // Not awaited: a real request must not take longer than a decoy, nor show a mail failure.
        if (mail !== null) {
          const sending = sendCode(deps, mail, request.log)
          pendingMails.add(sending)
          void sending.finally(() => pendingMails.delete(sending))
        }
        return reply
      },
    )

    app.post(
      '/v1/parent/login',
      { ...fromSite, config: codeLimit, schema: { body: ParentLoginRequest, response: { 200: ParentMe } } },
      async (request, reply) => {
        const email = normalizeEmail(request.body.email)
        const now = deps.clock.now()
        const outcome = await deps.db.transaction().execute((trx) => verify(trx, deps, email, request.body.code, now))
        // Thrown only after the commit: a wrong code keeps its attempt + 1.
        if (!outcome.ok) throw outcome.error
        return meOf(await startParentSession(deps.db, reply, email, now))
      },
    )

    app.get('/v1/parent/me', { schema: { response: { 200: ParentMe } } }, async (request) =>
      meOf(await requireParent(deps.db, request, deps.clock.now())),
    )

    app.post('/v1/parent/logout', fromSite, async (request, reply) => {
      await endParentSession(deps.db, request, reply)
      return reply.status(204).send()
    })
  }
}

function meOf(parent: Parent): Static<typeof ParentMe> {
  return { email: parent.email, expiresAt: parent.expiresAt.toISOString() }
}

async function requestCode(deps: RegistrationDeps, email: string): Promise<{ email: string; code: string } | null> {
  const { config, clock } = deps
  const now = clock.now()
  const code = generateCode()
  return deps.db.transaction().execute(async (trx) => {
    // One email at a time, so a burst cannot all get past the window and the cap below.
    await lock(trx, emailLock(email))

    const recent = await trx
      .selectFrom('parentLoginCodes')
      .select('id')
      .where('email', '=', email)
      .where('createdAt', '>', new Date(now.getTime() - config.verificationCode.resendSeconds * 1000))
      .limit(1)
      .executeTakeFirst()
    if (recent !== undefined) throw new ApiError(429, 'resend_too_soon')

    const today = await trx
      .selectFrom('parentLoginCodes')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('email', '=', email)
      .where('createdAt', '>', new Date(now.getTime() - DAY_MS))
      .executeTakeFirstOrThrow()
    if (Number(today.count) >= config.verificationCode.dailyMailCapPerAddress) {
      throw new ApiError(429, 'resend_too_soon', {}, DAILY_MAIL_CAP_MESSAGE)
    }

    const registered = await trx.selectFrom('students').select('id').where('email', '=', email).limit(1).executeTakeFirst()
    await trx
      .insertInto('parentLoginCodes')
      .values({
        email,
        codeHash: hashSecret(registered === undefined ? randomUUID() : code),
        expiresAt: new Date(now.getTime() + config.verificationCode.ttlMinutes * MINUTE_MS),
        createdAt: now,
        usedAt: null,
      })
      .execute()
    // Codes long past are of no more use; their rows go here rather than in a job of their own.
    await trx.deleteFrom('parentLoginCodes').where('createdAt', '<', new Date(now.getTime() - 2 * DAY_MS)).execute()
    return registered === undefined ? null : { email, code }
  })
}

async function sendCode(deps: RegistrationDeps, mail: { email: string; code: string }, log: FastifyBaseLogger): Promise<void> {
  try {
    await deps.mailer.sendCode(mail.email, 'parent_login', mail.code)
  } catch (err) {
    // The error can carry the address, so only its kind is logged.
    if (isMailServiceFault(err)) log.error({ code: mailErrorKind(err) }, 'could not send the parent login code')
  }
}

/** Checks `code` against the email's latest code; decoys and real codes take every branch alike. */
async function verify(
  trx: Kysely<Database>,
  deps: RegistrationDeps,
  email: string,
  code: string,
  now: Date,
): Promise<Outcome<true>> {
  const { verificationCode } = deps.config
  await lock(trx, emailLock(email))

  const row = await trx
    .selectFrom('parentLoginCodes')
    .selectAll()
    .where('email', '=', email)
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (row === undefined || row.usedAt !== null) return fail(400, 'code_invalid')

  const failures = await trx
    .selectFrom('parentLoginCodes')
    .select((eb) => eb.fn.sum<string | null>('attempts').as('n'))
    .where('email', '=', email)
    .where('createdAt', '>', new Date(now.getTime() - DAY_MS))
    .executeTakeFirstOrThrow()
  if (row.attempts >= verificationCode.maxAttempts || Number(failures.n ?? 0) >= verificationCode.keyResetDailyFailureCap) {
    return fail(429, 'code_attempts_exceeded')
  }
  if (now.getTime() >= row.expiresAt.getTime()) return fail(410, 'code_expired')

  if (!codeMatches(row.codeHash, code)) {
    await trx
      .updateTable('parentLoginCodes')
      .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
      .where('id', '=', row.id)
      .execute()
    return fail(400, 'code_invalid')
  }
  await trx.updateTable('parentLoginCodes').set({ usedAt: now }).where('id', '=', row.id).execute()
  return { ok: true, result: true }
}
