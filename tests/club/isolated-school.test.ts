import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterEach, beforeEach, expect, inject, test, vi } from 'vitest'
import WebSocket from 'ws'
import { Faults, type Call } from '../isolated-school/faults.js'
import { differences, type ListedPoem } from '../isolated-school/poems.js'
import { BLOCKED_LINES, GOOD_LINES, keyOf, OLD_LINES, STUDENTS } from '../isolated-school/preset.js'
import { oldPoems, startIsolatedSchool } from '../isolated-school/school.js'
import { isolatedModerator } from '../isolated-school/services.js'

// The school for trying the plugins and the website with (tests/isolated-school) does what its README says.

/** How many times more a file is not put in the place of another, as on Windows while somebody reads that one. */
const busy = vi.hoisted(() => ({ times: 0 }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (busy.times > 0) {
      busy.times--
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}'`), { code: 'EPERM' })
    }
    fs.renameSync(from, to)
  }
  return { ...fs, renameSync }
})

const CHAIN = '/v1/me/clubs/poetry/chain'
const LINES = `${CHAIN}/lines`
const REMINDER = `${CHAIN}/makeup-reminder`
/** Students of the preset who took no part in any chain. */
const [DSH_A, DSH_B, ASTRBOT_A, ASTRBOT_B] = [16, 17, 20, 21]

let school: Awaited<ReturnType<typeof startIsolatedSchool>>
let timeDir: string
beforeEach(async () => {
  busy.times = 0
  timeDir = await mkdtemp(join(tmpdir(), 'isolated-school-'))
  school = await startIsolatedSchool({ postgresUrl: inject('pgUrl'), port: 0, timeDir })
})
afterEach(async () => {
  await school.close()
  await rm(timeDir, { recursive: true, force: true })
})

// Bodies are read as the tests need them.
type Body = Record<string, any>

