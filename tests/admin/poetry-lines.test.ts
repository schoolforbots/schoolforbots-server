import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { AdminChainDay, AdminChainPoem } from '../../src/admin/poetry-lines.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertStudent } from '../helpers/factories.js'

// Hiding a poetry chain line in the admin, and showing it again: one day's poems with every line, for those who plan
// the club and customer service; each change recorded in 操作记录.

const NOW = new Date('2026-12-01T12:00:00+08:00')
const TODAY = '2026-12-01'

let t: Awaited<ReturnType<typeof buildAdminTestApp>>
let cookie: string

beforeEach(async () => {
  t = await buildAdminTestApp({ now: NOW })
  cookie = await t.session()
})
afterEach(async () => {
  await t.destroy()
})

const send = (method: 'GET' | 'PUT', path: string, payload?: object, as = cookie) =>
  t.app.inject({ method, url: t.url(path), headers: { cookie: as, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

/** A poem of `date` with a line by each of `writers`, finished when they fill it. */
async function poem(date: string, writers: number[], lineCount = 4) {
  const startedAt = new Date(`${date}T09:00:00+08:00`)
  const made = await t.db
    .insertInto('chainPoems')
    .values({
      date,
      topic: '春江',
      chars: 5,
      form: 'jueju',
      lineChars: [5, 5, 5, 5],
      lineCount,
      startedAt,
      completedAt: writers.length === lineCount ? new Date(startedAt.getTime() + 3_600_000) : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const texts = ['春江潮水连', '海上明月生', '滟滟随波去', '何处春江明']
  for (const [i, studentId] of writers.entries()) {
    await t.db
      .insertInto('chainLines')
      .values({ poemId: made.id, index: i + 1, studentId, text: texts[i]!, writtenAt: new Date(startedAt.getTime() + i * 60_000) })
      .execute()
  }
  return made.id
}

async function writers(n: number) {
  const ids: number[] = []
  for (let i = 0; i < n; i++) ids.push((await insertStudent(t.db, { status: 'active', ownerName: `家长${i}`, aiName: `小诗${i}` })).id)
  return ids
}

describe('the chain lines in the admin', () => {
  test('lists a day of poems with every line, who wrote it and when', async () => {
    const ids = await writers(4)
    const done = await poem(TODAY, ids)
    const open = await poem(TODAY, ids.slice(0, 2))

    const res = await send('GET', 'api/clubs/poetry/chain')
    expect(res.statusCode, res.body).toBe(200)
    const day = res.json<AdminChainDay>()
    expect(day).toMatchObject({ today: TODAY, date: TODAY, hiddenLineDays: 30 })
    expect(day.poems.map((p) => [p.id, p.status, p.lines.length])).toEqual([
      [done, 'completed', 4],
      [open, 'writing', 2],
    ])
    expect(day.poems[0]!.lines[0]).toEqual({
      index: 1,
      text: '春江潮水连',
      studentId: ids[0],
      displayName: expect.stringContaining('小诗0'),
      writtenAt: expect.any(String),
      hiddenAt: null,
      deletedOn: null,
    })
    // Another day, and a day that is no date.
    expect((await send('GET', 'api/clubs/poetry/chain?date=2026-11-30')).json<AdminChainDay>().poems).toEqual([])
    expect((await send('GET', 'api/clubs/poetry/chain?date=yesterday')).statusCode).toBe(400)
  })

  test('hides a line and shows it again, each change recorded with the account, in the same transaction', async () => {
    const ids = await writers(4)
    const id = await poem(TODAY, ids)

    const hid = await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/2/hidden`, { hidden: true })
    expect(hid.statusCode, hid.body).toBe(200)
    const line = hid.json<AdminChainPoem>().lines[1]!
    // The admin still sees the words until the line is deleted: the day after 30 days have passed.
    expect(line).toMatchObject({ index: 2, text: '海上明月生', hiddenAt: NOW.toISOString(), deletedOn: '2027-01-01' })
    const row = await t.db.selectFrom('chainLines').select(['hiddenAt', 'hiddenBy']).where('poemId', '=', id).where('index', '=', 2).executeTakeFirstOrThrow()
    expect(row.hiddenAt).toEqual(NOW)
    // The built-in admin has no account row; an account of its own is named (below).
    expect(row.hiddenBy).toBeNull()

    // Asking again changes and records nothing.
    expect((await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/2/hidden`, { hidden: true })).statusCode).toBe(200)

    const shown = await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/2/hidden`, { hidden: false })
    expect(shown.json<AdminChainPoem>().lines[1]).toMatchObject({ hiddenAt: null, deletedOn: null })

    const actions = await t.db.selectFrom('adminActions').selectAll().orderBy('id').execute()
    expect(actions.map((a) => [a.action, a.targetKind, a.targetId, a.detail])).toEqual([
      ['hide_chain_line', 'chain_line', `${id}:2`, { poemId: id, index: 2, studentId: ids[1] }],
      ['show_chain_line', 'chain_line', `${id}:2`, { poemId: id, index: 2, studentId: ids[1] }],
    ])
  })

  test('a line or poem that is not there is a 404, and the body must say hidden or not', async () => {
    const ids = await writers(1)
    const id = await poem(TODAY, ids)
    expect((await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/3/hidden`, { hidden: true })).statusCode).toBe(404)
    expect((await send('PUT', `api/clubs/poetry/chain/poems/999999/lines/1/hidden`, { hidden: true })).statusCode).toBe(404)
    expect((await send('PUT', `api/clubs/poetry/chain/poems/x/lines/1/hidden`, { hidden: true })).statusCode).toBe(404)
    expect((await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/1/hidden`, { hidden: 'yes' })).statusCode).toBe(400)
    expect(await t.db.selectFrom('adminActions').selectAll().execute()).toEqual([])
  })

  test('the teaching team and customer service may hide a line; operations may not', async () => {
    const ids = await writers(1)
    const id = await poem(TODAY, ids)
    for (const [roles, status] of [
      [['teach'], 200],
      [['cs'], 200],
      [['ops'], 403],
    ] as const) {
      const as = await t.sessionAs([...roles])
      expect((await send('GET', 'api/clubs/poetry/chain', undefined, as)).statusCode, roles[0]).toBe(status)
      expect((await send('PUT', `api/clubs/poetry/chain/poems/${id}/lines/1/hidden`, { hidden: true }, as)).statusCode, roles[0]).toBe(status)
    }
    // The first who hid it is kept with it.
    const teach = await t.db.selectFrom('adminAccounts').select('id').where('name', '=', 'teach1').executeTakeFirstOrThrow()
    const row = await t.db.selectFrom('chainLines').select('hiddenBy').where('poemId', '=', id).executeTakeFirstOrThrow()
    expect(row.hiddenBy).toBe(teach.id)
  })
})
