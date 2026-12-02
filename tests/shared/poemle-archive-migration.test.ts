import { Migrator } from 'kysely/migration'
import { sql } from 'kysely'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'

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

const ARCHIVED = ['archived_players', 'archived_solvers', 'archived_top', 'archived_at']

async function dayColumns() {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === 'poemle_days')?.columns ?? []
}

/** A day's line as a version from before 0037 writes it, naming none of the new columns. */
const oldDay = (date: string) =>
  sql`insert into poemle_days (date, sentence, answer, title, author, created_at)
      values (${date}, '白日依山尽，黄河入海流', '白日依山尽黄河入海流', '登鹳雀楼', '王之涣', now())`.execute(t.db)

test('0037 gives the Poemle days nullable columns for their kept results, which an older version need not write, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0036_chain_line_hidden'))
  await oldDay('2026-08-01')

  await migrateOk(migrator.migrateToLatest())
  const columns = (await dayColumns()).filter((c) => ARCHIVED.includes(c.name))
  expect(columns.map((c) => [c.name, c.isNullable]).sort()).toEqual(ARCHIVED.map((n) => [n, true]).sort())
  await oldDay('2026-08-02')
  expect(await t.db.selectFrom('poemleDays').select(['date', 'archivedAt']).orderBy('date').execute()).toEqual([
    { date: '2026-08-01', archivedAt: null },
    { date: '2026-08-02', archivedAt: null },
  ])

  // All four together, or none.
  await expect(t.db.updateTable('poemleDays').set({ archivedPlayers: 1 }).where('date', '=', '2026-08-01').execute()).rejects.toThrow(
    /poemle_days_archived_together/,
  )
  await t.db
    .updateTable('poemleDays')
    .set({ archivedPlayers: 0, archivedSolvers: 0, archivedTop: '[]', archivedAt: new Date() })
    .where('date', '=', '2026-08-01')
    .execute()

  await migrateOk(migrator.migrateTo('0036_chain_line_hidden'))
  expect((await dayColumns()).map((c) => c.name)).not.toContain('archived_at')
  await migrateOk(migrator.migrateToLatest())
  expect((await dayColumns()).map((c) => c.name)).toContain('archived_at')
})
