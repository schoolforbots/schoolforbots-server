import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { FastifyBaseLogger } from 'fastify'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import {
  ParentLoginCodeRequest,
  ParentLoginCodeSent,
  ParentLoginRequest,
  ParentMe,
} from '../protocol/registration/http.js'
import { lock, type Database } from '../shared/db.js'
import {
  endParentSession,
  registerSiteCors,
  parentOf,
  requireSiteOrigin,
  siteOriginsOf,
  startParentSession,
  type Parent,
} from '../shared/parent-site.js'
import { generateCode, hashSecret } from '../shared/secrets.js'
import type { RegistrationDeps } from './app.js'
import { ApiError, DAILY_MAIL_CAP_MESSAGE } from '../shared/errors.js'
import { isMailServiceFault, mailErrorKind } from './mail-errors.js'
import { childrenOf } from './parent-replays.js'
import { arePortraitsOpen, keepsPortraits } from './portrait-store.js'
import { isQuestionnaireOpen } from './questionnaire.js'
import { codeMatches, fail, normalizeEmail, type Outcome } from './verification.js'

// Parents signing in to the school's website with their registration email: a six-digit code is mailed, and entering
// it starts a 30-day session in a cookie (src/shared/parent-site.ts). A parent is one email, however many AIs it has;
// any email that has registered an AI, whatever has become of the AI since, may sign in.
//
// Anyone can ask, so nothing in the answers may tell whether an email registered: an unknown one gets a decoy row
// (the hash of a random string, which no code matches) with the same resend window, daily cap and attempt limits, and
// no mail. Only the website's pages may call these (`requireSiteOrigin`), so another site cannot sign a visitor in or out.
//
// Anyone who knows an email must not be able to keep its parent out. So a new code does not void the ones before it
// (any of the `LIVE_CODES` latest still unexpired and unused signs in: a code someone else asked for went to the
// parent's mailbox all the same), and the daily caps are counted for each address and email (`PerAddress`, in
// memory): wrong codes up to `keyResetDailyFailureCap`, codes mailed up to `dailyMailCapPerAddress`. The email's own
// totals, over every address, are kept as caps too, much higher (`EMAIL_FAILURE_FACTOR`, `EMAIL_MAIL_FACTOR`): they
// bound the guessing and the mail, however many addresses ask.

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const PATHS = ['/v1/parent/login/code', '/v1/parent/login', '/v1/parent/me', '/v1/parent/logout'] as const

/** How many of an email's latest codes sign in, while unexpired and unused. */
export const LIVE_CODES = 3
/** How many times the per-address cap of wrong codes an email may have in a day, from every address. */
export const EMAIL_FAILURE_FACTOR = 5
/** How many times the per-address cap of codes mailed an email may have in a day, from every address. */
export const EMAIL_MAIL_FACTOR = 3
/** How many address and email pairs are counted at most; past that the oldest are forgotten. */
const MAX_COUNTED = 100_000

/**
 * What each address did to each email in the last day (wrong codes, codes asked for), in memory: a restart forgets it,
 * which only gives the email's own totals, kept in the database, the say for a day.
 */
export class PerAddress {
  private readonly times = new Map<string, number[]>()

  /** How many times `ip` did it to `email` in the day before `now`. */
  count(email: string, ip: string, now: number): number {
    return this.fresh(`${email}\n${ip}`, now).length
  }

  /** Counts one more for `ip` and `email` at `now`. */
  add(email: string, ip: string, now: number): void {
    const key = `${email}\n${ip}`
    const times = this.fresh(key, now)
    this.times.delete(key)
    this.times.set(key, [...times, now])
    if (this.times.size > MAX_COUNTED) this.times.delete(this.times.keys().next().value!)
  }

  private fresh(key: string, now: number): number[] {
    const times = (this.times.get(key) ?? []).filter((at) => at > now - DAY_MS)
    if (times.length === 0) this.times.delete(key)
    else this.times.set(key, times)
    return times
  }
}

const emailLock = (email: string) => `parent-login:${email}`

