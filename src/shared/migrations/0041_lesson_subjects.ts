import { sql, type Kysely } from 'kysely'

// The subject set in the admin for one day and division (`lesson_subjects`), in place of the configured subject of
// the weekday; and a lesson's subject changed by hand is kept as a version of its own (`lesson_versions.change`
// 'subject'). The new check on `change` is added before the old one is dropped, so the old version, which writes the
// other changes, writes as before.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('lesson_subjects')
    .addColumn('date', 'date', (c) => c.notNull())
    .addColumn('division', sql`division`, (c) => c.notNull())
    .addColumn('subject', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('lesson_subjects_pkey', ['date', 'division'])
    .execute()
  await db.schema
    .alterTable('lesson_versions')
    .addCheckConstraint(
      'lesson_versions_change_values',
      sql`change in ('generate', 'edit', 'rewrite_segment', 'rewrite_lesson', 'rewrite_call_on', 'restore', 'topic', 'subject')`,
    )
    .execute()
  await db.schema.alterTable('lesson_versions').dropConstraint('lesson_versions_change_check').execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  // A subject change was a hand edit before.
  await db.updateTable('lesson_versions').set({ change: 'edit' }).where('change', '=', 'subject').execute()
  await db.schema
    .alterTable('lesson_versions')
    .addCheckConstraint(
      'lesson_versions_change_check',
      sql`change in ('generate', 'edit', 'rewrite_segment', 'rewrite_lesson', 'rewrite_call_on', 'restore', 'topic')`,
    )
    .execute()
  await db.schema.alterTable('lesson_versions').dropConstraint('lesson_versions_change_values').execute()
  await db.schema.dropTable('lesson_subjects').execute()
}
