import { type Kysely, sql } from 'kysely'

// Lines written into the unfinished chain poems of earlier days (src/club/chain-makeup.ts).
//
// `chain_lines.made_up_on` is the school's day such a line was written on; null for a line written on the day of its
// poem, as every line before this was. A student makes up at most one line a day (the partial unique index).
//
// `chain_makeup_reminders`: the poem a student was reminded of, once for each poem and at most one a day.
//
// The old version writes lines without the new column, which the index leaves out, and knows nothing of the table.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('chain_lines').addColumn('made_up_on', 'text').execute()
  await sql`create unique index chain_lines_one_makeup_a_day on chain_lines (student_id, made_up_on) where made_up_on is not null`.execute(db)

  await db.schema
    .createTable('chain_makeup_reminders')
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('poem_id', 'integer', (c) => c.notNull().references('chain_poems.id'))
    .addColumn('reminded_on', 'text', (c) => c.notNull())
    .addColumn('reminded_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('chain_makeup_reminders_pkey', ['student_id', 'poem_id'])
    .addUniqueConstraint('chain_makeup_reminders_one_a_day', ['student_id', 'reminded_on'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('chain_makeup_reminders').execute()
  await db.schema.dropIndex('chain_lines_one_makeup_a_day').execute()
  await db.schema.alterTable('chain_lines').dropColumn('made_up_on').execute()
}
