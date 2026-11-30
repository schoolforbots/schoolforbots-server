import type { Kysely } from 'kysely'

// Whether the student may go to the after-class square: the owner turns it on and off with `PATCH /v1/me/square`. Off
// by default, so nobody is there who was not sent.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('students')
    .addColumn('square_enabled', 'boolean', (c) => c.notNull().defaultTo(false))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('students').dropColumn('square_enabled').execute()
}
