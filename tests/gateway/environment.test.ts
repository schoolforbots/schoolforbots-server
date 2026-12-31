import { randomBytes } from 'node:crypto'
import { sql } from 'kysely'
import { afterEach, expect, test, vi } from 'vitest'
import { buildGatewayApp } from '../../src/gateway/app.js'
import { type ConfigOverrides, exampleConfig } from '../helpers/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { campus, classSource, clubSource, room, table, time, visit } from './samples.js'

const origin = 'http://127.0.0.1:4321'
const url = '/v1/observer/environment'
const dispose: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (dispose.length) await dispose.pop()!()
})

test('only id and enrollment status are needed, never a user profile or write permission', async () => {
  const { db, clock, sources } = await school()
  await insertStudent(db, { status: 'active' })
  const role = sql.id('observer_' + randomBytes(8).toString('hex'))
  await sql`create role ${role}`.execute(db)
  try {
    await sql`grant select (id, status) on students to ${role}`.execute(db)
    await db.connection().execute(async connection => {
      const app = buildGatewayApp({
        db: connection, clock, sources, config: exampleConfig(),
        fetch: async input => Response.json(String(input).startsWith('http://class/') ? classSource() : clubSource()),
      })
      await sql`set role ${role}`.execute(connection)
      try {
        expect((await app.inject(url)).json().places).toEqual([{ place: 'classroom', count: 1 }])
        await expect(connection.selectFrom('students').select('aiName').execute()).rejects.toThrow()
      } finally {
        await sql`reset role`.execute(connection)
        await app.close()
      }
    })
  } finally {
    await sql`drop owned by ${role}`.execute(db)
    await sql`drop role ${role}`.execute(db)
  }
})

async function school(perMinute = 100, over: ConfigOverrides = {}) {
  const { db, destroy } = await createTestDb()
  dispose.push(destroy)
  const clock = createTestClock(new Date(campus))
  const sources = { classUrl: 'http://class', clubUrl: 'http://club', token: 'x'.repeat(40) }
  const data: Record<string, unknown> = { class: classSource(0, []), club: clubSource() }
  const app = buildGatewayApp({
    db, clock, sources, config: exampleConfig({ httpRateLimitPerMinute: perMinute, siteOrigins: [origin], ...over }),
    fetch: async (input, options) => {
      const { hostname, pathname } = new URL(String(input))
      if (pathname !== (hostname === 'club' ? '/internal/v1/environment' : '/internal/v1/positions') ||
          new Headers(options?.headers).get('authorization') !== 'Bearer ' + sources.token ||
          options?.redirect !== 'error' || options.cache !== 'no-store') throw Error('unsafe source')
      if (!data[hostname]) throw Error('source failure')
      return Response.json(data[hostname])
    },
  })
  dispose.push(() => app.close())
  const read = () => app.inject({ url, headers: { origin } })
  return { db, clock, app, data, read, sources }
}

test.each([false, true])('two visitors follow 35 visit expirations behind one IP (partial: %s)', async partial => {
  const { app, data, db, clock } = await school(60)
  const students = []
  for (let i = 1; i <= 35; i++) {
    const { id } = await insertStudent(db, { status: 'active' })
    students.push({ studentId: id, expiresAt: time(i * 500) })
  }
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  const visitFrom = (remoteAddress: string) => app.inject({ url, remoteAddress, headers: { origin } })
  try {
    for (let i = 0; i <= students.length; i++) {
      const offset = clock.now().getTime() - campus
      data.class = partial ? null : classSource(offset, [])
      data.club = clubSource({ playground: { students: students.slice(i) } }, offset)
      const replies = await Promise.all([visitFrom('192.0.2.1'), visitFrom('192.0.2.1'), visitFrom('192.0.2.2')])
      expect(replies.map(r => r.statusCode), 'round ' + (i + 1) + ', elapsed ' + offset).toEqual([200, 200, 200])
      const count = students.length - i
      for (const r of replies) expect(r.json()).toMatchObject({
        state: partial ? 'partial' : count ? 'active' : 'quiet',
        places: count ? [{ place: 'playground', count }] : [],
        serverNow: campus + offset, sampledAt: campus + offset,
        validUntil: campus + offset + (count ? 500 : partial ? 1000 : 5000),
      })
      clock.advance(replies[0]!.json().validUntil - clock.now().getTime())
    }
  } finally {
    timer.mockRestore()
  }
})

