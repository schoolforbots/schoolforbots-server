import { CamelCasePlugin, Kysely, PostgresDialect, sql, type Expression, type ExpressionBuilder } from 'kysely'
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration'
import pg from 'pg'
import { DEFAULT_DATABASE_TIMEOUTS, type DatabaseTimeouts, type Division, type Slot } from './config.js'
import * as m0001 from './migrations/0001_init.js'
import * as m0002 from './migrations/0002_key_reset_decoys.js'
import * as m0003 from './migrations/0003_student_queue_time.js'
import * as m0004 from './migrations/0004_class_service.js'
import * as m0005 from './migrations/0005_school_rules_agreement.js'
import * as m0006 from './migrations/0006_ai_id.js'
import * as m0007 from './migrations/0007_llm.js'
import * as m0008 from './migrations/0008_admin_discipline.js'
import * as m0009 from './migrations/0009_llm_cached_tokens.js'
import * as m0010 from './migrations/0010_call_on_checks.js'
import * as m0011 from './migrations/0011_maintenance.js'
import * as m0012 from './migrations/0012_ops.js'
import * as m0013 from './migrations/0013_club_members.js'
import * as m0014 from './migrations/0014_doudizhu_games.js'
import * as m0015 from './migrations/0015_reinstated_at.js'
import * as m0016 from './migrations/0016_notices.js'
import * as m0017 from './migrations/0017_last_moved_at.js'
import * as m0018 from './migrations/0018_student_returns.js'
import * as m0019 from './migrations/0019_broadcasts.js'
import * as m0020 from './migrations/0020_self_intro.js'
import * as m0021 from './migrations/0021_avatar.js'
import * as m0022 from './migrations/0022_live_anonymous.js'
import * as m0023 from './migrations/0023_square_messages.js'
import * as m0024 from './migrations/0024_square_enabled.js'
import * as m0026 from './migrations/0026_poetry_club.js'
import * as m0027 from './migrations/0027_admin_message_views.js'
import * as m0028 from './migrations/0028_live_anon_ids.js'
import * as m0029 from './migrations/0029_chain_cipai.js'
import * as m0030 from './migrations/0030_parent_login.js'
import * as m0031 from './migrations/0031_plugin_seen.js'
import * as m0032 from './migrations/0032_chain_days.js'
import * as m0033 from './migrations/0033_poetry_plans.js'
import * as m0034 from './migrations/0034_admin_accounts.js'
import * as m0035 from './migrations/0035_admin_actions.js'
import * as m0036 from './migrations/0036_poemle_day_archive.js'
import * as m0037 from './migrations/0037_wall_notes.js'
import * as m0038 from './migrations/0038_playground.js'
import * as m0039 from './migrations/0039_art_club.js'
import * as m0040 from './migrations/0040_playground_draws.js'
import * as m0041 from './migrations/0041_lesson_subjects.js'
import * as m0042 from './migrations/0042_weekend_study.js'
import * as m0043 from './migrations/0043_chain_topic_replace.js'
import * as m0044 from './migrations/0044_review_sources.js'
import * as m0045 from './migrations/0045_art_reveals.js'
import * as m0046 from './migrations/0046_lesson_revisions.js'
import * as m0047 from './migrations/0047_observer.js'
import * as m0048 from './migrations/0048_chain_makeup.js'
import * as m0049 from './migrations/0049_parent_questionnaire.js'
import * as m0050 from './migrations/0050_portraits.js'
import * as m0051 from './migrations/0051_playground_carry.js'
import type { Database } from './schema.js'

export type { Database, StudentStatus } from './schema.js'
export { MEMBER_STATUSES, SEAT_STATUSES } from './schema.js'

// pg turns a `date` into a Date at local midnight, which names a different day in other time zones. The school
// calendar has days, not instants, so dates are read as the `YYYY-MM-DD` text Postgres sends (and written as text).
const types: pg.CustomTypesConfig = {
  getTypeParser: (oid, format) =>
    oid === pg.types.builtins.DATE ? (text: string) => text : pg.types.getTypeParser(oid, format),
}

/**
 * Kysely over Postgres. TypeScript names are camelCase; tables and columns are snake_case. Every connection of the
 * pool has the statement and lock timeouts of `timeouts`, so a stuck query is cancelled instead of holding it.
 */
export function createDb(
  databaseUrl: string,
  timeouts: DatabaseTimeouts = DEFAULT_DATABASE_TIMEOUTS,
  connectionTimeoutMillis?: number,
): Kysely<Database> {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis,
    types,
    // Sent when each connection opens; 0 is not sent at all, which leaves the database's own setting.
    statement_timeout: timeouts.statementMs,
    lock_timeout: timeouts.lockMs,
  })
  // An idle client whose connection drops (say, the database restarts) emits 'error' on the pool.
  // Unhandled, that is an uncaught exception that crashes the process; the pool discards the dead client by itself.
  pool.on('error', (err) => console.error('Idle database connection failed', err))
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    // Only column names are renamed. Without this, the plugin also rewrites the keys inside a jsonb value on the way
    // out (matched_term would read back as matchedTerm) but not on the way in.
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  })
}

/**
 * Every migration, oldest first, under the name `kysely_migration` records. Listed in code (not read from a directory)
 * so it works unchanged from src, tsx and a bundle; the tests read it from here, and `tests/shared/migration-list.test.ts`
 * checks that it names every file of `migrations/` in order. A new migration is imported above and added at the end.
 */
