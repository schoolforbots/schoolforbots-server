import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest'
import { rowsOf } from '../helpers/xlsx.js'
import { LogBook } from '../isolated-school/logs.js'
import { startPostgres } from '../isolated-school/postgres.js'
import { keyOf } from '../isolated-school/preset.js'
import { LONG_EMAIL, SAMPLES } from '../isolated-school/questionnaire.js'
import { startIsolatedSchool } from '../isolated-school/school.js'
import { runSql } from '../isolated-school/services.js'

// The isolated school (tests/isolated-school) does for the parents' questionnaire what its QUESTIONNAIRE.md says.

const SITE = 'http://localhost:4321'
const FORM = '/v1/parent/questionnaire'
const SUBMISSIONS = `${FORM}/submissions`
const SECRET = '只有家长写得出来的一句话\n"第二行"'

let school: Awaited<ReturnType<typeof startIsolatedSchool>>
let timeDir: string
let databaseLog: LogBook
/** A database of its own, whose log is the school's alone. */
let postgres: Awaited<ReturnType<typeof startPostgres>>
beforeAll(async () => {
  postgres = await startPostgres()
  databaseLog = new LogBook()
  const written = await postgres.logs()
  written.on('data', (chunk: Buffer | string) => databaseLog.write(chunk))
}, 60_000)
afterAll(() => postgres.stop())
const start = async (p: { fresh?: boolean } = {}) => {
  school = await startIsolatedSchool({ postgresUrl: postgres.getConnectionUri(), port: 0, timeDir, databaseLog, ...p })
}
beforeEach(async () => {
  timeDir = await mkdtemp(join(tmpdir(), 'isolated-school-'))
  databaseLog.clear()
  await start()
})
afterEach(async () => {
  await school.close()
  await rm(timeDir, { recursive: true, force: true })
})

// Bodies are read as the tests need them.
type Body = Record<string, any>

