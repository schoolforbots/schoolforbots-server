import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { sql } from 'kysely'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { SchoolStatsResult } from '../../src/protocol/registration/http.js'
import { SchoolCrowd } from '../../src/protocol/registration/portraits.js'
import { CROWD_TTL_MS } from '../../src/registration/crowd.js'
import { withdraw } from '../../src/registration/portrait-store.js'
import type { PortraitStatus, StudentStatus } from '../../src/shared/schema.js'
import { buildTestApp } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'
import { admin, anyPicture, largeOne, outcome, setPortraitsOpen, signIn, went } from '../helpers/portraits.js'

// The school's group picture as anyone may read it: who is in it, who is not, and which pictures can be had.

const LONG_AGO = new Date('2026-10-01T12:00:00+08:00')

let t: Awaited<ReturnType<typeof buildTestApp>>
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
  logs = captureLogs()
  t = await buildTestApp({ pictures: anyPicture(), logger: { level: 'info', stream: logs.stream }, config: { httpRateLimitPerMinute: 100_000 } })
  await setPortraitsOpen(t.db, true)
})
afterEach(() => t.destroy())

let serial = 0
/** A picture as the store leaves it, put there directly: `received` minutes after noon on the first. */
async function picture(studentId: number, status: PortraitStatus, received = 0): Promise<number> {
  const at = new Date(Date.parse('2026-11-01T12:00:00+08:00') + received * 60_000)
  const reviewed = status === 'shown' || status === 'rejected' || status === 'removed'
  const live = status === 'waiting' || status === 'shown'
  const { id } = await t.db
    .insertInto('portraits')
    .values({
      studentId,
      status,
      submitKey: crypto.randomUUID(),
      sha256: `${++serial}`,
      ratio: 0.5114,
      receivedAt: at,
      receivedOn: '2026-11-01',
      reviewedAt: reviewed ? at : null,
      endedAt: live ? null : at,
      token: status === 'shown' ? `token-${serial}` : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (live) await t.db.insertInto('portraitFiles').values([0, 160, 192, 320].map((size) => ({ portraitId: id, size, body: Buffer.from(`${id}/${size}`) }))).execute()
  return id
}

async function student(status: StudentStatus, p: { email?: string; anonymous?: boolean; aiName?: string; queuedAt?: Date } = {}): Promise<number> {
  const { id } = await insertStudent(t.db, { status, createdAt: LONG_AGO, email: p.email, aiName: p.aiName, queuedAt: p.queuedAt })
  if (p.anonymous) await set(id, { liveAnonymous: true })
  return id
}
const set = (id: number, values: { status?: StudentStatus; liveAnonymous?: boolean; aiName?: string; queuedAt?: Date }) =>
  t.db.updateTable('students').set(values).where('id', '=', id).execute()

/** `count` students shown, the last one approved last. */
async function shown(count: number): Promise<{ student: number; picture: number }[]> {
  const all: { student: number; picture: number }[] = []
  for (let i = 0; i < count; i++) {
    const id = await student('active')
    all.push({ student: id, picture: await picture(id, 'shown', i) })
  }
  return all
}

const later = () => t.clock.advance(CROWD_TTL_MS)

async function crowd() {
  const res = await t.app.inject({ method: 'GET', url: '/v1/school/crowd' })
  expect(res.statusCode, res.body).toBe(200)
  const body = res.json()
  expect(Value.Check(SchoolCrowd, body), JSON.stringify([...Value.Errors(SchoolCrowd, body)].slice(0, 3))).toBe(true)
  return body as { more: number; size: number; students: { studentId: number; aiName: string; image: string; ratio: number }[] }
}
const inCrowd = async () => (await crowd()).students.map((s) => s.studentId)
const get = (image: string, size: number | string = 320) => t.app.inject({ method: 'GET', url: `/v1/school/crowd/${image}/${size}.webp` })
const countInStats = async () => {
  const res = await t.app.inject({ method: 'GET', url: '/v1/school/stats' })
  expect(res.statusCode).toBe(200)
  expect(Value.Check(SchoolStatsResult, res.json())).toBe(true)
  return res.json().crowd
}

/** The twenty students of the acceptance criteria's appendix, by their number there. */
async function twenty(): Promise<Record<number, number>> {
  const who: Record<number, number> = {}
  const add = async (n: number, status: StudentStatus, anonymous: boolean, ...pictures: PortraitStatus[]) => {
    who[n] = await student(status, { anonymous, aiName: `同学${n}` })
    for (const [i, one] of pictures.entries()) await picture(who[n]!, one, n * 10 + i)
  }
  await add(1, 'active', false, 'shown')
  await add(2, 'active', true, 'shown')
  await add(3, 'suspended', false, 'shown')
  await add(4, 'active', false, 'waiting')
  await add(5, 'active', false, 'rejected')
  await add(6, 'active', false, 'shown', 'waiting')
  await add(7, 'active', false, 'shown', 'rejected')
  await add(8, 'dropped', false, 'shown')
  await add(9, 'expelled', false, 'shown')
  await add(10, 'active', false)
  await add(11, 'active', false, 'shown')
  await add(12, 'active', false, 'shown')
  await add(13, 'pending', false)
  await add(14, 'waitlisted', false)
  await add(15, 'suspended', true, 'shown')
  await add(16, 'active', true, 'waiting')
  await add(17, 'active', false, 'withdrawn')
  await add(18, 'active', false, 'removed')
  await add(19, 'active', false, 'shown')
  // Left and came back since, without another picture.
  await set(who[19]!, { queuedAt: new Date('2026-11-02T09:00:00+08:00') })
  await add(20, 'active', false, 'shown')
  return who
}

describe('who is in it', () => {
  test('exactly those who may be, each once, by name, number and picture alone', async () => {
    const who = await twenty()
    const body = await crowd()
    // The latest approved first.
    expect(body.students.map((s) => s.studentId)).toEqual([20, 12, 11, 7, 6, 3, 1].map((n) => who[n]))
    expect(body).toMatchObject({ more: 0, size: 320 })
    expect(body.students[0]).toEqual({ studentId: who[20], aiName: '同学20', image: expect.stringMatching(/^token-/), ratio: 0.5114 })
    for (const s of body.students) expect(Object.keys(s)).toEqual(['studentId', 'aiName', 'image', 'ratio'])
    expect(await countInStats()).toBe(7)
  })

  test('anonymous and back, suspended and back, renamed, moved and back: as they are now, without another review', async () => {
    const who = await twenty()
    const all = await inCrowd()
    const without = all.filter((id) => id !== who[11])
    const now = async () => {
      later()
      return inCrowd()
    }
    await set(who[11]!, { liveAnonymous: true })
    expect(await now()).toEqual(without)
    expect(JSON.stringify(await crowd())).not.toContain('同学11')
    // The same place as before: it goes by the approval.
    await set(who[11]!, { liveAnonymous: false })
    expect(await now()).toEqual(all)

    // Suspended: nothing changes, for anyone to compare.
    const before = await crowd()
    await set(who[11]!, { status: 'suspended' })
    later()
    expect({ ...(await crowd()), generatedAt: '' }).toEqual({ ...before, generatedAt: '' })

    for (const status of ['pending', 'waitlisted'] as const) {
      await set(who[11]!, { status })
      expect(await now()).toEqual(without)
    }
    await set(who[11]!, { status: 'active', aiName: '新名字' })
    expect(await now()).toEqual(all)
    expect((await crowd()).students.find((s) => s.studentId === who[11])!.aiName).toBe('新名字')
  })

  test.each(['dropped', 'expelled'] as const)('%s, and not back in it by coming back', async (status) => {
    const who = await twenty()
    const all = await inCrowd()
    await set(who[11]!, { status })
    later()
    expect(await inCrowd()).toEqual(all.filter((id) => id !== who[11]))
    await set(who[11]!, { status: 'active', queuedAt: t.clock.now() })
    later()
    expect(await inCrowd()).toEqual(all.filter((id) => id !== who[11]))
  })

  test('nobody with five, all six with six', async () => {
    await shown(5)
    expect(await crowd()).toMatchObject({ more: 0, students: [] })
    expect(await countInStats()).toBe(0)
    await picture(await student('active'), 'shown', 9)
    later()
    expect((await crowd()).students).toHaveLength(6)
    expect(await countInStats()).toBe(6)
  })

  test('with 301, the 300 approved last, and one more; anonymous for a while changes neither the order nor who is left out', async () => {
    const all = await shown(301)
    const body = await crowd()
    expect(body).toMatchObject({ more: 1, size: 160 })
    const newestFirst = all.map((s) => s.student).reverse()
    expect(body.students.map((s) => s.studentId)).toEqual(newestFirst.slice(0, 300))
    await set(all[0]!.student, { liveAnonymous: true })
    later()
    expect(await crowd()).toMatchObject({ more: 0 })
    await set(all[0]!.student, { liveAnonymous: false })
    later()
    expect(await inCrowd()).toEqual(newestFirst.slice(0, 300))
    expect(await countInStats()).toBe(300)
  })
})

describe('the switch', () => {
  test('no row is closed; closed there is nobody, open again they are back', async () => {
    await shown(6)
    const [first] = (await crowd()).students
    await t.db.deleteFrom('switches').execute()
    later()
    expect(await crowd()).toMatchObject({ more: 0, students: [] })
    expect(await countInStats()).toBe(0)
    expect((await get(first!.image)).statusCode).toBe(404)
    await setPortraitsOpen(t.db, true)
    later()
    expect((await crowd()).students).toHaveLength(6)
    await setPortraitsOpen(t.db, false)
    later()
    expect((await crowd()).students).toEqual([])
  })
})

describe('the pictures', () => {
  test('those in it, in each of the three sizes, and no other', async () => {
    const [one] = await shown(6)
    const { students } = await crowd()
    const mine = students.find((s) => s.studentId === one!.student)!
    for (const size of [320, 192, 160]) {
      const res = await get(mine.image, size)
      expect([res.statusCode, res.body]).toEqual([200, `${one!.picture}/${size}`])
      expect(res.headers).toMatchObject({
        'content-type': 'image/webp',
        'cache-control': 'private, max-age=300',
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
      })
    }
    // Not the large one, not by its number, not by a name that is nobody's.
    for (const [image, size] of [[mine.image, 0], [mine.image, 1200], [mine.image, 'x'], [one!.picture, 320], ['x', 320], ['a%2Fb', 320]] as const) {
      const res = await get(String(image), size)
      expect(res.statusCode, `${image} ${size}`).toBe(404)
      expect(res.headers['access-control-allow-origin']).toBe('*')
    }
  })

  test.each([
    [30, 320, 192],
    [120, 192, 160],
  ])('a page that read %i of them still gets its pictures after one more', async (count, before, after) => {
    await shown(count)
    const page = await crowd()
    expect(page.size).toBe(before)
    await picture(await student('active'), 'shown', 999)
    later()
    expect((await crowd()).size).toBe(after)
    for (const s of page.students) expect((await get(s.image, page.size)).statusCode).toBe(200)
  })

  test('taken back, taken off, replaced, anonymous, left, expelled, closed: the address finds nothing', async () => {
    // Enough for the group picture to stay when seven are gone.
    const all = await shown(14)
    const image = new Map((await crowd()).students.map((s) => [s.studentId, s.image]))
    const [back, off, replaced, anonymous, left, expelled, stays] = all
    const parent = await t.db.selectFrom('students').select('email').where('id', '=', back!.student).executeTakeFirstOrThrow()
    await t.db.transaction().execute((trx) => withdraw(trx, back!.picture, parent.email, t.clock.now()))
    await admin(t).remove(off!.picture)
    await admin(t).approve(await picture(replaced!.student, 'waiting', 500))
    await set(anonymous!.student, { liveAnonymous: true })
    await set(left!.student, { status: 'dropped' })
    await set(expelled!.student, { status: 'expelled' })
    later()
    for (const gone of [back, off, replaced, anonymous, left, expelled]) {
      for (const size of [320, 192, 160]) expect((await get(image.get(gone!.student)!, size)).statusCode).toBe(404)
    }
    expect((await get(image.get(stays!.student)!)).statusCode).toBe(200)
    // The new one has a name of its own.
    const now = (await crowd()).students.find((s) => s.studentId === replaced!.student)!
    expect(now.image).not.toBe(image.get(replaced!.student))
    expect((await get(now.image)).statusCode).toBe(200)

    await setPortraitsOpen(t.db, false)
    later()
    expect((await get(image.get(stays!.student)!)).statusCode).toBe(404)
  })

  test('its student waiting for a class, whether shown, never shown or not reviewed yet: only the parent still sees it', async () => {
    await shown(6)
    const email = 'mum@example.com'
    const [seen, unseen, unreviewed] = [await student('active', { email }), await student('active', { email, anonymous: true }), await student('active', { email })]
    const mum = await signIn(t, email)
    const pictures = { seen: await picture(seen, 'shown', 50), unseen: await picture(unseen, 'waiting', 51), unreviewed: await picture(unreviewed, 'waiting', 52) }
    await admin(t).approve(pictures.unseen)
    const { token } = await t.db.selectFrom('portraits').select('token').where('id', '=', pictures.unseen).executeTakeFirstOrThrow()
    const image = (await crowd()).students.find((s) => s.studentId === seen)!.image
    // One not reviewed has no name for an address: its number is all there is to try.
    const addresses = [image, token!, String(pictures.unreviewed)]
    const answers = () => Promise.all(addresses.map(async (one) => (await get(one)).statusCode))
    expect(await answers()).toEqual([200, 404, 404])

    // Not anonymous any more, so that waiting for a class is all that keeps it from being seen.
    for (const id of [seen, unseen, unreviewed]) await set(id, { status: 'pending', liveAnonymous: false })
    t.clock.advance(5 * 60_000)
    for (const one of addresses) {
      for (const size of [0, 160, 192, 320]) expect((await get(one, size)).statusCode, `${one} ${size}`).toBe(404)
    }
    expect((await crowd()).students).toHaveLength(6)
    for (const id of Object.values(pictures)) {
      const mine = await largeOne(t.app, mum, id)
      expect([mine.statusCode, mine.body]).toEqual([200, `${id}/0`])
      expect((await largeOne(t.app, undefined, id)).statusCode).toBe(401)
    }

    for (const id of [seen, unseen, unreviewed]) await set(id, { status: 'active' })
    later()
    expect(await answers()).toEqual([200, 200, 404])
  })

  test('approved but never shown, for being anonymous or while closed: not to be had by its name either', async () => {
    await shown(6)
    const hidden = await student('active', { anonymous: true })
    const waiting = await picture(hidden, 'waiting', 50)
    await admin(t).approve(waiting)
    await setPortraitsOpen(t.db, false)
    const unseen = await picture(await student('active'), 'waiting', 51)
    expect(await went(admin(t).approve(unseen))).toBe('ok')
    const tokens = await t.db.selectFrom('portraits').select(['id', 'token']).where('id', 'in', [waiting, unseen]).orderBy('id').execute()
    // 128 random bits.
    for (const { token } of tokens) expect(token).toMatch(/^[\w-]{22}$/)
    for (const { token } of tokens) expect((await get(token!)).statusCode).toBe(404)
    await setPortraitsOpen(t.db, true)
    later()
    expect((await get(tokens[0]!.token!)).statusCode).toBe(404)
    expect((await get(tokens[1]!.token!)).statusCode).toBe(200)
  })
})

describe('reading it', () => {
  test('compressed as the browser takes it, for any site, and asked for again each time', async () => {
    await shown(6)
    const plain = await t.app.inject({ method: 'GET', url: '/v1/school/crowd' })
    expect(plain.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache',
      'access-control-allow-origin': '*',
      vary: 'Accept-Encoding',
    })
    expect(plain.headers['content-encoding']).toBeUndefined()
    const as = (encoding: string) => t.app.inject({ method: 'GET', url: '/v1/school/crowd', headers: { 'accept-encoding': encoding } })
    const br = await as('gzip, deflate, br, zstd')
    expect(br.headers['content-encoding']).toBe('br')
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body)
    const gzip = await as('br;q=0, gzip')
    expect(gzip.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(gzip.rawPayload).toString()).toBe(plain.body)
    expect((await as('identity')).body).toBe(plain.body)
  })

  test('the database is read once in ten seconds, also when the clock is set back', async () => {
    const [one] = await shown(7)
    expect(await inCrowd()).toHaveLength(7)
    await set(one!.student, { liveAnonymous: true })
    t.clock.advance(CROWD_TTL_MS - 1)
    expect(await inCrowd()).toHaveLength(7)
    t.clock.advance(1)
    expect(await inCrowd()).toHaveLength(6)
    await set(one!.student, { liveAnonymous: false })
    t.clock.advance(-3_600_000)
    expect(await inCrowd()).toHaveLength(7)
  })

  test('the school’s other numbers do without it when it cannot be read, and it is read again at once', async () => {
    await shown(6)
    await sql`alter table portraits rename to away`.execute(t.db)
    const res = await t.app.inject({ method: 'GET', url: '/v1/school/crowd' })
    expect(outcome(res)).toEqual([500, 'internal_error'])
    expect(res.headers['access-control-allow-origin']).toBe('*')
    const stats = await t.app.inject({ method: 'GET', url: '/v1/school/stats' })
    expect(stats.statusCode).toBe(200)
    expect(stats.json()).not.toHaveProperty('crowd')
    expect(stats.json().students.total).toBe(6)
    await sql`alter table away rename to portraits`.execute(t.db)
    expect((await crowd()).students).toHaveLength(6)
    expect(await countInStats()).toBe(6)
  })

  test('its number in the stats is as new as it is, not as old as the others', async () => {
    const [one] = await shown(7)
    expect(await countInStats()).toBe(7)
    await set(one!.student, { liveAnonymous: true })
    later()
    expect(await countInStats()).toBe(6)
  })

  test('the pictures are not written to the log one by one; the rest is', async () => {
    await shown(6)
    const [first] = (await crowd()).students
    await get(first!.image)
    await get('nobody')
    const urls = logs.entries().flatMap((e) => (e.req === undefined ? [] : [e.req.url]))
    expect(urls).toEqual(['/v1/school/crowd'])
  })
})

test('with the school’s own limits: 60 requests a minute from one address, and 3000 pictures', async () => {
  const own = await buildTestApp({ pictures: anyPicture() })
  try {
    expect(own.config.httpRateLimitPerMinute).toBe(60)
    const ask = async (url: string, times: number) => {
      const codes = []
      for (let i = 0; i < times; i++) codes.push((await own.app.inject({ method: 'GET', url })).statusCode)
      return codes
    }
    // As many visits as ten of the most there are.
    const pictures = await ask('/v1/school/crowd/x/160.webp', 3001)
    expect(pictures.slice(0, 3000).every((code) => code === 404)).toBe(true)
    expect(pictures[3000]).toBe(429)
    // Counted apart from everything else.
    const rest = await ask('/v1/school/crowd', 61)
    expect(rest.slice(0, 60).every((code) => code === 200)).toBe(true)
    expect(rest[60]).toBe(429)
    const refused = await own.app.inject({ method: 'GET', url: '/v1/school/crowd/x/160.webp' })
    expect(refused.headers['access-control-allow-origin']).toBe('*')
  } finally {
    await own.destroy()
  }
})
