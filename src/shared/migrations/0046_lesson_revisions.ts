import { sql, type Kysely } from 'kysely'

// A slot survives the removal of its topic and even of the lesson itself.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('lesson_revisions')
    .addColumn('date', 'date', c => c.notNull())
    .addColumn('division', sql`division`, c => c.notNull())
    .addColumn('revision', 'bigint', c => c.notNull())
    .addPrimaryKeyConstraint('lesson_revisions_pkey', ['date', 'division'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('lesson_revisions').execute()
}
