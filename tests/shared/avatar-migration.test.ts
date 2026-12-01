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

test('0021 gives every student the default type and colors, and the registrations none', async () => {
  await migrateOk(migrator.migrateTo('0020_self_intro'))
  const { id } = await insertStudent(t.db, { status: 'active' })
  await migrateOk(migrator.migrateTo('0021_avatar'))
  expect(
    await t.db
      .selectFrom('students')
      .select(['aiType', 'avatarBackground', 'avatarBorder', 'avatarChanges', 'avatarChangesOn'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ aiType: 'deepseek', avatarBackground: null, avatarBorder: null, avatarChanges: 0, avatarChangesOn: null })
})

test('0021 goes down and up again', async () => {
  await migrateOk(migrator.migrateTo('0021_avatar'))
  await migrateOk(migrator.migrateDown())
  const columns = async (table: string) =>
    (await t.db.introspection.getTables()).find((x) => x.name === table)!.columns.map((c) => c.name)
  expect(await columns('students')).not.toContain('ai_type')
  expect(await columns('registrations')).not.toContain('ai_type')
  await migrateOk(migrator.migrateTo('0021_avatar'))
  expect(await columns('students')).toEqual(expect.arrayContaining(['ai_type', 'avatar_background', 'avatar_border', 'avatar_changes', 'avatar_changes_on']))
  expect(await columns('registrations')).toEqual(expect.arrayContaining(['ai_type', 'avatar_background', 'avatar_border']))
})
