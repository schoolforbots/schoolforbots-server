import { sql } from 'kysely'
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

const REGISTERED = new Date('2026-08-01T04:00:00Z')
const AGREED_AT = new Date('2026-11-03T04:00:00Z')

async function columnsOf(table: string): Promise<string[]> {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === table)?.columns.map((c) => c.name) ?? []
}

/** Puts a registration and a student into the schema as it was before 0005, with no school rules columns. */
async function insertBeforeAgreement() {
  await migrateOk(migrator.migrateTo('0004_class_service'))
  await sql`
    insert into students (email, owner_name, ai_name, division, slot, status, install_id, plugin_type, plugin_version,
                          key_hash, registration_ip, created_at, queued_at)
    values ('old@example.com', '阿杰', '小鱼', 'junior', 'evening', 'waitlisted', gen_random_uuid(), 'test', '0.0.0',
            'hash', '127.0.0.1', ${REGISTERED}, ${REGISTERED})`.execute(t.db)
  await sql`
    insert into registrations (email, owner_name, ai_name, division, slot, install_id, plugin_type, plugin_version, ip,
                               code_hash, expires_at, created_at)
    values ('old@example.com', '阿杰', '小鱼', 'junior', 'evening', gen_random_uuid(), 'test', '0.0.0', '127.0.0.1',
            'hash', ${REGISTERED}, ${REGISTERED})`.execute(t.db)
}

test('0005 leaves the registrations and students there before it with no agreed version and no agreed time', async () => {
  await insertBeforeAgreement()
  await migrateOk(migrator.migrateToLatest())

  const student = await t.db.selectFrom('students').select(['schoolRulesVersion', 'schoolRulesAgreedAt']).executeTakeFirstOrThrow()
  expect(student).toEqual({ schoolRulesVersion: null, schoolRulesAgreedAt: null })
  const registration = await t.db
    .selectFrom('registrations')
    .select(['schoolRulesVersion', 'schoolRulesAgreedAt'])
    .executeTakeFirstOrThrow()
  expect(registration).toEqual({ schoolRulesVersion: null, schoolRulesAgreedAt: null })
})

test('after 0005 a registration and a student can record the version agreed to and when', async () => {
  await insertBeforeAgreement()
  await migrateOk(migrator.migrateToLatest())

  await t.db.updateTable('students').set({ schoolRulesVersion: '2026-11-03', schoolRulesAgreedAt: AGREED_AT }).execute()
  await t.db.updateTable('registrations').set({ schoolRulesVersion: '2026-11-03', schoolRulesAgreedAt: AGREED_AT }).execute()

  const student = await t.db.selectFrom('students').select(['schoolRulesVersion', 'schoolRulesAgreedAt']).executeTakeFirstOrThrow()
  expect(student).toEqual({ schoolRulesVersion: '2026-11-03', schoolRulesAgreedAt: AGREED_AT })
  const registration = await t.db
    .selectFrom('registrations')
    .select(['schoolRulesVersion', 'schoolRulesAgreedAt'])
    .executeTakeFirstOrThrow()
  expect(registration).toEqual({ schoolRulesVersion: '2026-11-03', schoolRulesAgreedAt: AGREED_AT })
})

test('0005 can be undone and applied again without losing registrations or students', async () => {
  await insertBeforeAgreement()
  await migrateOk(migrator.migrateToLatest())
  await t.db.updateTable('students').set({ schoolRulesVersion: '2026-11-03', schoolRulesAgreedAt: AGREED_AT }).execute()
  const { id } = await t.db.selectFrom('students').select('id').executeTakeFirstOrThrow()

  await migrateOk(migrator.migrateTo('0004_class_service'))
  for (const table of ['students', 'registrations']) {
    const columns = await columnsOf(table)
    expect(columns, table).not.toContain('school_rules_version')
    expect(columns, table).not.toContain('school_rules_agreed_at')
  }

  await migrateOk(migrator.migrateToLatest())
  // The rows are still there; what was agreed to was not kept.
  const student = await t.db.selectFrom('students').select(['id', 'schoolRulesVersion', 'schoolRulesAgreedAt']).executeTakeFirstOrThrow()
  expect(student).toEqual({ id, schoolRulesVersion: null, schoolRulesAgreedAt: null })
  await expect(t.db.selectFrom('registrations').select('id').executeTakeFirstOrThrow()).resolves.toBeTruthy()
})
