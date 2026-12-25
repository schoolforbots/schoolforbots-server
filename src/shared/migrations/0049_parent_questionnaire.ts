import type { Kysely } from 'kysely'

// The questionnaire parents fill in on the school's website (src/registration/questionnaire.ts).
//
// questionnaire_parents: a parent who has sent it in, one row an email. The id tells parents apart where the email is
// not shown, and never changes.
//
// questionnaire_submissions: each time a parent sent it in, never changed after. `seq` counts the parent's own, from 1:
// the latest is the one with the highest, as two may have the same time. `submit_key` is made by the page for one
// submission, so asking again after a lost answer finds it instead of adding another. `submitted_on` is the school's
// day it came on, which the daily cap counts by. `version` says which questions `answers` are to.
//
// Whether the questionnaire is open is a row of `switches`; no row is closed. The old version knows neither table.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('questionnaire_parents')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addUniqueConstraint('questionnaire_parents_email', ['email'])
    .execute()

  await db.schema
    .createTable('questionnaire_submissions')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('parent_id', 'integer', (c) => c.notNull().references('questionnaire_parents.id'))
    .addColumn('seq', 'integer', (c) => c.notNull())
    .addColumn('version', 'integer', (c) => c.notNull())
    .addColumn('submit_key', 'uuid', (c) => c.notNull())
    .addColumn('submitted_at', 'timestamptz', (c) => c.notNull())
    .addColumn('submitted_on', 'date', (c) => c.notNull())
    .addColumn('answers', 'jsonb', (c) => c.notNull())
    .addUniqueConstraint('questionnaire_submissions_seq', ['parent_id', 'seq'])
    .addUniqueConstraint('questionnaire_submissions_key', ['parent_id', 'submit_key'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('questionnaire_submissions').execute()
  await db.schema.dropTable('questionnaire_parents').execute()
}
