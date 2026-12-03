import { type Kysely, sql } from 'kysely'

// The poetry club's two games (src/club/poetry.ts, on the club service).
//
// Poemle: the line of each day, picked when the day's first student asks for it, and each student's guesses of a day.
// A day's row is made once (`date` is its key), so two first requests at once get the same line.
//
// The chain: the poems, each written line by line under the day's topic, and their lines. At most one poem of a day is
// unfinished at a time (the partial unique index), and a line of a poem is written once (the key): two students who
// start a poem, or write the same line, at once cannot both get it.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('poemle_days')
    .addColumn('date', 'text', (c) => c.primaryKey())
    .addColumn('sentence', 'text', (c) => c.notNull())
    .addColumn('answer', 'text', (c) => c.notNull())
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('author', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .execute()

  await db.schema
    .createTable('poemle_attempts')
    .addColumn('date', 'text', (c) => c.notNull().references('poemle_days.date'))
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('guesses', 'jsonb', (c) => c.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('solved_at', 'timestamptz')
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('poemle_attempts_pkey', ['date', 'student_id'])
    .execute()

  await db.schema
    .createTable('chain_poems')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('date', 'text', (c) => c.notNull())
    .addColumn('topic', 'text', (c) => c.notNull())
    .addColumn('chars', 'smallint', (c) => c.notNull())
    .addColumn('form', 'text', (c) => c.notNull())
    .addColumn('line_count', 'smallint', (c) => c.notNull())
    .addColumn('started_at', 'timestamptz', (c) => c.notNull())
    .addColumn('completed_at', 'timestamptz')
    .addCheckConstraint('chain_poems_form_check', sql`form in ('jueju', 'lvshi')`)
    .addCheckConstraint('chain_poems_chars_check', sql`chars in (5, 7)`)
    .execute()
  await sql`create unique index chain_poems_one_open_a_day on chain_poems (date) where completed_at is null`.execute(db)
  // The finished poems, newest first, a page at a time, of every day or of one.
  await sql`create index chain_poems_completed on chain_poems (id desc) where completed_at is not null`.execute(db)
  await db.schema.createIndex('chain_poems_date').on('chain_poems').columns(['date', 'id desc']).execute()

  await db.schema
    .createTable('chain_lines')
    .addColumn('poem_id', 'integer', (c) => c.notNull().references('chain_poems.id'))
    .addColumn('index', 'smallint', (c) => c.notNull())
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('text', 'text', (c) => c.notNull())
    .addColumn('written_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('chain_lines_pkey', ['poem_id', 'index'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('chain_lines').execute()
  await db.schema.dropTable('chain_poems').execute()
  await db.schema.dropTable('poemle_attempts').execute()
  await db.schema.dropTable('poemle_days').execute()
}
