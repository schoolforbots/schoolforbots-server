import { type Kysely, sql } from 'kysely'

// The admin's accounts besides `admin` itself (whose password and code stay in the environment): each with a name, the
// roles it holds, its password hash and its TOTP secret. An account is disabled rather than deleted, so what it did
// keeps its name. A session now says whose it is; a session with no account is `admin`'s, as every session was before.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('admin_accounts')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('name', 'text', (c) => c.notNull().unique())
    .addColumn('roles', sql`text[]`, (c) => c.notNull())
    .addColumn('password_hash', 'text', (c) => c.notNull())
    .addColumn('totp_secret', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('credentials_set_at', 'timestamptz', (c) => c.notNull())
    .addColumn('last_login_at', 'timestamptz')
    .addColumn('disabled_at', 'timestamptz')
    .addCheckConstraint('admin_accounts_name_check', sql`name ~ '^[a-z][a-z0-9]{1,31}$' and name <> 'admin'`)
    .addCheckConstraint(
      'admin_accounts_roles_check',
      sql`cardinality(roles) >= 1 and roles <@ array['board', 'ops', 'teach', 'cs', 'maintain']::text[]`,
    )
    .execute()
  // The old version writes sessions without an account: they are `admin`'s.
  await db.schema
    .alterTable('admin_sessions')
    .addColumn('account_id', 'integer', (c) => c.references('admin_accounts.id').onDelete('cascade'))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('admin_sessions').dropColumn('account_id').execute()
  await db.schema.dropTable('admin_accounts').execute()
}
