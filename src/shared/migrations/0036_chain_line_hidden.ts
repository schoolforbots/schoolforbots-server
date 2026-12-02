import type { Kysely } from 'kysely'

// A chain line the school has hidden: when (`hidden_at`) and by which admin account (`hidden_by`, kept null when the
// account is deleted; `admin_actions` keeps the name). A hidden line is shown in its place as hidden, and the nightly
// job deletes it a while after it was hidden (`clubs.poetry.retention.hiddenLineDays`). Both columns may be null, so
// an older version that writes a line without them still can.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('chain_lines')
    .addColumn('hidden_at', 'timestamptz')
    .addColumn('hidden_by', 'integer', (c) => c.references('admin_accounts.id').onDelete('set null'))
    .execute()
  // The nightly job looks for the lines hidden long enough; there are only ever a few.
  await db.schema.createIndex('chain_lines_hidden_at').on('chain_lines').column('hidden_at').where('hidden_at', 'is not', null).execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('chain_lines_hidden_at').execute()
  await db.schema.alterTable('chain_lines').dropColumn('hidden_by').dropColumn('hidden_at').execute()
}