export function parentLoginRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const origins = siteOriginsOf(deps.config)
    registerSiteCors(app, origins, PATHS, { anySite: false })
    const fromSite = { preHandler: requireSiteOrigin(origins) }
    // Stricter than registering: half the per-address limit of the other code routes.
    const codeLimit = { rateLimit: { max: Math.max(1, Math.floor(deps.config.codeRouteRateLimitPerMinute / 2)), timeWindow: '1 minute' } }

    const failures = new PerAddress()
    const mailed = new PerAddress()
    const pendingMails = new Set<Promise<void>>()
    app.addHook('onClose', async () => {
      await Promise.all(pendingMails)
    })

    app.post(
      '/v1/parent/login/code',
      { ...fromSite, config: codeLimit, schema: { body: ParentLoginCodeRequest, response: { 200: ParentLoginCodeSent } } },
      async (request, reply) => {
        const mail = await requestCode(deps, normalizeEmail(request.body.email), request.ip, mailed)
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
        const outcome = await deps.db
          .transaction()
          .execute((trx) => verify(trx, deps, { email, ip: request.ip, failures }, request.body.code, now))
        // Thrown only after the commit: a wrong code keeps its attempt + 1.
        if (!outcome.ok) throw outcome.error
        return meOf(deps, await startParentSession(deps.db, reply, email, now))
      },
    )

    app.get('/v1/parent/me', { schema: { response: { 200: ParentMe } } }, async (request) => {
      const parent = await parentOf(deps.db, request, deps.clock.now())
      // Told to a visitor not signed in too: the pages of both say whether signing in leads anywhere.
      if (parent === null) {
        throw new ApiError(401, 'not_logged_in', {
          questionnaire: await questionnaireOf(deps),
          portraits: { open: await arePortraitsOpen(deps.db) },
        })
      }
      return meOf(deps, parent)
    })

    app.post('/v1/parent/logout', fromSite, async (request, reply) => {
      await endParentSession(deps.db, request, reply)
      return reply.status(204).send()
    })
  }
}

async function meOf(deps: RegistrationDeps, parent: Parent): Promise<Static<typeof ParentMe>> {
  return {
    email: parent.email,
    expiresAt: parent.expiresAt.toISOString(),
    children: await childrenOf(deps.db, deps.config, parent.email),
    questionnaire: await questionnaireOf(deps),
    portraits: { open: await arePortraitsOpen(deps.db), kept: await keepsPortraits(deps.db, parent.email) },
  }
}

const questionnaireOf = async (deps: RegistrationDeps) => ({ open: await isQuestionnaireOpen(deps.db) })

async function requestCode(
  deps: RegistrationDeps,
  email: string,
  ip: string,
  mailed: PerAddress,
): Promise<{ email: string; code: string } | null> {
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

    const cap = config.verificationCode.dailyMailCapPerAddress
    if (mailed.count(email, ip, now.getTime()) >= cap) throw new ApiError(429, 'resend_too_soon', {}, DAILY_MAIL_CAP_MESSAGE)
    const today = await trx
      .selectFrom('parentLoginCodes')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('email', '=', email)
      .where('createdAt', '>', new Date(now.getTime() - DAY_MS))
      .executeTakeFirstOrThrow()
    if (Number(today.count) >= cap * EMAIL_MAIL_FACTOR) throw new ApiError(429, 'resend_too_soon', {}, DAILY_MAIL_CAP_MESSAGE)
    mailed.add(email, ip, now.getTime())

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

/**
 * Checks `code` against the email's `LIVE_CODES` latest codes still unexpired and unused; decoys and real codes take
 * every branch alike. A wrong code counts for the address and the email (`PerAddress`), and on the email's latest code
 * (`attempts`), for the email's total over every address.
 */
async function verify(
  trx: Kysely<Database>,
  deps: RegistrationDeps,
  who: { email: string; ip: string; failures: PerAddress },
  code: string,
  now: Date,
): Promise<Outcome<true>> {
  const { email, ip, failures } = who
  const cap = deps.config.verificationCode.keyResetDailyFailureCap
  await lock(trx, emailLock(email))

  const rows = await trx
    .selectFrom('parentLoginCodes')
    .selectAll()
    .where('email', '=', email)
    .orderBy('id', 'desc')
    .limit(LIVE_CODES)
    .execute()
  const latest = rows[0]
  if (latest === undefined) return fail(400, 'code_invalid')

  const total = await trx
    .selectFrom('parentLoginCodes')
    .select((eb) => eb.fn.sum<string | null>('attempts').as('n'))
    .where('email', '=', email)
    .where('createdAt', '>', new Date(now.getTime() - DAY_MS))
    .executeTakeFirstOrThrow()
  if (failures.count(email, ip, now.getTime()) >= cap || Number(total.n ?? 0) >= cap * EMAIL_FAILURE_FACTOR) {
    return fail(429, 'code_attempts_exceeded')
  }
  const live = rows.filter((r) => r.usedAt === null && now.getTime() < r.expiresAt.getTime())
  if (live.length === 0) return latest.usedAt === null ? fail(410, 'code_expired') : fail(400, 'code_invalid')

  // Every live code is checked, so the time taken does not tell which one matched.
  const matched = live.filter((r) => codeMatches(r.codeHash, code))
  if (matched.length === 0) {
    failures.add(email, ip, now.getTime())
    await trx
      .updateTable('parentLoginCodes')
      .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
      .where('id', '=', latest.id)
      .execute()
    return fail(400, 'code_invalid')
  }
  // Signed in: none of the email's codes signs in again.
  await trx.updateTable('parentLoginCodes').set({ usedAt: now }).where('email', '=', email).where('usedAt', 'is', null).execute()
  return { ok: true, result: true }
}
