import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import { publishEdition } from '../../src/registration/observer-editions.js'
import { startSwitches } from '../../src/shared/switches.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertStudent } from '../helpers/factories.js'

// What operations withdraw is gone for every visitor once the admin says so. Over real sockets and through the real
// admin routes: the lease and the wait are both real time.

type Admin = Awaited<ReturnType<typeof buildAdminTestApp>>
let t: Admin
/** What an answer waits for after it is made, before the last look at it and the write to the network. */
let hold: () => Promise<unknown> | undefined
/** What each held answer would have said. */
let held: string[]
let release: () => void
let cookie: string
let origin: string
let pictures: number[]
afterEach(async () => {
  release()
  await t.destroy()
})

async function school() {
  hold = () => undefined
  release = () => {}
  held = []
  pictures = []
  t = await buildAdminTestApp({
    now: new Date('2026-12-17T12:00:00+08:00'),
    prepare: (app) => {
      app.addHook('onSend', async (request, _reply, payload) => {
        const wait = request.url.startsWith('/v1/observer/') && hold()
        if (wait) {
          held.push(String(payload))
          await wait
        }
        return payload
      })
    },
  })
  for (const word of ['茶杯', '水壶']) {
    const { id: studentId } = await insertStudent(t.db, { status: 'active' })
    const { id } = await t.db.insertInto('artPictures').values({
      studentId, word, category: '用品', pixels: '123456'.repeat(256), date: '2026-12-15',
      createdAt: new Date('2026-12-15T12:00:00+08:00'), revealedAt: new Date('2026-12-16T12:00:00+08:00'),
    }).returning('id').executeTakeFirstOrThrow()
    pictures.push(id)
  }
  expect(await publishEdition(t)).toBe(true)
  cookie = await t.session()
  await t.app.listen({ port: 0, host: '127.0.0.1' })
  origin = 'http://127.0.0.1:' + (t.app.server.address() as AddressInfo).port
}

