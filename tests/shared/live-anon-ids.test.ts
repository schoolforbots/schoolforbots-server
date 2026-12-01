import { afterEach, describe, expect, test } from 'vitest'
import { ANON_ID_KEPT_MS, AnonIds, livePeople } from '../../src/shared/live.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

// The ids of anonymous students on the live campus, shared by the class and the club services through the database:
// two `AnonIds` on one database stand for the two services.

let t: Awaited<ReturnType<typeof createTestDb>> | undefined

afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const T0 = Date.parse('2026-11-30T12:00:00Z')

describe('AnonIds', () => {
  test('both services give a student the same id, kept while seen, a new one once gone a minute', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active' })
    const b = await insertStudent(t.db, { status: 'active' })
    const classService = new AnonIds(t.db)
    const clubService = new AnonIds(t.db)

    const first = await classService.idsOf([a.id, b.id], T0)
    expect(first.get(a.id)).toMatch(/^[A-Za-z0-9_-]{12}$/)
    expect(first.get(a.id)).not.toBe(first.get(b.id))
    // The club service, a little later, sees the same id.
    expect((await clubService.idsOf([a.id], T0 + 3_000)).get(a.id)).toBe(first.get(a.id))

    // Seen again within a minute of the last time, by either service: the same id.
    expect((await classService.idsOf([a.id], T0 + 3_000 + ANON_ID_KEPT_MS - 1)).get(a.id)).toBe(first.get(a.id))

    // Gone a whole minute: a new id, and the old one is never given again.
    const later = T0 + 3_000 + 2 * ANON_ID_KEPT_MS
    const fresh = (await clubService.idsOf([a.id], later)).get(a.id)
    expect(fresh).not.toBe(first.get(a.id))
    expect((await classService.idsOf([a.id], later + 1)).get(a.id)).toBe(fresh)
  })

  test('two services asking at once for a new student get one id', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active' })
    const [x, y] = await Promise.all([new AnonIds(t.db).idsOf([a.id], T0), new AnonIds(t.db).idsOf([a.id], T0)])
    expect(x.get(a.id)).toBe(y.get(a.id))
    expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toHaveLength(1)
  })

  test('peek gives the ids in use, none new, and marks none seen', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active' })
    const b = await insertStudent(t.db, { status: 'active' })
    const ids = new AnonIds(t.db)
    const given = (await ids.idsOf([a.id], T0)).get(a.id)
    expect(await ids.peek([], T0)).toEqual(new Map())
    expect(await ids.peek([a.id, b.id], T0 + ANON_ID_KEPT_MS - 1)).toEqual(new Map([[a.id, given]]))
    // Peeking did not keep it alive.
    expect(await ids.peek([a.id], T0 + ANON_ID_KEPT_MS)).toEqual(new Map())
    expect(await t.db.selectFrom('liveAnonIds').select('studentId').execute()).toEqual([{ studentId: a.id }])
  })

  test('an anonymous student is shown anonymously even with no shared id, and not kept alive when renew is off', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active', aiName: '甲' })
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', a.id).execute()
    const anonymousOnly = { anonymous: true, studentId: null, aiName: null, anonId: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), aiType: null, avatar: null }

    // The table gave nothing back (say, it was being emptied): still anonymous, with a one-off id.
    const broken = new AnonIds(t.db)
    broken.idsOf = async () => new Map()
    expect((await livePeople(t.db, [a.id], broken, T0)).get(a.id)).toEqual(anonymousOnly)

    // Not renewing: a one-off id, and nothing written.
    expect((await livePeople(t.db, [a.id], new AnonIds(t.db), T0, { renew: false })).get(a.id)).toEqual(anonymousOnly)
    expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
  })

  test('two services writing and forgetting many ids at once, in any order, never deadlock', async () => {
    t = await createTestDb()
    const ids: number[] = []
    for (let i = 0; i < 30; i++) ids.push((await insertStudent(t.db, { status: 'active' })).id)
    const [classService, clubService] = [new AnonIds(t.db), new AnonIds(t.db)]
    for (let round = 0; round < 10; round++) {
      const now = T0 + round * ANON_ID_KEPT_MS
      // One gives the ids in one order, the other in the opposite, while both forget the old ones.
      await Promise.all([
        classService.idsOf([...ids].reverse(), now),
        clubService.idsOf(ids, now),
        classService.forgetGone(now),
        clubService.forgetGone(now),
      ])
    }
    expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toHaveLength(30)
  })

  test('forgets the ids gone a minute, and none at all for nobody', async () => {
    t = await createTestDb()
    const a = await insertStudent(t.db, { status: 'active' })
    const ids = new AnonIds(t.db)
    expect((await ids.idsOf([], T0)).size).toBe(0)
    await ids.idsOf([a.id], T0)
    await ids.forgetGone(T0 + ANON_ID_KEPT_MS - 1)
    expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toHaveLength(1)
    await ids.forgetGone(T0 + ANON_ID_KEPT_MS)
    expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toHaveLength(0)
  })
})