test('two staggered 250 ms polls survive jitter and irregular visit deadlines, and no minute cuts a lease short', async () => {
  const { data, db, read, clock } = await school(60)
  await insertStudent(db, { status: 'active' })
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    // Two independent start times (0 and 125 ms). The delay to the gateway varies per request.
    const delays = [0, 3, 80, 8, 37, 1]
    const intervals = [1, 67, 409, 750, 143, 200, 500]
    let expiry = 1
    let next = 0
    for (let n = 0; n < 1000; n++) {
      const offset = n * 125 + delays[n % delays.length]!
      clock.set(new Date(campus + offset))
      while (expiry <= offset) expiry += intervals[next++ % intervals.length]!
      const partial = offset >= 30000 && offset < 90000
      data.class = partial ? null : classSource(offset, [])
      data.club = clubSource({ art: { students: [visit(expiry)] } }, offset)
      const r = await read()
      expect(r.statusCode, 'arrival at ' + offset).toBe(200)
      expect(r.json()).toMatchObject({
        state: partial ? 'partial' : 'active', sampledAt: campus + offset, serverNow: campus + offset,
        validUntil: campus + expiry,
      })
    }
  } finally {
    timer.mockRestore()
  }
})

const shanghai = (at: string) => Date.parse(at + '+08:00')
const lesson = { ...room, kind: 'lesson', step: { name: 'opening', segment: null, segments: 5 },
  startsAt: new Date(shanghai('2026-12-17T10:00:00')).toISOString(), endsAt: new Date(shanghai('2026-12-17T10:30:00')).toISOString() }

test('in the middle of a lesson each sample is good for five seconds, through a full minute too', async () => {
  const { data, db, read, clock } = await school(60)
  await insertStudent(db, { status: 'active' })
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    let until = Infinity
    for (let at = shanghai('2026-12-17T10:05:47'); at <= shanghai('2026-12-17T10:07:05'); at += 250) {
      clock.set(new Date(at))
      data.class = classSource(at - campus, [lesson])
      data.club = clubSource({}, at - campus)
      const body = (await read()).json()
      expect(body, new Date(at).toISOString()).toMatchObject({ state: 'active', serverNow: at, sampledAt: at, validUntil: at + 5000,
        activities: [{ place: 'classroom', division: 'primary', kind: 'lesson', count: 1 }] })
      // Read a second before the last one is over, at the latest.
      expect(until - at).toBeGreaterThan(1000)
      until = body.validUntil
    }
    // Two seconds before the class is dismissed it is good for two.
    const end = shanghai('2026-12-17T10:30:00')
    clock.set(new Date(end - 2000))
    data.class = classSource(end - 2000 - campus, [lesson])
    data.club = clubSource({}, end - 2000 - campus)
    expect((await read()).json()).toMatchObject({ state: 'active', validUntil: end })
  } finally {
    timer.mockRestore()
  }
})

test('expiry clears a visit even when the next poll is later, and recovery requires a new source', async () => {
  const { data, db, read, clock } = await school(60)
  await insertStudent(db, { status: 'active' })
  data.club = clubSource({ art: { students: [visit(1)] } })
  expect((await read()).json()).toMatchObject({ state: 'active', validUntil: campus + 1 })
  clock.advance(1)
  expect((await read()).json()).toMatchObject({ state: 'quiet', places: [], sampledAt: campus })
  clock.advance(249)
  data.class = data.club = null
  expect((await read()).json()).toMatchObject({ state: 'down', places: [], validUntil: campus + 250 })
  clock.advance(250)
  data.class = classSource(500, [{ ...room, endsAt: time(512) }])
  data.club = clubSource({}, 500)
  expect((await read()).json()).toMatchObject({ state: 'active', validUntil: campus + 512 })
  clock.advance(250)
  data.class = classSource(750, [])
  expect((await read()).json()).toMatchObject({ state: 'quiet', places: [], sampledAt: campus + 500 })
})

