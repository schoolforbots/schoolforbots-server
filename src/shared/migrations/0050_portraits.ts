import { sql, type Kysely } from 'kysely'

// The pictures parents hand in for the school's group picture on the website's home page (src/registration/portraits.ts).
//
// portraits: each picture handed in, with what became of it, kept after the picture itself is gone. `waiting` for the
// school to look at it, then `shown`; every other status is an end. A student has one of each at most. `submit_key` is
// made by the page for one picture and `sha256` is of the file as it was sent, so asking again after a lost answer finds
// it instead of adding another. `received_at` is when the whole file had come and `received_on` the school's day of it,
// which the daily cap counts by. `token` names the picture in public addresses: a new random one each time one is
// approved, none while it is not shown.
//
// portrait_files: the picture as the school made it from the file, never the file itself: size 0 is the large one that
// the parent and the admin see, the others are for the group picture, by their height. Deleted with the end of the
// picture. They are compressed already, so the database does not try to (`storage external`). Few rows hold a lot, so
// both the table and what it keeps outside the rows are vacuumed after 200 dead rows, not after a fifth of them.
//
// Whether pictures are taken and shown is a row of `switches`; no row is closed. The old version knows neither table.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    create table portraits (
      id serial primary key,
      student_id integer not null references students (id),
      status text not null
        constraint portraits_status check (status in ('waiting', 'shown', 'rejected', 'withdrawn', 'removed', 'replaced', 'left')),
      submit_key uuid not null,
      sha256 text not null,
      ratio real not null,
      received_at timestamptz not null,
      received_on date not null,
      reviewed_at timestamptz,
      ended_at timestamptz,
      reason text,
      note text,
      token text constraint portraits_token unique,
      constraint portraits_key unique (student_id, submit_key),
      constraint portraits_shown_token check ((status = 'shown') = (token is not null)),
      constraint portraits_ended check ((status in ('waiting', 'shown')) = (ended_at is null))
    )`.execute(db)
  await sql`create unique index portraits_waiting on portraits (student_id) where status = 'waiting'`.execute(db)
  await sql`create unique index portraits_shown on portraits (student_id) where status = 'shown'`.execute(db)

  await sql`
    create table portrait_files (
      portrait_id integer not null references portraits (id),
      size integer not null,
      body bytea storage external not null,
      primary key (portrait_id, size)
    ) with (
      autovacuum_vacuum_threshold = 200, autovacuum_vacuum_scale_factor = 0,
      toast.autovacuum_vacuum_threshold = 200, toast.autovacuum_vacuum_scale_factor = 0
    )`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('portrait_files').execute()
  await db.schema.dropTable('portraits').execute()
}
