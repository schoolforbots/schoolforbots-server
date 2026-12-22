import { spawnSync } from 'node:child_process'
import { createServer, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openSchool } from '../../scripts/observer-school.example.js'
import { exampleConfig } from '../helpers/app.js'
import { createTestDb } from '../helpers/db.js'

let school: Awaited<ReturnType<typeof openSchool>>
let url: string
let events: Record<string, unknown>[]
let destroy: () => Promise<void>
beforeEach(async () => {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => probe.once('listening', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  const t = await createTestDb()
  destroy = t.destroy
  events = []
  url = 'http://127.0.0.1:' + port
  school = await openSchool({ db: t.db, config: exampleConfig(), port, print: (event) => { events.push(event as never) } })
})
afterEach(async () => {
  await school.close()
  await destroy()
})

const say = async (line: string) => await school.command(line) as Record<string, never>
const get = async (path: string, access?: string) => {
  const response = await fetch(url + '/v1/observer/' + path, { headers: access ? { 'x-observer-access': access } : {} })
  return { status: response.status, body: await response.json() }
}
async function enter() {
  const { body } = await vi.waitFor(async () => {
    const entered = await get('current?format=2')
    expect(entered.body.status).toBe('ready')
    return entered
  }, { timeout: 5000 })
  const query = `format=2&episodeId=${body.episodeId}&revision=${body.revision}`
  return { index: body, frame: (at: number) => get(`frame?${query}&atMs=${at}`, body.access) }
}

test('sets the clock, the calendar, who is where and what the sources say', async () => {
  await say('clock 2027-01-14T10:05:00+08:00')
  await say('scene primary:lesson:3 primary:lesson:2 junior:study:2:doors senior:lesson:4:dismissal talk:2 talk:3 square:4 table:2 library:1')
  expect((await get('environment')).body).toMatchObject({
    state: 'active', calendar: { phase: 'day', reason: 'in_session', nextSchoolDay: '2027-01-14' },
    activities: [{ division: 'primary', kind: 'lesson', count: 5 }, { place: 'square', count: 5 }],
    places: [{ place: 'classroom', count: 11 }, { place: 'doudizhu', count: 2 }, { place: 'square', count: 9 }, { place: 'library', count: 1 }],
  })
  await say('scene square:1')
  expect((await get('environment')).body).toMatchObject({ state: 'active', activities: [] })
  await say('sources class-down')
  expect((await get('environment')).body).toMatchObject({ state: 'partial', sources: { class: { state: 'unavailable' } } })
  await say('sources aged 4500')
  const { sampledAt, validUntil, serverNow } = (await get('environment')).body
  expect(validUntil).toBe(sampledAt + 5000)
  expect(validUntil - serverNow).toBeLessThanOrEqual(500)
  await say('sources frozen')
  await say('advance 6000')
  expect((await get('environment')).body).toMatchObject({ state: 'stale', activities: [], places: [] })
  await say('sources ok')
  await say('scene quiet')
  await say('break 2027-01-15 2027-02-20')
  await say('clock 2027-01-15T00:30:00+08:00')
  expect((await get('environment')).body).toMatchObject({ state: 'quiet',
    calendar: { phase: 'night', reason: 'no_school', nextSchoolDay: '2027-02-20' } })
  for (const wrong of ['', 'scene nowhere:1', 'scene primary:lesson:99', 'draw 4', 'draw 1 odd', 'remove 9', 'clock soon', 'hold all', 'edition 0']) {
    expect(await say(wrong), wrong).toEqual({ error: 'Unknown command. See help.' })
  }
})

test('chooses among good and unfit drawings, and gives one thing at a time an end of its own', async () => {
  expect(await say('draw 1 unrevealed later removed misdated repeated telling')).toEqual({ fit: 1, unfit: 6 })
  const one = await enter()
  expect(one.index.durationMs).toBe(13_000)
  expect((await one.frame(9000)).body.answer).toBe('茶杯')
  await say('draw 0 unrevealed')
  expect((await get('current?format=2')).body.status).toBe('no_program')
  await say('draw 3')
  await say('edition 60000 300')
  const two = await enter()
  await new Promise((resolve) => setTimeout(resolve, 350))
  expect(await two.frame(0)).toMatchObject({ status: 410, body: { error: { code: 'CONTENT_UNAVAILABLE', nextMs: 13_000 } } })
  expect((await two.frame(13_000)).status).toBe(200)
  await say('edition 300')
  const three = await enter()
  await new Promise((resolve) => setTimeout(resolve, 350))
  expect((await three.frame(0)).body.error.code).toBe('EPISODE_EXPIRED')
  await say('edition failed')
  expect((await get('current?format=2')).body.error.code).toBe('PROGRAM_BUILD_FAILED')
  await say('edition auto')
  await enter()
})

test('makes up for a drawing taken down by itself, but not while one edition is held to its own ends', async () => {
  await say('edition 60000')
  const old = await enter()
  expect(await say('remove 1')).toMatchObject({ status: 200 })
  // Far longer than the next edition takes otherwise.
  expect(await get('current?format=2')).toMatchObject({ status: 503, body: { error: { code: 'PROGRAM_PENDING' } } })
  expect((await old.frame(13_000)).body.answer).toBeUndefined()
  expect((await old.frame(22_000)).body.answer).toBe('水壶')
  await say('edition auto')
  const next = await enter()
  expect(next.index.groups).toHaveLength(2)
  expect((await next.frame(9000)).body.answer).toBe('水壶')
})

test('withdraws through the real admin, holds answers on either side of the last look, and logs when each went out', async () => {
  const { index, frame } = await enter()
  await say('watch')
  await say('log')
  await say('hold wire')
  const old = frame(9000)
  await vi.waitFor(async () => expect((await say('status')).holding).toEqual({ wire: 1 }))
  await say('hold check')
  const late = frame(0)
  await vi.waitFor(async () => expect((await say('status')).holding).toEqual({ wire: 1, check: 1 }))
  expect((await say('watch')).changedSinceLast).toEqual([])

  expect(await say('remove 1')).toMatchObject({ status: 200 })
  const { released } = await say('release')
  expect((await old).body.answer).toBe('茶杯')
  expect(await late).toMatchObject({ status: 503, body: { error: { code: 'POLICY_UNKNOWN' } } })
  expect((await frame(0)).body.error).toEqual({ code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000, nextMs: 13_000 })
  expect(await say('artclub off')).toMatchObject({ status: 200, body: { on: false } })
  expect(await say('remove 1')).toMatchObject({ status: 409 })
  const [removal, closing, again] = events as { clicked: number; done: number }[]
  expect(events).toMatchObject([{ what: 'drawing 1', status: 200 }, { what: 'art club', status: 200 }, { what: 'drawing 1', status: 409 }])
  for (const { clicked, done } of [removal!, closing!, again!]) expect(done - clicked).toBeGreaterThanOrEqual(2250)

  const { sent } = await say('log') as unknown as { sent: { path: string; drawing: boolean; answer: boolean; sent: number; out: number; code?: string }[] }
  // Held on the wire: let go by the school long before, and in time.
  const first = sent.find((s) => s.answer)!
  expect(first.sent).toBeLessThan(removal!.clicked)
  expect(first.out).toBeGreaterThanOrEqual(released!)
  expect(sent.filter((s) => s.drawing && s.sent > removal!.done)).toEqual([])
  expect(sent.map((s) => s.code)).toContain('POLICY_UNKNOWN')
  for (const secret of [index.access, index.episodeId, index.revision]) expect(JSON.stringify(sent)).not.toContain(secret)
  // Only the drawing, the switch and what the admin notes of them.
  expect((await say('watch')).changedSinceLast).toEqual(expect.arrayContaining(['art_pictures', 'switches', 'switch_changes']))
  expect((await say('watch')).changedSinceLast).toEqual([])
})

test('has a parent and an admin login of its own, and answers only its own page and origins', async () => {
  const { cookie } = await say('parent')
  const me = await fetch(url + '/v1/parent/me', { headers: { cookie: cookie! } })
  expect(me.status).not.toBe(401)
  expect(await say('admin')).toMatchObject({ page: url + '/example-admin/', code: expect.stringMatching(/^\d{6}$/) })
  expect((await fetch(url + '/v1/observer/environment', { headers: { origin: 'https://example.invalid' } })).status).toBe(403)
})

test.each([
  ['production', ['--isolated'], ''],
  ['test', [], ''],
  ['test', ['--isolated', '0'], ''],
  ['test', ['--isolated', '4322', '65536'], ''],
  ['test', ['--isolated', '4322', 'localhost'], ''],
  ['test', ['--isolated', '4322', '4322'], ''],
  ['test', ['--isolated', '4322', '18084', 'more'], ''],
  ['test', ['--isolated'], 'postgres://example.invalid/shared'],
  ['test', ['--isolated'], 'postgres://127.0.0.1/shared'],
])('refuses an unsafe start (%s, %s, %s) before it asks Docker anything', (mode, args, database) => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/observer.example.ts', ...args], {
    encoding: 'utf8', env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: mode, DATABASE_URL: database,
      DOCKER_CONTEXT: 'observer-test-nonexistent',
    },
  })
  expect(child.status).toBe(1)
  expect(child.stderr).toContain('Requires an isolated test environment')
})
