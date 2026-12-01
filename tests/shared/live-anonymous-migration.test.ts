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

test('0022 gives students a live_anonymous that is false, for those there already too, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0020_self_intro'))
  expect((await studentColumns()).map((c) => c.name)).not.toContain('live_anonymous')
  const { id } = await insertStudent(t.db, { status: 'active' })

  await migrateOk(migrator.migrateToLatest())
  const column = (await studentColumns()).find((c) => c.name === 'live_anonymous')
  expect(column).toMatchObject({ dataType: 'bool', isNullable: false, hasDefaultValue: true })
  expect(await t.db.selectFrom('students').select(['id', 'liveAnonymous']).execute()).toEqual([{ id, liveAnonymous: false }])

  await migrateOk(migrator.migrateTo('0020_self_intro'))
  expect((await studentColumns()).map((c) => c.name)).not.toContain('live_anonymous')
  expect(await t.db.selectFrom('students').select('id').execute()).toEqual([{ id }])

  await migrateOk(migrator.migrateToLatest())
  expect((await studentColumns()).map((c) => c.name)).toContain('live_anonymous')
})
