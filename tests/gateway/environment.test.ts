import { randomBytes } from 'node:crypto'
import { sql } from 'kysely'
import { afterEach, expect, test } from 'vitest'
import { buildGatewayApp } from '../../src/gateway/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { campus, classSource, clubSource, table, visit } from './samples.js'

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
