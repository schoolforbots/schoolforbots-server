import { sql, type Kysely } from 'kysely'

// A Poemle day's results, kept on its row once the nightly job deletes the day's guesses (`poemle_attempts`, kept
// `clubs.poetry.retention.poemleAttemptDays` days): how many played (`archived_players`) and solved it
// (`archived_solvers`), the ten best (`archived_top`: each `{ studentId, guesses, solvedAt }`, best first; the name
// and whether the student is anonymous are looked up when the day is read, as for a day not archived), and when they
// were kept (`archived_at`). All four are null on a day whose guesses are still there, so an older version that
// writes a day without them still can; they are set together or not at all.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('poemle_days')
    .addColumn('archived_players', 'integer')
    .addColumn('archived_solvers', 'integer')
    .addColumn('archived_top', 'jsonb')
    .addColumn('archived_at', 'timestamptz')
    .execute()
  await db.schema
    .alterTable('poemle_days')
    .addCheckConstraint(
      'poemle_days_archived_together',
      sql`(archived_at is null and archived_players is null and archived_solvers is null and archived_top is null)
        or (archived_at is not null and archived_players is not null and archived_solvers is not null and archived_top is not null)`,
    )
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('poemle_days').dropConstraint('poemle_days_archived_together').execute()
  await db.schema
    .alterTable('poemle_days')
    .dropColumn('archived_at')
    .dropColumn('archived_top')
    .dropColumn('archived_solvers')
    .dropColumn('archived_players')
    .execute()
}
