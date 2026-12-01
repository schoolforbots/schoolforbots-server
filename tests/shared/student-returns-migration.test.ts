import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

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

const REGISTERED = new Date('2026-08-01T04:00:00Z')
const BACK = new Date('2026-10-01T04:00:00Z')

const returns = () =>
  t.db.selectFrom('studentReturns').select(['studentId', 'kind', 'previousStudentId', 'sameIp', 'at']).orderBy('id').execute()

test('0018 records each student who re-enrolled before it once, at the last re-enroll, and nobody else', async () => {
  await migrateOk(migrator.migrateTo('0017_last_moved_at'))
  const back = await insertStudent(t.db, { status: 'pending', createdAt: REGISTERED, queuedAt: BACK })
  await insertStudent(t.db, { status: 'active', createdAt: REGISTERED, queuedAt: REGISTERED })
  await insertStudent(t.db, { status: 'dropped', createdAt: REGISTERED, queuedAt: REGISTERED })

  await migrateOk(migrator.migrateToLatest())

  expect(await returns()).toEqual([{ studentId: back.id, kind: 're_enroll', previousStudentId: null, sameIp: null, at: BACK }])
})

test('a re-enroll has no previous student, and a new student has one and says whether the address was the same', async () => {
  const gone = await insertStudent(t.db, { status: 'dropped' })
  const { id } = await insertStudent(t.db, { status: 'pending' })
  const insert = (values: Record<string, unknown>) =>
    t.db.insertInto('studentReturns').values({ studentId: id, at: BACK, ...values } as never).execute()

  await insert({ kind: 're_enroll' })
  await insert({ kind: 'new_student', previousStudentId: gone.id, sameIp: false })
  await expect(insert({ kind: 're_enroll', previousStudentId: gone.id })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', previousStudentId: gone.id })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', sameIp: true })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'came_back' })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', previousStudentId: 999_999, sameIp: true })).rejects.toThrow(/foreign key/)
})

test('0018 can be undone and applied again', async () => {
  await insertStudent(t.db, { status: 'pending', createdAt: REGISTERED, queuedAt: BACK })
  await migrateOk(migrator.migrateTo('0017_last_moved_at'))
  const tables = await t.db.introspection.getTables()
  expect(tables.map((table) => table.name)).not.toContain('student_returns')

  await migrateOk(migrator.migrateToLatest())
  expect(await returns()).toHaveLength(1)
})
