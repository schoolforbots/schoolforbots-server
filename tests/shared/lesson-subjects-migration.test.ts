import { Migrator } from 'kysely/migration'
import { sql } from 'kysely'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertLesson } from '../helpers/factories.js'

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

const tableNames = async () => (await t.db.introspection.getTables()).map((x) => x.name)

test('0041 adds lesson_subjects and the subject change of a version, keeps what the old version writes, and can be undone', async () => {
  await migrateOk(migrator.migrateTo('0040_playground_draws'))
  expect(await tableNames()).not.toContain('lesson_subjects')
  const lessonId = await insertLesson(t.db, { date: '2026-11-05' })
  const version = (n: number, change: string) =>
    sql`insert into lesson_versions (lesson_id, version, content, change, created_at)
        values (${lessonId}, ${n}, '{}', ${change}, now())`
  await version(1, 'generate').execute(t.db)
  await expect(version(2, 'subject').execute(t.db)).rejects.toThrow(/check/)

  await migrateOk(migrator.migrateToLatest())
  expect(await tableNames()).toContain('lesson_subjects')
  const subject = (division: string, text: string) =>
    sql`insert into lesson_subjects (date, division, subject, created_at) values ('2026-11-05', ${division}, ${text}, now())`
  await subject('junior', '自然').execute(t.db)
  await expect(subject('junior', '人文').execute(t.db)).rejects.toThrow(/lesson_subjects_pkey/)
  await expect(subject('nursery', '人文').execute(t.db)).rejects.toThrow()
  // What the old version writes, and the new change.
  await version(2, 'edit').execute(t.db)
  await version(3, 'subject').execute(t.db)
  await expect(version(4, 'shuffle').execute(t.db)).rejects.toThrow(/check/)

  // Undone: the subject change is an edit again.
  await migrateOk(migrator.migrateTo('0040_playground_draws'))
  expect(await tableNames()).not.toContain('lesson_subjects')
  const left = await sql<{ change: string }>`select change from lesson_versions order by version`.execute(t.db)
  expect(left.rows.map((r) => r.change)).toEqual(['generate', 'edit', 'edit'])
  await migrateOk(migrator.migrateToLatest())
})
