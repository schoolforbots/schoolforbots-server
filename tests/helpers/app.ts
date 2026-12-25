import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FastifyServerOptions } from 'fastify'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import type { PictureReader } from '../../src/registration/portrait-reader.js'
import { createModerator, type Moderator } from '../../src/moderation/moderator.js'
import { parseInjectionPatterns, parseWordList } from '../../src/moderation/load.js'
import { startMaintenanceWatch } from '../../src/shared/maintenance.js'
import { loadSchoolConfig, type SchoolConfig } from '../../src/shared/config.js'
import { loadSchoolRules, type SchoolRules } from '../../src/shared/school-rules.js'
import { parseChainTopics, parseCipai, parsePoemleLines, type PoetryBank } from '../../src/club/poetry-bank.js'
import { createTestClock } from './clock.js'
import { createTestDb } from './db.js'

// Paths hang off this file, not the working directory, so the tests run from anywhere.
const fromRoot = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url))

/** Fields of the school config to replace; `verificationCode` may name only some of its fields. */
export type ConfigOverrides = Omit<Partial<SchoolConfig>, 'verificationCode'> & {
  verificationCode?: Partial<SchoolConfig['verificationCode']>
}

/**
 * The example school config with `overrides` applied. The classes are not staggered (`lesson.staggerMillis` is 0)
 * unless `overrides.lesson` says so: most tests time the steps to the timetable.
 */
export function exampleConfig(overrides: ConfigOverrides = {}): SchoolConfig {
  const example = loadSchoolConfig(fromRoot('config/school.example.json'))
  return {
    ...example,
    lesson: { ...example.lesson, staggerMillis: 0 },
    ...overrides,
    verificationCode: { ...example.verificationCode, ...overrides.verificationCode },
  }
}

/** A moderator with the example word lists. */
export function exampleModerator(): Moderator {
  return createModerator({
    blockedWords: parseWordList(readFileSync(fromRoot('data/moderation/blocked-words.example.txt'), 'utf8')),
    injectionPatterns: parseInjectionPatterns(
      readFileSync(fromRoot('data/moderation/injection-patterns.example.txt'), 'utf8'),
    ),
  })
}

/** The poetry club's example lines and topics (`data/poetry/`). */
export function examplePoetry(): PoetryBank {
  const poemle = fromRoot('data/poetry/poemle.example.json')
  const topics = fromRoot('data/poetry/chain-topics.example.txt')
  const cipai = fromRoot('data/poetry/cipai.example.txt')
  return {
    poemle: parsePoemleLines(readFileSync(poemle, 'utf8'), poemle),
    topics: parseChainTopics(readFileSync(topics, 'utf8'), topics, parseCipai(readFileSync(cipai, 'utf8'), cipai)),
  }
}

/**
 * A registration service on a fresh database, with the example config and word lists, the school rules in the
 * repository (unless `schoolRules` replaces them) and a controllable clock.
 */
export async function buildTestApp(
  overrides: {
    config?: ConfigOverrides
    schoolRules?: SchoolRules
    logger?: FastifyServerOptions['logger']
    onInternalError?: () => void
    mailHealth?: { ok(): boolean }
    /** DEV_ASSIGN_ON_VERIFY: a class at once for a student who verifies or re-enrolls. */
    assignOnVerify?: boolean
    /** Reads the pictures parents hand in, instead of a process for each. */
    pictures?: PictureReader
    /** How long such a picture may take to come. */
    receivePictureMs?: number
    /** A Postgres of the test's own to make the database in, instead of the one the run shares. */
    postgresUrl?: string
  } = {},
) {
  const { db, url, destroy: destroyDb } = await createTestDb({ postgresUrl: overrides.postgresUrl })

  const config = exampleConfig(overrides.config)
  const schoolRules = overrides.schoolRules ?? loadSchoolRules(fromRoot('school-rules'))
  const moderator = exampleModerator()
  const mailer = new MemoryMailer()
  const clock = createTestClock(new Date('2026-11-02T12:00:00+08:00'))

  // Read when asked (`refresh`), never on a timer.
  const maintenance = await startMaintenanceWatch({ db, config, clock }, { refreshMs: 3_600_000 })

  const app = buildRegistrationApp({
    db,
    config,
    moderator,
    mailer,
    clock,
    maintenance,
    schoolRules,
    trustProxy: false,
    logger: overrides.logger,
    onInternalError: overrides.onInternalError,
    mailHealth: overrides.mailHealth,
    assignOnVerify: overrides.assignOnVerify,
    pictures: overrides.pictures,
    receivePictureMs: overrides.receivePictureMs,
  })
  try {
    await app.ready()
  } catch (err) {
    await destroyDb()
    throw err
  }

  return {
    app,
    db,
    /** Reaches the same database, for another instance of the service or a connection of the test's own. */
    url,
    config,
    mailer,
    clock,
    maintenance,
    schoolRules,
    async destroy() {
      maintenance.stop()
      await app.close()
      await destroyDb()
    },
  }
}
