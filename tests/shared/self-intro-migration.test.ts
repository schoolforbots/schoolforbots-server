import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator

beforeEach(async () => {
  t = await createTestDb()
  migrator = new Migrator({ db: t.db, provider })
})

afterEach(async () => {
  await t.destroy()
})

async function migrateOk(run: Promise<{ error?: unknown }>) {
  const { error } = await run
  expect(error).toBeUndefined()
}

const intros = () =>
  t.db.selectFrom('students').select(['id', 'intro', 'introClassId', 'introAttempts', 'introAttemptsOn']).orderBy('id').execute()

test('0020 counts a member who was in a session of their class as introduced there, and nobody else', async () => {
  await migrateOk(migrator.migrateTo('0019_broadcasts'))
  const classId = await insertClass(t.db, { division: 'junior', slot: 'evening', classNo: 1 })
  const other = await insertClass(t.db, { division: 'junior', slot: 'evening', classNo: 2 })
  const seen = await insertStudent(t.db, { status: 'active', classId })
  const placed = await insertStudent(t.db, { status: 'active', classId })
  // Was in a session of the other class, and has moved here since.
  const moved = await insertStudent(t.db, { status: 'active', classId })
  const waiting = await insertStudent(t.db, { status: 'pending' })
  await insertSession(t.db, {
    classId,
    date: '2026-11-02',
    kind: 'study',
    startsAt: new Date('2026-11-02T12:00:00Z'),
    endsAt: new Date('2026-11-02T12:30:00Z'),
    members: [{ studentId: seen.id, displayName: 'x' }],
  })
  await insertSession(t.db, {
    classId: other,
    date: '2026-11-02',
    kind: 'study',
    startsAt: new Date('2026-11-02T12:00:00Z'),
    endsAt: new Date('2026-11-02T12:30:00Z'),
    members: [{ studentId: moved.id, displayName: 'y' }],
  })

  await migrateOk(migrator.migrateTo('0020_self_intro'))
  const empty = { intro: null, introAttempts: 0, introAttemptsOn: null }
  expect(await intros()).toEqual([
    { id: seen.id, introClassId: classId, ...empty },
    { id: placed.id, introClassId: null, ...empty },
    { id: moved.id, introClassId: null, ...empty },
    { id: waiting.id, introClassId: null, ...empty },
  ])
})

test('0020 goes down and up again', async () => {
  await migrateOk(migrator.migrateTo('0020_self_intro'))
  await migrateOk(migrator.migrateTo('0019_broadcasts'))
  const columns = await t.db.introspection.getTables()
  const students = columns.find((c) => c.name === 'students')
  expect(students?.columns.map((c) => c.name)).not.toContain('intro')
  await migrateOk(migrator.migrateTo('0020_self_intro'))
})
