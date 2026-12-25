import { randomUUID } from 'node:crypto'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { buildTestApp } from '../helpers/app.js'
import { connectTo } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'
import { draw, goodPng, handIn, keptOf, outcome, signIn, setPortraitsOpen, SITE } from '../helpers/portraits.js'

// What the logs say of a picture handed in: the service's, at the level it runs with, and the database's own, which this
// file reads from a Postgres of its own. Never anything of the picture, nor the parent's email.

let postgres: StartedPostgreSqlContainer
let databaseLog = ''
let t: Awaited<ReturnType<typeof buildTestApp>>
let logs: ReturnType<typeof captureLogs>

beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:17-alpine').start()
  const stream = await postgres.logs()
  stream.on('data', (chunk: Buffer | string) => (databaseLog += String(chunk)))
}, 120_000)
afterAll(async () => {
  await postgres?.stop()
})
beforeEach(async () => {
  logs = captureLogs()
  t = await buildTestApp({ postgresUrl: postgres.getConnectionUri(), logger: { level: 'info', stream: logs.stream }, config: { codeRouteRateLimitPerMinute: 1000 } })
  await setPortraitsOpen(t.db, true)
})
afterEach(() => t.destroy())

const serviceLog = () => JSON.stringify(logs.entries())
const inDatabaseLog = (text: string) => expect.poll(() => databaseLog, { timeout: 10_000 }).toContain(text)

/** Something later in the database's log: all that came before it has been read by then. */
async function caughtUp() {
  const later = `later_${randomUUID().replaceAll('-', '')}`
  await sql.raw(`select ${later}`).execute(t.db).catch(() => undefined)
  await inDatabaseLog(later)
}

/** A parent with an email no other test has, signed in, and their student. */
async function parent() {
  const name = `mum-${randomUUID()}`
  const { id } = await insertStudent(t.db, { email: `${name}@example.com`, status: 'active', createdAt: new Date('2026-10-01T12:00:00+08:00') })
  return { name, id, cookie: await signIn(t, `${name}@example.com`) }
}

/** How a WebP begins, as the database and a JSON log would write its bytes. */
const WEBP = Buffer.from('RIFF')
const written = [WEBP.toString('hex'), [...WEBP].join(','), 'RIFF', 'WEBP', WEBP.toString('base64').slice(0, 5)]

function expectNothingOf(name: string) {
  for (const text of [name, `${name}@example.com`, ...written]) {
    expect(serviceLog(), `the service: ${text}`).not.toContain(text)
    expect(databaseLog, `the database: ${text}`).not.toContain(text)
  }
}

describe('the logs of the service and of the database', () => {
  test('a picture kept, and one refused, leave nothing of it nor of the parent', async () => {
    const { name, id, cookie } = await parent()
    expect(outcome(await handIn(t.app, cookie, id, { file: await goodPng() }))).toEqual([201])
    const jpeg = await draw({ width: 600, height: 1000 }).jpeg().toBuffer()
    expect(outcome(await handIn(t.app, cookie, id, { file: jpeg }))).toEqual([422, 'portrait_refused'])
    await caughtUp()
    // They were written about.
    expect(logs.entries().map((e) => e.msg)).toEqual(expect.arrayContaining(['portrait read', 'portrait refused']))
    expect(serviceLog()).toContain(`/v1/parent/students/${id}/portraits`)
    expectNothingOf(name)
  })

  test.each(['portrait_files', 'portraits'])('one that %s refuses is logged by its constraint alone', async (table) => {
    const { name, id, cookie } = await parent()
    const constraint = `refused_${randomUUID().replaceAll('-', '')}`
    const column = table === 'portraits' ? 'id' : 'portrait_id'
    await sql.raw(`alter table ${table} add constraint ${constraint} check (${column} < 0) not valid`).execute(t.db)
    const res = await handIn(t.app, cookie, id, { file: await goodPng() })
    expect(outcome(res)).toEqual([500, 'internal_error'])
    expect(res.headers['access-control-allow-origin']).toBe(SITE)
    // Neither the picture nor half of it.
    expect(await keptOf(t.db, id)).toEqual([])
    await inDatabaseLog(constraint)
    const [entry] = logs.entries().filter((e) => e.level === 50)
    expect(entry!.err).toMatchObject({ type: 'PortraitFailure', kind: 'DatabaseError', code: '23514', table, constraint })
    expectNothingOf(name)

    // The same row refused outside the service is quoted by the database: the looking above would have found it.
    if (table === 'portrait_files') {
      const before = databaseLog.length
      const client = await connectTo(t.url)
      await client.query('insert into portrait_files (portrait_id, size, body) values (1, 0, $1)', [Buffer.from('RIFF....WEBP')]).catch(() => undefined)
      await client.end()
      await expect.poll(() => databaseLog.slice(before), { timeout: 10_000 }).toContain(WEBP.toString('hex'))
      // Not for the tests after this one to find.
      databaseLog = databaseLog.slice(0, before)
    }
  })

  test('only the transaction that saves is logged tersely', async () => {
    const { id, cookie } = await parent()
    expect(outcome(await handIn(t.app, cookie, id, { file: await goodPng() }))).toEqual([201])
    const { rows } = await sql<{ v: string }>`select current_setting('log_error_verbosity') as v`.execute(t.db)
    expect(rows).toEqual([{ v: 'default' }])
    expect(logs.entries().filter((e) => e.level === 40)).toEqual([])
  })
})
