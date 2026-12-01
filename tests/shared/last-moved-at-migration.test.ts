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

async function studentColumns() {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === 'students')?.columns ?? []
}

test('0017 gives students a last_moved_at that may be null, null for those there already, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0016_notices'))
  expect((await studentColumns()).map((c) => c.name)).not.toContain('last_moved_at')
  const { id } = await insertStudent(t.db, { status: 'active' })

  await migrateOk(migrator.migrateToLatest())
  const column = (await studentColumns()).find((c) => c.name === 'last_moved_at')
  expect(column).toMatchObject({ dataType: 'timestamptz', isNullable: true, hasDefaultValue: false })
  expect(await t.db.selectFrom('students').select(['id', 'lastMovedAt']).execute()).toEqual([{ id, lastMovedAt: null }])

  await migrateOk(migrator.migrateTo('0016_notices'))
  expect((await studentColumns()).map((c) => c.name)).not.toContain('last_moved_at')
  expect(await t.db.selectFrom('students').select('id').execute()).toEqual([{ id }])

  await migrateOk(migrator.migrateToLatest())
  expect((await studentColumns()).map((c) => c.name)).toContain('last_moved_at')
})
