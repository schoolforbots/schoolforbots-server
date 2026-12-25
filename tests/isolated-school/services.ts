import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import pg from 'pg'
import type { AdminDeps } from '../../src/admin/app.js'
import { createClassService, startClassService } from '../../src/class/service.js'
import { parseArtWords } from '../../src/club/art-words.js'
import { doudizhuGame } from '../../src/club/doudizhu-game.js'
import { parseChainTopics, parseCipai, parsePoemleLines, type PoetryBank } from '../../src/club/poetry-bank.js'
import type { WordLists } from '../../src/club/reactions.js'
import { createRecorder, nextGameId, storedDoudizhuOptions } from '../../src/club/recorder.js'
import { createClubService, startClubService } from '../../src/club/service.js'
import { parseInjectionPatterns, parseWordList } from '../../src/moderation/load.js'
import { createModerator } from '../../src/moderation/moderator.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import type { MemoryMailer } from '../../src/registration/mailer.js'
import type { Clock } from '../../src/shared/clock.js'
import { loadSchoolConfig, type SchoolConfig } from '../../src/shared/config.js'
import { startMaintenanceWatch } from '../../src/shared/maintenance.js'
import type { Database } from '../../src/shared/schema.js'
import { loadSchoolRules } from '../../src/shared/school-rules.js'
import { startSwitches, type SwitchName } from '../../src/shared/switches.js'
import { EXTRA_BLOCKED_WORDS } from './preset.js'

// The three services of the school as they run for real, each on a port of its own that only this computer reaches,
// on one database and one clock. No model that answers, no mail that leaves, no jobs at night, and only the example
// files, even where the school's own lie next to them.

const fromRoot = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url))
const example = (path: string) => readFileSync(fromRoot(path), 'utf8')

export const schoolRules = () => loadSchoolRules(fromRoot('school-rules'))

/** The example config, with room for a day of trying things out from one address. `sites` are the website's origins. */
export function isolatedConfig(sites: string[]): SchoolConfig {
  const config = loadSchoolConfig(fromRoot('config/school.example.json'))
  return {
    ...config,
    club: { ...config.club },
    calendar: { ...config.calendar, breaks: [] },
    lessonGeneration: { ...config.lessonGeneration, mode: 'manual' },
    siteOrigins: sites,
    httpRateLimitPerMinute: 6000,
    codeRouteRateLimitPerMinute: 600,
    registrationsPerIpPerDay: 1000,
    verificationCode: { ...config.verificationCode, dailyMailCapPerAddress: 100 },
    wsHandshake: { upgradesPerIpPerMinute: 600, authFailuresPerIpPerMinute: 600 },
  }
}

function examplePoetry(): PoetryBank {
  const cipai = parseCipai(example('data/poetry/cipai.example.txt'), 'cipai.example.txt')
  return {
    poemle: parsePoemleLines(example('data/poetry/poemle.example.json'), 'poemle.example.json'),
    topics: parseChainTopics(example('data/poetry/chain-topics.example.txt'), 'chain-topics.example.txt', cipai),
  }
}

export function isolatedModerator() {
  return createModerator({
    blockedWords: [...parseWordList(example('data/moderation/blocked-words.example.txt')), ...EXTRA_BLOCKED_WORDS],
    injectionPatterns: parseInjectionPatterns(example('data/moderation/injection-patterns.example.txt')),
  })
}

const wordLists = (): WordLists => ({
  emoji: (JSON.parse(example('config/club/emoji.example.json')) as { emoji: string[] }).emoji,
  phrases: (JSON.parse(example('config/club/doudizhu-phrases.example.json')) as WordLists).phrases,
})

export async function runSql(url: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(statement)
  } finally {
    await client.end()
  }
}

/** A new, empty database in the PostgreSQL at `postgresUrl`. */
export async function newDatabase(postgresUrl: string): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `isolated_${randomBytes(8).toString('hex')}`
  await runSql(postgresUrl, `create database ${name}`)
  const url = new URL(postgresUrl)
  url.pathname = `/${name}`
  return { url: url.toString(), drop: () => runSql(postgresUrl, `drop database ${name} with (force)`) }
}

export type ServiceName = 'registration' | 'class' | 'club'

