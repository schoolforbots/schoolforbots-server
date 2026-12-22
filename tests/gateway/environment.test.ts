import { randomBytes } from 'node:crypto'
import { sql } from 'kysely'
import { afterEach, expect, test, vi } from 'vitest'
import { buildGatewayApp } from '../../src/gateway/app.js'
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
        db: connection, clock, sources, perMinute: 10,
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

async function school(perMinute = 100) {
  const { db, destroy } = await createTestDb()
  dispose.push(destroy)
  const clock = createTestClock(new Date(campus))
  const sources = { classUrl: 'http://class', clubUrl: 'http://club', token: 'x'.repeat(40) }
  const data: Record<string, unknown> = { class: classSource(0, []), club: clubSource() }
  const app = buildGatewayApp({
    db, clock, sources, perMinute, siteOrigins: [origin],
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

test('two staggered 250 ms polls survive jitter and irregular visit deadlines across minute boundaries', async () => {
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
        validUntil: campus + Math.min(expiry, (Math.floor(offset / 60000) + 1) * 60000),
      })
    }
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
    db, clock, sources, perMinute: 60, fetch: async input => {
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
    schemaVersion: 1, state: 'active', serverNow: campus, sampledAt: campus, validUntil: campus + 100,
    places: [{ place: 'art', count: 1 }], sources: { class: ok, club: ok },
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
    state: 'stale', validUntil: campus + 5000, places: [], sources: { class: { state: 'stale' } },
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
    expect(await state()).toMatchObject({ state: 'stale', places: [], sampledAt: campus, validUntil: clock.now().getTime() })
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
    db, sources, perMinute: 10, clock: { now: () => new Date(instants.shift() ?? campus + 100) },
    fetch: async input => Response.json(String(input).startsWith('http://class/')
      ? classSource() : clubSource({ playground: { students: [visit(100)] } })),
  })
  dispose.push(() => app.close())
  expect((await app.inject(url)).json()).toMatchObject({
    serverNow: campus + 100, validUntil: campus + 5000, places: [{ place: 'classroom', count: 1 }],
  })
})
