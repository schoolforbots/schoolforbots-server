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
import { insertClass, insertLesson, insertSession, insertStudent } from '../helpers/factories.js'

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

const AT = new Date('2026-11-04T04:00:00Z')
const HOURS = { startsAt: AT, endsAt: new Date('2026-11-04T04:30:00Z') }

async function tableNames(): Promise<string[]> {
  return (await t.db.introspection.getTables()).map((x) => x.name)
}

async function columnsOf(table: string): Promise<string[]> {
  const tables = await t.db.introspection.getTables()
  return tables.find((x) => x.name === table)?.columns.map((c) => c.name) ?? []
}

const NEW_TABLES = [
  'lesson_versions',
  'lesson_topics',
  'lesson_generation',
  'llm_calls',
  'budget_notices',
  'switches',
  'switch_changes',
  'moderation_exclusions',
  'weekly_reviews',
  'admin_sessions',
  'teacher_line_blocks',
]

test('0007 adds the tables and columns, and leaves existing lessons and attendance with their defaults', async () => {
  await migrateOk(migrator.migrateTo('0006_ai_id'))
  const classId = await insertClass(t.db, { classNo: 1 })
  const lessonId = await insertLesson(t.db, { date: '2026-11-04', callOnQuestions: null })
  const sessionId = await insertSession(t.db, { classId, date: '2026-11-04', lessonId, ...HOURS })
  const { id: studentId } = await insertStudent(t.db, { classId })
  await sql`insert into attendance (session_id, student_id, first_seen_at) values (${sessionId}, ${studentId}, ${AT})`.execute(t.db)

  await migrateOk(migrator.migrateToLatest())

  expect(await tableNames()).toEqual(expect.arrayContaining(NEW_TABLES))
  const lesson = await t.db.selectFrom('lessons').selectAll().where('id', '=', lessonId).executeTakeFirstOrThrow()
  expect(lesson).toMatchObject({
    callOnQuestions: null,
    topic: null,
    source: 'import',
    flags: [],
    falsePositives: [],
    version: 1,
    updatedAt: null,
  })
  expect(await t.db.selectFrom('attendance').select('connections').executeTakeFirstOrThrow()).toEqual({ connections: 1 })
})

