import { afterEach, describe, expect, test } from 'vitest'
import { notePluginSeen, PLUGIN_SEEN_REFRESH_MS } from '../../src/shared/plugin-seen.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

let t: Awaited<ReturnType<typeof createTestDb>> | undefined

afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const T0 = new Date('2026-12-01T12:00:00Z')

describe('notePluginSeen', () => {
  test('notes the plugin the student uses now, written again only once it changes or the note is old', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active' })
    const seen = () =>
      t!.db
        .selectFrom('students')
        .select(['pluginType', 'pluginVersion', 'seenPluginType', 'seenPluginVersion', 'pluginSeenAt'])
        .where('id', '=', a.id)
        .executeTakeFirstOrThrow()
    const registered = await seen()
    expect(registered).toMatchObject({ seenPluginType: null, seenPluginVersion: null, pluginSeenAt: null })

    await notePluginSeen(t.db, a.id, { type: 'dsh', version: '0.8.0' }, T0)
    // The registered plugin is kept.
    expect(await seen()).toEqual({ ...registered, seenPluginType: 'dsh', seenPluginVersion: '0.8.0', pluginSeenAt: T0 })

    // The same, a little later: not written.
    await notePluginSeen(t.db, a.id, { type: 'dsh', version: '0.8.0' }, new Date(T0.getTime() + PLUGIN_SEEN_REFRESH_MS - 1))
    expect((await seen()).pluginSeenAt).toEqual(T0)
    // Another version: written at once.
    const t1 = new Date(T0.getTime() + 1_000)
    await notePluginSeen(t.db, a.id, { type: 'dsh', version: '0.9.0' }, t1)
    expect(await seen()).toMatchObject({ seenPluginVersion: '0.9.0', pluginSeenAt: t1 })
    // The same once the note is old: written again, for its time.
    const t2 = new Date(t1.getTime() + PLUGIN_SEEN_REFRESH_MS)
    await notePluginSeen(t.db, a.id, { type: 'dsh', version: '0.9.0' }, t2)
    expect((await seen()).pluginSeenAt).toEqual(t2)
    // Another type, same version: written.
    await notePluginSeen(t.db, a.id, { type: 'astrbot', version: '0.9.0' }, t2)
    expect((await seen()).seenPluginType).toBe('astrbot')
  })
})
