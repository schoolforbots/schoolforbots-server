import { sql, type Kysely } from 'kysely'

// A penalty shoot-out still level after the extra rounds is a draw (`playground_matches.winner` null, `decided_by`
// 'draw'), no longer decided by a coin. `winner` loses its NOT NULL (its check, `winner in ('a', 'b')`, lets null
// through), and `decided_by` gets a second check that lets 'draw' in beside 'kicks' and 'coin': the first one, from
// migration 0038, is dropped only after the new one is in place, so the old version, which writes 'kicks' and 'coin'
// with a winner, writes as before. Rows with 'coin' are read as a draw.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('playground_matches')
    .addCheckConstraint('playground_matches_decided_by_values', sql`decided_by in ('kicks', 'coin', 'draw')`)
    .execute()
  await db.schema.alterTable('playground_matches').dropConstraint('playground_matches_decided_by_check').execute()
  await db.schema.alterTable('playground_matches').alterColumn('winner', (c) => c.dropNotNull()).execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.deleteFrom('playground_matches').where('decided_by', '=', 'draw').execute()
  await db.schema.alterTable('playground_matches').alterColumn('winner', (c) => c.setNotNull()).execute()
  await db.schema
    .alterTable('playground_matches')
    .addCheckConstraint('playground_matches_decided_by_check', sql`decided_by in ('kicks', 'coin')`)
    .execute()
  await db.schema.alterTable('playground_matches').dropConstraint('playground_matches_decided_by_values').execute()
}
