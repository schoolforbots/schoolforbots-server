import { Migrator } from 'kysely/migration'
import { sql } from 'kysely'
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

const tableNames = async () => (await t.db.introspection.getTables()).map((x) => x.name)

test('0037 adds the wall notes and how far each student read, two new tables, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0036_poemle_day_archive'))
  expect(await tableNames()).not.toContain('wall_notes')

  await migrateOk(migrator.migrateToLatest())
  expect(await tableNames()).toEqual(expect.arrayContaining(['wall_notes', 'wall_reads']))
  const s = await insertStudent(t.db)
  await sql`insert into wall_notes (wall_id, student_id, text, created_at) values ('school', ${s.id}, '你好', now())`.execute(t.db)
  // Only the four walls.
  await expect(sql`insert into wall_notes (wall_id, student_id, text, created_at) values ('other', ${s.id}, '你好', now())`.execute(t.db)).rejects.toThrow(
    /check/,
  )
  // Taken down with who and why, or not at all.
  await expect(sql`update wall_notes set removed_at = now()`.execute(t.db)).rejects.toThrow(/wall_notes_removed_together/)
  await sql`update wall_notes set removed_at = now(), removed_by = 'cs1', removed_reason = '测试'`.execute(t.db)
  await sql`insert into wall_reads (student_id, wall_id, read_up_to, updated_at) values (${s.id}, 'school', 1, now())`.execute(t.db)

  await migrateOk(migrator.migrateTo('0036_poemle_day_archive'))
  expect(await tableNames()).not.toContain('wall_notes')
  expect(await tableNames()).not.toContain('wall_reads')
  await migrateOk(migrator.migrateToLatest())
})
