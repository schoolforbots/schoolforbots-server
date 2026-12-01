import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator
beforeEach(async () => {
  t = await createTestDb({ migrate: false })
  migrator = new Migrator({ db: t.db, provider })
})
afterEach(async () => {
  await t.destroy()
})

const AT = new Date('2026-11-04T04:00:00Z')
const record = (studentId: number, kind: string) =>
  t.db
    .insertInto('disciplineRecords')
    .values({ studentId, sessionId: null, kind: kind as never, detail: '{}', matchedTerm: null, createdAt: AT, revokedAt: null })
    .execute()

test('0008 lets a record be a withdrawal or a penalty lift, and still refuses any other kind', async () => {
  expect((await migrator.migrateTo('0007_llm')).error).toBeUndefined()
  const { id } = await insertStudent(t.db)
  await expect(record(id, 'withdrawal')).rejects.toThrow(/discipline_records_kind_check/)
  await record(id, 'suspension')

  expect((await migrator.migrateToLatest()).error).toBeUndefined()
  await record(id, 'withdrawal')
  await record(id, 'penalty_lift')
  await expect(record(id, 'bogus')).rejects.toThrow(/discipline_records_kind_check/)
})

test('0008 down removes the two kinds and puts the old check back', async () => {
  expect((await migrator.migrateToLatest()).error).toBeUndefined()
  const { id } = await insertStudent(t.db)
  await record(id, 'withdrawal')
  await record(id, 'penalty_lift')
  await record(id, 'expulsion')

  expect((await migrator.migrateTo('0007_llm')).error).toBeUndefined()
  const kinds = await t.db.selectFrom('disciplineRecords').select('kind').execute()
  expect(kinds).toEqual([{ kind: 'expulsion' }])
  await expect(record(id, 'withdrawal')).rejects.toThrow(/discipline_records_kind_check/)
})