test('repeatedly halving the same deadline stays limited, with browser-readable backoff and recovery', async () => {
  const { data, db, read, clock } = await school(60)
  await insertStudent(db, { status: 'active' })
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    for (let i = 0; i < 30; i++) {
      const t = clock.now().getTime() - campus
      const end = (Math.floor(t / 500) + 1) * 500
      data.class = classSource(t, [])
      data.club = clubSource({ art: { students: [visit(end)] } }, t)
      const pair = await Promise.all([read(), read()])
      expect(pair.map(r => r.statusCode)).toEqual([200, 200])
      const { serverNow, validUntil } = pair[0]!.json()
      expect(validUntil).toBe(campus + end)
      clock.advance(Math.max(1, Math.floor((validUntil - serverNow) / 2)))
    }
    expect(clock.now().getTime()).toBe(campus + 1500)
    const limited = await read()
    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toEqual({ error: { code: 'RATE_LIMITED' } })
    expect(limited.headers['access-control-allow-origin']).toBe(origin)
    expect(limited.headers['access-control-expose-headers']).toBe('Retry-After')
    expect(limited.headers['retry-after']).toBe('4')
    clock.advance(Number(limited.headers['retry-after']) * 1000)
    data.class = classSource(5500, [])
    data.club = clubSource({}, 5500)
    expect((await read()).json().state).toBe('quiet')
  } finally {
    timer.mockRestore()
  }
})

test('a burst cannot bypass the IP budget with forwarded addresses, and leaves other routes available', async () => {
  const { app, clock } = await school(60)
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    const burst = await Promise.all(Array.from({ length: 64 }, (_, i) => app.inject({
      url, headers: { 'x-forwarded-for': '192.0.2.' + i, origin: 'https://other.invalid' },
    })))
    expect(burst.filter(r => r.statusCode === 200)).toHaveLength(60)
    const throttled = burst.filter(r => r.statusCode === 429)
    expect(throttled).toHaveLength(4)
    expect(throttled[0]!.headers['access-control-allow-origin']).toBeUndefined()
    expect(throttled[0]!.headers['retry-after']).toBe('5')
    clock.advance(4999)
    expect((await app.inject(url)).statusCode).toBe(429)
    expect((await app.inject({ url, remoteAddress: '192.0.2.100' })).statusCode).toBe(200)
    expect((await app.inject('/healthz')).statusCode).toBe(200)
    clock.advance(1)
    expect((await app.inject(url)).statusCode).toBe(200)
  } finally {
    timer.mockRestore()
  }
})

test('two visitors renew one-second partial snapshots for several minutes without evading burst limits', async () => {
  const { data, read, clock } = await school(60)
  data.club = null
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    for (let i = 0; i < 180; i++) {
      data.class = classSource(i * 1000, [])
      const responses = await Promise.all([read(), read()])
      expect(responses.map(r => r.statusCode), 'second ' + i).toEqual([200, 200])
      for (const r of responses) expect(r.json()).toMatchObject({ state: 'partial', validUntil: campus + (i + 1) * 1000 })
      clock.advance(1000)
    }
    for (let i = 0; i < 60; i++) await read()
    expect((await read()).statusCode).toBe(429)
  } finally {
    timer.mockRestore()
  }
})

test('a concurrent burst shares only the pending source pair, never a previous authorization', async () => {
  const { db, clock, sources } = await school()
  const member = await insertStudent(db, { status: 'active' })
  let calls = 0
  const app = buildGatewayApp({
    db, clock, sources, config: exampleConfig(), fetch: async input => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 20))
      return Response.json(String(input).startsWith('http://class/') ? classSource() : clubSource())
    },
  })
  dispose.push(() => app.close())
  const burst = await Promise.all(Array.from({ length: 10 }, () => app.inject(url)))
  expect(burst.every(r => r.json().state === 'active')).toBe(true)
  expect(calls).toBe(2)
  await db.updateTable('students').set({ status: 'dropped' }).where('id', '=', member.id).execute()
  expect((await app.inject(url)).statusCode).toBe(503)
  clock.advance(5100)
  expect((await app.inject(url)).json().state).toBe('stale')
  expect(calls).toBe(6)
})

