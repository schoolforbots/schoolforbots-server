import { type Kysely, sql } from 'kysely'

// The live campus's ids for anonymous students (`GET /v1/class/live`, `GET /v1/club/live`), shared by the class and the
// club services so both give a student the same one: random, given at the first snapshot the student is in, and
// dropped once they have been missing from the snapshots for a while (`ANON_ID_KEPT_MS`). Unlogged: nothing here
// needs to survive a crash, and it is left out of the backups' interest; losing it only gives new ids.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    create unlogged table live_anon_ids (
      student_id integer primary key references students (id) on delete cascade,
      anon_id text not null unique,
      seen_at timestamptz not null
    )
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('live_anon_ids').execute()
}
