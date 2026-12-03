import { type Kysely, sql } from 'kysely'

// The poetry chain's topic of each day, fixed the first time the day is asked for (or a line written), so that a
// change to the topics file (a line added or taken out) changes no day already fixed: neither the days past nor today.
// `position` is where in the topics file the topic was then, from 0, for the next day to go on from (the line after
// it); null for a topic that did not come from the file. A day already begun when this came takes the shape its first
// poem was started with.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('chain_days')
    .addColumn('date', 'text', (c) => c.primaryKey())
    .addColumn('topic', 'text', (c) => c.notNull())
    .addColumn('chars', 'smallint')
    .addColumn('form', 'text', (c) => c.notNull())
    .addColumn('cipai', 'text')
    .addColumn('line_chars', sql`smallint[]`, (c) => c.notNull())
    .addColumn('position', 'integer')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addCheckConstraint(
      'chain_days_shape_check',
      sql`(form in ('jueju', 'lvshi') and chars in (5, 7) and cipai is null)
        or (form = 'ci' and chars is null and cipai is not null)`,
    )
    .addCheckConstraint('chain_days_position_check', sql`position is null or position >= 0`)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('chain_days').execute()
}
