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

async function columns(table: string) {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === table)?.columns ?? []
}

test('0042 gives students a weekend_study that is true, for those there already too, and can be undone', async () => {
  await migrateOk(migrator.migrateTo('0041_lesson_subjects'))
  const { id } = await insertStudent(t.db, { status: 'active' })
  await migrateOk(migrator.migrateToLatest())
  expect((await columns('students')).find((c) => c.name === 'weekend_study')).toMatchObject({
    dataType: 'bool',
    isNullable: false,
    hasDefaultValue: true,
  })
  expect(await t.db.selectFrom('students').select(['id', 'weekendStudy']).execute()).toEqual([{ id, weekendStudy: true }])

  // A version that does not know the column writes students as before, and they go to the weekend study halls.
  const { id: newer } = await insertStudent(t.db, { status: 'active' })
  expect(await t.db.selectFrom('students').select('weekendStudy').where('id', '=', newer).executeTakeFirstOrThrow()).toEqual({
    weekendStudy: true,
  })

  await migrateOk(migrator.migrateTo('0041_lesson_subjects'))
  expect((await columns('students')).map((c) => c.name)).not.toContain('weekend_study')
  await migrateOk(migrator.migrateToLatest())
})
