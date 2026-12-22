import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, inject, test } from 'vitest'
import { ADMIN_PATH, startIsolatedAdmin } from '../isolated-admin/backend.js'

// The back office for trying things out by hand (tests/isolated-admin) does what its README says.

let backend: Awaited<ReturnType<typeof startIsolatedAdmin>>
let distDir: string
beforeEach(async () => {
  distDir = await mkdtemp(join(tmpdir(), 'isolated-admin-'))
  await writeFile(join(distDir, 'index.html'), '<title>built pages</title>')
  backend = await startIsolatedAdmin({ postgresUrl: inject('pgUrl'), port: 0, distDir })
})
afterEach(async () => {
  await backend.close()
  await rm(distDir, { recursive: true })
})

const control = async (what: string, body: object = {}) => {
  const res = await fetch(`${backend.url}/control/${what}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}
const state = async () =>
  (await (await fetch(`${backend.url}/control/state`)).json()) as { schoolTime: string; accounts: { name: string; password: string; code: string }[] }

async function login(name: string): Promise<string> {
  const { password, code } = (await state()).accounts.find((a) => a.name === name)!
  const res = await fetch(`${backend.url}${ADMIN_PATH}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'admin' },
    body: JSON.stringify({ account: name, password, code }),
  })
  expect(res.status, name).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const read = async (cookie: string, path: string) => {
  const res = await fetch(`${backend.url}${ADMIN_PATH}/api/${path}`, { headers: { cookie } })
  return { status: res.status, body: await res.json() }
}

test('serves the built pages, the preset lessons and what the controls set, to this computer alone', async () => {
  expect(await (await fetch(`${backend.url}${ADMIN_PATH}/`)).text()).toContain('built pages')
  expect(await (await fetch(`${backend.url}/`)).text()).toContain('隔离后台控制页')
  const teacher = await login('teacher1')
  expect((await read(await login('helper'), 'lessons/queue')).status).toBe(403)
  await login('teacher2')

  const days = async () => ((await read(teacher, 'lessons/queue')).body.days as { date: string }[]).map((d) => d.date)
  expect((await days()).slice(0, 4)).toEqual(['2027-03-03', '2027-03-04', '2027-03-05', '2027-03-08'])
  const slot = async (date: string, division = 'primary') => (await read(teacher, `lessons/slot?date=${date}&division=${division}`)).body
  expect(await slot('2027-03-08')).toMatchObject({ topic: '春天的声音', title: '听听春天', status: 'approved', lessonDay: true })
  expect(await slot('2027-03-08', 'senior')).toMatchObject({ topic: '日历的由来', status: 'missing' })
  expect(await slot('2027-03-05', 'senior')).toMatchObject({ status: 'flagged' })

  // The queue alone fails, and comes back.
  await control('queue', { fails: true })
  expect((await read(teacher, 'lessons/queue')).status).toBe(503)
  expect(await slot('2027-03-04')).toMatchObject({ title: '影子为什么会变长' })
  await control('queue', { fails: false })
  expect((await read(teacher, 'lessons/queue')).status).toBe(200)

  // A holiday, over another, and taken back.
  expect((await control('add-holiday', { from: '2027-03-08', reopensOn: '2027-03-10' })).status).toBe(200)
  expect(await days()).not.toContain('2027-03-08')
  expect(await slot('2027-03-08')).toMatchObject({ lessonDay: false, topic: '春天的声音' })
  expect((await control('add-holiday', { from: '2027-03-09', reopensOn: '' })).body.message).toContain('重叠')
  expect((await control('add-holiday', { from: '2027-03-12', reopensOn: '2027-03-12' })).status).toBe(422)
  expect((await control('remove-holiday', { from: '2027-03-08' })).body.holidays).toEqual([])
  expect((await control('add-holiday', { from: '2027-03-04', reopensOn: '' })).status).toBe(200)
  expect(await days()).toEqual(['2027-03-03'])

  // A class has begun; past midnight; never back.
  expect((await control('begin', { date: '2027-03-03', division: 'primary' })).status).toBe(200)
  expect(await slot('2027-03-03')).toMatchObject({ locked: true })
  expect((await control('time', { to: '2027-03-04T00:10' })).body.schoolTime).toMatch(/^2027-03-04 00:10:/)
  expect(await slot('2027-03-04')).toMatchObject({ schoolToday: '2027-03-04' })
  expect((await control('time', { to: '2027-03-03 23:50' })).body.message).toContain('不能往回拨')

  // Back to the start, with everyone logged out.
  expect((await control('reset')).body).toMatchObject({ holidays: [], begun: [], queueFails: false })
  expect((await state()).schoolTime).toMatch(/^2027-03-03 20:0/)
  expect((await read(teacher, 'lessons/queue')).status).toBe(401)
  expect((await read(await login('teacher1'), 'lessons/slot?date=2027-03-03&division=primary')).body).toMatchObject({ locked: false })

  // Another site's page: under another name for this address, or without the type only this page sends.
  const other = await new Promise<number>((resolve, reject) => {
    request(`${backend.url.replace('localhost', '127.0.0.1')}/control/state`, { headers: { host: 'example.com' } }, (res) => {
      res.resume()
      resolve(res.statusCode!)
    }).on('error', reject).end()
  })
  expect(other).toBe(403)
  expect((await fetch(`${backend.url}/control/reset`, { method: 'POST', body: '{}' })).status).toBe(415)
})
