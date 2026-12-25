import { randomUUID } from 'node:crypto'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { createDb } from '../../src/shared/db.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { connectTo } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'
import { kept, openPage, outcome, setOpen, signIn } from '../helpers/questionnaire.js'

// What the logs say of the questionnaire for parents: the service's, at the level it runs with, and the database's own,
// which this file reads from a Postgres of its own. Never what a parent wrote, nor their email.

let postgres: StartedPostgreSqlContainer
let databaseLog = ''
let t: Awaited<ReturnType<typeof buildTestApp>>
let logs: ReturnType<typeof captureLogs>
let onInternalError: ReturnType<typeof vi.fn<() => void>>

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
  onInternalError = vi.fn<() => void>()
  t = await buildTestApp({
    postgresUrl: postgres.getConnectionUri(),
    logger: { level: 'info', stream: logs.stream },
    onInternalError,
    config: { codeRouteRateLimitPerMinute: 1000 },
  })
  await setOpen(t.db, true)
})

afterEach(async () => {
  await t.destroy()
})

const serviceLog = () => JSON.stringify(logs.entries())
const inDatabaseLog = (text: string) => vi.waitFor(() => expect(databaseLog).toContain(text), { timeout: 10_000 })

/** A word no other test writes, to look for in the logs. */
const secret = () => `秘密${randomUUID()}`

/** A parent with an email no other test has, and their page. */
async function parent() {
  const name = `mum-${randomUUID()}`
  const email = `${name}@example.com`
  await insertStudent(t.db, { email })
  return { name, page: await openPage(t.app, await signIn(t, email)) }
}

async function refuseWith(constraint: string, table: 'questionnaire_submissions' | 'questionnaire_parents') {
  await sql.raw(`alter table ${table} add constraint ${constraint} check (id < 0) not valid`).execute(t.db)
}

describe('the logs of the service and of the database', () => {
  test('a submission kept, and one refused for its length, leave neither the text nor the email', async () => {
    const { name, page } = await parent()
    const [kept1, tooLong] = [secret(), secret()]
    expect(outcome(await page.send({ more: kept1 }))).toEqual([201])
    expect(outcome(await page.send({ more: tooLong.padEnd(501, '长') }))).toEqual([400, 'questionnaire_invalid'])

    // Something later in the database's log: all that came before it has been read by then.
    const later = `later_${randomUUID().replaceAll('-', '')}`
    await sql.raw(`select ${later}`).execute(t.db).catch(() => undefined)
    await inDatabaseLog(later)
    expect(serviceLog()).toContain('/v1/parent/questionnaire/submissions')
    for (const text of [kept1, tooLong, name]) {
      expect(serviceLog()).not.toContain(text)
      expect(databaseLog).not.toContain(text)
    }
  })

  test.each(['questionnaire_submissions', 'questionnaire_parents'] as const)(
    'a row %s refuses is logged by its constraint, without what is in it',
    async (table) => {
      const { name, page } = await parent()
      const constraint = `refused_${randomUUID().replaceAll('-', '')}`
      await refuseWith(constraint, table)
      const text = secret()
      const res = await page.send({ more: text })
      // The website may read that the school failed, and the alerts count it, as any other failure.
      expect(outcome(res)).toEqual([500, 'internal_error'])
      expect(res.headers['access-control-allow-origin']).toBe('https://www.schoolforbots.org')
      expect(onInternalError).toHaveBeenCalledTimes(1)
      expect(await kept(t.db)).toEqual([])

      await inDatabaseLog(constraint)
      const [entry] = logs.entries().filter((e) => e.level === 50)
      expect(entry!.err).toMatchObject({ kind: 'DatabaseError', code: '23514', table, constraint })
      for (const hidden of [text, name]) {
        expect(serviceLog()).not.toContain(hidden)
        expect(databaseLog).not.toContain(hidden)
      }

      // The same row refused outside the service is quoted by the database: the looking above would have found it.
      const quoted = secret()
      const client = await connectTo(t.url)
      await client
        .query(
          table === 'questionnaire_parents'
            ? { text: 'insert into questionnaire_parents (email, created_at) values ($1, now())', values: [quoted] }
            : {
                text: `insert into questionnaire_submissions (parent_id, seq, version, submit_key, submitted_at, submitted_on, answers)
                       values (1, 1, 1, $1, now(), now(), $2)`,
                values: [randomUUID(), JSON.stringify({ more: quoted })],
              },
        )
        .catch(() => undefined)
      await client.end()
      await inDatabaseLog(quoted)
    },
  )

  test('only the transaction that saves is logged tersely: the connection goes back as it was', async () => {
    const { page } = await parent()
    for (let i = 0; i < 3; i++) expect((await page.send()).statusCode).toBe(201)
    const { rows } = await sql<{ v: string }>`select current_setting('log_error_verbosity') as v`.execute(t.db)
    expect(rows).toEqual([{ v: 'default' }])
    expect(logs.entries().filter((e) => e.level === 40)).toEqual([])
  })

  test('a database user who may not change the logging still saves, and the service warns once as it starts', async () => {
    const { page } = await parent()
    const user = `plain_${randomUUID().replaceAll('-', '')}`
    await sql.raw(`create role ${user} login password 'plain'`).execute(t.db)
    await sql.raw(`grant all on all tables in schema public to ${user}`).execute(t.db)
    await sql.raw(`grant all on all sequences in schema public to ${user}`).execute(t.db)
    const url = new URL(t.url)
    url.username = user
    url.password = 'plain'
    const db = createDb(url.toString())
    const own = captureLogs()
    const app = buildRegistrationApp({ ...t, db, moderator: exampleModerator(), trustProxy: false, logger: { level: 'info', stream: own.stream } })
    try {
      await app.ready()
      const warnings = () => own.entries().filter((e) => e.level === 40).map((e) => e.msg as string)
      expect(warnings()).toEqual([expect.stringContaining('log_error_verbosity')])
      for (let i = 0; i < 2; i++) expect(outcome(await page.send({}, undefined, app))).toEqual([201])
      expect(warnings()).toHaveLength(1)

      const constraint = `refused_${randomUUID().replaceAll('-', '')}`
      await refuseWith(constraint, 'questionnaire_submissions')
      const text = secret()
      expect(outcome(await page.send({ more: text }, undefined, app))).toEqual([500, 'internal_error'])
      expect(JSON.stringify(own.entries())).toContain(constraint)
      expect(JSON.stringify(own.entries())).not.toContain(text)
    } finally {
      await app.close()
      await db.destroy()
      await sql.raw(`drop owned by ${user}`).execute(t.db)
      await sql.raw(`drop role ${user}`).execute(t.db)
    }
  })
})
