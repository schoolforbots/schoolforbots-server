import type { Kysely } from 'kysely'

// Whether the student goes to the weekend study halls: the owner turns it on and off with `PATCH /v1/me/weekend-study`.
// On by default, so nothing changes for the students there already. A column with a default: a version that does not
// know it writes students as before.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('students')
    .addColumn('weekend_study', 'boolean', (c) => c.notNull().defaultTo(true))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('students').dropColumn('weekend_study').execute()
}
