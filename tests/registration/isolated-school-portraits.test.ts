import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { request } from 'node:http'
import { connect, createSecureServer, type ClientHttp2Session } from 'node:http2'
import { connect as connectTo, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import { Calls } from '../isolated-school/faults.js'
import { certificateIn } from '../isolated-school/https.js'
import { startNetwork, UNDER_WAY } from '../isolated-school/network.js'
import { apart, plainColours } from '../isolated-school/pack-drawings.js'
import { makePack, measure, TRACES, wrongWith, type PackedPicture } from '../isolated-school/picture-pack.js'
import { startPostgres } from '../isolated-school/postgres.js'
import { startIsolatedSchool } from '../isolated-school/school.js'

// The isolated school (tests/isolated-school) does for the group picture what its PORTRAITS.md says. The HTTPS in front
// of it needs a container that reaches this computer, and is tried by hand.

const SITE = 'http://localhost:4321'

let postgres: Awaited<ReturnType<typeof startPostgres>>
let school: Awaited<ReturnType<typeof startIsolatedSchool>>
let dir: string
let made: Awaited<ReturnType<typeof makePack>>
const folders = () => ({ pack: join(dir, 'pack'), made: join(dir, 'made') })
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'isolated-portraits-'))
  // A few of each kind are enough here: the sets go round.
  ;[postgres, made] = await Promise.all([startPostgres(), makePack({ ...folders(), most: 6 })])
}, 120_000)
afterAll(async () => {
  await postgres.stop()
  await rm(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  school = await startIsolatedSchool({ postgresUrl: postgres.getConnectionUri(), port: 0, pack: folders() })
})
afterEach(() => school.close())

// Bodies are read as the tests need them.
type Body = Record<string, any>

async function ask(method: string, path: string, p: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const raw = p.body instanceof Uint8Array
  const res = await fetch(school.url + path, {
    method,
    headers: { ...(p.cookie === undefined ? {} : { cookie: p.cookie }), ...(p.body === undefined || raw ? {} : { 'content-type': 'application/json' }), ...p.headers },
    ...(p.body === undefined ? {} : { body: raw ? new Uint8Array(p.body as Uint8Array) : JSON.stringify(p.body) }),
  })
  const bytes = Buffer.from(await res.arrayBuffer())
  const json = res.headers.get('content-type')?.startsWith('application/json') === true
  return { status: res.status, cookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '', bytes, body: (json ? JSON.parse(bytes.toString('utf8')) : {}) as Body }
}
const control = async (what: string, body: object = {}) => {
  const res = await ask('POST', `/control/${what}`, { body })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}
const look = async (what: string) => (await ask('GET', `/control/${what}`)).body
/** The group picture keeps what it read for ten seconds of the school's. */
async function crowd() {
  const { schoolTime } = await look('time')
  const later = new Date(new Date(`${(schoolTime as string).replace(' ', 'T')}Z`).getTime() + 11_000)
  await control('time', { to: later.toISOString().slice(0, 19).replace('T', ' ') })
  return (await ask('GET', '/v1/school/crowd')).body.students as { studentId: number; aiName: string; image: string }[]
}
async function parent(email: string): Promise<string> {
  const headers = { origin: SITE }
  expect((await ask('POST', '/v1/parent/login/code', { headers, body: { email } })).status).toBe(200)
  const { code } = ((await look('mails')).mails as { to: string; code: string }[]).findLast((m) => m.to === email)!
  return (await ask('POST', '/v1/parent/login', { headers, body: { email, code } })).cookie
}
async function admin() {
  const { path, accounts } = await look('accounts')
  const { name, password, code } = accounts[0]
  const { cookie } = await ask('POST', `${path}api/login`, { headers: { 'x-requested-with': 'admin' }, body: { account: name, password, code } })
  return (method: string, route: string, body?: unknown) =>
    ask(method, `${path}api${route}`, { cookie, headers: { 'x-requested-with': 'admin' }, ...(body === undefined ? {} : { body }) })
}
const file = (name: string) => readFileSync(join(folders().pack, name))
const handIn = (cookie: string, student: number, name: string, key = randomUUID()) =>
  ask('POST', `/v1/parent/students/${student}/portraits?key=${key}&agreed=true`, {
    cookie, headers: { origin: SITE, 'content-type': 'application/octet-stream' }, body: file(name),
  })
const counted = async () => {
  const { open, switched, waiting, shown, ended } = await look('portraits')
  return { open, switched, waiting, shown, ended }
}

test('the pack has a picture of every kind, and the school takes and refuses those it should', () => {
  expect(made.wrong).toEqual([])
  const of = (name: string) => made.pictures.find((p) => p.file === name) as PackedPicture
  for (let i = 1; i <= 13; i++) expect(made.pictures.some((p) => p.for.includes(`B03.${i}`) && p.expected === 'refused')).toBe(true)
  expect([of('B03-11-clear-9.9.png').clearPercent, of('B04-clear-10.png').clearPercent]).toEqual([9.9, 10])
  expect([of('B03-05-over-5MB.png').bytes, of('B04-5MB.png').bytes, of('J11-250KB.png').bytes, of('J11-1MB.png').bytes]).toEqual([5242881, 5242880, 256000, 1048576])
  expect([of('J6-turned.png'), of('J6-turned.webp')].map((p) => [p.width, p.height])).toEqual([[620, 1020], [620, 1020]])
  for (const name of ['B12-author-and-place.png', 'B12-author-and-place.webp']) for (const trace of TRACES.slice(0, 2)) expect(file(name).includes(trace)).toBe(true)
  const colours = plainColours()
  expect(colours).toHaveLength(300)
  expect(Math.min(...colours.flatMap((a, i) => colours.slice(0, i).map((b) => apart(a, b))))).toBeGreaterThanOrEqual(40)
})

test('a picture made for one size is found out when it is a pixel off', async () => {
  for (const [name, says] of [
    ['B03-07-figure-399.png', '形象高应该是 399，量出来是 398'], ['B04-figure-400.png', '形象高应该是 400，量出来是 399'],
    ['B03-08-figure-1210x1000.png', '形象高应该是 1000，量出来是 999'], ['B04-figure-1200x1000.png', '形象高应该是 1000，量出来是 999'],
  ] as const) {
    const listed = made.pictures.find((p) => p.file === name)!
    expect(wrongWith(listed)).toBeNull()
    // Without the last row of the figure.
    const { width, height, figureHeight } = listed
    const top = (height! - figureHeight!) / 2
    const shorter = await sharp(file(name)).extract({ left: 0, top: 0, width: width!, height: top + figureHeight! - 1 }).png().toBuffer()
    expect(wrongWith({ ...listed, ...(await measure(shorter)) })).toBe(says)
  }
})

test('starts closed, and every set takes the place of the one before', async () => {
  expect(await counted()).toEqual({ open: false, switched: false, waiting: 0, shown: 0, ended: 0 })
  // Nobody of the sets is there until one is put in: whoever registers first gets the next number.
  expect((await look('students')).students).toHaveLength(43)

  await control('portraits', { set: 'appendix' })
  expect(await counted()).toEqual({ open: true, switched: true, waiting: 3, shown: 12, ended: 4 })
  expect((await crowd()).map((s) => s.aiName).sort()).toEqual(['附录01', '附录03', '附录06', '附录07', '附录11', '附录12', '附录20'])
  const students = (await look('students')).students as { number: string; name: string; email: string; status: string }[]
  expect(students.filter((s) => s.email === 'c@example.com').map((s) => s.status)).toEqual(['pending', 'waitlisted', 'dropped', 'expelled'])

  for (const [set, shown, waiting] of [['5', 5, 0], ['6', 6, 0], ['30', 30, 0], ['301', 301, 0], ['waiting-100', 0, 100]] as const) {
    await control('portraits', { set, pictures: 'plain' })
    expect(await counted()).toEqual({ open: true, switched: true, waiting, shown, ended: 0 })
  }
  await control('portraits', { set: '30', pictures: 'wide' })
  await control('portraits', { set: '6' })
  expect((await crowd()).map((s) => s.aiName)).toEqual(expect.arrayContaining(['名字一共有十个汉字呀', '<b>"鱼"</b>', '<img src=x']))
  await control('portraits', { set: '5' })
  expect(await crowd()).toEqual([])
  for (const body of [{ set: '7' }, { set: '120', pictures: 'wide' }, { set: '6', pictures: 'square' }, { set: '6', open: 'yes' }, {}]) {
    expect((await ask('POST', '/control/portraits', { body })).status).toBe(422)
  }

  await (await admin())('PUT', '/portraits/switch', { open: false })
  expect(await counted()).toMatchObject({ open: false, switched: true })
  await control('portraits', { set: 'none' })
  expect(await counted()).toEqual({ open: false, switched: false, waiting: 0, shown: 0, ended: 0 })
  expect(await control('portraits', { set: 'none', open: true })).toMatchObject({ open: true, stored: { files: 0, bytes: 0 } })
}, 60_000)

test('all 300 pictures come when they are asked for at the same moment', async () => {
  await control('portraits', { set: '300' })
  const students = await crowd()
  expect(students).toHaveLength(300)
  // Over connections that are there already, so that it is the school's own that all begin at once.
  const { port } = new URL(school.url)
  const sockets: Socket[] = []
  for (let i = 0; i < 300; i += 50) {
    const more = Array.from({ length: 50 }, () => connectTo(Number(port), '127.0.0.1'))
    await Promise.all(more.map((socket) => new Promise((resolve, reject) => { socket.once('connect', resolve).once('error', reject) })))
    sockets.push(...more)
  }
  let begun = 0
  const count = () => { begun++ }
  subscribe('net.client.socket', count)
  try {
    const statuses = await Promise.all(students.map(({ image }, i) => new Promise((resolve) => {
      request({ path: `/v1/school/crowd/${image}/160.webp`, headers: { host: `127.0.0.1:${port}` }, createConnection: () => sockets[i]! }, (res) => {
        res.resume().on('end', () => resolve(res.statusCode))
      }).on('error', () => resolve('cut')).end()
    })))
    expect(statuses.filter((status) => status !== 200)).toEqual([])
    expect(begun).toBeLessThanOrEqual(64)
  } finally {
    unsubscribe('net.client.socket', count)
    for (const socket of sockets) socket.destroy()
  }
}, 60_000)

test('a student is made anonymous, waits for a class, leaves and comes back as the school has it', async () => {
  await control('portraits', { set: '6' })
  const [one, ...others] = await crowd()
  const number = `#${String(one!.studentId).padStart(4, '0')}`
  // One more is shown throughout, or the five left would be too few.
  await control('student', { number: '#0001', ai: '小鱼' })
  const cookie = await parent('b@example.com')
  expect((await handIn(cookie, 46, 'B10-01.png')).status).toBe(201)
  const [waiting] = (await look('portraits?student=%230046')).pictures
  expect((await (await admin())('POST', `/portraits/${waiting.id}/approve`)).status).toBe(200)
  expect(await crowd()).toHaveLength(7)

  for (const change of [{ anonymous: true }, { status: 'pending' }, { status: 'waitlisted' }]) {
    await control('student', { number, ...change })
    expect((await crowd()).map((s) => s.studentId)).not.toContain(one!.studentId)
    await control('student', { number, anonymous: false, status: 'active' })
    expect(await crowd()).toHaveLength(others.length + 2)
  }
  const { student } = await control('student', { number, status: 'dropped' })
  expect(student).toMatchObject({ number, status: 'dropped', anonymous: false })
  await control('student', { number, status: 'active' })
  expect(await crowd()).toHaveLength(others.length + 1)
  expect((await look(`portraits?student=${encodeURIComponent(number)}`)).pictures).toMatchObject([{ status: 'shown', beforeReturn: true }])
  expect(await control('clear-portraits')).toEqual({ cleared: 1 })
  expect((await look(`portraits?student=${encodeURIComponent(number)}`)).pictures).toMatchObject([{ status: 'left', files: [] }])
})

test('a picture is handed in through lost answers, a school that cannot save, and one that answers early', async () => {
  await control('portraits', { set: 'none', open: true })
  const cookie = await parent('a@example.com')
  const POST = { method: 'POST', path: '/v1/parent/students/*/portraits' }
  const key = randomUUID()
  await control('fault', { do: 'lose-reply', ...POST })
  await expect(handIn(cookie, 44, 'J11-250KB.png', key)).rejects.toThrow()
  expect((await handIn(cookie, 44, 'J11-250KB.png', key)).status).toBe(200)
  expect(await counted()).toMatchObject({ waiting: 1, ended: 0 })

  for (const kind of ['lose-request', 'fail'] as const) {
    await control('fault', { do: kind, ...POST })
    if (kind === 'fail') expect((await handIn(cookie, 45, 'B10-01.png')).status).toBe(500)
    else await expect(handIn(cookie, 45, 'B10-01.png')).rejects.toThrow()
  }
  expect(await control('refuse-save', { what: 'portrait' })).toMatchObject({ refusesToSave: 'portrait' })
  expect((await handIn(cookie, 45, 'B10-01.png')).status).toBe(500)
  const [first] = (await look('portraits')).pictures
  expect((await (await admin())('POST', `/portraits/${first.id}/approve`)).status).toBe(200)
  await control('refuse-save', { what: null })
  expect(await counted()).toMatchObject({ waiting: 0, shown: 1, ended: 0 })

  // Longer than the school takes: it says so before all of it is there.
  expect((await handIn(cookie, 45, 'B03-05-over-5MB.png')).body.error.code).toBe('payload_too_large')
  expect((await handIn(cookie, 45, 'B03-10-one-corner.png')).body.error).toMatchObject({ code: 'portrait_refused', reason: 'not_transparent' })

  const { uploads } = await look('uploads')
  expect(uploads.map((u: Body) => [u.student, u.received, u.status])).toMatchObject([
    ['#0044', 256000, 201], ['#0044', 256000, 200], ['#0045', file('B10-01.png').length, null], ['#0045', file('B10-01.png').length, null], ['#0045', file('B10-01.png').length, 500],
    ['#0045', expect.any(Number), 413], ['#0045', file('B03-10-one-corner.png').length, 422],
  ])
  const [picture] = (await look('portraits?student=44')).pictures
  const stored = await ask('GET', `/control/portrait-file?id=${picture.id}&size=0`)
  expect(stored.bytes).toHaveLength(picture.files[0].bytes)
  expect((await ask('GET', `/control/portrait-file?id=${picture.id}&size=7`)).status).toBe(404)
})

test('what the school answers before it has the whole picture always arrives', async () => {
  await control('portraits', { set: 'none', open: true })
  const cookie = await parent('a@example.com')
  const headers = { origin: SITE, 'content-type': 'application/octet-stream' }
  const path = (agreed = true) => `/v1/parent/students/44/portraits?key=${randomUUID()}${agreed ? '&agreed=true' : ''}`
  // As fast as it goes: most of a large picture is still on its way when the school answers.
  const often = async (status: number, code: string, p: { cookie?: string; origin?: string; agreed?: boolean } = {}) => {
    for (const name of ['J11-1MB.png', 'J11-250KB.png']) {
      for (let i = 0; i < 6; i++) {
        const res = await ask('POST', path(p.agreed), { cookie: p.cookie ?? cookie, headers: { ...headers, origin: p.origin ?? SITE }, body: file(name) }).catch(() => null)
        expect([name, i, res?.status, res?.body.error.code]).toEqual([name, i, status, code])
      }
    }
  }
  await often(401, 'not_logged_in', { cookie: 'none=1' })
  await often(403, 'forbidden_origin', { origin: 'http://127.0.0.1:4329' })
  await often(400, 'portrait_agree', { agreed: false })

  // Another of the same parent's is still coming.
  const slow = request(school.url + path(), { method: 'POST', headers: { ...headers, cookie, 'content-length': 1000 } })
  slow.on('error', () => undefined)
  slow.write(Buffer.alloc(10))
  await expect.poll(async () => (await look('uploads')).uploads.at(-1)?.received).toBe(10)
  await often(503, 'portrait_busy')
  slow.destroy()
  await expect.poll(async () => (await look('uploads')).uploads.filter((u: Body) => u.state === 'cut')).toHaveLength(1)

  await control('portraits', { set: 'none', open: false })
  await often(409, 'portrait_closed')
  // These the school refuses by their length and closes the connection, also when it gets one late or it is no picture.
  await control('portraits', { set: 'none', open: true })
  expect((await handIn(cookie, 44, 'B03-05-over-5MB.png')).body.error.code).toBe('payload_too_large')
  await control('fault', { do: 'hold-request', method: 'POST', path: '/v1/parent/students/*/portraits', manual: true })
  const late = handIn(cookie, 44, 'B03-05-over-5MB.png')
  await expect.poll(async () => (await look('state')).faults[0]?.holding).toBe(1)
  await control('release')
  expect((await late).body.error.code).toBe('payload_too_large')
  expect((await ask('POST', '/v1/parent/login/code', { headers: { origin: SITE }, body: { email: 'x'.repeat(3_000_000) } })).status).toBe(413)

  const { calls } = await look(`calls?path=${encodeURIComponent('/v1/parent/students/*/portraits')}`)
  expect(calls.filter((c: Body) => c.status === null)).toHaveLength(1)
  expect(await counted()).toMatchObject({ waiting: 0, shown: 0, ended: 0 })
}, 60_000)

test('the back office says when something is too long, and still takes a whole lesson', async () => {
  const asks = await admin()
  const long = 'x'.repeat(900_000)
  for (let i = 0; i < 6; i++) {
    const { status, body } = await asks('POST', '/portraits/1/reject', { reason: long })
    expect([i, status, body.error?.code]).toEqual([i, 413, 'payload_too_large'])
  }
  for (const [method, route, body] of [['POST', '/lessons/paste', { text: long }], ['PUT', '/lessons/1/parts', { parts: long }]] as const) {
    expect((await asks(method, route, body)).status, route).not.toBe(413)
    expect((await asks(method, route, { long: long + long })).status, route).toBe(413)
  }
}, 60_000)

test('the back office fails to read the pictures alone, and there is no line to slow down without HTTPS', async () => {
  const asks = await admin()
  await control('fail-read', { what: 'portraits', fails: true })
  expect([(await asks('GET', '/portraits?state=waiting')).status, (await asks('GET', '/questionnaire')).status]).toEqual([500, 200])
  expect((await look('questionnaire')).readingFails).toBe(false)
  await control('fail-read', { what: 'portraits', fails: false })
  expect((await asks('GET', '/portraits?state=waiting')).status).toBe(200)
  expect((await ask('POST', '/control/fail-read', { body: { what: 'mails', fails: true } })).status).toBe(422)
  for (const [method, body] of [['GET', undefined], ['POST', { uploadKb: 6 }]] as const) expect((await ask(method, '/control/network', { body })).status).toBe(422)
})

test('the pictures of the group picture do not push the other calls out of the list', () => {
  const calls = new Calls()
  const now = new Date()
  calls.note(now, 'GET', '/v1/school/crowd')
  for (let i = 0; i < 6000; i++) calls.note(now, 'GET', `/v1/school/crowd/token${i}/160.webp`)
  const { routes } = calls.report(null)
  expect(routes.map((r) => [r.route, r.count])).toEqual([['GET /v1/school/crowd', 1], ['GET /v1/school/crowd/*/*', 5000]])
})

test('the line lets as much through as it is told to, shares it out, holds what is under way, and goes away', async () => {
  const { key, cert } = certificateIn(join(dir, 'https'))
  const got: Buffer[] = []
  const cameTo = new Map<string, number>()
  const school = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    req.on('data', (chunk: Buffer) => {
      got.push(chunk)
      cameTo.set(req.url, (cameTo.get(req.url) ?? 0) + chunk.length)
    })
    req.on('end', () => res.end('thanks'))
    req.on('error', () => undefined)
  })
  school.on('sessionError', () => undefined)
  await new Promise<void>((resolve) => school.listen(0, '127.0.0.1', resolve))
  const network = await startNetwork({ port: 0, to: (school.address() as AddressInfo).port, key: readFileSync(key), cert: readFileSync(cert) })
  const open = () => {
    const session = connect(`https://localhost:${network.port}`, { ca: readFileSync(cert), lookup: (_, __, done) => (done as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: '127.0.0.1', family: 4 }]) })
    session.on('error', () => undefined)
    return session
  }
  const send = (session: ClientHttp2Session, body: Buffer, path = '/') =>
    new Promise<string>((resolve, reject) => {
      const stream = session.request({ ':method': 'POST', ':path': path })
      let answer = ''
      stream.setEncoding('utf8').on('data', (text: string) => { answer += text })
      stream.on('error', reject).on('close', () => (answer === '' ? reject(new Error('cut')) : resolve(answer)))
      stream.end(body)
    })
  const session = open()
  try {
    const large = Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 7) % 251))
    expect(await send(session, large)).toBe('thanks')
    expect(Buffer.concat(got.splice(0)).equals(large)).toBe(true)

    network.set({ uploadKb: 40 })
    const body = large.subarray(0, 300 * 1024)
    const slow = send(session, body)
    const from = performance.now()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const came = got.reduce((n, b) => n + b.length, 0) / 1024
    expect(came / ((performance.now() - from) / 1000)).toBeGreaterThan(30)
    expect(came).toBeLessThan(75)
    expect(300 - came).toBeGreaterThan(UNDER_WAY / 1024)
    // As fast as it can be again, in the middle of it.
    network.set({ uploadKb: null })
    expect(await slow).toBe('thanks')
    expect(Buffer.concat(got.splice(0)).equals(body)).toBe(true)

    network.set({ uploadKb: 40 })
    const lost = send(session, body)
    await new Promise((resolve) => setTimeout(resolve, 200))
    network.set({ offline: true })
    await expect(lost).rejects.toThrow()
    await expect(send(open(), body)).rejects.toThrow()
    network.set({ offline: false, uploadKb: null })
    const again = open()
    expect(await send(again, body)).toBe('thanks')
    again.destroy()

    // Slower than a piece for each of them at a time, and still none goes without.
    network.set({ uploadKb: 24 })
    const three = [open(), open(), open()]
    const together = Promise.allSettled(three.map((one, i) => send(one, body, `/${i}`)))
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const shares = three.map((_, i) => (cameTo.get(`/${i}`) ?? 0) / 1024)
    expect(Math.min(...shares), shares.join(', ')).toBeGreaterThan(10)
    expect(Math.max(...shares) - Math.min(...shares), shares.join(', ')).toBeLessThanOrEqual(6)
    for (const one of three) one.destroy()
    await together
  } finally {
    session.destroy()
    await network.close()
    await new Promise((resolve) => school.close(resolve))
  }
})