test('the new tables take rows and refuse what their checks and unique keys forbid', async () => {
  await migrateOk(migrator.migrateToLatest())
  const classId = await insertClass(t.db, { classNo: 1 })
  const sessionId = await insertSession(t.db, { classId, date: '2026-11-04', ...HOURS })

  // A version of a lesson that no longer exists: there is no foreign key to lessons.
  await t.db
    .insertInto('lessonVersions')
    .values({
      lessonId: 999,
      version: 1,
      content: JSON.stringify({ title: 't', subject: 's', segments: [], callOnQuestions: null }),
      change: 'generate',
      segmentIndex: null,
      reason: null,
      createdAt: AT,
    })
    .execute()
  await expect(
    t.db
      .insertInto('lessonVersions')
      .values({ lessonId: 999, version: 2, content: '{}', change: 'bogus' as never, segmentIndex: null, reason: null, createdAt: AT })
      .execute(),
  ).rejects.toThrow(/lesson_versions_change_check/)

  await t.db.insertInto('lessonTopics').values({ date: '2026-11-05', division: 'junior', topic: '光', createdAt: AT }).execute()
  await expect(
    t.db.insertInto('lessonTopics').values({ date: '2026-11-05', division: 'junior', topic: '热', createdAt: AT }).execute(),
  ).rejects.toThrow(/lesson_topics_date_division/)
  await t.db
    .insertInto('lessonGeneration')
    .values({ date: '2026-11-05', division: 'junior', attempts: 1, firstFailedAt: AT, lastFailedAt: AT, lastError: 'x' })
    .execute()
  await expect(
    t.db
      .insertInto('lessonGeneration')
      .values({ date: '2026-11-05', division: 'junior', attempts: 2, firstFailedAt: AT, lastFailedAt: AT, lastError: 'y' })
      .execute(),
  ).rejects.toThrow(/lesson_generation_date_division/)

  await t.db
    .insertInto('llmCalls')
    .values({ purpose: 'lesson', provider: 'p', model: 'm', inputTokens: 1, outputTokens: 2, costYuan: '0.000123', outcome: 'ok', ms: 5, createdAt: AT })
    .execute()
  expect(await t.db.selectFrom('llmCalls').select('costYuan').executeTakeFirstOrThrow()).toEqual({ costYuan: '0.000123' })
  await expect(
    t.db
      .insertInto('llmCalls')
      .values({ purpose: 'lesson', provider: 'p', model: 'm', inputTokens: 1, outputTokens: 2, costYuan: 0, outcome: 'meh' as never, ms: 5, createdAt: AT })
      .execute(),
  ).rejects.toThrow(/llm_calls_outcome_check/)

  await t.db.insertInto('budgetNotices').values({ month: '2026-11', notifiedAt: AT }).execute()
  await expect(t.db.insertInto('budgetNotices').values({ month: '2026-11', notifiedAt: AT }).execute()).rejects.toThrow()
  await t.db.insertInto('switches').values({ name: 'teacherLlm', on: true, updatedAt: AT }).execute()
  await t.db.insertInto('switchChanges').values({ name: 'teacherLlm', on: false, createdAt: AT }).execute()

  await t.db.insertInto('moderationExclusions').values({ kind: 'word', value: '白菜', createdAt: AT }).execute()
  await expect(
    t.db.insertInto('moderationExclusions').values({ kind: 'word', value: '白菜', createdAt: AT }).execute(),
  ).rejects.toThrow(/moderation_exclusions_kind_value/)
  await expect(
    t.db.insertInto('moderationExclusions').values({ kind: 'regex' as never, value: 'a', createdAt: AT }).execute(),
  ).rejects.toThrow(/moderation_exclusions_kind_check/)

  await t.db.insertInto('weeklyReviews').values({ weekStart: '2026-11-02', stats: '{}', suggestions: '[]', createdAt: AT }).execute()
  await t.db.insertInto('adminSessions').values({ tokenHash: 'h', expiresAt: AT, createdAt: AT }).execute()

  await t.db.insertInto('teacherLineBlocks').values({ sessionId, purpose: 'answer', layer: 'word_list', createdAt: AT }).execute()
  await expect(
    t.db.insertInto('teacherLineBlocks').values({ sessionId, purpose: 'chat' as never, layer: 'word_list', createdAt: AT }).execute(),
  ).rejects.toThrow(/teacher_line_blocks_purpose_check/)
  await expect(
    t.db.insertInto('teacherLineBlocks').values({ sessionId, purpose: 'answer', layer: 'third' as never, createdAt: AT }).execute(),
  ).rejects.toThrow(/teacher_line_blocks_layer_check/)
  expect(await columnsOf('teacher_line_blocks')).not.toContain('text')

  await expect(
    t.db.insertInto('lessons').values({ date: '2026-11-06', division: 'junior', subject: 's', title: 't', segments: '[]', source: 'other' as never, approvedAt: null, createdAt: AT, callOnQuestions: null, topic: null, updatedAt: null }).execute(),
  ).rejects.toThrow(/lessons_source_check/)
})

test('a message can be blocked by the second layer, and 0007 can be undone and applied again', async () => {
  await migrateOk(migrator.migrateToLatest())
  const classId = await insertClass(t.db, { classNo: 1 })
  const sessionId = await insertSession(t.db, { classId, date: '2026-11-04', ...HOURS })
  const { id: studentId } = await insertStudent(t.db, { classId })
  const message = (moderation: string) => sql`
    insert into messages (session_id, class_id, kind, sender_id, text, moderation, delivered, plugin_type, plugin_version, created_at)
    values (${sessionId}, ${classId}, 'chat', ${studentId}, 'x', ${moderation}, false, 't', '0', ${AT})`
  await message('second_layer').execute(t.db)
  await expect(message('other').execute(t.db)).rejects.toThrow(/messages_moderation_check/)

  await migrateOk(migrator.migrateTo('0006_ai_id'))
  const names = await tableNames()
  for (const table of NEW_TABLES) expect(names, table).not.toContain(table)
  expect(await columnsOf('attendance')).not.toContain('connections')
  for (const column of ['call_on_questions', 'topic', 'source', 'flags', 'false_positives', 'version', 'updated_at']) {
    expect(await columnsOf('lessons'), column).not.toContain(column)
  }
  // The old check is back: the second layer is no category. The row it had is kept, as the nearest old category.
  await expect(message('second_layer').execute(t.db)).rejects.toThrow(/messages_moderation_check/)
  expect((await sql<{ moderation: string }>`select moderation from messages`.execute(t.db)).rows).toEqual([
    { moderation: 'sensitive' },
  ])

  await migrateOk(migrator.migrateToLatest())
  expect(await tableNames()).toEqual(expect.arrayContaining(NEW_TABLES))
})
