import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { isQuestionnaireOpen } from '../../src/registration/questionnaire.js'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

const BEFORE = '0048_chain_makeup'
const AFTER = '0049_parent_questionnaire'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator

beforeEach(async () => {
  t = await createTestDb()
  migrator = new Migrator({ db: t.db, provider })
})
afterEach(() => t.destroy())

async function to(name: string) {
  const { error } = await migrator.migrateTo(name)
  expect(error).toBeUndefined()
}

test('a new database has the questionnaire closed', async () => {
  expect(await isQuestionnaireOpen(t.db)).toBe(false)
})

test('0049 leaves the parents, students and switches of a school in use as they were, and the questionnaire closed', async () => {
  await to(BEFORE)
  await insertStudent(t.db, { email: 'mum@example.com' })
  await sql`insert into parent_sessions (token_hash, email, created_at, expires_at, last_used_at) values ('h', 'mum@example.com', now(), now(), now())`.execute(t.db)
  await sql`insert into switches (name, "on", updated_at) values ('square', false, now()), ('clubPoetry', true, now())`.execute(t.db)
  const all = async () => ({
    students: await t.db.selectFrom('students').selectAll().execute(),
    sessions: await t.db.selectFrom('parentSessions').selectAll().execute(),
    switches: await t.db.selectFrom('switches').selectAll().orderBy('name').execute(),
  })
  const before = await all()
  for (const name of [AFTER, BEFORE, AFTER]) {
    await to(name)
    expect(await all()).toEqual(before)
  }
  expect(await isQuestionnaireOpen(t.db)).toBe(false)
  expect(await t.db.selectFrom('questionnaireSubmissions').selectAll().execute()).toEqual([])
})

test('one row an email, and one submission a number and a key of each parent', async () => {
  const add = (email: string) => sql`insert into questionnaire_parents (email, created_at) values (${email}, now())`.execute(t.db)
  await add('mum@example.com')
  await add('dad@example.com')
  await expect(add('mum@example.com')).rejects.toThrow(/questionnaire_parents_email/)

  const key = randomUUID()
  const send = (parent: number, seq: number, submitKey: string) =>
    sql`insert into questionnaire_submissions (parent_id, seq, version, submit_key, submitted_at, submitted_on, answers)
      values (${parent}, ${seq}, 1, ${submitKey}, now(), '2026-11-02', '{}')`.execute(t.db)
  await send(1, 1, key)
  await send(2, 1, key)
  await expect(send(1, 1, randomUUID())).rejects.toThrow(/questionnaire_submissions_seq/)
  await expect(send(1, 2, key)).rejects.toThrow(/questionnaire_submissions_key/)
  await expect(send(3, 1, randomUUID())).rejects.toThrow(/questionnaire_submissions_parent_id_fkey/)
})
