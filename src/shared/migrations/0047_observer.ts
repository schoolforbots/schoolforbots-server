import { sql, type Kysely } from 'kysely'

// One current edition. Replacing or expiring it also disposes of every approval and source reference.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    create table observer_current (
      singleton boolean primary key default true check (singleton),
      episode_id uuid not null,
      revision uuid unique not null,
      access uuid not null,
      starts_at timestamptz not null,
      window_ends_at timestamptz not null,
      retain_until timestamptz not null,
      check (starts_at < window_ends_at and window_ends_at <= retain_until),
      program jsonb not null
    )
  `.execute(db)
  await sql`
    create table observer_grants (
      revision uuid references observer_current(revision) on delete cascade,
      source_ref text not null,
      state text not null check (state in ('approved', 'revoked', 'unknown')),
      approved_until timestamptz,
      policy_version integer not null default 1 check (policy_version > 0),
      primary key (revision, source_ref)
    )
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('observer_grants').execute()
  await db.schema.dropTable('observer_current').execute()
}
