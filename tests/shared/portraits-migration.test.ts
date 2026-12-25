import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { arePortraitsOpen } from '../../src/registration/portrait-store.js'
import { migrationProvider as provider } from '../../src/shared/db.js'
import type { PortraitStatus, StudentStatus } from '../../src/shared/schema.js'
import { connectTo, createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

const BEFORE = '0049_parent_questionnaire'
const AFTER = '0050_portraits'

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

const LONG_AGO = new Date('2026-10-01T12:00:00+08:00')

/** A picture with its four files while it lasts, `changes` made to the row. */
async function picture(studentId: number, status: PortraitStatus, changes: Partial<{ token: string | null; endedAt: Date | null; submitKey: string; receivedAt: Date }> = {}) {
  const now = new Date()
  const live = status === 'waiting' || status === 'shown'
  const { id } = await t.db
    .insertInto('portraits')
    .values({
      studentId,
      status,
      submitKey: randomUUID(),
      sha256: 'x',
      ratio: 0.5,
      receivedAt: now,
      receivedOn: '2026-11-02',
      endedAt: live ? null : now,
      token: status === 'shown' ? randomUUID() : null,
      ...changes,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (live) await t.db.insertInto('portraitFiles').values([0, 160, 192, 320].map((size) => ({ portraitId: id, size, body: Buffer.from('x') }))).execute()
  return id
}

test('a new database has the group picture closed, and nobody in it', async () => {
  expect(await arePortraitsOpen(t.db)).toBe(false)
  expect(await t.db.selectFrom('portraits').selectAll().execute()).toEqual([])
})

test('0050 leaves the students, parents and switches of a school in use as they were, and the group picture closed', async () => {
  await to(BEFORE)
  await insertStudent(t.db, { email: 'mum@example.com', status: 'active' })
  await insertStudent(t.db, { email: 'mum@example.com', status: 'dropped' })
  await sql`insert into parent_sessions (token_hash, email, created_at, expires_at, last_used_at) values ('h', 'mum@example.com', now(), now(), now())`.execute(t.db)
  await sql`insert into switches (name, "on", updated_at) values ('square', false, now()), ('questionnaire', true, now())`.execute(t.db)
  const all = async () => ({
    students: await t.db.selectFrom('students').selectAll().orderBy('id').execute(),
    sessions: await t.db.selectFrom('parentSessions').selectAll().execute(),
    switches: await t.db.selectFrom('switches').selectAll().orderBy('name').execute(),
  })
  const before = await all()
  for (const name of [AFTER, BEFORE, AFTER]) {
    await to(name)
    expect(await all()).toEqual(before)
  }
  expect(await arePortraitsOpen(t.db)).toBe(false)
  expect(await t.db.selectFrom('portraits').selectAll().execute()).toEqual([])
})

test('a student has one waiting and one shown at most, a key once, and a picture is what its status says', async () => {
  const { id } = await insertStudent(t.db, { status: 'active' })
  const { id: other } = await insertStudent(t.db, { status: 'active' })
  const submitKey = randomUUID()
  await picture(id, 'waiting', { submitKey })
  await picture(id, 'shown', { token: 'mine' })
  await expect(picture(id, 'waiting')).rejects.toThrow(/portraits_waiting/)
  await expect(picture(id, 'shown')).rejects.toThrow(/portraits_shown/)
  await expect(picture(id, 'replaced', { submitKey })).rejects.toThrow(/portraits_key/)
  for (const status of ['rejected', 'withdrawn', 'removed', 'replaced', 'left'] as const) await picture(id, status)
  // Another student may use the same key, but no two pictures share a name.
  await picture(other, 'waiting', { submitKey })
  await expect(picture(other, 'shown', { token: 'mine' })).rejects.toThrow(/portraits_token/)
  await expect(picture(other, 'shown', { token: null })).rejects.toThrow(/portraits_shown_token/)
  await expect(picture(other, 'removed', { token: 'left behind' })).rejects.toThrow(/portraits_shown_token/)
  await expect(picture(other, 'shown', { endedAt: new Date() })).rejects.toThrow(/portraits_ended/)
  await expect(picture(other, 'removed', { endedAt: null })).rejects.toThrow(/portraits_ended/)
  await expect(picture(other, 'gone' as PortraitStatus)).rejects.toThrow(/portraits_status/)
})

test('what the READMEs give to clear the pictures of those who left, for an older version, does that and nothing else', async () => {
  const commands = ['README.md', 'README.en.md'].map((file) => /<<'SQL'\r?\n(begin;[\s\S]*?commit;)\r?\nSQL/.exec(readFileSync(file, 'utf8'))![1]!.replaceAll('\r', ''))
  expect(commands[1]).toBe(commands[0])

  const add = async (status: StudentStatus, queuedAt = LONG_AGO) => (await insertStudent(t.db, { status, createdAt: LONG_AGO, queuedAt })).id
  const kept: number[] = []
  for (const status of ['active', 'suspended', 'pending', 'waitlisted'] as const) {
    const id = await add(status)
    kept.push(await picture(id, 'shown'), await picture(id, 'waiting'))
  }
  const gone: number[] = []
  for (const status of ['dropped', 'expelled'] as const) {
    const id = await add(status)
    gone.push(await picture(id, 'shown'), await picture(id, 'waiting'))
  }
  // Came back since.
  gone.push(await picture(await add('active', new Date(Date.now() + 60_000)), 'shown'))
  const ended = await picture(await add('dropped'), 'rejected')

  const client = await connectTo(t.url)
  try {
    for (let i = 0; i < 2; i++) await client.query(commands[0]!)
  } finally {
    await client.end()
  }
  const rows = await t.db.selectFrom('portraits').select(['id', 'status', 'token']).orderBy('id').execute()
  expect(rows.filter((p) => p.status === 'left').map((p) => [p.id, p.token])).toEqual(gone.map((id) => [id, null]))
  expect(rows.find((p) => p.id === ended)!.status).toBe('rejected')
  const files = await t.db.selectFrom('portraitFiles').select('portraitId').distinct().orderBy('portraitId').execute()
  expect(files.map((f) => f.portraitId)).toEqual(kept)
})
