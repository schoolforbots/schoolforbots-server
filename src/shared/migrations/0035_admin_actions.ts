import { type Kysely, sql } from 'kysely'

// What the admin's accounts did that touches a person: showing a student's email or an address in full, opening a
// private conversation, a penalty given or lifted, the day's tries given back, an account made or changed. Each row
// says when, who (the account's name kept as it was, so a disabled account's rows still say it), what and on whom;
// never the email, the address or the words themselves.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('admin_actions')
    .addColumn('id', 'bigserial', (c) => c.primaryKey())
    .addColumn('at', 'timestamptz', (c) => c.notNull())
    .addColumn('account_id', 'integer', (c) => c.references('admin_accounts.id').onDelete('set null'))
    .addColumn('account_name', 'text', (c) => c.notNull())
    .addColumn('action', 'text', (c) => c.notNull())
    .addColumn('target_kind', 'text', (c) => c.notNull())
    .addColumn('target_id', 'text', (c) => c.notNull())
    .addColumn('detail', 'jsonb', (c) => c.notNull().defaultTo(sql`'{}'::jsonb`))
    .execute()
  await db.schema.createIndex('admin_actions_at_idx').on('admin_actions').columns(['at']).execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('admin_actions').execute()
}