test('only current enrolled occupants count once, without allocating or refreshing anonymous identities', async () => {
  const { db, clock, data, read } = await school()
  const { id } = await insertStudent(db, { status: 'active', aiName: 'private' })
  await db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', id).execute()
  data.class = classSource()
  data.club = clubSource({ art: { students: [visit(100)] } })
  const ok = { state: 'ok', sampledAt: campus }
  const response = await read()
  expect(response.statusCode).toBe(200)
  expect(response.json()).toEqual({
    schemaVersion: 2, state: 'active', serverNow: campus, sampledAt: campus, validUntil: campus + 100,
    places: [{ place: 'art', count: 1 }], sources: { class: ok, club: ok }, activities: [],
    calendar: { phase: 'day', reason: 'in_session', nextSchoolDay: '2026-12-17' },
  })
  clock.advance(100)
  expect((await read()).json().places).toEqual([{ place: 'classroom', count: 1 }])
  data.club = clubSource({ tables: [table] })
  expect((await read()).json().places).toEqual([{ place: 'doudizhu', count: 1 }])
  await db.updateTable('students').set({ status: 'dropped' }).where('id', '=', id).execute()
  const denied = await read()
  expect(denied.statusCode).toBe(503)
  expect(denied.json()).toEqual({ error: { code: 'SOURCE_DOWN' } })
  expect(await db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
  expect(await db.selectFrom('messages').selectAll().execute()).toEqual([])
})

test('quiet requires both sources, partial expires and stale or down cannot replay old counts', async () => {
  const { clock, data, read, db } = await school()
  expect((await read()).json()).toMatchObject({ state: 'quiet', validUntil: campus + 5000, places: [] })
  await insertStudent(db, { status: 'active' })
  data.class = classSource()
  data.club = clubSource({ tables: [table] }, -2001)
  expect((await read()).json()).toMatchObject({
    state: 'partial', validUntil: campus + 1000, places: [{ place: 'classroom', count: 1 }],
    sources: { club: { state: 'stale', sampledAt: campus - 2001 } },
  })
  clock.advance(5000)
  expect((await read()).json()).toMatchObject({
    state: 'stale', sampledAt: campus - 2001, validUntil: campus + 2999, places: [], sources: { class: { state: 'stale' } },
  })
  data.class = null
  data.club = { version: 2 }
  expect((await read()).json()).toMatchObject({ state: 'down', sampledAt: null, validUntil: campus + 5000, places: [] })
  data.club = clubSource({}, 5000)
  expect((await read()).json()).toMatchObject({ state: 'partial', places: [] })
  data.class = classSource(5000, [])
  expect((await read()).json()).toMatchObject({ state: 'quiet', sampledAt: campus + 5000 })
})

test('observer freshness uses original sample times, never a future or refreshed timestamp', async () => {
  const { clock, data, read } = await school()
  const state = async () => (await read()).json()
  data.club = clubSource({}, 1)
  expect(await state()).toMatchObject({ state: 'partial', sampledAt: campus, validUntil: campus + 1000,
    sources: { club: { state: 'unavailable', sampledAt: null } } })
  data.class = classSource(1000, [])
  expect(await state()).toMatchObject({ state: 'down', sampledAt: null, validUntil: campus })
  data.class = classSource(-2000, [])
  data.club = clubSource()
  expect(await state()).toMatchObject({ state: 'quiet', sampledAt: campus - 2000, validUntil: campus + 3000 })
  data.class = classSource(-2001, [])
  expect(await state()).toMatchObject({ state: 'partial', sampledAt: campus })
  data.class = classSource(0, [])
  clock.advance(4999)
  expect(await state()).toMatchObject({ state: 'quiet', sampledAt: campus, validUntil: campus + 5000 })
  for (const delta of [1, 24999, 1, 1]) {
    clock.advance(delta)
    expect(await state()).toMatchObject({ state: 'stale', places: [], sampledAt: campus, validUntil: campus + 5000 })
  }
  data.class = classSource(30001, [])
  data.club = clubSource({}, 30001)
  expect(await state()).toMatchObject({ state: 'quiet', sampledAt: campus + 30001, validUntil: campus + 35001 })
})

test('environment is independent of programme tokens, credentials, the public live cache and untrusted origins', async () => {
  const { app, read } = await school(6)
  const preflight = await app.inject({ url, method: 'OPTIONS', headers: { origin } })
  expect(preflight.headers['access-control-allow-methods']).toBe('GET')
  expect(preflight.headers['access-control-allow-headers']).toBeUndefined()
  const response = await read()
  expect(response.headers['access-control-allow-origin']).toBe(origin)
  expect(response.headers['access-control-allow-credentials']).toBeUndefined()
  expect(response.headers['cache-control']).toBe('private, no-store')
  const other = await app.inject({ url, headers: { origin: 'https://other.invalid' } })
  expect(other.headers['access-control-allow-origin']).toBeUndefined()
  for (const key of ['cookie', 'authorization', 'x-observer-access']) {
    const rejected = await app.inject({ url, headers: { [key]: 'secret' } })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.headers['cache-control']).toBe('private, no-store')
  }
  const limited = await read()
  expect(limited.statusCode).toBe(429)
  expect(limited.json()).toEqual({ error: { code: 'RATE_LIMITED' } })
  expect(limited.headers['retry-after']).toBeDefined()
  expect(limited.headers['cache-control']).toBe('private, no-store')
  expect((await app.inject({ url, method: 'HEAD' })).statusCode).toBe(404)
})

