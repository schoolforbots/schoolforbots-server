import { type Kysely, sql } from 'kysely'
import type { Database } from './schema.js'

// The plugin a student uses now (`students.seen_plugin_type`, `seen_plugin_version`, `plugin_seen_at`), noted from
// the hello of each connection to the class, the square and the club. Written only when it changed, or once the
// last write is `PLUGIN_SEEN_REFRESH_MS` old, so a student who reconnects all day does not write each time.

/** How old the note may get before the same plugin is written again, for its time. */
export const PLUGIN_SEEN_REFRESH_MS = 6 * 60 * 60 * 1000

/** Notes that `studentId` connected with `plugin` at `at`; nothing written when the note is the same and fresh. */
export async function notePluginSeen(
  db: Kysely<Database>,
  studentId: number,
  plugin: { type: string; version: string },
  at: Date,
): Promise<void> {
  await db
    .updateTable('students')
    .set({ seenPluginType: plugin.type, seenPluginVersion: plugin.version, pluginSeenAt: at })
    .where('id', '=', studentId)
    .where(
      sql<boolean>`(seen_plugin_type is distinct from ${plugin.type} or seen_plugin_version is distinct from ${plugin.version}
        or plugin_seen_at is null or plugin_seen_at <= ${new Date(at.getTime() - PLUGIN_SEEN_REFRESH_MS)})`,
    )
    .execute()
}