export interface Services {
  ports: Record<ServiceName, number>
  close(): Promise<void>
}

const HOST = '127.0.0.1'
const portOf = (app: FastifyInstance) => (app.server.address() as AddressInfo).port

export async function openServices(p: {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  mailer: MemoryMailer
  /** Closes the poetry club when false, whatever its own switch says. */
  poetryOpen: () => boolean
  /** The back office, left out without it. */
  admin?: Omit<AdminDeps, 'moderator' | 'switches' | 'maintenance'>
  /** Where the services write their log, at the level the real ones have; without it, only errors, to the terminal. */
  log?: { write(line: string): void }
}): Promise<Services> {
  const { db, config, clock } = p
  const moderator = isolatedModerator()
  // The real lines name the computer.
  const logger = p.log === undefined ? { level: 'error' } : { level: 'info', stream: p.log, base: { pid: process.pid, hostname: 'isolated-school' } }
  const set = await startSwitches({ db, config, clock })
  const switches = { isOn: (name: SwitchName) => set.isOn(name) && (name !== 'clubPoetry' || p.poetryOpen()) }
  const maintenance = await startMaintenanceWatch({ db, config, clock })
  const closing: (() => unknown)[] = [() => maintenance.stop(), () => set.stop()]
  const close = async () => {
    for (const step of closing.splice(0).reverse()) await step()
  }

  try {
    const registration = buildRegistrationApp({
      db, config, moderator, mailer: p.mailer, clock, maintenance, logger, trustProxy: false,
      schoolRules: schoolRules(),
      // No job places the students who wait, so whoever registers is in a class at once.
      assignOnVerify: true,
      ...(p.admin === undefined ? {} : { admin: { ...p.admin, moderator, switches: set, maintenance } }),
    })
    closing.push(() => registration.close())
    await registration.listen({ port: 0, host: HOST })

    const classes = createClassService({ db, config, moderator, clock, speed: 1, logger, maintenance, switches })
    closing.push(() => classes.app.close())
    const classTicker = await startClassService(classes, { port: 0, host: HOST, speed: 1 })
    closing.push(async () => {
      await classTicker.stop()
      await classes.roundsDone()
      classes.disconnectAll()
    })

    // What the club does besides answering goes through the service's log, made with the service below.
    let clubLog: FastifyBaseLogger | undefined
    const log = { info: (obj: unknown, msg?: string) => clubLog?.info(obj, msg), error: (obj: unknown, msg?: string) => clubLog?.error(obj, msg) }
    const recorder = createRecorder({ db, clock, log })
    const club = createClubService({
      db, config, clock, logger, maintenance, switches,
      game: doudizhuGame({
        timeBankSeconds: config.club.timeBankSeconds,
        trusteeDelaySeconds: config.club.trusteeDelaySeconds,
        botThinkMillis: config.club.botThinkMillis,
        ...storedDoudizhuOptions({ db, clock, timeZone: config.timezone, recorder, firstGameId: await nextGameId(db), log }),
      }),
      wordLists: wordLists(),
      poetry: { poetry: examplePoetry(), moderator },
      activities: { moderator, artBank: parseArtWords(example('data/art/words.example.txt'), 'words.example.txt') },
      square: { moderator },
    })
    clubLog = club.app.log
    closing.push(() => club.app.close())
    const clubTicker = await startClubService(club, { port: 0, host: HOST })
    closing.push(async () => {
      await clubTicker.stop()
      await club.roundsDone()
      await club.stop(1000)
    })

    return { ports: { registration: portOf(registration), class: portOf(classes.app), club: portOf(club.app) }, close }
  } catch (err) {
    await close()
    throw err
  }
}

/** The service a path goes to, as the proxy in front of the real ones has it (deploy/Caddyfile). */
export function serviceOf(path: string): ServiceName {
  if (path === '/v1/class') return 'class'
  if (path === '/v1/club' || path === '/v1/square') return 'club'
  if (path.startsWith('/v1/me/clubs/doudizhu/')) return 'registration'
  if (/^\/v1\/(me\/clubs\/[^/]+\/|clubs(\/|$))/.test(path) || /^\/v1\/(me\/)?activities(\/|$)/.test(path)) return 'club'
  return 'registration'
}
