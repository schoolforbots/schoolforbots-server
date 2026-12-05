import { afterEach, describe, expect, test } from 'vitest'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertStudent } from '../helpers/factories.js'

// 美术社 in the admin: taking a picture down, with a reason, recorded.

const NOW = new Date('2026-11-02T12:00:00+08:00')
const PIXELS = '00ff00'.repeat(256)

let t: Awaited<ReturnType<typeof buildAdminTestApp>> | undefined
afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const send = (cookie: string, method: string, path: string, payload?: object) =>
  t!.app.inject({ method: method as 'GET', url: t!.url(path), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

async function picture(studentId: number) {
  const row = await t!.db
    .insertInto('artPictures')
    .values({ studentId, date: '2026-11-02', word: '电脑', category: '一种工具', pixels: PIXELS, createdAt: NOW })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

describe('taking a picture down', () => {
  test('needs a reason; keeps the row with who and why, and is recorded', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const ops = await t.sessionAs(['ops'], 'ops1')
    const a = await insertStudent(t.db)
    const id = await picture(a.id)

    expect((await send(ops, 'POST', `api/art/pictures/${id}/remove`, { reason: ' ' })).statusCode).toBe(422)
    expect((await send(ops, 'POST', `api/art/pictures/${id}/remove`, { reason: '字'.repeat(201) })).statusCode).toBe(422)
    const removed = await send(ops, 'POST', `api/art/pictures/${id}/remove`, { reason: '不合适' })
    expect(removed.statusCode, removed.body).toBe(200)
    expect(removed.json()).toEqual({ id, removed: { at: NOW.toISOString(), by: 'ops1', reason: '不合适' } })
    expect(await t.db.selectFrom('artPictures').select(['removedBy', 'removedReason']).where('id', '=', id).executeTakeFirst()).toEqual({
      removedBy: 'ops1',
      removedReason: '不合适',
    })
    const again = await send(ops, 'POST', `api/art/pictures/${id}/remove`, { reason: '不合适' })
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'stale_version'])
    expect((await send(ops, 'POST', 'api/art/pictures/999999/remove', { reason: '不合适' })).statusCode).toBe(404)
    expect((await send(ops, 'POST', 'api/art/pictures/abc/remove', { reason: '不合适' })).statusCode).toBe(404)

    expect(await t.db.selectFrom('adminActions').selectAll().execute()).toEqual([
      expect.objectContaining({ accountName: 'ops1', action: 'remove_art_picture', targetKind: 'art_picture', targetId: String(id), detail: { studentId: a.id } }),
    ])
  })

  test('customer service may take a picture down; teaching may not', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const cs = await t.sessionAs(['cs'], 'cs1')
    const teach = await t.sessionAs(['teach'], 'teach1')
    const a = await insertStudent(t.db)
    const id = await picture(a.id)
    expect((await send(teach, 'POST', `api/art/pictures/${id}/remove`, { reason: '不合适' })).statusCode).toBe(403)
    expect((await send(cs, 'POST', `api/art/pictures/${id}/remove`, { reason: '不合适' })).statusCode).toBe(200)
  })
})