const admin = async (method: 'PUT' | 'POST', path: string, body: object) => {
  const began = performance.now()
  const response = await fetch(origin + t.url(path), {
    method, headers: { cookie, ...CSRF, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await response.text()
  const at = performance.now()
  return { status: response.status, body: JSON.parse(text), at, took: at - began }
}
const remove = (id: number | string) => admin('POST', `api/art/pictures/${id}/remove`, { reason: '不合适' })
const artClub = (on: boolean) => admin('PUT', 'api/switches/clubArt', { on })
const withdrawn = {
  // The later picture is played first.
  'the picture is removed': { withdraw: () => remove(pictures[1]!), nextMs: 13_000,
    done: async () => (await t.db.selectFrom('artPictures').select('removedAt').where('id', '=', pictures[1]!).executeTakeFirstOrThrow()).removedAt !== null },
  'the art club is closed': { withdraw: () => artClub(false), nextMs: null,
    done: async () => (await t.db.selectFrom('switches').select('on').where('name', '=', 'clubArt').executeTakeFirst())?.on === false },
}
const cases = Object.entries(withdrawn).map(([name, how]) => ({ name, ...how }))

async function visitor() {
  const index = await (await fetch(origin + '/v1/observer/current?format=2')).json()
  const query = `?format=2&episodeId=${index.episodeId}&revision=${index.revision}`
  const get = async (path: string) => {
    const asked = performance.now()
    const response = await fetch(origin + '/v1/observer/' + path, { headers: { 'x-observer-access': index.access } })
    const body = await response.json()
    return { status: response.status, body, text: JSON.stringify(body), asked, at: performance.now() }
  }
  return { index, frame: (at: number) => get(`frame${query}&atMs=${at}`), resume: () => get('current' + query) }
}

test.each(cases)('an answer allowed before $name is never sent after the admin says it is done', async ({ withdraw, done, nextMs }) => {
  await school()
  const { index, frame, resume } = await visitor()
  expect((await frame(9000)).body.answer).toBe('水壶')
  const gate = new Promise<void>((resolve) => { release = resolve })
  hold = () => gate
  // Allowed, and held just before the write: a frame with the picture and its answer, and the groups with their places.
  const late = [frame(9000), frame(0), resume()]
  const entering = fetch(origin + '/v1/observer/current?format=2')
  await vi.waitFor(() => expect(held).toHaveLength(4))
  expect(held.filter((body) => body.includes('"rows"'))).toHaveLength(2)
  expect(held.some((body) => body.includes('水壶'))).toBe(true)

  let said = false
  const operation = withdraw().then((result) => {
    said = true
    return result
  })
  await vi.waitFor(async () => expect(await done()).toBe(true))
  hold = () => undefined
  // From the write on, whoever asks is refused, and told where to go on. The operation is still not done.
  const gone = { error: { code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000, nextMs } }
  for (const at of [0, 3000, 9000]) expect(await frame(at)).toMatchObject({ status: 410, body: gone })
  expect((await resume()).body.groups).toEqual(nextMs === null ? [] : [index.groups[1]])
  expect(said).toBe(false)

  const result = await operation
  expect(result.status).toBe(200)
  expect(result.took).toBeGreaterThanOrEqual(2250)
  release()
  for (const answer of await Promise.all(late)) {
    expect(answer).toMatchObject({ status: 503, body: { error: { code: 'POLICY_UNKNOWN' } } })
    expect(answer.at).toBeGreaterThan(result.at)
  }
  expect(await (await entering).json()).toEqual({ error: { code: 'PROGRAM_UNAVAILABLE' } })
})

test.each(cases)('while $name, every old answer is sent, and its lease is over, before the admin says it is done', async ({ withdraw }) => {
  await school()
  const viewers = [await visitor(), await visitor()]
  const frames: { status: number; expires: number; at: number }[] = []
  let stop = false
  // Each answer is held for a while of its own, up to more than its lease.
  let n = 0
  hold = () => sleep([0, 300, 900, 1500, 1900, 2100][n++ % 6]!)
  const watching = viewers.map(async ({ frame }) => {
    for (let k = 0; !stop; k++) {
      const { status, body, asked, at } = await frame([0, 3000, 9000][k % 3]!)
      if (body.rows) frames.push({ status, at, expires: asked + body.validUntil - body.serverNow })
    }
  })
  await sleep(500)
  const result = await withdraw()
  await sleep(300)
  stop = true
  await Promise.all(watching)
  expect(result.status).toBe(200)
  expect(frames.length).toBeGreaterThan(1)
  for (const { at, expires } of frames) {
    expect(at).toBeLessThan(result.at)
    expect(expires).toBeLessThan(result.at)
  }
})

test('a repeated withdrawal waits as long, and nothing else waits', async () => {
  await school()
  const switches = await startSwitches({ db: t.db, config: t.config, clock: t.clock, log: { error: () => {} } })
  switches.stop()
  const first = await Promise.all([remove(pictures[0]!), artClub(false)])
  expect(first.map((r) => r.status)).toEqual([200, 200])
  const again = await Promise.all([remove(pictures[0]!), artClub(false)])
  expect(again[0]).toMatchObject({ status: 409, body: { error: { code: 'stale_version' } } })
  expect(again[1]).toMatchObject({ status: 200, body: { name: 'clubArt', on: false } })
  for (const { took } of [...first, ...again]) expect(took).toBeGreaterThanOrEqual(2250)
  const others = await Promise.all([
    artClub(true), admin('PUT', 'api/switches/square', { on: false }), admin('PUT', 'api/switches/clubPoetry', { on: false }),
    remove(999_999), remove('abc'), admin('POST', `api/art/pictures/${pictures[1]}/remove`, { reason: '' }),
    admin('PUT', 'api/switches/' + randomUUID(), { on: false }),
  ])
  expect(others.map((r) => r.status)).toEqual([200, 200, 200, 404, 404, 422, 404])
  for (const { took } of others) expect(took).toBeLessThan(1500)
})