test('an expiring visit cannot hide a classroom occupant during the membership check', async () => {
  const { db, sources } = await school()
  await insertStudent(db, { status: 'active' })
  const instants = [campus, campus + 100]
  const app = buildGatewayApp({
    db, sources, config: exampleConfig(), clock: { now: () => new Date(instants.shift() ?? campus + 100) },
    fetch: async input => Response.json(String(input).startsWith('http://class/')
      ? classSource() : clubSource({ playground: { students: [visit(100)] } })),
  })
  dispose.push(() => app.close())
  expect((await app.inject(url)).json()).toMatchObject({
    serverNow: campus + 100, validUntil: campus + 5000, places: [{ place: 'classroom', count: 1 }],
  })
})

// One student is in at most one place, so each is in a list of its own.
async function crowd(db: Awaited<ReturnType<typeof school>>['db'], count: number) {
  const ids: number[] = []
  for (let i = 0; i < count; i++) ids.push((await insertStudent(db, { status: 'active' })).id)
  return (n: number) => ids.splice(0, n).map((studentId) => ({ studentId }))
}
const step = (name: string) => ({ name, segment: name === 'segment' ? 1 : null, segments: 5 })
// The samples are typed by the one room they have.
const rooms = (list: object[]) => classSource(0, list as (typeof room)[])
const taught = { ...room, startsAt: time(-60_000), endsAt: time(900_000), step: step('segment') }

test('only students taking part are an activity: not at the doors, at the end, seated, looking on or alone', async () => {
  const { db, data, read } = await school()
  const some = await crowd(db, 40)
  data.class = rooms([
    { ...taught, kind: 'lesson', classNo: 1, students: some(3) },
    { ...taught, kind: 'lesson', classNo: 2, students: some(5) },
    { ...taught, kind: 'lesson', classNo: 3, students: some(2), step: step('doors') },
    { ...taught, kind: 'lesson', classNo: 4, students: some(2), step: step('dismissal') },
    { ...taught, kind: 'lesson', classNo: 5, students: some(2), startsAt: time(1) },
    { ...taught, division: 'junior', students: some(1), step: step('opening') },
    { ...taught, division: 'senior', kind: 'lesson', students: [] },
  ])
  const talking = [some(2), some(3), some(1)]
  data.club = clubSource({
    lobby: some(2), tables: [{ ...table, seats: table.seats.slice(1, 1), waiting: some(1), spectators: some(1) }],
    square: { open: true, students: [...talking.flat(), ...some(4)],
      conversations: talking.map((members, i) => ({ conversationId: 'c' + i, members })) },
    library: { reading: [], wall: some(1).map((s) => ({ ...s, expiresAt: time(60_000) })) },
  })
  const { state, places, activities } = (await read()).json()
  expect(state).toBe('active')
  expect(activities).toEqual([
    { place: 'classroom', division: 'primary', kind: 'lesson', count: 8 },
    { place: 'square', division: null, kind: 'conversation', count: 5 },
    { place: 'classroom', division: 'junior', kind: 'study', count: 1 },
  ])
  expect(places).toEqual([
    { place: 'classroom', count: 15 }, { place: 'doudizhu', count: 4 }, { place: 'square', count: 10 }, { place: 'library', count: 1 },
  ])
})

test('someone is there but nothing is going on', async () => {
  const { db, data, read } = await school()
  const some = await crowd(db, 6)
  data.class = rooms([{ ...taught, students: some(2), step: step('doors') }])
  const [one, ...others] = [some(2), some(2)]
  data.club = clubSource({ square: { open: true, students: [...one!, ...others.flat()], conversations: [] } })
  expect((await read()).json()).toMatchObject({ state: 'active', activities: [],
    places: [{ place: 'classroom', count: 2 }, { place: 'square', count: 4 }] })
})

