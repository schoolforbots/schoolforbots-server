import { sql, type Kysely } from 'kysely'

// The playground's penalty shoot-out (`/v1/me/activities/playground`). `playground_strategies` holds each student's
// strategy for a day, replaced until the day closes. `playground_days` has a row for each day whose matches were
// played, with the day's seed (the pairing's draws and each match's seed come from it): the row is written in the same
// transaction as the matches, so a day is played once. `playground_matches` holds each match: the division, the round,
// the two sides (`b_student_id` null: the school's sparring partner), both strategies as they were played, the match's
// seed, and the result, kick by kick, so a match can be shown again and played again from what is stored. All three
// tables are new, so an older version, which knows none of them, is not touched.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('playground_strategies')
    .addColumn('date', 'date', (c) => c.notNull())
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('strategy', 'jsonb', (c) => c.notNull())
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('playground_strategies_pkey', ['date', 'student_id'])
    .execute()
  await db.schema.createIndex('playground_strategies_student_idx').on('playground_strategies').columns(['student_id', 'date']).execute()

  await db.schema
    .createTable('playground_days')
    .addColumn('date', 'date', (c) => c.primaryKey())
    .addColumn('seed', 'bigint', (c) => c.notNull())
    .addColumn('played_at', 'timestamptz', (c) => c.notNull())
    .execute()

  await db.schema
    .createTable('playground_matches')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('date', 'date', (c) => c.notNull().references('playground_days.date'))
    .addColumn('division', 'text', (c) => c.notNull().check(sql`division in ('primary', 'junior', 'senior')`))
    .addColumn('round', 'integer', (c) => c.notNull())
    .addColumn('a_student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('b_student_id', 'integer', (c) => c.references('students.id'))
    .addColumn('a_strategy', 'jsonb', (c) => c.notNull())
    .addColumn('b_strategy', 'jsonb', (c) => c.notNull())
    .addColumn('seed', 'bigint', (c) => c.notNull())
    .addColumn('goals_a', 'integer', (c) => c.notNull())
    .addColumn('goals_b', 'integer', (c) => c.notNull())
    .addColumn('winner', 'text', (c) => c.notNull().check(sql`winner in ('a', 'b')`))
    .addColumn('decided_by', 'text', (c) => c.notNull().check(sql`decided_by in ('kicks', 'coin')`))
    .addColumn('kicks', 'jsonb', (c) => c.notNull())
    .execute()
  await db.schema.createIndex('playground_matches_date_idx').on('playground_matches').columns(['date', 'division', 'id']).execute()
  await db.schema.createIndex('playground_matches_a_idx').on('playground_matches').columns(['a_student_id', 'date']).execute()
  await db.schema
    .createIndex('playground_matches_b_idx')
    .on('playground_matches')
    .columns(['b_student_id', 'date'])
    .where('b_student_id', 'is not', null)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('playground_matches').execute()
  await db.schema.dropTable('playground_days').execute()
  await db.schema.dropTable('playground_strategies').execute()
}
