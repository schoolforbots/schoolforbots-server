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

async function llmCallColumns(): Promise<string[]> {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === 'llm_calls')?.columns.map((c) => c.name) ?? []
}

const AT = new Date('2026-11-04T04:00:00Z')

test('0009 gives old llm_calls rows 0 cached input tokens, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0008_admin_discipline'))
  expect(await llmCallColumns()).not.toContain('cached_input_tokens')
  await t.db
    .insertInto('llmCalls' as never)
    .values({ purpose: 'lesson', provider: 'p', model: 'm', input_tokens: 10, output_tokens: 2, cost_yuan: '0.000123', outcome: 'ok', ms: 5, created_at: AT } as never)
    .execute()

  await migrateOk(migrator.migrateToLatest())
  expect(await llmCallColumns()).toContain('cached_input_tokens')
  expect(await t.db.selectFrom('llmCalls').select(['inputTokens', 'cachedInputTokens']).execute()).toEqual([
    { inputTokens: 10, cachedInputTokens: 0 },
  ])

  await migrateOk(migrator.migrateTo('0008_admin_discipline'))
  expect(await llmCallColumns()).not.toContain('cached_input_tokens')
  expect(await t.db.selectFrom('llmCalls').select('inputTokens').execute()).toEqual([{ inputTokens: 10 }])

  await migrateOk(migrator.migrateToLatest())
  expect(await llmCallColumns()).toContain('cached_input_tokens')
})
