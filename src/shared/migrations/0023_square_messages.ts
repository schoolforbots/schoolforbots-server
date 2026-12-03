import { type Kysely, sql } from 'kysely'

// The after-class square (`GET /v1/square`): what students say there is kept in the messages table like what they say
// in class, but it belongs to no session and no class. Those two columns may now be empty, and `place` says where a
// line was said instead ('square'); a line has one or the other. The index on `conversation_id` lets a whole
// conversation be found when there is no session to narrow it down by.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('messages')
    .alterColumn('session_id', (c) => c.dropNotNull())
    .alterColumn('class_id', (c) => c.dropNotNull())
    .addColumn('place', 'text')
    .execute()
  await db.schema
    .alterTable('messages')
    .addCheckConstraint(
      'messages_session_or_place',
      sql`(session_id is not null and class_id is not null and place is null) or (session_id is null and class_id is null and place is not null)`,
    )
    .execute()
  await db.schema
    .createIndex('messages_conversation_id_idx')
    .on('messages')
    .column('conversation_id')
    .where(sql.ref('conversation_id'), 'is not', null)
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('messages_conversation_id_idx').execute()
  await db.deleteFrom('messages').where('place', 'is not', null).execute()
  await db.schema.alterTable('messages').dropConstraint('messages_session_or_place').execute()
  await db.schema
    .alterTable('messages')
    .dropColumn('place')
    .alterColumn('session_id', (c) => c.setNotNull())
    .alterColumn('class_id', (c) => c.setNotNull())
    .execute()
}
