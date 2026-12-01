import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'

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

async function insertMessage(values: { sessionId: number | null; classId: number | null; place?: 'square' | null; senderId: number }) {
  await t.db
    .insertInto('messages')
    .values({
      ...values,
      kind: 'chat',
      conversationId: null,
      recipientId: null,
      text: '你好',
      moderation: null,
      matchedTerm: null,
      delivered: true,
      ip: null,
      pluginType: 'dsh',
      pluginVersion: '0.8.0',
      createdAt: new Date(),
    })
    .execute()
}

test('0023 lets a line have a place instead of a session and a class, never both nor neither, and can be undone', async () => {
  await migrateOk(migrator.migrateTo('0022_live_anonymous'))
  const { id } = await insertStudent(t.db, { status: 'active' })
  const classId = await insertClass(t.db, { classNo: 1 })
  const sessionId = await insertSession(t.db, { classId, date: '2026-11-02', startsAt: new Date(), endsAt: new Date() })

  await migrateOk(migrator.migrateToLatest())
  const place = (await columns('messages')).find((c) => c.name === 'place')
  expect(place).toMatchObject({ dataType: 'text', isNullable: true })
  expect((await columns('messages')).find((c) => c.name === 'session_id')).toMatchObject({ isNullable: true })

  await insertMessage({ sessionId: null, classId: null, place: 'square', senderId: id })
  await expect(insertMessage({ sessionId: null, classId: null, place: null, senderId: id })).rejects.toThrow('messages_session_or_place')
  await insertMessage({ sessionId, classId, senderId: id })
  await expect(insertMessage({ sessionId, classId, place: 'square', senderId: id })).rejects.toThrow('messages_session_or_place')

  // Undone, the lines said on the square go: they have no session to keep them by.
  await migrateOk(migrator.migrateTo('0022_live_anonymous'))
  expect((await columns('messages')).map((c) => c.name)).not.toContain('place')
  expect((await t.db.selectFrom('messages').select('sessionId').execute()).every((m) => m.sessionId !== null)).toBe(true)
  await migrateOk(migrator.migrateToLatest())
})

test('0024 gives students a square_enabled that is false, for those there already too, and can be undone', async () => {
  await migrateOk(migrator.migrateTo('0023_square_messages'))
  const { id } = await insertStudent(t.db, { status: 'active' })
  await migrateOk(migrator.migrateToLatest())
  expect((await columns('students')).find((c) => c.name === 'square_enabled')).toMatchObject({
    dataType: 'bool',
    isNullable: false,
    hasDefaultValue: true,
  })
  expect(await t.db.selectFrom('students').select(['id', 'squareEnabled']).execute()).toEqual([{ id, squareEnabled: false }])
  await migrateOk(migrator.migrateTo('0023_square_messages'))
  expect((await columns('students')).map((c) => c.name)).not.toContain('square_enabled')
  await migrateOk(migrator.migrateToLatest())
})