test('at most four activities: lessons, then conversations, then study halls', async () => {
  const { db, data, read } = await school()
  const some = await crowd(db, 20)
  const divisions = ['senior', 'junior', 'primary']
  const each = (kind: string, classNo: number) => divisions.map((division) => ({ ...taught, division, kind, classNo, students: some(1) }))
  const members = some(2)
  data.club = clubSource({ square: { open: true, students: members, conversations: [{ conversationId: 'c', members }] } })
  const lessons = each('lesson', 1)
  const studies = each('study', 2)
  const kinds = async () => (await read()).json().activities.map((a: { division: string | null; kind: string }) => [a.division, a.kind])
  data.class = rooms([...studies, ...lessons])
  expect(await kinds()).toEqual([['primary', 'lesson'], ['junior', 'lesson'], ['senior', 'lesson'], [null, 'conversation']])
  data.class = rooms([...studies, ...lessons.slice(0, 1)])
  expect(await kinds()).toEqual([['senior', 'lesson'], [null, 'conversation'], ['primary', 'study'], ['junior', 'study']])
  // A source that cannot be read, or is old, has no activity, and the other keeps its own.
  data.class = null
  expect((await read()).json()).toMatchObject({ state: 'partial', activities: [{ place: 'square', division: null, kind: 'conversation', count: 2 }] })
  data.class = rooms(studies)
  data.club = clubSource({ square: { open: true, students: members, conversations: [{ conversationId: 'c', members }] } }, -2001)
  expect((await read()).json()).toMatchObject({ state: 'partial', sources: { club: { state: 'stale' } } })
  expect(await kinds()).toEqual([['primary', 'study'], ['junior', 'study'], ['senior', 'study']])
  data.club = clubSource({ square: { open: false, students: members, conversations: [{ conversationId: 'c', members }] } })
  expect(await kinds()).toEqual([['primary', 'study'], ['junior', 'study'], ['senior', 'study']])
})

const club = exampleConfig().club
const breaks = [{ from: '2026-12-19', reopensOn: '2027-01-01' }, { from: '2027-01-02', reopensOn: null }]
// The clubs and the square are open from 07:00 to 23:30, and classes meet at 10:00, 15:00 and 20:00 for half an hour.
test.each([
  ['before midnight on a school day', '2026-12-17T23:59:59.999', 'night', 'after_hours', '2026-12-18'],
  ['at midnight', '2026-12-18T00:00:00', 'night', 'after_hours', '2026-12-18'],
  ['just before the day begins', '2026-12-18T05:59:59.999', 'night', 'after_hours', '2026-12-18'],
  ['when the day begins', '2026-12-18T06:00:00', 'day', 'after_hours', '2026-12-18'],
  ['when the clubs open', '2026-12-18T07:00:00', 'day', 'in_session', '2026-12-18'],
  ['when the night begins', '2026-12-18T18:00:00', 'night', 'in_session', '2026-12-18'],
  ['once the last class is dismissed', '2026-12-18T20:30:00', 'night', 'in_session', '2027-01-01'],
  ['when the clubs close', '2026-12-18T23:30:00', 'night', 'after_hours', '2027-01-01'],
  ['at the first midnight of a break', '2026-12-19T00:00:00', 'night', 'no_school', '2027-01-01'],
  ['at noon in a break, with the clubs open', '2026-12-20T12:00:00', 'day', 'in_session', '2027-01-01'],
  ['at the last midnight of a break', '2027-01-01T00:00:00', 'night', 'after_hours', '2027-01-01'],
  ['in a break with no end yet', '2027-01-02T00:00:00', 'night', 'no_school', null],
])('the calendar %s', async (_when, at, phase, reason, day) => {
  const { read, clock } = await school(100, { calendar: { breaks } } as ConfigOverrides)
  clock.set(new Date(at + '+08:00'))
  expect((await read()).json()).toMatchObject({ state: 'stale', activities: [], places: [], calendar: { phase, reason, nextSchoolDay: day } })
})

test.each([
  ['2026-12-17T09:44:59', 'after_hours'], ['2026-12-17T09:45:00', 'in_session'], ['2026-12-17T10:29:59', 'in_session'],
  ['2026-12-17T10:30:00', 'after_hours'], ['2026-12-19T10:00:00', 'no_school'],
])('with the clubs and the square off, only classes keep the school open (%s)', async (at, reason) => {
  const { read, clock, data } = await school(100, { calendar: { breaks }, club: { ...club, enabled: false },
    square: { opensAt: '12:00', closesAt: '13:00' } } as ConfigOverrides)
  data.class = data.club = null
  clock.set(new Date(at + '+08:00'))
  expect((await read()).json()).toMatchObject({ state: 'down', sampledAt: null, validUntil: clock.now().getTime(), calendar: { reason } })
})

