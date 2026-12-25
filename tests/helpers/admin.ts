import type { FastifyInstance, FastifyServerOptions, RouteOptions } from 'fastify'
import { base32Encode, hashPassword, totpNow } from '../../src/admin/auth.js'
import type { AdminDeps } from '../../src/admin/app.js'
import type { AdminRole } from '../../src/shared/schema.js'
import type { Llm } from '../../src/llm/client.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import type { PictureReader } from '../../src/registration/portrait-reader.js'
import { startMaintenanceWatch, type MaintenanceWatch } from '../../src/shared/maintenance.js'
import { loadEnv, type SchoolConfig } from '../../src/shared/config.js'
import { createDb } from '../../src/shared/db.js'
import { loadSchoolRules } from '../../src/shared/school-rules.js'
import { createTestClock } from './clock.js'
import { createTestDb } from './db.js'
import { exampleConfig, exampleModerator } from './app.js'
import { examplePrompts, switches as fixedSwitches } from './llm.js'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { parseChainTopics, parseCipai, parsePoemleLines } from '../../src/club/poetry-bank.js'

/** The poetry club's example files, read as the admin reads the real ones. */
export function examplePoetry(): NonNullable<AdminDeps['poetry']> {
  const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../data/poetry/${name}`, import.meta.url)), 'utf8')
  const cipai = parseCipai(read('cipai.example.txt'), 'cipai.example.txt')
  const bank = {
    poemle: parsePoemleLines(read('poemle.example.json'), 'poemle.example.json'),
    topics: parseChainTopics(read('chain-topics.example.txt'), 'chain-topics.example.txt', cipai),
  }
  return { bank, cipai }
}

/** A made-up path: the real one never appears in the repository. */
export const TEST_ADMIN_PATH = '/test-back-office'
export const TEST_PASSWORD = 'a test password, not a real one'
export const TEST_TOTP_SECRET = base32Encode(Buffer.from('12345678901234567890'))
const PASSWORD_HASH = hashPassword(TEST_PASSWORD)

export const CSRF = { 'x-requested-with': 'admin' }

/**
 * The registration service with the admin pages on at `TEST_ADMIN_PATH`, on a fresh database and a controllable clock
 * (by default at noon on Monday 2026-11-02, school time), with the example config and no model unless given.
 */
export async function buildAdminTestApp(
  opts: {
    admin?: boolean
    logger?: FastifyServerOptions['logger']
    distDir?: string
    switches?: AdminDeps['switches']
    maintenance?: MaintenanceWatch
    config?: SchoolConfig
    llm?: Llm | null
    now?: Date
    /** The poetry club's bank and tunes; the example files by default. */
    poetry?: AdminDeps['poetry']
    /** What reads the pictures parents hand in; a real process by default. */
    pictures?: PictureReader
    /** Makes the database in another Postgres. */
    postgresUrl?: string
    /** Called for each route as the app loads, admin pages included. */
    onRoute?: (route: RouteOptions) => void
    /** Called before the app loads, to add hooks of its own. */
    prepare?: (app: FastifyInstance) => void
  } = {},
) {
  const { db, url: databaseUrl, destroy: destroyDb } = await createTestDb({ postgresUrl: opts.postgresUrl })
  const config = opts.config ?? exampleConfig()
  const clock = createTestClock(opts.now ?? new Date('2026-11-02T12:00:00+08:00'))
  const mailer = new MemoryMailer()
  const moderator = exampleModerator()
  const env = loadEnv(
    {
      DATABASE_URL: 'postgres://unused',
      MAIL_TRANSPORT: 'console',
      ADMIN_PATH: TEST_ADMIN_PATH,
      ADMIN_PASSWORD_HASH: PASSWORD_HASH,
      ADMIN_TOTP_SECRET: TEST_TOTP_SECRET,
    },
    () => {},
  )
  const switches = opts.switches ?? fixedSwitches()
  const maintenance = opts.maintenance ?? (await startMaintenanceWatch({ db, config }, { refreshMs: 3_600_000 }))
  const build = (db: AdminDeps['db']) => buildRegistrationApp({
    db,
    config,
    moderator,
    mailer,
    clock,
    maintenance,
    schoolRules: loadSchoolRules(fileURLToPath(new URL('../../school-rules', import.meta.url))),
    trustProxy: false,
    logger: opts.logger,
    pictures: opts.pictures,
    admin:
      opts.admin === false
        ? undefined
        : {
            db,
            config,
            clock,
            env,
            llm: opts.llm ?? null,
            prompts: examplePrompts(),
            poetry: opts.poetry === undefined ? examplePoetry() : opts.poetry,
            moderator,
            switches,
            maintenance,
            mailer,
            distDir: opts.distDir,
          },
  })
  const app = build(db)
  // Routes are registered when the app loads, after buildRegistrationApp has returned, so the hook sees all of them.
  if (opts.onRoute !== undefined) app.addHook('onRoute', opts.onRoute)
  opts.prepare?.(app)
  try {
    await app.ready()
  } catch (err) {
    await destroyDb()
    throw err
  }

  const url = (path: string) => `${TEST_ADMIN_PATH}/${path}`
  // A code is good once, so a second login in the same step takes the next step's code, or moves the clock on 30 s
  // when that one is out of reach too.
  let lastStep = -1
  function freshCode(): string {
    const stepOf = (d: Date) => Math.floor(d.getTime() / 30_000)
    let step = Math.max(stepOf(clock.now()), lastStep + 1)
    if (step > stepOf(clock.now()) + 1) {
      clock.advance(30_000)
      step = Math.max(stepOf(clock.now()), lastStep + 1)
    }
    lastStep = step
    return totpNow(TEST_TOTP_SECRET, new Date(step * 30_000))
  }
  // The per-address limit of logins counts in real time (its own store reads Date.now), not on the school's clock.
  let dateShift = 0
  let restoreDateNow: (() => void) | null = null
  /**
   * Moves the school's clock and the login limit's on by a minute and a second, so one address may try five more
   * logins.
   */
  function passLoginLimit() {
    clock.advance(61_000)
    dateShift += 61_000
    if (restoreDateNow === null) {
      const realNow = Date.now
      Date.now = () => realNow() + dateShift
      restoreDateNow = () => {
        Date.now = realNow
      }
    }
  }
  type LoginOver = { account?: string; password?: string; code?: string; remoteAddress?: string; headers?: Record<string, string> }
  async function login(over: LoginOver = {}) {
    return app.inject({
      method: 'POST',
      url: url('api/login'),
      headers: over.headers ?? CSRF,
      remoteAddress: over.remoteAddress,
      payload: {
        ...(over.account === undefined ? {} : { account: over.account }),
        password: over.password ?? TEST_PASSWORD,
        code: over.code ?? freshCode(),
      },
    })
  }
  /**
   * Logins from `remoteAddress`, as many as asked: before every sixth the clocks move on past the limit of five a
   * minute (`passLoginLimit`), so the lock after ten wrong ones can be reached from one address.
   */
  function loginsFrom(remoteAddress: string) {
    let sent = 0
    return (over: Omit<LoginOver, 'remoteAddress'> = {}) => {
      if (sent === 5) {
        passLoginLimit()
        sent = 0
      }
      sent += 1
      return login({ ...over, remoteAddress })
    }
  }
  /** Logs in and returns the Cookie header value for the following requests. */
  async function session(): Promise<string> {
    const res = await login()
    if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode}`)
    return `sfb_admin=${res.cookies[0]?.value}`
  }

  /**
   * An account with `roles`, named `name`, with the test password and code (as `admin`'s), logged in: the Cookie header
   * value for the following requests.
   */
  async function sessionAs(roles: AdminRole[], name = `${roles[0] ?? 'x'}${roles.length}`): Promise<string> {
    const now = clock.now()
    await db
      .insertInto('adminAccounts')
      .values({ name, roles, passwordHash: PASSWORD_HASH, totpSecret: TEST_TOTP_SECRET, createdAt: now, credentialsSetAt: now, lastLoginAt: null, disabledAt: null })
      .onConflict((oc) => oc.column('name').doUpdateSet({ roles }))
      .execute()
    const res = await login({ account: name })
    if (res.statusCode !== 200) throw new Error(`login as ${name} failed: ${res.statusCode}`)
    return `sfb_admin=${res.cookies[0]?.value}`
  }

  /** Another instance of the service on the same database, with connections of its own. A login holds on both. */
  const others: (() => Promise<void>)[] = []
  async function another(): Promise<FastifyInstance> {
    const otherDb = createDb(databaseUrl)
    const other = build(otherDb)
    others.push(async () => {
      await other.close()
      await otherDb.destroy()
    })
    await other.ready()
    return other
  }

  return {
    app,
    another,
    databaseUrl,
    db,
    config,
    clock,
    mailer,
    moderator,
    url,
    login,
    session,
    sessionAs,
    freshCode,
    passLoginLimit,
    loginsFrom,
    async destroy() {
      restoreDateNow?.()
      maintenance.stop()
      for (const close of others) await close()
      await app.close()
      await destroyDb()
    },
  }
}