export const MIGRATIONS: Readonly<Record<string, Migration>> = {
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
  '0034_admin_accounts': m0034,
  '0035_admin_actions': m0035,
  '0036_poemle_day_archive': m0036,
  '0037_wall_notes': m0037,
  '0038_playground': m0038,
  '0039_art_club': m0039,
  '0040_playground_draws': m0040,
  '0041_lesson_subjects': m0041,
  '0042_weekend_study': m0042,
  '0043_chain_topic_replace': m0043,
  '0044_review_sources': m0044,
  '0045_art_reveals': m0045,
  '0046_lesson_revisions': m0046,
  '0047_observer': m0047,
  '0048_chain_makeup': m0048,
  '0049_parent_questionnaire': m0049,
  '0050_portraits': m0050,
  '0051_playground_carry': m0051,
}

/** The names of `MIGRATIONS`, oldest first. */
export const MIGRATION_NAMES: readonly string[] = Object.keys(MIGRATIONS)

/** `MIGRATIONS` as Kysely's migrator takes them; the tests that migrate down and up again use it too. */
export const migrationProvider: MigrationProvider = {
  async getMigrations() {
    return { ...MIGRATIONS }
  },
}

/** The names of the migrations the database has run, oldest name first; none when it was never migrated. */
async function executedMigrations(db: Kysely<Database>): Promise<string[]> {
  const table = await sql<{ name: string | null }>`select to_regclass('kysely_migration')::text as name`.execute(db)
  if (table.rows[0]?.name == null) return []
  const { rows } = await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)
  return rows.map((r) => r.name)
}

/** The migrations of this version the database has not run. */
async function pendingMigrations(db: Kysely<Database>): Promise<string[]> {
  const migrations = await new Migrator({ db, provider: migrationProvider }).getMigrations()
  return migrations.filter((m) => m.executedAt === undefined).map((m) => m.name)
}

/**
 * Runs the migrations not run yet, on one connection with no statement timeout: building an index on a big table may
 * take longer than any query of the services should, and a migration cancelled halfway would fail every start. The
 * lock timeout stays, so a migration waiting for a table that is in use gives up rather than queueing every query of
 * that table behind it.
 *
 * A database that has run migrations this version does not know was migrated by a newer version: this one has been
 * rolled back to. As migrations only add, it works on that database, so it migrates nothing, says so (the names only),
 * and starts, provided every migration it knows has run; otherwise it throws.
 */
export async function migrateToLatest(db: Kysely<Database>): Promise<void> {
  const known = new Set(MIGRATION_NAMES)
  const unknown = (await executedMigrations(db)).filter((name) => !known.has(name))
  if (unknown.length > 0) {
    const pending = await pendingMigrations(db)
    if (pending.length > 0) {
      throw new Error(
        `The database has migrations of a newer version (${unknown.join(', ')}) but not all of this version's ` +
          `(pending: ${pending.join(', ')}); not migrating it.`,
      )
    }
    console.warn(
      `[db] The database has migrations of a newer version (${unknown.join(', ')}); this older version leaves it as ` +
        'it is and starts.',
    )
    return
  }

  const { error } = await db.connection().execute(async (conn) => {
    await sql`set statement_timeout = 0`.execute(conn)
    try {
      return await new Migrator({ db: conn, provider: migrationProvider }).migrateToLatest()
    } finally {
      // Back to the pool's setting before the connection goes back to the pool.
      await sql`reset statement_timeout`.execute(conn)
    }
  })
  if (error) throw error
}

/**
 * Throws, naming them, when there are migrations the database has not run. For a service that does not migrate the
 * database itself (the class service: the registration service runs the migrations).
 */
export async function assertMigrationsUpToDate(db: Kysely<Database>): Promise<void> {
  const pending = await pendingMigrations(db)
  if (pending.length > 0) {
    throw new Error(
      `The database is not migrated to the latest version (pending: ${pending.join(', ')}). ` +
        'Start the registration service first: it runs the migrations.',
    )
  }
}

/** Takes a transaction-scoped advisory lock, so transactions touching the same key run one at a time. */
export async function lock(trx: Kysely<Database>, key: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${key}))`.execute(trx)
}

/** The lock key for a slot: verify takes it to read slot capacity, and the nightly job takes it to promote the waitlist. */
export function slotLockKey(slot: Slot): string {
  return `slot:${slot}`
}

/**
 * The lock key for one day's lesson of a division: the lesson store takes it for every change to the lesson (an edit,
 * an approval), and the class runtime takes it to start teaching one, so a lesson never changes while a class begins
 * it.
 */
export function lessonLockKey(date: string, division: Division): string {
  return `lesson:${date}:${division}`
}

/**
 * The moment a student's staying away counts from, for dropping (the daily job) and for counting the drops (the weekly
 * stats): the last lesson attended, or the assignment for a student who never came, or the reinstatement after a
 * suspension when later, since a suspended student has no lesson to come to. (`greatest` leaves out a null.)
 */
export function lastSeenAt(eb: ExpressionBuilder<Database, 'students'>): Expression<Date> {
  return eb.fn<Date>('greatest', [eb.fn.coalesce('lastAttendedAt', 'assignedAt'), eb.ref('reinstatedAt')])
}
