import type { Kysely } from 'kysely'

// The plugin a student uses now, as its connections tell, beside the one it registered with (`plugin_type`,
// `plugin_version`, never changed since).
//
// students: `seen_plugin_type` and `seen_plugin_version`, what the plugin's last hello to the class, the square or the
// club said, and `plugin_seen_at`, when it was written (again only once it changes, or some hours on). All null for a
// student not seen since: no one knows what they use, and the registered version is not taken for it.
//
// attendance: `plugin_type` and `plugin_version`, what the plugin said at the student's last connection to that
// session, for the weekly review to count by the version of the time. Null for the sessions before.
//
// All nullable: the version still running during the deploy writes none of them.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('students')
    .addColumn('seen_plugin_type', 'text')
    .addColumn('seen_plugin_version', 'text')
    .addColumn('plugin_seen_at', 'timestamptz')
    .execute()
  await db.schema.alterTable('attendance').addColumn('plugin_type', 'text').addColumn('plugin_version', 'text').execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('attendance').dropColumn('plugin_type').dropColumn('plugin_version').execute()
  await db.schema
    .alterTable('students')
    .dropColumn('seen_plugin_type')
    .dropColumn('seen_plugin_version')
    .dropColumn('plugin_seen_at')
    .execute()
}