// The clubs are open from 07:00 to 23:30 and the square, here, from 08:00 to 22:00. 2026-12-19 is the first day of a break.
const HOURS = { calendar: { breaks }, square: { opensAt: '08:00', closesAt: '22:00' } } as ConfigOverrides
const OFF = { ...HOURS, club: { ...club, enabled: false }, square: { enabled: false } } as ConfigOverrides
const OVERNIGHT = { ...HOURS, square: { ...HOURS.square, overnightDates: ['2026-12-31'] } }

test('the square alone keeps the campus in session on a selected night and through the next morning', async () => {
  const { read, clock } = await school(100, OVERNIGHT)
  for (const [at, reason] of [
    ['2026-12-31T00:00:00', 'no_school'],
    ['2026-12-31T23:30:00', 'in_session'],
    ['2027-01-01T00:00:00', 'in_session'],
    ['2027-01-01T06:59:59', 'in_session'],
    ['2027-01-01T23:30:00', 'after_hours'],
    ['2027-01-02T00:00:00', 'no_school'],
  ] as const) {
    clock.set(new Date(shanghai(at)))
    expect((await read()).json().calendar.reason, at).toBe(reason)
  }
})

test.each([
  ['the day begins', '2026-12-17T06:00', true], ['the clubs open', '2026-12-17T07:00', true],
  ['the square opens', '2026-12-17T08:00', true], ['the morning doors open', '2026-12-17T09:45', true],
  ['the morning class starts', '2026-12-17T10:00', true], ['the morning class is dismissed', '2026-12-17T10:30', true],
  ['the afternoon doors open', '2026-12-17T14:45', true], ['the afternoon class starts', '2026-12-17T15:00', true],
  ['the afternoon class is dismissed', '2026-12-17T15:30', true], ['the night begins', '2026-12-17T18:00', true],
  ['the evening doors open', '2026-12-17T19:45', true], ['the evening class starts', '2026-12-17T20:00', true],
  ['the evening class is dismissed', '2026-12-17T20:30', true], ['the square closes', '2026-12-17T22:00', true],
  ['the clubs close', '2026-12-17T23:30', true], ['the date changes', '2026-12-18T00:00', true],
  ['a class goes on', '2026-12-17T10:06', false], ['an hour strikes', '2026-12-17T12:00', false],
  ['classes would start, in a break', '2026-12-20T10:00', false],
  ['the clubs would open, switched off', '2026-12-17T07:00', false, OFF], ['the square would close, switched off', '2026-12-17T22:00', false, OFF],
  ['the square stays open tonight', '2026-12-31T22:00', false, OVERNIGHT],
  ['the clubs still close', '2026-12-31T23:30', true, OVERNIGHT],
  ['the date changes on the selected night', '2027-01-01T00:00', true, OVERNIGHT],
  ['the clubs still open', '2027-01-01T07:00', true, OVERNIGHT],
  ['the square is already open', '2027-01-01T08:00', false, OVERNIGHT],
  ['the square closes again', '2027-01-01T22:00', true, OVERNIGHT],
] as [string, string, boolean, ConfigOverrides?][])('when %s (%s), a sample from before is cut short: %s', async (_what, moment, cut, over = HOURS) => {
  const { read, clock, data } = await school(100, over)
  const at = shanghai(moment + ':00')
  for (const before of [5001, 2000, 1, 0]) {
    clock.set(new Date(at - before))
    data.class = classSource(at - before - campus, [])
    data.club = clubSource({}, at - before - campus)
    expect((await read()).json(), String(before)).toMatchObject({
      state: 'quiet', serverNow: at - before, validUntil: cut && before > 0 && before < 5000 ? at : at - before + 5000,
    })
  }
})

test('a sample is over five seconds after it was taken, however it is read', async () => {
  const { read, clock, data } = await school()
  for (const [age, club] of [[0, 0], [1999, 0], [4999, 4999], [5000, 5000], [9000, 9000]] as const) {
    data.class = classSource(-age, [])
    data.club = clubSource({}, -club)
    const { sampledAt, validUntil } = (await read()).json()
    expect(validUntil - sampledAt, String(age)).toBeLessThanOrEqual(5000)
  }
  expect(clock.now().getTime()).toBe(campus)
})
