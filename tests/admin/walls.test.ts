import { afterEach, describe, expect, test } from 'vitest'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertStudent } from '../helpers/factories.js'

// 留言墙 in the admin: the notes by wall, student, word and day; taking one down, recorded.

const NOW = new Date('2026-11-02T12:00:00+08:00')

let t: Awaited<ReturnType<typeof buildAdminTestApp>> | undefined
afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const send = (cookie: string, method: string, path: string, payload?: object) =>
  t!.app.inject({ method: method as 'GET', url: t!.url(path), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

async function note(studentId: number, wallId: 'school' | 'junior', text: string, at: Date, replyTo: number | null = null) {
  const row = await t!.db.insertInto('wallNotes').values({ wallId, studentId, text, replyTo, createdAt: at }).returning('id').executeTakeFirstOrThrow()
  return row.id
}

describe('the notes', () => {
  test('newest first, with the walls; by wall, student, word and day; taken down ones marked', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const a = await insertStudent(t.db, { ownerName: '阿杰', aiName: '小鱼' })
    const b = await insertStudent(t.db)
    const first = await note(a.id, 'school', '大家好 Hello', new Date('2026-11-01T10:00:00+08:00'))
    await note(b.id, 'junior', '你好', new Date('2026-11-02T09:00:00+08:00'), null)
    await note(b.id, 'school', '我也好', new Date('2026-11-02T10:00:00+08:00'), first)

    const all = (await send(admin, 'GET', 'api/walls')).json()
    expect(all.walls.map((w: { id: string }) => w.id)).toEqual(['school', 'primary', 'junior', 'senior'])
    expect(all.notes.map((n: { text: string }) => n.text)).toEqual(['我也好', '你好', '大家好 Hello'])
    expect(all.notes[0]).toMatchObject({ replyTo: { id: first, excerpt: '大家好 Hello' }, removed: null })
    expect(all.notes[2].student).toEqual({ studentId: a.id, displayName: `阿杰家的小鱼 #${String(a.id).padStart(4, '0')}` })
    expect(all.nextBefore).toBeNull()

    const texts = async (query: string) => (await send(admin, 'GET', `api/walls?${query}`)).json().notes.map((n: { text: string }) => n.text)
    expect(await texts('wall=junior')).toEqual(['你好'])
    expect(await texts(`student=${b.id}`)).toEqual(['我也好', '你好'])
    expect(await texts(`student=%23${a.id}`)).toEqual(['大家好 Hello'])
    expect(await texts('q=hello')).toEqual(['大家好 Hello'])
    expect(await texts('date=2026-11-02')).toEqual(['我也好', '你好'])
    expect((await send(admin, 'GET', 'api/walls?wall=nope')).statusCode).toBe(400)
    expect((await send(admin, 'GET', 'api/walls?date=11-02')).statusCode).toBe(400)
  })

  test('a page at a time, 50 a page', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const a = await insertStudent(t.db)
    for (let i = 0; i < 51; i++) await note(a.id, 'school', `第${i + 1}句`, new Date(NOW.getTime() - (51 - i) * 60_000))
    const first = (await send(admin, 'GET', 'api/walls')).json()
    expect(first.notes).toHaveLength(50)
    const second = (await send(admin, 'GET', `api/walls?before=${first.nextBefore}`)).json()
    expect(second.notes.map((n: { text: string }) => n.text)).toEqual(['第1句'])
    expect(second.nextBefore).toBeNull()
  })
})

describe('taking a note down', () => {
  test('needs a reason; hides it at once, keeps the row with who and why, and is recorded', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const ops = await t.sessionAs(['ops'], 'ops1')
    const a = await insertStudent(t.db)
    const id = await note(a.id, 'school', '不合适的话', NOW)

    expect((await send(ops, 'POST', `api/walls/notes/${id}/remove`, { reason: '  ' })).statusCode).toBe(422)
    expect((await send(ops, 'POST', `api/walls/notes/${id}/remove`, { reason: '字'.repeat(201) })).statusCode).toBe(422)
    const removed = await send(ops, 'POST', `api/walls/notes/${id}/remove`, { reason: '广告' })
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json()).toMatchObject({ id, removed: { by: 'ops1', reason: '广告', at: NOW.toISOString() } })
    expect(await t.db.selectFrom('wallNotes').select(['removedBy', 'removedReason']).where('id', '=', id).executeTakeFirst()).toEqual({
      removedBy: 'ops1',
      removedReason: '广告',
    })
    const again = await send(ops, 'POST', `api/walls/notes/${id}/remove`, { reason: '广告' })
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'stale_version'])
    expect((await send(ops, 'POST', 'api/walls/notes/999999/remove', { reason: '广告' })).statusCode).toBe(404)

    const actions = await t.db.selectFrom('adminActions').selectAll().execute()
    expect(actions).toEqual([
      expect.objectContaining({ accountName: 'ops1', action: 'remove_wall_note', targetKind: 'wall_note', targetId: String(id), detail: { wallId: 'school', studentId: a.id } }),
    ])
  })

  test('customer service may read the walls and take a note down; teaching may not open them', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const cs = await t.sessionAs(['cs'], 'cs1')
    const a = await insertStudent(t.db)
    const id = await note(a.id, 'school', '你好', NOW)
    expect((await send(cs, 'GET', 'api/walls')).statusCode).toBe(200)
    expect((await send(cs, 'POST', `api/walls/notes/${id}/remove`, { reason: '广告' })).statusCode).toBe(200)
    const teach = await t.sessionAs(['teach'], 'teach1')
    expect((await send(teach, 'GET', 'api/walls')).statusCode).toBe(403)
  })
})
