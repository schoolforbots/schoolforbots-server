import { sql, type Kysely } from 'kysely'

// Scan backwards for the latest public reveal, breaking ties by picture id.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createIndex('art_pictures_latest_reveal_idx')
    .on('art_pictures')
    .columns(['revealed_at', 'id'])
    .where(sql<boolean>`revealed_at is not null and removed_at is null`)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('art_pictures_latest_reveal_idx').execute()
}
