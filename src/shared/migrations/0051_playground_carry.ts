import type { Kysely } from 'kysely'

// The first club startup with standing strategies, independent of subsequent restarts and of registration upgrades.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('playground_carry')
    .addColumn('id', 'integer', (c) => c.primaryKey())
    .addColumn('started_at', 'timestamptz', (c) => c.notNull())
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('playground_carry').execute()
}
