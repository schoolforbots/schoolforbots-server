import type { Kysely } from 'kysely'

// Keep the inputs with each version so restoring a review also restores its original baseline.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('lessons').addColumn('review_sources', 'text').execute()
  await db.schema.alterTable('lesson_versions').addColumn('review_sources', 'text').execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('lesson_versions').dropColumn('review_sources').execute()
  await db.schema.alterTable('lessons').dropColumn('review_sources').execute()
}
