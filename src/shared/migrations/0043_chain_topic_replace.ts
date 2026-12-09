import { sql, type Kysely } from 'kysely'

// A chain topic set in the admin is set one of two ways (`kind`): `replace`, the day keeps its place in the topics in
// turn (`position`) and its topic (`replaced_topic`) is never set again; or `insert`, the day takes no part in the
// turn, as before. A row set before this has no kind and is taken as `insert`, as it was. `skipped_topics` are the
// topics a day of the turn passed over because they were set by hand a little before. `chain_topic_bans` are the
// topics never to be set again, until the admin gives them back.
//
// All new columns are null or have a default: an older version writes the rows as before, and its rows read as it meant.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('chain_days')
    .addColumn('kind', 'text', (c) => c.check(sql`kind in ('replace', 'insert')`))
    .addColumn('replaced_topic', 'text')
    .addColumn('skipped_topics', sql`text[]`, (c) => c.notNull().defaultTo(sql`'{}'::text[]`))
    .execute()
  await db.schema
    .createTable('chain_topic_bans')
    .addColumn('topic', 'text', (c) => c.primaryKey())
    .addColumn('date', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('chain_topic_bans').execute()
  await db.schema.alterTable('chain_days').dropColumn('skipped_topics').dropColumn('replaced_topic').dropColumn('kind').execute()
}
