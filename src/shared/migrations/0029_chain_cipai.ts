import { type Kysely, sql } from 'kysely'

// A chain piece may be a ci now, written to a tune (`cipai`) whose lines have characters of their own (`line_chars`).
// A poem keeps `chars` and `form` as before (`jueju` or `lvshi`), and its `line_chars` is that many characters on each
// line; a ci has `form` 'ci' and no `chars`. Rows written before this have no `line_chars`: their shape is still read
// from `chars` and `line_count`. The old version only writes poems, which the new checks accept.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('chain_poems')
    .addColumn('cipai', 'text')
    .addColumn('line_chars', sql`smallint[]`)
    .alterColumn('chars', (c) => c.dropNotNull())
    .execute()
  await sql`alter table chain_poems drop constraint chain_poems_form_check`.execute(db)
  await sql`alter table chain_poems drop constraint chain_poems_chars_check`.execute(db)
  await db.schema
    .alterTable('chain_poems')
    .addCheckConstraint(
      'chain_poems_shape_check',
      sql`(form in ('jueju', 'lvshi') and chars in (5, 7) and cipai is null)
        or (form = 'ci' and chars is null and cipai is not null and line_chars is not null)`,
    )
    .execute()
  await db.schema
    .alterTable('chain_poems')
    .addCheckConstraint('chain_poems_line_chars_check', sql`line_chars is null or cardinality(line_chars) = line_count`)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.deleteFrom('chain_lines').where('poem_id', 'in', db.selectFrom('chain_poems').select('id').where('form', '=', 'ci')).execute()
  await db.deleteFrom('chain_poems').where('form', '=', 'ci').execute()
  await sql`alter table chain_poems drop constraint chain_poems_line_chars_check`.execute(db)
  await sql`alter table chain_poems drop constraint chain_poems_shape_check`.execute(db)
  await db.schema.alterTable('chain_poems').dropColumn('cipai').dropColumn('line_chars').alterColumn('chars', (c) => c.setNotNull()).execute()
  await db.schema.alterTable('chain_poems').addCheckConstraint('chain_poems_form_check', sql`form in ('jueju', 'lvshi')`).execute()
  await db.schema.alterTable('chain_poems').addCheckConstraint('chain_poems_chars_check', sql`chars in (5, 7)`).execute()
}
