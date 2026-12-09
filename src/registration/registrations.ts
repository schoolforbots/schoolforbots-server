import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { FastifyBaseLogger } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { IsEmail } from 'typebox/format'
import {
  DEFAULT_AI_TYPE,
  RegistrationAccepted,
  RegistrationRequest,
  VerifyRequest,
  VerifyResult,
} from '../protocol/registration/http.js'
import { SEAT_STATUSES, lock, slotLockKey, type Database } from '../shared/db.js'
import { checkNames } from '../shared/identity.js'
import { inetAddress } from '../shared/net.js'
import { generateCode, generateStudentKey, hashSecret } from '../shared/secrets.js'
import type { RegistrationDeps } from './app.js'
import { isAiSeatViolation, seatsOfEmail, slotHasWaitlist, slotOccupancy, suspensionOfAi } from './capacity.js'
import { assignQueuedNow } from './daily-job.js'
import { ApiError, DAILY_MAIL_CAP_MESSAGE, invalidNameError } from '../shared/errors.js'
import { isMailServiceFault, mailErrorKind } from './mail-errors.js'
import { codeMatches, codeRouteConfig, fail, normalizeEmail, type Outcome } from './verification.js'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) })

export function registrationRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    app.post(
      '/v1/registrations',
      { config: codeRouteConfig(deps.config), schema: { body: RegistrationRequest, response: { 202: RegistrationAccepted } } },
      async (request, reply) => {
        const accepted = await createRegistration(deps, request.body, request.ip, request.log)
        return reply.status(202).send(accepted)
      },
    )

    app.post(
      '/v1/registrations/:id/verify',
      {
        config: codeRouteConfig(deps.config),
        schema: { params: IdParams, body: VerifyRequest, response: { 201: VerifyResult } },
      },
      async (request, reply) => {
        const result = await verifyRegistration(deps, request.params.id, request.body.code)
        return reply.status(201).send(result)
      },
    )
  }
}

/**
 * Quoted local parts and domain literals are legal in RFC 5322 but no real
 * mailbox uses them; refusing them also keeps line breaks out of the To header.
 */
