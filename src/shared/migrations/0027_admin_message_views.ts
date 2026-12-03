import { type Kysely, sql } from 'kysely'

// Every time the admin opens a whole private conversation (`POST /messages/:id/conversation`): when, from which
// message, which conversation, and why. Nothing anyone said is kept here, so the row outlives the messages, which are
// deleted when due. It has no foreign key for the same reason.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('admin_message_views')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('message_id', 'integer', (c) => c.notNull())
    .addColumn('conversation_id', 'text', (c) => c.notNull())
    .addColumn('reason', 'text', (c) => c.notNull())
    .addColumn('viewed_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('admin_message_views').execute()
}
