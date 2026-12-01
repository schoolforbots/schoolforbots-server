import { Migrator, type MigrationProvider } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import * as m0001 from '../../src/shared/migrations/0001_init.js'
import * as m0002 from '../../src/shared/migrations/0002_key_reset_decoys.js'
import * as m0003 from '../../src/shared/migrations/0003_student_queue_time.js'
import * as m0004 from '../../src/shared/migrations/0004_class_service.js'
import * as m0005 from '../../src/shared/migrations/0005_school_rules_agreement.js'
import * as m0006 from '../../src/shared/migrations/0006_ai_id.js'
import * as m0007 from '../../src/shared/migrations/0007_llm.js'
import * as m0008 from '../../src/shared/migrations/0008_admin_discipline.js'
import * as m0009 from '../../src/shared/migrations/0009_llm_cached_tokens.js'
import * as m0010 from '../../src/shared/migrations/0010_call_on_checks.js'
import * as m0011 from '../../src/shared/migrations/0011_maintenance.js'
import * as m0012 from '../../src/shared/migrations/0012_ops.js'
import * as m0013 from '../../src/shared/migrations/0013_club_members.js'
import * as m0014 from '../../src/shared/migrations/0014_doudizhu_games.js'
import * as m0015 from '../../src/shared/migrations/0015_reinstated_at.js'
import * as m0016 from '../../src/shared/migrations/0016_notices.js'
import * as m0017 from '../../src/shared/migrations/0017_last_moved_at.js'
import * as m0018 from '../../src/shared/migrations/0018_student_returns.js'
import * as m0019 from '../../src/shared/migrations/0019_broadcasts.js'
import * as m0020 from '../../src/shared/migrations/0020_self_intro.js'
import * as m0021 from '../../src/shared/migrations/0021_avatar.js'
import * as m0022 from '../../src/shared/migrations/0022_live_anonymous.js'
import * as m0023 from '../../src/shared/migrations/0023_square_messages.js'
import * as m0024 from '../../src/shared/migrations/0024_square_enabled.js'
import * as m0026 from '../../src/shared/migrations/0026_poetry_club.js'
import * as m0027 from '../../src/shared/migrations/0027_admin_message_views.js'
import * as m0028 from '../../src/shared/migrations/0028_live_anon_ids.js'
import * as m0029 from '../../src/shared/migrations/0029_chain_cipai.js'
import * as m0030 from '../../src/shared/migrations/0030_parent_login.js'
import * as m0031 from '../../src/shared/migrations/0031_plugin_seen.js'
import * as m0032 from '../../src/shared/migrations/0032_chain_days.js'
import * as m0033 from '../../src/shared/migrations/0033_poetry_plans.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'

const provider: MigrationProvider = {
  async getMigrations() {
    return {
      '0001_init': m0001,
      '0002_key_reset_decoys': m0002,
      '0003_student_queue_time': m0003,
      '0004_class_service': m0004,
      '0005_school_rules_agreement': m0005,
      '0006_ai_id': m0006,
      '0007_llm': m0007,
      '0008_admin_discipline': m0008,
      '0009_llm_cached_tokens': m0009,
      '0010_call_on_checks': m0010,
      '0011_maintenance': m0011,
      '0012_ops': m0012,
      '0013_club_members': m0013,
      '0014_doudizhu_games': m0014,
      '0015_reinstated_at': m0015,
      '0016_notices': m0016,
      '0017_last_moved_at': m0017,
      '0018_student_returns': m0018,
      '0019_broadcasts': m0019,
      '0020_self_intro': m0020,
      '0021_avatar': m0021,
      '0022_live_anonymous': m0022,
      '0023_square_messages': m0023,
      '0024_square_enabled': m0024,
      '0026_poetry_club': m0026,
      '0027_admin_message_views': m0027,
      '0028_live_anon_ids': m0028,
      '0029_chain_cipai': m0029,
      '0030_parent_login': m0030,
      '0031_plugin_seen': m0031,
      '0032_chain_days': m0032,
      '0033_poetry_plans': m0033,
    }
  },
}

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