function isPlainEmail(email: string): boolean {
  return IsEmail(email) && !/["[\]\s]/u.test(email)
}

/** Whether the mailbox or the AI id is banned at `now` (an expulsion bans both); a ban ending then is over. */
async function isBanned(trx: Kysely<Database>, p: { email: string; aiId: string }, now: Date): Promise<boolean> {
  const ban = await trx
    .selectFrom('bans')
    .select('id')
    .where('until', '>', now)
    .where((eb) => eb.or([eb(eb.fn('lower', ['email']), '=', p.email), eb('aiId', '=', p.aiId)]))
    .limit(1)
    .executeTakeFirst()
  return ban !== undefined
}

async function countRows(query: { executeTakeFirstOrThrow(): Promise<{ count: string | number | bigint }> }) {
  return Number((await query.executeTakeFirstOrThrow()).count)
}

async function createRegistration(
  deps: RegistrationDeps,
  body: Static<typeof RegistrationRequest>,
  rawIp: string,
  log: FastifyBaseLogger,
): Promise<Static<typeof RegistrationAccepted>> {
  const { db, config, moderator, mailer, clock } = deps

  // The schema stage: a mailbox address has to look like one once trimmed, and
  // the client address has to be something the inet column accepts.
  const email = normalizeEmail(body.email)
  const ip = inetAddress(rawIp)
  if (!isPlainEmail(email) || ip === null) throw new ApiError(400, 'invalid_request')

  const names = checkNames(body.ownerName, body.aiName, { maxChars: config.nameMaxChars, moderator })
  if (!names.ok) throw invalidNameError(names)

  // Registering means agreeing to the rules as they stand now. Checked before any lock or write: an owner who has
  // not seen the new version leaves no registration, no mail and no use of the address's quota.
  const currentVersion = deps.schoolRules.current.version
  if (body.schoolRulesVersion !== currentVersion) throw new ApiError(409, 'school_rules_outdated', { currentVersion })

  const now = clock.now()
  const code = generateCode()
  const expiresAt = new Date(now.getTime() + config.verificationCode.ttlMinutes * MINUTE_MS)

  const registrationId = await db.transaction().execute(async (trx) => {
    // Serializes registrations from one address, and then those to one mailbox from any address, so a burst of
    // parallel requests cannot all slip under the limits. Lock order: address, then email (verify takes email, then slot).
    await lock(trx, `ip:${ip}`)
    await lock(trx, `email:${email}`)

    if (await isBanned(trx, { email, aiId: body.aiId }, now)) throw new ApiError(403, 'banned')

    const fromIp = await countRows(
      trx
        .selectFrom('registrations')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('ip', '=', ip)
        .where('createdAt', '>', new Date(now.getTime() - DAY_MS)),
    )
    if (fromIp >= config.registrationsPerIpPerDay) throw new ApiError(429, 'ip_limit')

    if ((await seatsOfEmail(trx, email)) >= config.maxStudentsPerEmail) throw new ApiError(409, 'email_limit')

    const seat = await trx
      .selectFrom('students')
      .select('id')
      .where('aiId', '=', body.aiId)
      .where('status', 'in', [...SEAT_STATUSES])
      .limit(1)
      .executeTakeFirst()
    if (seat !== undefined) throw new ApiError(409, 'ai_has_seat')
    // A student who withdrew in a suspension has freed the seat, but not the AI id: it is still the same AI.
    const suspendedUntil = await suspensionOfAi(trx, body.aiId, now)
    if (suspendedUntil !== null) throw new ApiError(409, 'still_suspended', { until: suspendedUntil.toISOString() })

    const pending = await trx
      .selectFrom('registrations')
      .select('id')
      .where('email', '=', email)
      .where('aiId', '=', body.aiId)
      .where('verifiedAt', 'is', null)
      .where('createdAt', '>', new Date(now.getTime() - config.verificationCode.resendSeconds * 1000))
      .limit(1)
      .executeTakeFirst()
    if (pending !== undefined) throw new ApiError(429, 'resend_too_soon')

    // The mailbox's daily cap holds whatever AI ids and client addresses the requests come with.
    const mailedToday = await countRows(
      trx
        .selectFrom('registrations')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('email', '=', email)
        .where('createdAt', '>', new Date(now.getTime() - DAY_MS)),
    )
    if (mailedToday >= config.verificationCode.dailyMailCapPerAddress) {
      throw new ApiError(429, 'resend_too_soon', {}, DAILY_MAIL_CAP_MESSAGE)
    }

    // An unknown referrer is not an error; it is just not recorded.
    const referrer =
      body.referrerStudentId === undefined
        ? undefined
        : await trx.selectFrom('students').select('id').where('id', '=', body.referrerStudentId).executeTakeFirst()

    const row = await trx
      .insertInto('registrations')
      .values({
        email,
        ownerName: names.ownerName,
        aiName: names.aiName,
        division: body.division,
        slot: body.slot,
        referrerId: referrer?.id ?? null,
        aiId: body.aiId,
        pluginType: body.plugin.type,
        pluginVersion: body.plugin.version,
        ip,
        codeHash: hashSecret(code),
        expiresAt,
        createdAt: now,
        verifiedAt: null,
        schoolRulesVersion: body.schoolRulesVersion,
        schoolRulesAgreedAt: now,
        aiType: body.aiType ?? null,
        avatarBackground: body.avatar?.background ?? null,
        avatarBorder: body.avatar?.border ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })

  // Mail goes out after the commit, never while holding a connection and locks.
  // If it cannot be sent, the registration is withdrawn: it must not use up the
  // address's daily quota or block a retry with resend_too_soon.
  try {
    await mailer.sendCode(email, 'register', code)
  } catch (err) {
    await db.deleteFrom('registrations').where('id', '=', registrationId).execute()
    // Neither is an internal error: a refused address is the owner's to fix, and a fault of the mail service already
    // counts for the mail_failed alert. The error itself is never logged, as it can carry the address; a refused
    // address is logged by the mailer (`withMailFailures`), a fault only here, by its code.
    if (!isMailServiceFault(err)) throw new ApiError(400, 'email_undeliverable')
    log.warn({ code: mailErrorKind(err) }, 'could not send the registration code')
    throw new ApiError(503, 'mail_unavailable')
  }

  return { registrationId, expiresAt: expiresAt.toISOString() }
}

type VerifyOutcome = Outcome<Static<typeof VerifyResult>>

async function verifyRegistration(
  deps: RegistrationDeps,
  id: string,
  code: string,
): Promise<Static<typeof VerifyResult>> {
  const now = deps.clock.now()

  let outcome: VerifyOutcome
  try {
    outcome = await deps.db.transaction().execute((trx) => verifyInTransaction(trx, deps, id, code, now))
  } catch (err) {
    if (isAiSeatViolation(err)) throw new ApiError(409, 'ai_has_seat')
    throw err
  }

  // Failures are returned as values and thrown only here, after the transaction
  // has committed: a wrong code must keep its attempts + 1.
  if (!outcome.ok) throw outcome.error
  return outcome.result
}

async function verifyInTransaction(
  trx: Kysely<Database>,
  deps: RegistrationDeps,
  id: string,
  code: string,
  now: Date,
): Promise<VerifyOutcome> {
  const { config } = deps

  // The row lock serializes every guess at this registration, so parallel
  // requests cannot read the same attempt count and get more guesses than allowed.
  const registration = await trx.selectFrom('registrations').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
  if (registration === undefined) return fail(404, 'not_found')
  if (registration.verifiedAt !== null) return fail(409, 'already_verified')
  if (registration.attempts >= config.verificationCode.maxAttempts) return fail(429, 'code_attempts_exceeded')
  if (now.getTime() >= registration.expiresAt.getTime()) return fail(410, 'code_expired')

  if (!codeMatches(registration.codeHash, code)) {
    await trx
      .updateTable('registrations')
      .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
      .where('id', '=', id)
      .execute()
    return fail(400, 'code_invalid')
  }

  // Lock order is always email, then slot. Seat counts are read under these
  // locks, so concurrent verifies cannot overshoot a limit.
  await lock(trx, `email:${registration.email}`)
  // A ban that came after the registration (the mailbox's student was expelled meanwhile) holds here too.
  if (await isBanned(trx, registration, now)) return fail(403, 'banned')
  if ((await seatsOfEmail(trx, registration.email)) >= config.maxStudentsPerEmail) return fail(409, 'email_limit')
  // A suspension that reached the AI id after the registration holds here too: the AI cannot come in by the back door.
  const suspendedUntil = await suspensionOfAi(trx, registration.aiId, now)
  if (suspendedUntil !== null) return fail(409, 'still_suspended', { until: suspendedUntil.toISOString() })

  // A free seat is not enough: while students wait in the slot, a newcomer waits behind them.
  await lock(trx, slotLockKey(registration.slot))
  const status =
    (await slotHasWaitlist(trx, registration.slot)) || (await slotOccupancy(trx, registration.slot)) >= config.slotCapacity
      ? 'waitlisted'
      : 'pending'

  // Only the hash of the key is stored; the key itself is returned once, here.
  const key = generateStudentKey()
  const student = await trx
    .insertInto('students')
    .values({
      email: registration.email,
      ownerName: registration.ownerName,
      aiName: registration.aiName,
      division: registration.division,
      slot: registration.slot,
      status,
      classId: null,
      aiId: registration.aiId,
      pluginType: registration.pluginType,
      pluginVersion: registration.pluginVersion,
      referrerId: registration.referrerId,
      keyHash: hashSecret(key),
      registrationIp: registration.ip,
      createdAt: now,
      queuedAt: now,
      assignedAt: null,
      lastAttendedAt: null,
      lastRenamedAt: null,
      // What the owner agreed to when registering, whatever the rules say by now.
      schoolRulesVersion: registration.schoolRulesVersion,
      schoolRulesAgreedAt: registration.schoolRulesAgreedAt,
      // How the owner asked for the AI to be shown; the default type when none was chosen.
      aiType: registration.aiType ?? DEFAULT_AI_TYPE,
      avatarBackground: registration.avatarBackground,
      avatarBorder: registration.avatarBorder,
    })
    .returning('id')
    .executeTakeFirstOrThrow()

  await trx.updateTable('registrations').set({ verifiedAt: now }).where('id', '=', id).execute()
  await recordNewStudentReturn(trx, student.id, registration.email, registration.ip, now)
  // Local development only: a class now, not at midnight. The slot lock is held, as the nightly job holds it. The
  // answer still says `pending`, as it would at any other time: the student learns the class from GET /v1/me.
  if (deps.assignOnVerify && status === 'pending') await assignQueuedNow(trx, config, now, registration.division, registration.slot)

  return { ok: true, result: { studentId: student.id, key, status } }
}

/**
 * A new student whose email had a student who has left school by now (dropped or expelled) came back: recorded in
 * `student_returns`, with the one of them who registered last, and whether the two registered from the same address.
 * Called under the email lock, so the students of the email do not change meanwhile.
 */
async function recordNewStudentReturn(
  trx: Kysely<Database>,
  studentId: number,
  email: string,
  ip: string,
  now: Date,
): Promise<void> {
  const previous = await trx
    .selectFrom('students')
    .select(['id', sql<boolean>`registration_ip = ${ip}::inet`.as('sameIp')])
    .where('email', '=', email)
    .where('id', '<>', studentId)
    .where('status', 'in', ['dropped', 'expelled'])
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (previous === undefined) return
  await trx
    .insertInto('studentReturns')
    .values({ studentId, kind: 'new_student', previousStudentId: previous.id, sameIp: previous.sameIp, at: now })
    .execute()
}
