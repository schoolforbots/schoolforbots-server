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

test('0019 adds the broadcasts table and its sequence, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0018_student_returns'))
  const names = async () => (await t.db.introspection.getTables()).map((x) => x.name)
  expect(await names()).not.toContain('broadcasts')

  await migrateOk(migrator.migrateToLatest())
  expect(await names()).toContain('broadcasts')
  await t.db.insertInto('broadcasts').values({ title: '一条', createdAt: new Date() }).execute()
  // A published broadcast needs its seq and time; classes and divisions do not go together.
  await expect(
    t.db.insertInto('broadcasts').values({ title: '坏的', status: 'published', createdAt: new Date() }).execute(),
  ).rejects.toThrow()
  await expect(
    t.db.insertInto('broadcasts').values({ title: '坏的', divisions: ['junior'], classIds: [1], createdAt: new Date() }).execute(),
  ).rejects.toThrow()

  await migrateOk(migrator.migrateTo('0018_student_returns'))
  expect(await names()).not.toContain('broadcasts')
  await migrateOk(migrator.migrateToLatest())
  expect(await names()).toContain('broadcasts')
})
