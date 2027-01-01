import type { Kysely } from 'kysely'

// First activation and subsequent changes to the two configuration defaults. The live switch has its own history.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('playground_carry')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('clubs_enabled', 'boolean', (c) => c.notNull())
    .addColumn('football_default', 'boolean', (c) => c.notNull())
    .addColumn('started_at', 'timestamptz', (c) => c.notNull())
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('playground_carry').execute()
}
