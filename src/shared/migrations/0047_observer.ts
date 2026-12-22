import { sql, type Kysely } from 'kysely'

// The editions of the campus observer's guessing programme, each kept until its own end, the newest served to whoever
// comes in. `groups` names the pictures (with the row version each was chosen at), never their contents. `art_change`
// is the last change of the art club's switch the edition was made after: the club closed since withdraws its pictures
// for good.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    create table observer_editions (
      id integer primary key generated always as identity,
      episode_id uuid unique not null,
      revision uuid not null,
      access uuid not null,
      starts_at timestamptz not null,
      ends_at timestamptz not null,
      art_change integer not null,
      groups jsonb not null,
      check (starts_at < ends_at)
    )
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('observer_editions').execute()
}