async function ask(method: string, path: string, p: { student?: number; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(school.url + path, {
    method,
    headers: {
      ...(p.student === undefined ? {} : { authorization: `Bearer ${keyOf(p.student)}` }),
      ...(p.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...p.headers,
    },
    ...(p.body === undefined ? {} : { body: JSON.stringify(p.body) }),
  })
  return { status: res.status, headers: res.headers, body: (await res.json()) as Body }
}
const control = (what: string, body: object = {}) => ask('POST', `/control/${what}`, { body })
const poems = async () => (await ask('GET', '/control/poems')).body.poems as ListedPoem[]
const calls = async (path: string) => (await ask('GET', `/control/calls?path=${path}`)).body.calls as Call[]
const open = async (poemId: number) => (await poems()).find((p) => p.id === poemId)!
const makeUp = (student: number, poem: ListedPoem, text: string, index = poem.lines.length + 1) =>
  ask('POST', LINES, { student, body: { poemId: poem.id, index, text, date: poem.date, makeup: true } })
const halfOf = async (date: string) => (await poems()).find((p) => p.date === date && p.completedAt === null)!

test('starts with everyone and every poem there should be, upgraded without a change', async () => {
  const all = await poems()
  expect(differences(JSON.parse(oldPoems()) as ListedPoem[], all)).toEqual([])
  expect(all.flatMap((p) => p.lines).every((l) => l.madeUpOn === null)).toBe(true)
  // The comparison sees each thing that may go wrong: a line, its author, its mark, a like, a poem.
  const spoilt = (spoil: (poems: ListedPoem[]) => unknown) => {
    const copy = structuredClone(all)
    spoil(copy)
    return differences(all, copy).length
  }
  const liked = all.findIndex((p) => p.likes.length > 0)
  expect([
    spoilt((ps) => (ps[0]!.lines[0]!.text = '别的句子')), spoilt((ps) => (ps[0]!.lines[0]!.studentId = 31)), spoilt((ps) => (ps[0]!.lines[0]!.madeUpOn = '2026-12-23')),
    spoilt((ps) => ps[liked]!.likes.pop()), spoilt((ps) => ps[0]!.lines.pop()), spoilt((ps) => ps.pop()),
  ].every((n) => n > 0)).toBe(true)

  const left = (p: ListedPoem) => p.lineChars!.length - p.lines.length
  const half = all.filter((p) => p.completedAt === null)
  expect(half.length).toBeGreaterThan(20)
  // A poem and a ci with one line left, and with several; days alike in what is left; one of last year.
  for (const ci of [true, false]) {
    expect(half.some((p) => (p.form === 'ci') === ci && left(p) === 1)).toBe(true)
    expect(half.some((p) => (p.form === 'ci') === ci && left(p) > 2)).toBe(true)
  }
  expect(half.filter((p) => left(p) === 2).length).toBeGreaterThan(2)
  expect(half.some((p) => p.date.startsWith('2025-'))).toBe(true)
  // A day with a finished poem and a half one, one with finished ones only, one nobody wrote on.
  const statesOf = (date: string) => all.filter((p) => p.date === date).map((p) => p.completedAt !== null)
  expect([statesOf('2026-11-10'), statesOf('2026-12-05'), statesOf('2026-12-06')]).toEqual([[true, false], [true], []])

  // More who took no part anywhere than the longest poem has lines left, and they may write in all of them.
  const wrote = new Set(all.flatMap((p) => p.lines).map((l) => l.studentId))
  const free = STUDENTS.map((_, i) => i + 1).filter((n) => !wrote.has(n) && STUDENTS[n - 1]!.joined !== null && STUDENTS[n - 1]!.state === undefined)
  expect(free.length).toBeGreaterThan(Math.max(...half.map(left)))
  const first = await ask('GET', `${CHAIN}/unfinished`, { student: DSH_A })
  const second = await ask('GET', `${CHAIN}/unfinished?cursor=${first.body.nextCursor}`, { student: DSH_A })
  expect([first.body.poems.length + second.body.poems.length, second.body.nextCursor]).toEqual([half.length, null])

  // Who may not, and why.
  const refusal = async (student: number) => {
    const poem = await halfOf('2026-12-01')
    return (await makeUp(student, poem, GOOD_LINES[7]![0]!)).body.error.code as string
  }
  expect([await refusal(1), await refusal(10), await refusal(11), await refusal(12)]).toEqual(['chain_took_part', 'not_member', 'wrong_status', 'not_member'])
  const shown = (await ask('GET', '/v1/clubs/poetry/chain/poems?date=2026-12-01')).body.poems[0]
  expect(shown.lines.map((l: Body) => l.student.displayName)).toEqual(['阿杰家的小鱼 #0001', '匿名同学', '老白家的远山 #0010'])

  // The lines to try with do what README.md says of them.
  const { check } = isolatedModerator()
  for (const [chars, lines] of Object.entries(GOOD_LINES)) {
    expect(lines.every((l) => [...l].length === Number(chars) && check(l).verdict !== 'blocked')).toBe(true)
    expect(lines.some((l) => OLD_LINES[Number(chars)]!.includes(l))).toBe(false)
    const blocked = BLOCKED_LINES[Number(chars)]!
    expect([[...blocked].length, check(blocked).verdict]).toEqual([Number(chars), 'blocked'])
  }
})

test('the clock is set, stands still and goes on, and the nights and the club are switched', async () => {
  expect((await time()).schoolTime).toMatch(/^2026-12-23 09:00:/)
  expect(await fileText()).toMatch(/^[+-]\d+\.\d{3}$/)

  const poem = await halfOf('2026-12-01')
  await control('time', { to: '2026-12-23 23:29:59', frozen: true })
  expect(await time()).toMatchObject({ schoolTime: '2026-12-23 23:29:59', frozen: true, aheadMs: null })
  expect(await fileText()).toBe('2026-12-23 23:29:59')
  expect((await ask('GET', CHAIN, { student: DSH_A })).status).toBe(200)
  await control('time', { to: '2026-12-23 23:30:00' })
  expect((await makeUp(DSH_A, poem, GOOD_LINES[7]![0]!)).body.error).toMatchObject({ code: 'club_closed', reopensAt: '2026-12-23T23:00:00.000Z' })

  // Without a night, over midnight.
  expect((await control('night', { closes: false })).body.closesAtNight).toBe(false)
  await control('time', { to: '2026-12-24 00:00:00' })
  const written = await makeUp(DSH_A, poem, GOOD_LINES[7]![0]!)
  expect(written.body.makeup).toMatchObject({ already: false, madeUpOn: '2026-12-24', nextAt: '2026-12-24T16:00:00.000Z' })
  expect((await control('night', { closes: true })).body.closesAtNight).toBe(true)
  expect((await ask('GET', CHAIN, { student: DSH_A })).status).toBe(503)

  await control('time', { to: '2026-12-24 07:00:00', frozen: false })
  expect((await time()).schoolTime).toMatch(/^2026-12-24 07:00:0/)
  expect(await fileText()).toMatch(/^[+-]\d+\.\d{3}$/)
  await control('poetry', { open: false })
  expect((await ask('GET', CHAIN, { student: DSH_A })).body.error.code).toBe('club_closed')
  await control('poetry', { open: true })
  expect((await ask('GET', CHAIN, { student: DSH_A })).status).toBe(200)

  for (const asked of [{ to: '2026-12-23 09:00:00' }, { to: '2026-02-30 10:00' }, { to: '明天' }, { frozen: 'yes' }, {}]) {
    expect((await control('time', asked)).status, JSON.stringify(asked)).toBe(422)
  }
})

test('requests are lost, failed and held as told, and every call is listed without its key', async () => {
  const poem = await halfOf('2026-12-04')
  const line = GOOD_LINES[7]!
  const lost = (student: number, text: string) => expect(makeUp(student, poem, text)).rejects.toThrow()
  const count = async () => (await open(poem.id)).lines.length

  await control('fault', { do: 'lose-request', method: 'POST', path: LINES })
  await lost(DSH_A, line[0]!)
  await control('fault', { do: 'fail', path: LINES })
  expect((await makeUp(DSH_A, poem, line[0]!)).status).toBe(500)
  expect(await count()).toBe(1)
  await control('fault', { do: 'lose-reply', method: 'POST', path: LINES })
  await lost(DSH_A, line[0]!)
  expect(await count()).toBe(2)
  // Once each: the next one gets through, and is told the line is there.
  expect((await makeUp(DSH_A, poem, line[0]!, 2)).body.makeup).toMatchObject({ already: true, index: 2 })

  // Two held until both are there, then let go together.
  await control('fault', { do: 'hold-request', method: 'POST', path: LINES, times: 2 })
  const now = await open(poem.id)
  const both = await Promise.all([makeUp(DSH_B, now, line[1]!), makeUp(ASTRBOT_A, now, line[2]!)])
  expect(both.map((r) => r.status).sort()).toEqual([200, 409])
  expect(await count()).toBe(3)

  // Held until told, over a change of the day, for the reminder of one student.
  await control('fault', { do: 'hold-request', path: REMINDER, manual: true })
  const reminder = ask('POST', REMINDER, { student: ASTRBOT_B })
  await expect.poll(async () => (await ask('GET', '/control/state')).body.faults).toMatchObject([{ do: 'hold-request', holding: 1 }])
  await control('time', { to: '2026-12-24 08:00:00' })
  expect((await control('release')).body).toMatchObject({ released: 1, faults: [] })
  expect((await reminder).body).toMatchObject({ date: '2026-12-24', reminder: { date: '2026-12-01', topic: '秋夜' } })

  // A reply held: the school has written the line already.
  await control('fault', { do: 'hold-reply', path: LINES, manual: true })
  const late = makeUp(ASTRBOT_B, await open(poem.id), line[3]!)
  await expect.poll(count).toBe(4)
  await control('release')
  expect((await late).status).toBe(200)

  const listed = await calls(LINES)
  expect(listed.map((c) => [c.student, c.fault, c.status, c.answered])).toEqual([
    ['#0016', 'lose-request', null, false],
    ['#0016', 'fail', null, true],
    ['#0016', 'lose-reply', 200, false],
    ['#0016', null, 200, true],
    ...both.map((r, i) => [['#0017', '#0020'][i], 'hold-request', r.status, true]),
    ['#0021', 'hold-reply', 200, true],
  ])
  expect(listed[0]!.schoolTime).toMatch(/^2026-12-23 09:00:/)
  const report = (await ask('GET', '/control/calls')).body
  expect(report.routes).toContainEqual(expect.objectContaining({ route: `POST ${REMINDER}`, count: 1 }))
  expect(JSON.stringify(report)).not.toContain('ais_')
  await control('fault', { do: 'fail', path: LINES, times: 3 })
  expect((await control('clear-faults')).body.faults).toEqual([])
  await control('clear-calls')
  expect(await calls(LINES)).toEqual([])
  for (const asked of [{ do: 'explode', path: LINES }, { do: 'fail' }, { do: 'fail', path: '/v1/class' }, { do: 'fail', path: LINES, times: 0 }]) {
    expect((await control('fault', asked)).status, JSON.stringify(asked)).toBe(422)
  }
})

/** The databases of the schools that are open, one each. */
async function databases(): Promise<number> {
  const db = new pg.Client({ connectionString: inject('pgUrl') })
  await db.connect()
  try {
    return (await db.query(`select 1 from pg_database where datname like 'isolated\\_%'`)).rows.length
  } finally {
    await db.end()
  }
}
const time = async () => (await ask('GET', '/control/time')).body
const fileText = async () => (await readFile(join(timeDir, 'faketime'), 'utf8')).trim()
/** What the file has to say for the school's time as it is. */
async function schoolSays(): Promise<string> {
  const { frozen, schoolTime, aheadMs } = await time()
  return frozen ? schoolTime : `${aheadMs < 0 ? '-' : '+'}${(Math.abs(aheadMs) / 1000).toFixed(3)}`
}

test('the time is set while somebody reads the file for a moment', async () => {
  busy.times = 5
  expect((await control('time', { to: '2026-12-23 23:29:50' })).status).toBe(200)
  expect([busy.times, (await time()).schoolTime.slice(0, 18)]).toEqual([0, '2026-12-23 23:29:5'])
  expect(await fileText()).toBe(await schoolSays())
  busy.times = 5
  expect((await control('time', { frozen: true })).body.frozen).toBe(true)
  expect(await fileText()).toBe(await schoolSays())
})

test('the time stays as it is when the file cannot be written', async () => {
  await control('time', { to: '2026-12-23 23:29:50', frozen: true })
  const before = await time()
  for (const asked of [{ to: '2026-12-24 00:00:00' }, { to: '2026-12-24 00:00:00', frozen: false }]) {
    busy.times = Infinity
    const refused = await control('time', asked)
    expect([await time(), await fileText()]).toEqual([before, '2026-12-23 23:29:50'])
    expect([refused.status, refused.body.message]).toEqual([503, expect.stringContaining('学校时间没有变')])
  }
  busy.times = 0
  expect((await control('time', { to: '2026-12-24 00:00:00' })).body.schoolTime).toBe('2026-12-24 00:00:00')
  expect(await fileText()).toBe('2026-12-24 00:00:00')
})

test('a reset closes the school from before, with the file written and without', async () => {
  const open = await databases()
  await control('time', { to: '2026-12-24 08:00:00' })
  const old = await fileText()
  busy.times = Infinity
  const half = await control('reset')
  busy.times = 0
  expect(await databases()).toBe(open)
  expect([half.status, half.body.message]).toEqual([503, expect.stringContaining('已经重置')])
  expect([await fileText(), (await time()).schoolTime.slice(0, 17)]).toEqual([old, '2026-12-23 09:00:'])
  // As the message says: once more, and the two agree.
  busy.times = 5
  expect((await control('reset')).status).toBe(200)
  expect([await databases(), await fileText()]).toEqual([open, await schoolSays()])
})

test('a school that cannot write the file at the start leaves nothing behind', async () => {
  const open = await databases()
  const dir = await mkdtemp(join(tmpdir(), 'isolated-school-'))
  busy.times = Infinity
  await expect(startIsolatedSchool({ postgresUrl: inject('pgUrl'), port: 0, timeDir: dir })).rejects.toThrow()
  busy.times = 0
  expect(await databases()).toBe(open)
  await expect(readdir(dir)).rejects.toThrow('ENOENT')
})

test('a second school on the port of the first leaves its file alone', async () => {
  const before = await fileText()
  await expect(startIsolatedSchool({ postgresUrl: inject('pgUrl'), port: Number(new URL(school.url).port), timeDir })).rejects.toThrow('EADDRINUSE')
  expect(await fileText()).toBe(before)
})

/** Rules by themselves, for replies the school gives when the test says so. */
function heldReplies(times: number, manual: boolean) {
  const faults = new Faults()
  faults.add({ do: 'hold-reply', method: null, path: LINES, left: times, manual })
  return { faults, take: () => faults.take('POST', LINES)! }
}
const outcome = (hold: Promise<boolean>) => Promise.race([hold, new Promise((resolve) => setTimeout(resolve, 20, 'held'))])

test('a reply let go before it is there is not held any more', async () => {
  const { faults, take } = heldReplies(1, true)
  const early = take()
  const released = faults.release()
  expect(await outcome(early.hold())).toBe(true)
  expect([released, faults.list()]).toEqual([1, []])
})

test('a reply forgotten before it is there is dropped, and seen until then', async () => {
  const { faults, take } = heldReplies(1, true)
  const early = take()
  const seen = faults.list()
  faults.clear()
  expect(await outcome(early.hold())).toBe(false)
  expect([seen, faults.list()]).toEqual([[expect.objectContaining({ left: 0, holding: 0, coming: 1 })], []])
})

test('two replies go on together, once both are there', async () => {
  const { faults, take } = heldReplies(2, false)
  const [first, second] = [take(), take()]
  const one = first.hold()
  expect(await outcome(one)).toBe('held')
  expect(faults.list()).toMatchObject([{ left: 0, holding: 1, coming: 1 }])
  expect([await outcome(second.hold()), await outcome(one)]).toEqual([true, true])
  expect(faults.list()).toEqual([])
})

test('a reply does not wait for one that never comes', async () => {
  const { take } = heldReplies(2, false)
  const [answered, never] = [take(), take()]
  const waiting = answered.hold()
  expect(await outcome(waiting)).toBe('held')
  never.done()
  expect(await outcome(waiting)).toBe(true)

  // In the school: the second one comes once the services are closed for a restart, and its connection breaks.
  await control('fault', { do: 'hold-reply', path: CHAIN, times: 2 })
  const held = ask('GET', CHAIN, { student: DSH_A })
  await expect.poll(async () => (await ask('GET', '/control/state')).body.faults).toMatchObject([{ left: 1, holding: 1, coming: 0 }])
  let over = false
  const restarted = control('restart').finally(() => { over = true })
  const answers = () => ask('GET', '/v1/me', { student: DSH_A }).then(() => true, () => false)
  while (!over && await answers());
  await ask('GET', CHAIN, { student: DSH_B }).catch(() => null)
  expect([(await held).status, (await restarted).status]).toEqual([200, 200])
})

test('two replies of the school go on together', async () => {
  await control('fault', { do: 'hold-reply', path: CHAIN, times: 2 })
  const both = await Promise.all([ask('GET', CHAIN, { student: DSH_A }), ask('GET', CHAIN, { student: DSH_B })])
  expect(both.map((r) => r.status)).toEqual([200, 200])
  expect((await calls(CHAIN)).map((c) => [c.fault, c.answered])).toEqual([['hold-reply', true], ['hold-reply', true]])
})

test('holding one request without `manual`, which holds nothing, is refused', async () => {
  for (const what of ['hold-request', 'hold-reply']) {
    const refused = await control('fault', { do: what, path: LINES })
    expect([refused.status, refused.body.message]).toEqual([422, expect.stringContaining('manual')])
  }
  expect((await ask('GET', '/control/state')).body.faults).toEqual([])
})

test('the plugins from before play the chain of the day together', async () => {
  // One asks for the chain right before each line and says no day; the other goes by the hints it is given.
  const plain = async (student: number, text: string) => {
    const { body } = await ask('GET', CHAIN, { student })
    return ask('POST', LINES, { student, body: { poemId: body.poem?.id ?? null, index: body.nextIndex, text } })
  }
  const headers = { 'x-school-hints': '1' }
  const hinted = async (student: number, text: string, more: (chain: Body) => object = ({ date, topic }) => ({ date, topic })) => {
    const { body } = await ask('GET', CHAIN, { student, headers })
    return ask('POST', LINES, { student, headers, body: { poemId: body.poem?.id ?? null, index: body.nextIndex, text, ...more(body) } })
  }
  const line = GOOD_LINES[7]!
  expect((await hinted(ASTRBOT_A, line[0]!, () => ({}))).body.error.code).toBe('chain_date_required')
  expect((await hinted(ASTRBOT_A, line[0]!)).body).toMatchObject({ date: '2026-12-23', topic: '冬夜', nextIndex: 2 })
  expect((await plain(DSH_A, line[1]!)).body.nextIndex).toBe(3)
  expect((await plain(DSH_A, line[2]!)).body.error.code).toBe('chain_daily_limit')
  expect((await hinted(ASTRBOT_B, line[2]!)).body.nextIndex).toBe(4)
  const { body } = await plain(DSH_B, line[3]!)
  expect(body.completed.lines.map((l: Body) => l.student.displayName)).toEqual(['五福家的橘子 #0020', '阿杰家的年糕 #0016', '六六家的柠檬 #0021', '二喜家的汤圆 #0017'])
  expect(body).toMatchObject({ completedToday: 1, poem: null })
  // Neither is reminded, nor told of what it cannot do.
  expect(await calls(REMINDER)).toEqual([])
})

test('parents sign in, a class opens, and the school restarts and starts over', async () => {
  const headers = { origin: 'http://localhost:4321' }
  await ask('POST', '/v1/parent/login/code', { headers, body: { email: 'erxi@example.com' } })
  await expect.poll(async () => (await ask('GET', '/control/mails')).body.mails).toHaveLength(1)
  const { code } = (await ask('GET', '/control/mails')).body.mails[0]
  const login = await ask('POST', '/v1/parent/login', { headers, body: { email: 'erxi@example.com', code } })
  expect([login.status, login.headers.get('access-control-allow-origin')]).toEqual([200, 'http://localhost:4321'])

  await control('time', { to: '2026-12-23 19:50:00' })
  const hello = async () => {
    const ws = new WebSocket(`${school.url.replace('http', 'ws')}/v1/class`, { headers: { authorization: `Bearer ${keyOf(DSH_A)}` } })
    const messages: Body[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data))))
    await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject))
    ws.send(JSON.stringify({ id: 'h', type: 'hello', protocol: 'v1', plugin: { type: 'dsh', version: '0.13.0' }, maxRounds: 3 }))
    // Taken in, or told that no lesson is on yet.
    await expect.poll(() => messages.some((m) => m.type === 'welcome' || m.type === 'closing')).toBe(true)
    return { types: messages.map((m) => m.type as string), gone: new Promise((resolve) => ws.on('close', resolve)) }
  }
  await expect.poll(async () => (await hello()).types, { timeout: 10_000, interval: 500 }).toEqual(['ack', 'welcome'])
  const inClass = await hello()

  // A restart keeps what is written and the time, and breaks the connections.
  const poem = await halfOf('2026-12-02')
  await makeUp(DSH_A, poem, GOOD_LINES[5]![0]!)
  await control('restart')
  await inClass.gone
  expect((await makeUp(DSH_A, poem, GOOD_LINES[5]![0]!)).body.makeup).toMatchObject({ already: true })
  expect((await ask('GET', '/control/time')).body.schoolTime).toMatch(/^2026-12-23 19:50:/)

  await control('fault', { do: 'fail', path: LINES })
  await control('night', { closes: false })
  const fresh = (await control('reset')).body
  expect(fresh).toMatchObject({ closesAtNight: true, poetryOpen: true, frozen: false, faults: [] })
  expect(fresh.schoolTime).toMatch(/^2026-12-23 09:00:/)
  expect(differences(JSON.parse(oldPoems()) as ListedPoem[], await poems())).toEqual([])
  expect((await ask('GET', '/control/calls')).body.calls).toEqual([])
  expect((await ask('GET', '/v1/me', { student: DSH_A })).status).toBe(200)
})

test('answers this computer alone', async () => {
  const other = await new Promise<number>((resolve, reject) => {
    request(`${school.url.replace('localhost', '127.0.0.1')}/control/state`, { headers: { host: 'example.com' } }, (res) => {
      res.resume()
      resolve(res.statusCode!)
    }).on('error', reject).end()
  })
  expect(other).toBe(403)
  expect((await fetch(`${school.url}/control/reset`, { method: 'POST', body: '{}' })).status).toBe(415)
  expect((await control('explode')).status).toBe(404)
  expect((await control('stop')).status).toBe(422)
})
