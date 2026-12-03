import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator

beforeEach(async () => {
  t = await createTestDb({ migrate: false })
  migrator = new Migrator({ db: t.db, provider })
})

afterEach(async () => {
  await t.destroy()
})

async function migrateOk(run: Promise<{ error?: unknown }>) {
  const { error } = await run
  expect(error).toBeUndefined()
}

async function columns(table: string): Promise<string[]> {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === table)?.columns.map((c) => c.name) ?? []
}

test('0010 gives old lessons and versions no call-on reminders, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0009_llm_cached_tokens'))
  expect(await columns('lessons')).not.toContain('call_on_checks')
  expect(await columns('lesson_versions')).not.toContain('call_on_checks')
  await t.db
    .insertInto('lessons' as never)
    .values({ date: '2026-11-04', division: 'junior', subject: '科学', title: '课', segments: '[]', created_at: new Date() } as never)
    .execute()
  await t.db
    .insertInto('lessonVersions' as never)
    .values({ lesson_id: 1, version: 1, content: '{}', change: 'generate', created_at: new Date() } as never)
    .execute()

  await migrateOk(migrator.migrateToLatest())
  expect(await t.db.selectFrom('lessons').select('callOnChecks').execute()).toEqual([{ callOnChecks: [] }])
  expect(await t.db.selectFrom('lessonVersions').select('callOnChecks').execute()).toEqual([{ callOnChecks: [] }])

  await migrateOk(migrator.migrateTo('0009_llm_cached_tokens'))
  expect(await columns('lessons')).not.toContain('call_on_checks')
  expect(await columns('lesson_versions')).not.toContain('call_on_checks')
  expect(await t.db.selectFrom('lessons').select('title').execute()).toEqual([{ title: '课' }])

  await migrateOk(migrator.migrateToLatest())
  expect(await columns('lessons')).toContain('call_on_checks')
  expect(await columns('lesson_versions')).toContain('call_on_checks')
})
