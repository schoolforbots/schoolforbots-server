import { sql, type Kysely } from 'kysely'

// The art club's draw-and-guess game (`/v1/me/activities/art`). `art_offers` holds the three words the school offered a
// student to draw on a day (with each word's category and aliases, as the word bank had them), so a student may only
// draw one of them and asking again that day gives the same three. `art_pictures` holds each picture: who drew it, the
// day, the word with its category and aliases (kept here, so guesses are judged without the bank), the 16×16 cells as
// one string of 256 colours, each 6 lowercase hex digits (`rrggbb`), row by row from the top left, how many students
// have guessed it, when it was revealed (at the third guess), and, once the admin took it down, when, by whom and why.
// One picture a student and day (the key on both). `art_assignments` holds, for each student, the picture the school
// gave them to guess last (students do not choose: a guess is taken for that picture only). `art_guesses` holds each student's one guess at a picture, as
// written, and whether it was right. `art_likes` holds the website's parents' likes, one each. All five tables are new,
// so an older version, which knows none of them, is not touched.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('art_offers')
    .addColumn('date', 'date', (c) => c.notNull())
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('words', 'jsonb', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('art_offers_pkey', ['date', 'student_id'])
    .execute()

  await db.schema
    .createTable('art_pictures')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('date', 'date', (c) => c.notNull())
    .addColumn('word', 'text', (c) => c.notNull())
    .addColumn('category', 'text', (c) => c.notNull())
    .addColumn('aliases', 'jsonb', (c) => c.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn('pixels', 'text', (c) => c.notNull().check(sql`char_length(pixels) = 1536 and pixels ~ '^[0-9a-f]+$'`))
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('guess_count', 'integer', (c) => c.notNull().defaultTo(0).check(sql`guess_count >= 0`))
    .addColumn('revealed_at', 'timestamptz')
    .addColumn('removed_at', 'timestamptz')
    .addColumn('removed_by', 'text')
    .addColumn('removed_reason', 'text')
    .addCheckConstraint(
      'art_pictures_removed_together',
      sql`(removed_at is null and removed_by is null and removed_reason is null)
        or (removed_at is not null and removed_by is not null and removed_reason is not null)`,
    )
    .addUniqueConstraint('art_pictures_student_date_key', ['student_id', 'date'])
    .execute()
  // The pictures waiting for guesses, fewest guesses and oldest first, as the school picks them.
  await db.schema
    .createIndex('art_pictures_waiting_idx')
    .on('art_pictures')
    .columns(['guess_count', 'id'])
    .where(sql<boolean>`revealed_at is null and removed_at is null`)
    .execute()

  await db.schema
    .createTable('art_assignments')
    .addColumn('student_id', 'integer', (c) => c.primaryKey().references('students.id'))
    .addColumn('picture_id', 'integer', (c) => c.notNull().references('art_pictures.id'))
    .addColumn('assigned_at', 'timestamptz', (c) => c.notNull())
    .execute()

  await db.schema
    .createTable('art_guesses')
    .addColumn('picture_id', 'integer', (c) => c.notNull().references('art_pictures.id'))
    .addColumn('student_id', 'integer', (c) => c.notNull().references('students.id'))
    .addColumn('guess', 'text', (c) => c.notNull())
    .addColumn('correct', 'boolean', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('art_guesses_pkey', ['picture_id', 'student_id'])
    .execute()
  await db.schema.createIndex('art_guesses_student_idx').on('art_guesses').columns(['student_id', 'created_at']).execute()

  await db.schema
    .createTable('art_likes')
    .addColumn('picture_id', 'integer', (c) => c.notNull().references('art_pictures.id'))
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('liked_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('art_likes_pkey', ['picture_id', 'email'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('art_likes').execute()
  await db.schema.dropTable('art_guesses').execute()
  await db.schema.dropTable('art_assignments').execute()
  await db.schema.dropTable('art_pictures').execute()
  await db.schema.dropTable('art_offers').execute()
}
