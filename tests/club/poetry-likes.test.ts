import type { LightMyRequestResponse } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createClubService, type ClubService } from '../../src/club/service.js'
import { poemTopic, type PoetryBank } from '../../src/club/poetry-bank.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// Parents liking chain poems on the website: signed in with the registration service, liking with the club service,
// which serves the poetry club, on one database and one clock.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const SITE = 'https://www.schoolforbots.org'
const BANK: PoetryBank = {
  poemle: [{ sentence: '白日依山尽，黄河入海流', title: '登鹳雀楼', author: '王之涣' }],
  topics: [poemTopic('冬夜', 5, 'jueju')],
}
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
const LINES = ['寒灯照窗纱', '夜雪落空山', '炉火温旧酒', '孤鸿过远川']

let t: TestApp
let club: ClubService
let classNo = 0

beforeEach(async () => {
  t = await buildTestApp()
  club = createClubService({
    db: t.db,
    config: t.config,
    clock: t.clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    poetry: { poetry: BANK, moderator: exampleModerator() },
  })
  await club.app.ready()
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

async function member(email: string) {
  const classId = await insertClass(t.db, { classNo: ++classNo })
  const s = await insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED, email })
  const res = await t.app.inject({ method: 'POST', url: '/v1/me/clubs/poetry', headers: { authorization: `Bearer ${s.key}` } })
  expect(res.statusCode, res.body).toBe(200)
  return s
}

async function signIn(email: string): Promise<string> {
  await t.app.inject({ method: 'POST', url: '/v1/parent/login/code', headers: { origin: SITE }, payload: { email } })
  const code = t.mailer.sent.filter((m) => m.to === email).at(-1)!.code
  const res = await t.app.inject({ method: 'POST', url: '/v1/parent/login', headers: { origin: SITE }, payload: { email, code } })
  expect(res.statusCode, res.body).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]!
}

/** Writes a poem of `count` lines, one line by each of `writers` in turn; returns its id. */
async function poem(writers: { key: string }[], count = 4): Promise<number> {
  // The first one reads the chain, as one who is to start its poem has to.
  const headers = { authorization: `Bearer ${writers[0]!.key}` }
  expect((await club.app.inject({ method: 'GET', url: '/v1/me/clubs/poetry/chain', headers })).statusCode).toBe(200)
  let poemId: number | null = null
  for (let i = 0; i < count; i++) {
    const res: LightMyRequestResponse = await club.app.inject({
      method: 'POST',
      url: '/v1/me/clubs/poetry/chain/lines',
      headers: { authorization: `Bearer ${writers[i]!.key}` },
      payload: { poemId, index: i + 1, text: LINES[i] },
    })
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json<{ poem: { id: number } | null; completed?: { id: number } }>()
    poemId = body.poem?.id ?? body.completed!.id
  }
  return poemId!
}

function like(method: 'PUT' | 'DELETE', id: number, cookie?: string, origin: string | null = SITE) {
  const headers: Record<string, string> = {}
  if (cookie !== undefined) headers.cookie = cookie
  if (origin !== null) headers.origin = origin
  return club.app.inject({ method, url: `/v1/clubs/poetry/chain/poems/${id}/like`, headers })
}

const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code

