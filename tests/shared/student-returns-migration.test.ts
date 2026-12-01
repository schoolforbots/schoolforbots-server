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
import { insertStudent } from '../helpers/factories.js'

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
const BACK = new Date('2026-10-01T04:00:00Z')

const returns = () =>
  t.db.selectFrom('studentReturns').select(['studentId', 'kind', 'previousStudentId', 'sameIp', 'at']).orderBy('id').execute()

test('0018 records each student who re-enrolled before it once, at the last re-enroll, and nobody else', async () => {
  await migrateOk(migrator.migrateTo('0017_last_moved_at'))
  const back = await insertStudent(t.db, { status: 'pending', createdAt: REGISTERED, queuedAt: BACK })
  await insertStudent(t.db, { status: 'active', createdAt: REGISTERED, queuedAt: REGISTERED })
  await insertStudent(t.db, { status: 'dropped', createdAt: REGISTERED, queuedAt: REGISTERED })

  await migrateOk(migrator.migrateToLatest())

  expect(await returns()).toEqual([{ studentId: back.id, kind: 're_enroll', previousStudentId: null, sameIp: null, at: BACK }])
})

test('a re-enroll has no previous student, and a new student has one and says whether the address was the same', async () => {
  const gone = await insertStudent(t.db, { status: 'dropped' })
  const { id } = await insertStudent(t.db, { status: 'pending' })
  const insert = (values: Record<string, unknown>) =>
    t.db.insertInto('studentReturns').values({ studentId: id, at: BACK, ...values } as never).execute()

  await insert({ kind: 're_enroll' })
  await insert({ kind: 'new_student', previousStudentId: gone.id, sameIp: false })
  await expect(insert({ kind: 're_enroll', previousStudentId: gone.id })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', previousStudentId: gone.id })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', sameIp: true })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'came_back' })).rejects.toThrow(/student_returns_kind_check/)
  await expect(insert({ kind: 'new_student', previousStudentId: 999_999, sameIp: true })).rejects.toThrow(/foreign key/)
})

test('0018 can be undone and applied again', async () => {
  await insertStudent(t.db, { status: 'pending', createdAt: REGISTERED, queuedAt: BACK })
  await migrateOk(migrator.migrateTo('0017_last_moved_at'))
  const tables = await t.db.introspection.getTables()
  expect(tables.map((table) => table.name)).not.toContain('student_returns')

  await migrateOk(migrator.migrateToLatest())
  expect(await returns()).toHaveLength(1)
})
