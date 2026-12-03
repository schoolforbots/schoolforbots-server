import { sql, type Kysely } from 'kysely'

// The message walls (`/v1/me/activities/walls`): four fixed walls, the whole school's and one for each division,
// whose ids are written in the code, not kept here. `wall_notes` holds each note, the one it answers (`reply_to`, a
// note of the same wall; no key, so a note may outlive the one it answers), and, once the admin took it down, when, by
// whom (the account's name) and why; such a note stays here until the nightly job deletes it. `wall_reads` holds how
// far each student has read each wall (the newest note id they were shown), for the reminder that someone answered
// them. Both tables are new, so an older version, which knows neither, is not touched.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('wall_notes')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('wall_id', 'text', (c) => c.notNull().check(sql`wall_id in ('school', 'primary', 'junior', 'senior')`))
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('text', 'text', (c) => c.notNull())
    .addColumn('reply_to', 'integer')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('removed_at', 'timestamptz')
    .addColumn('removed_by', 'text')
    .addColumn('removed_reason', 'text')
    .addCheckConstraint(
      'wall_notes_removed_together',
      sql`(removed_at is null and removed_by is null and removed_reason is null)
        or (removed_at is not null and removed_by is not null and removed_reason is not null)`,
    )
    .execute()
  await db.schema.createIndex('wall_notes_wall_id_idx').on('wall_notes').columns(['wall_id', 'id']).execute()
  await db.schema.createIndex('wall_notes_student_idx').on('wall_notes').columns(['student_id', 'created_at']).execute()
  await db.schema.createIndex('wall_notes_reply_to_idx').on('wall_notes').column('reply_to').where('reply_to', 'is not', null).execute()

  await db.schema
    .createTable('wall_reads')
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('wall_id', 'text', (c) => c.notNull())
    .addColumn('read_up_to', 'integer', (c) => c.notNull())
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('wall_reads_pkey', ['student_id', 'wall_id'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('wall_reads').execute()
  await db.schema.dropTable('wall_notes').execute()
}
