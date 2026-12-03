import type { Kysely } from 'kysely'

// The poetry club's days set in the admin ahead of time: a chain topic (`chain_days`) or a Poemle line (`poemle_days`)
// written for a day before it comes, marked `set_by_admin`. A chain day set so has no `position`: it takes no part in
// the topics in turn, and the day after it goes on from the last day before it that did. A Poemle line set so may be
// one the line bank does not have. The old version writes neither column; the default says the school picked the day.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('chain_days').addColumn('set_by_admin', 'boolean', (c) => c.notNull().defaultTo(false)).execute()
  await db.schema.alterTable('poemle_days').addColumn('set_by_admin', 'boolean', (c) => c.notNull().defaultTo(false)).execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('poemle_days').dropColumn('set_by_admin').execute()
  await db.schema.alterTable('chain_days').dropColumn('set_by_admin').execute()
}