describe('likes on chain poems', () => {
  test('a parent likes once, takes it back; their own AI’s poem too; the public see the count, the parent their like', async () => {
    const writers = [await member('a@example.com'), await member('b@example.com'), await member('c@example.com'), await member('d@example.com')]
    const id = await poem(writers)
    const mum = await signIn('a@example.com')

    expect((await like('PUT', id, mum)).json()).toEqual({ likes: 1, liked: true })
    expect((await like('PUT', id, mum)).json()).toEqual({ likes: 1, liked: true })

    const pub = await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${id}` })
    expect(pub.json()).toMatchObject({ likes: 1, liked: null })
    const mine = await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${id}`, headers: { cookie: mum, origin: SITE } })
    expect(mine.json()).toMatchObject({ likes: 1, liked: true })
    expect(mine.headers['access-control-allow-origin']).toBe(SITE)
    expect(mine.headers['access-control-allow-credentials']).toBe('true')

    expect((await like('DELETE', id, mum)).json()).toEqual({ likes: 0, liked: false })
    expect((await like('DELETE', id, mum)).json()).toEqual({ likes: 0, liked: false })
  })

  test('liking needs a signed-in parent and the website', async () => {
    const writers = [await member('a@example.com'), await member('b@example.com'), await member('c@example.com'), await member('d@example.com')]
    const id = await poem(writers)
    const mum = await signIn('a@example.com')
    const out = await like('PUT', id)
    expect([out.statusCode, codeOf(out)]).toEqual([401, 'not_logged_in'])
    const elsewhere = await like('PUT', id, mum, 'https://evil.example')
    expect([elsewhere.statusCode, codeOf(elsewhere)]).toEqual([403, 'forbidden_origin'])
    const none = await like('PUT', id, mum, null)
    expect([none.statusCode, codeOf(none)]).toEqual([403, 'forbidden_origin'])
    expect((await like('PUT', 999_999, mum)).statusCode).toBe(404)
    const preflight = await club.app.inject({ method: 'OPTIONS', url: `/v1/clubs/poetry/chain/poems/${id}/like`, headers: { origin: SITE } })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, POST, PUT, DELETE')
  })

  test('3 days from the day a poem was finished, or, not finished, started; then like_closed', async () => {
    const writers = [await member('a@example.com'), await member('b@example.com'), await member('c@example.com'), await member('d@example.com')]
    const done = await poem(writers)
    // Half a poem, by two who have not written today: abandoned at midnight.
    const more = [await member('e@example.com'), await member('f@example.com')]
    const half = await poem(more, 2)
    const mum = await signIn('a@example.com')

    // The one being written may be liked too.
    expect((await like('PUT', half, mum)).json()).toEqual({ likes: 1, liked: true })

    const body = (await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${done}` })).json<{ likeUntil: string }>()
    // Started 2026-11-02 (the test clock's day): liking closes at 2026-11-05 00:00 in the school's time zone.
    expect(body.likeUntil).toBe(new Date('2026-11-05T00:00:00+08:00').toISOString())

    t.clock.set(new Date('2026-11-04T23:59:00+08:00'))
    expect((await like('PUT', done, mum)).statusCode).toBe(200)
    const abandoned = await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${half}` })
    expect(abandoned.json()).toMatchObject({ status: 'abandoned', likes: 1 })

    t.clock.set(new Date('2026-11-05T00:00:00+08:00'))
    const closed = await like('PUT', done, mum)
    expect([closed.statusCode, codeOf(closed)]).toEqual([409, 'like_closed'])
    expect(codeOf(await like('DELETE', half, mum))).toBe('like_closed')
  })

  test('a half poem finished later is open again for 3 days from that day, with the likes it had', async () => {
    const id = await poem([await member('a@example.com'), await member('b@example.com')], 2)
    const [mum, dad] = [await signIn('a@example.com'), await signIn('b@example.com')]
    expect((await like('PUT', id, mum)).json()).toEqual({ likes: 1, liked: true })
    const makeUp = async (email: string, index: number) => {
      const s = await member(email)
      const res = await club.app.inject({
        method: 'POST',
        url: '/v1/me/clubs/poetry/chain/lines',
        headers: { authorization: `Bearer ${s.key}` },
        payload: { poemId: id, index, text: LINES[index - 1], date: '2026-11-02', makeup: true },
      })
      expect(res.statusCode, res.body).toBe(200)
    }

    // Made up in part: closed as before.
    t.clock.set(new Date('2026-11-23T12:00:00+08:00'))
    await makeUp('c@example.com', 3)
    expect(codeOf(await like('PUT', id, dad))).toBe('like_closed')
    await makeUp('d@example.com', 4)
    const mine = await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${id}`, headers: { cookie: mum, origin: SITE } })
    expect(mine.json()).toMatchObject({ status: 'completed', likes: 1, liked: true, likeUntil: new Date('2026-11-26T00:00:00+08:00').toISOString() })
    expect((await like('PUT', id, mum)).json()).toEqual({ likes: 1, liked: true })
    expect((await like('PUT', id, dad)).json()).toEqual({ likes: 2, liked: true })

    t.clock.set(new Date('2026-11-25T23:59:59+08:00'))
    expect((await like('DELETE', id, mum)).json()).toEqual({ likes: 1, liked: false })
    t.clock.set(new Date('2026-11-26T00:00:00+08:00'))
    for (const method of ['PUT', 'DELETE'] as const) expect(codeOf(await like(method, id, dad))).toBe('like_closed')
  })

  test('a day by likes: most first, then the one finished first, the half poems last; all on one page', async () => {
    const day1 = [await member('a@example.com'), await member('b@example.com'), await member('c@example.com'), await member('d@example.com')]
    const first = await poem(day1)
    const day1b = [await member('e@example.com'), await member('f@example.com'), await member('g@example.com'), await member('h@example.com')]
    const second = await poem(day1b)
    const half = await poem([await member('i@example.com')], 1)
    const mum = await signIn('a@example.com')
    const dad = await signIn('e@example.com')
    await like('PUT', second, mum)
    await like('PUT', second, dad)
    await like('PUT', first, mum)

    t.clock.advance(24 * 3_600_000)
    const res = await club.app.inject({ method: 'GET', url: '/v1/clubs/poetry/chain/poems?date=2026-11-02&sort=likes' })
    expect(res.statusCode, res.body).toBe(200)
    const list = res.json<{ poems: { id: number; likes: number }[]; nextBefore: number | null }>()
    expect(list.poems.map((p) => [p.id, p.likes])).toEqual([
      [second, 2],
      [first, 1],
      [half, 0],
    ])
    expect(list.nextBefore).toBeNull()

    for (const q of ['sort=likes', 'date=2026-11-02&sort=likes&before=5', 'date=2026-11-02&sort=new']) {
      const bad = await club.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems?${q}` })
      expect([bad.statusCode, codeOf(bad)]).toEqual([400, 'invalid_request'])
    }
  })
})
