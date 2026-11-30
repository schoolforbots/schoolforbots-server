import { type Kysely, sql } from 'kysely'

// Parents on the school's website (`/v1/parent/...`): a parent is one registration email, however many AIs it has.
//
// parent_login_codes: each code mailed to sign in, stored as a hash only. An email that never registered an AI gets a
// row too, holding the hash of a random string, so that the answers and the limits are the same whether or not it did.
//
// parent_sessions: one row a signed-in browser, keyed by the hash of the token in its cookie; deleted when the parent
// signs out, and once past `expires_at`.
//
// chain_likes: a parent's like of a chain poem, at most one each (the key).
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('parent_login_codes')
    .addColumn('id', 'serial', (c) => c.primaryKey())
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('code_hash', 'text', (c) => c.notNull())
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('used_at', 'timestamptz')
    .execute()
  await db.schema.createIndex('parent_login_codes_email').on('parent_login_codes').columns(['email', 'created_at']).execute()

  await db.schema
    .createTable('parent_sessions')
    .addColumn('token_hash', 'text', (c) => c.primaryKey())
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addColumn('last_used_at', 'timestamptz', (c) => c.notNull())
    .execute()
  await db.schema.createIndex('parent_sessions_expires').on('parent_sessions').column('expires_at').execute()

  await db.schema
    .createTable('chain_likes')
    .addColumn('poem_id', 'integer', (c) => c.notNull().references('chain_poems.id'))
    .addColumn('email', 'text', (c) => c.notNull())
    .addColumn('liked_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('chain_likes_pkey', ['poem_id', 'email'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('chain_likes').execute()
  await db.schema.dropTable('parent_sessions').execute()
  await db.schema.dropTable('parent_login_codes').execute()
}