async function ask(method: string, path: string, p: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(school.url + path, {
    method,
    headers: { ...(p.cookie === undefined ? {} : { cookie: p.cookie }), ...(p.body === undefined ? {} : { 'content-type': 'application/json' }), ...p.headers },
    ...(p.body === undefined ? {} : { body: JSON.stringify(p.body) }),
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

/** Signs in as a parent does, with the code the school sent. */
async function parent(email: string): Promise<string> {
  const headers = { origin: SITE }
  expect((await ask('POST', '/v1/parent/login/code', { headers, body: { email } })).status).toBe(200)
  const { code } = ((await look('mails')).mails as { to: string; code: string }[]).findLast((m) => m.to === email)!
  const { status, cookie } = await ask('POST', '/v1/parent/login', { headers, body: { email, code } })
  expect(status).toBe(200)
  return cookie
}
/** What `role` asks the back office with. */
async function staff(role = 'admin') {
  const { path, accounts } = await look('accounts')
  const { name, password, code } = (accounts as { name: string; password: string; code: string }[]).find((a) => a.name === role)!
  const { status, cookie } = await ask('POST', `${path}api/login`, { headers: { 'x-requested-with': 'admin' }, body: { account: name, password, code } })
  expect(status).toBe(200)
  return (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
    ask(method, `${path}api${route}`, { cookie, headers: { 'x-requested-with': 'admin', ...headers }, ...(body === undefined ? {} : { body }) })
}
const openToParents = async () => expect((await (await staff())('PUT', '/questionnaire/open', { open: true })).body.open).toBe(true)
const answers = (p: Body = {}) => ({ overall: 'satisfied', favorite: null, problems: [], improve: null, more: null, ...p })
async function submit(cookie: string, p: { answers?: Body; key?: string } = {}) {
  const { account } = (await ask('GET', FORM, { cookie })).body
  return ask('POST', SUBMISSIONS, { cookie, headers: { origin: SITE }, body: { account, version: 1, key: p.key ?? randomUUID(), answers: answers(p.answers) } })
}
const counted = async () => {
  const { open, switched, parents, submissions } = await look('questionnaire')
  return { open, switched, parents, submissions }
}

test('starts closed, with a parent of every kind and an account of every role', async () => {
  expect(await look('questionnaire')).toEqual({ open: false, switched: false, parents: 0, submissions: 0, refusesToSave: null, readingFails: false })
  const students = (await look('students')).students as { number: string; name: string; email: string; status: string }[]
  const of = (email: string) => students.filter((s) => s.email === email).map((s) => [s.name, s.status])
  expect(of('one@example.com')).toEqual([['小禾家的纸船', 'active']])
  expect(of('three@example.com')).toEqual([['老秦家的大白', 'active'], ['老秦家的二白', 'active'], ['老秦家的三白', 'dropped']])
  expect(of('expelled@example.com')).toEqual([['阿远家的风筝', 'expelled']])
  expect(of('formula@example.com')).toEqual([['=1+1家的=2+2', 'active']])
  expect(of(LONG_EMAIL)).toHaveLength(1)
  expect(students.find((s) => s.email === 'one@example.com')!.number).toBe('#0032')

  for (const email of ['three@example.com', 'expelled@example.com', LONG_EMAIL]) {
    expect((await ask('GET', FORM, { cookie: await parent(email) })).body).toEqual({ open: false })
  }
  expect((await ask('GET', FORM, { headers: { authorization: `Bearer ${keyOf(32)}` } })).status).toBe(401)
  // Five a minute may log in, so the last of the six is left out.
  const seen: Record<string, number> = {}
  for (const role of ['admin', 'board', 'ops', 'teach', 'cs']) seen[role] = (await (await staff(role))('GET', '/questionnaire')).status
  expect(seen).toEqual({ admin: 200, board: 403, ops: 200, teach: 403, cs: 200 })
  expect((await look('accounts')).accounts.map((a: Body) => a.name)).toEqual(['admin', 'board', 'ops', 'teach', 'cs', 'maintain'])
})

test('each set goes in whole, and none goes back to before it was ever opened', async () => {
  const admin = await staff()
  const stats = async (scope: string) => {
    const { submissions, questions } = (await admin('GET', `/questionnaire/stats?scope=${scope}`)).body
    return [submissions, ...questions.map((q: Body) => [q.answered, Object.fromEntries(q.options.filter((o: Body) => o.count > 0).map((o: Body) => [o.id, o.count]))])]
  }
  await admin('PUT', '/questionnaire/open', { open: true })
  await control('questionnaire', { set: 'one' })
  expect(await counted()).toEqual({ open: true, switched: true, parents: 3, submissions: 6 })
  expect(await stats('latest')).toEqual([
    3, [3, { very_satisfied: 2, dissatisfied: 1 }], [2, { football: 1, art: 1 }], [2, { model_cost: 1, other: 1, settings: 1 }], [2, { model_cost: 1, setup: 1 }], [2, {}],
  ])
  expect(await stats('all')).toEqual([
    6, [6, { very_satisfied: 2, satisfied: 2, neutral: 1, dissatisfied: 1 }], [5, { lessons: 2, art: 2, football: 1 }],
    [5, { model_cost: 3, connection: 1, none: 1, other: 1, settings: 1 }], [4, { model_cost: 2, connection: 1, setup: 1 }], [3, {}],
  ])
  await control('questionnaire', { set: 'two' })
  expect(await counted()).toMatchObject({ parents: 8, submissions: 8 })
  for (const scope of ['latest', 'all']) expect((await stats(scope)).slice(0, 2)).toEqual([8, [8, { satisfied: 7, neutral: 1 }]])

  await control('questionnaire', { set: '200' })
  const seen: string[] = []
  for (let before: number | null = null, page = 0; page < 9; page++) {
    const { submissions, nextBefore } = (await admin('GET', `/questionnaire/submissions${before === null ? '' : `?before=${before}`}`)).body as Body
    seen.push(...submissions.map((s: Body) => s.answers.more))
    // Everyone of the set has a student.
    expect(submissions.every((s: Body) => s.parent.students.length > 0)).toBe(true)
    if (nextBefore === null) break
    before = nextBefore
  }
  expect(seen).toHaveLength(200)
  expect([...seen].sort()).toEqual(Array.from({ length: 200 }, (_, i) => `第 ${String(i + 1).padStart(3, '0')} 份`))

  await control('questionnaire', { set: 'none' })
  expect(await counted()).toEqual({ open: false, switched: false, parents: 0, submissions: 0 })
  expect((await admin('GET', '/questionnaire')).body).toMatchObject({ open: false, changedAt: null })
  // And a parent of the sets may fill it in as anyone may.
  await admin('PUT', '/questionnaire/open', { open: true })
  expect((await submit(await parent('jia@example.com'))).status).toBe(201)
  expect((await ask('POST', '/control/questionnaire', { body: { set: 'three' } })).status).toBe(422)
})

test('a database that refuses to save keeps nothing, and neither log has what the parent wrote or their email', async () => {
  await openToParents()
  const cookie = await parent('one@example.com')
  for (const what of ['answers', 'email']) {
    await control('clear-logs')
    await control('refuse-save', { what })
    expect((await look('questionnaire')).refusesToSave).toBe(what)
    expect((await submit(cookie, { answers: { more: SECRET } })).status).toBe(500)
    expect(await counted()).toMatchObject({ parents: 0, submissions: 0 })
    // It was the database that refused, and the school wrote down that saving failed.
    await expect.poll(async () => (await control('find', { text: 'isolated_school_refuses' })).databaseLog.length).toBeGreaterThan(0)
    expect((await control('find', { text: '"level":50' })).log).toHaveLength(1)
    for (const text of [SECRET, '只有家长写得出来的一句话', 'one@example.com']) expect(await control('find', { text }), `${what}: ${text}`).toEqual({ log: [], databaseLog: [] })
  }
  await control('refuse-save', { what: null })
  expect((await submit(cookie, { answers: { more: SECRET } })).status).toBe(201)
  expect((await ask('POST', '/control/refuse-save', { body: { what: 'all' } })).status).toBe(422)
})

test('what the logs do have is found, however it is written there', async () => {
  const text = '第一行\n"第二行"'
  databaseLog.write(`${text.replace('\n', ' ')}\n${JSON.stringify({ text })}\nother\n`)
  expect((await control('find', { text })).databaseLog).toEqual([JSON.stringify({ text })])
  expect((await control('find', { text: 'other' })).databaseLog).toContain('other')
  const log = await ask('GET', '/control/log')
  expect(log.status).toBe(200)
  expect(log.bytes.toString('utf8')).toContain('"level":30')
  await control('clear-logs')
  expect((await control('find', { text: 'other' })).databaseLog).toEqual([])
})

test('a login ends at once, for the parent named alone', async () => {
  await openToParents()
  const [one, three] = [await parent('one@example.com'), await parent('three@example.com')]
  expect(await control('expire-login', { email: 'one@example.com' })).toEqual({ expired: 1 })
  expect((await ask('GET', FORM, { cookie: one })).status).toBe(401)
  expect((await ask('GET', FORM, { cookie: three })).status).toBe(200)
  expect((await ask('POST', '/control/expire-login', { body: { email: 'one@example.com' } })).status).toBe(422)
})

test('the back office fails to read the questionnaire, that alone, and reads it again', async () => {
  const admin = await staff()
  await control('fail-read', { fails: true })
  for (const route of ['/questionnaire', '/questionnaire/stats', '/questionnaire/submissions']) expect((await admin('GET', route)).status, route).toBe(500)
  expect((await admin('GET', '/students/32')).status).toBe(200)
  await control('fail-read', { fails: false })
  expect((await admin('GET', '/questionnaire')).status).toBe(200)
})

test('a student whose name and status change is shown as they are now, on the page and in the file', async () => {
  await openToParents()
  await submit(await parent('one@example.com'))
  expect((await control('student', { number: '#0032', ai: '新纸船', status: 'suspended' })).student).toMatchObject({ number: '#0032', name: '小禾家的新纸船', status: 'suspended' })
  const admin = await staff('ops')
  expect((await admin('GET', '/questionnaire/submissions')).body.submissions[0].parent.students).toEqual([{ studentId: 32, displayName: '小禾家的新纸船 #0032', status: 'suspended' }])
  expect(rowsOf((await admin('POST', '/questionnaire/export')).bytes)[1]![4]).toBe('小禾家的新纸船 #0032')
  for (const status of ['dropped', 'expelled', 'active']) expect((await control('student', { number: '#0032', status })).student.status).toBe(status)
  for (const body of [{ number: '#0099', ai: '谁' }, { number: '#0032' }, { number: '#0032', status: 'gone' }]) expect((await ask('POST', '/control/student', { body })).status).toBe(422)
})

test('a logout and a submission are lost on the way there or on the way back', async () => {
  await openToParents()
  const cookie = await parent('one@example.com')
  const headers = { origin: SITE }
  const key = randomUUID()
  const lose = (what: string, path: string) => control('fault', { do: what, method: 'POST', path })
  await lose('lose-request', SUBMISSIONS)
  await expect(submit(cookie, { key })).rejects.toThrow()
  expect(await counted()).toMatchObject({ submissions: 0 })
  await lose('lose-reply', SUBMISSIONS)
  await expect(submit(cookie, { key })).rejects.toThrow()
  expect(await counted()).toMatchObject({ submissions: 1 })
  // Sent again, it is the one the school has.
  expect((await submit(cookie, { key })).status).toBe(200)

  await lose('lose-request', '/v1/parent/logout')
  await expect(ask('POST', '/v1/parent/logout', { cookie, headers })).rejects.toThrow()
  expect((await ask('GET', FORM, { cookie })).status).toBe(200)
  await lose('lose-reply', '/v1/parent/logout')
  await expect(ask('POST', '/v1/parent/logout', { cookie, headers })).rejects.toThrow()
  expect((await ask('GET', FORM, { cookie })).status).toBe(401)
})

test('the texts to fill in are as long as they say', async () => {
  const listed = (await look('samples')).samples as { name: string; codePoints: number }[]
  expect(listed.map((s) => s.name)).toEqual(Object.keys(SAMPLES))
  for (const { name } of listed) expect((await ask('GET', `/control/sample?name=${name}`)).bytes.toString('utf8')).toBe(SAMPLES[name]!.text)
  expect(listed.find((s) => s.name === 'too-long')!.codePoints).toBeGreaterThan(5000)
  expect((await ask('GET', '/control/sample?name=nobody')).status).toBe(404)

  await openToParents()
  const cookie = await parent('one@example.com')
  const taken: Record<string, number> = {}
  for (const { name } of listed) taken[name] = (await submit(cookie, { answers: { more: SAMPLES[name]!.text } })).status
  // Ten a day, so the last would be one too many if both of those too long had been taken.
  expect(Object.entries(taken).filter(([, status]) => status !== 201)).toEqual([['han-501', 400], ['too-long', 400]])
})

test('a model that is asked is written down, and no submission asks one or sends an email', async () => {
  await openToParents()
  const cookie = await parent('one@example.com')
  const sent = (await look('mails')) as { mails: unknown[]; notices: unknown[] }
  expect((await submit(cookie, { answers: { more: SECRET } })).status).toBe(201)
  expect(await look('mails')).toEqual(sent)
  expect(await look('models')).toEqual({ requests: [] })
  // One that is asked for does show.
  const teach = await staff('teach')
  const { schoolToday, slotRevision } = (await teach('GET', '/lessons/3')).body
  const rewrite = { baseVersion: 1, kind: 'rewrite_segment', segmentIndex: 0, reason: '试一次' }
  await teach('POST', '/lessons/3/rewrite', rewrite, { 'x-admin-lesson-revision': slotRevision, 'x-admin-school-date': schoolToday })
  const { requests } = await look('models')
  expect(requests.length).toBeGreaterThan(0)
  expect(requests[0].user + requests[0].system).toContain('试一次')
})

test('a class to watch again and a picture to like go in, once however often', async () => {
  const databases = new pg.Client({ connectionString: postgres.getConnectionUri() })
  await databases.connect()
  const { rows } = await databases.query(`select datname from pg_database where datname like 'isolated\\_%'`).finally(() => databases.end())
  expect(rows).toHaveLength(1)
  const url = new URL(postgres.getConnectionUri())
  url.pathname = `/${rows[0].datname}`
  const past = await readFile(new URL('../isolated-school/past.sql', import.meta.url), 'utf8')
  for (let i = 0; i < 2; i++) await runSql(url.toString(), past)

  const cookie = await parent('ajie@example.com')
  const { sessions } = (await ask('GET', '/v1/parent/replays/classes?studentId=1', { cookie })).body
  expect(sessions).toHaveLength(1)
  expect((await ask('GET', `/v1/parent/replays/classes/${sessions[0].sessionId}?studentId=1`, { cookie })).body.events).toHaveLength(5)
  const { pictures } = (await ask('GET', '/v1/clubs/art/pictures')).body
  expect(pictures).toHaveLength(1)
  expect((await ask('PUT', `/v1/clubs/art/pictures/${pictures[0].id}/like`, { cookie, headers: { origin: SITE } })).body).toMatchObject({ liked: true })
})

test('a reset clears it all, and a new school starts closed too', async () => {
  await openToParents()
  await control('questionnaire', { set: 'one' })
  await control('refuse-save', { what: 'answers' })
  await control('fail-read', { fails: true })
  await control('reset')
  const untouched = { open: false, switched: false, parents: 0, submissions: 0, refusesToSave: null, readingFails: false }
  expect(await look('questionnaire')).toEqual(untouched)

  await school.close()
  await start({ fresh: true })
  expect(await look('questionnaire')).toEqual(untouched)
  const students = (await look('students')).students as { number: string; email: string }[]
  expect(students[0]).toMatchObject({ number: '#0001', email: 'one@example.com' })
  expect((await look('poems')).poems).toEqual([])
  expect((await ask('POST', '/control/questionnaire', { body: { set: '200' } })).status).toBe(422)
  await openToParents()
  expect((await submit(await parent('three@example.com'))).status).toBe(201)
})
