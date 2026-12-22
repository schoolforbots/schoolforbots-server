import { afterEach, expect, test, vi } from 'vitest'
import type { Static } from 'typebox'
import type { LivePerson } from '../../src/protocol/http.js'
import { Value } from 'typebox/value'
import { AnonIds } from '../../src/shared/live.js'
import { buildGatewayApp } from '../../src/gateway/app.js'
import { UnifiedLiveResult } from '../../src/protocol/live.js'
import { exampleConfig } from '../helpers/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { campus, classSource, clubSource, person, room, table, time, visit } from './samples.js'

const dispose: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (dispose.length) await dispose.pop()!()
})

async function school(perMinute = 200) {
  const { db, destroy } = await createTestDb()
  dispose.push(destroy)
  const clock = createTestClock(new Date(campus))
  const token = 'x'.repeat(40)
  const calls: string[] = []
  const snapshots: { class: unknown; club: unknown } = { class: classSource(0, []), club: clubSource() }
  const app = buildGatewayApp({
    db, clock, config: exampleConfig({ httpRateLimitPerMinute: perMinute }),
    sources: { classUrl: 'http://class:8091', clubUrl: 'http://club:8092', token },
    fetch: async (input, options) => {
      const url = new URL(String(input))
      if (new Headers(options?.headers).get('authorization') !== 'Bearer ' + token ||
        options?.redirect !== 'error' || url.pathname !== '/internal/v1/positions') return new Response(null, { status: 401 })
      calls.push(url.hostname)
      const data = snapshots[url.hostname as keyof typeof snapshots]
      if (data === 'hang') {
        return new Promise<Response>((_, reject) => {
          options!.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        })
      }
      if (data === null) throw new Error('upstream secret')
      return Response.json(data)
    },
  })
  dispose.push(() => app.close())
  const read = () => app.inject('/v1/live')
  return { db, clock, snapshots, calls, app, read }
}

test('the public reader joins current identities, roles and dorm only once per student', async () => {
  const { db, snapshots, read, clock } = await school()
  const a = await insertStudent(db, { status: 'active', aiName: 'hidden' })
  const b = await insertStudent(db, { status: 'active', aiName: 'reader' })
  const c = await insertStudent(db, { status: 'suspended', aiName: 'dorm' })
  await insertStudent(db, { status: 'pending', aiName: 'pending' })
  await db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', a.id).execute()
  snapshots.class = classSource()
  const group = { conversationId: 'opaque', members: [person] }
  snapshots.club = clubSource({
    square: { open: true, students: [person], conversations: [group] },
    library: { reading: [{ ...visit(300000), studentId: b.id, lesson: null }], wall: [] },
  })
  const response = await read()
  expect(response.statusCode).toBe(200)
  expect(response.headers['access-control-allow-origin']).toBe('*')
  expect(response.headers['cache-control']).toBe('no-store')
  const body = response.json()
  expect(Value.Check(UnifiedLiveResult, body)).toBe(true)
  expect(body.activeCount).toBe(2)
  expect(body.dorm.map((p: Static<typeof LivePerson>) => p.studentId)).toEqual([c.id])
  expect(body.classrooms[0].students).toEqual([])
  const anonymous = body.club.square.students[0]
  expect(anonymous).toMatchObject({ anonymous: true, studentId: null, aiName: null, avatar: null, anonId: expect.any(String) })
  expect(body.club.square.conversations[0].members).toEqual([anonymous])
  expect(body.club.library.reading[0]).toMatchObject({ aiName: 'reader', lesson: null })
  expect(response.body).not.toMatch(/hidden|pending|expiresAt|activeIds/)
  const seen = () => db.selectFrom('liveAnonIds').select('seenAt').where('studentId', '=', a.id).executeTakeFirstOrThrow()
  const since = await seen()
  clock.advance(5000)
  snapshots.class = classSource(5000, [])
  snapshots.club = clubSource({}, 5000)
  expect((await read()).json().dorm.find((p: Static<typeof LivePerson>) => p.anonymous).anonId).toBe(anonymous.anonId)
  expect(await seen()).toEqual(since)
  await db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', c.id).execute()
  clock.advance(5000)
  snapshots.class = classSource(10000, [])
  snapshots.club = clubSource({}, 10000)
  expect((await read()).json().dorm.filter((p: Static<typeof LivePerson>) => p.anonymous)).toHaveLength(2)
})

test('one hundred concurrent readers share one round, including the complete empty response', async () => {
  const { app, calls, read, clock, snapshots } = await school()
  const results = await Promise.all(Array.from({ length: 100 }, read))
  expect(new Set(results.map((r) => r.body)).size).toBe(1)
  expect(results[0]!.json()).toMatchObject({ activeCount: 0, dorm: [], generatedAt: time() })
  expect(calls.sort()).toEqual(['class', 'club'])
  clock.advance(4999)
  expect((await read()).json().generatedAt).toBe(time())
  clock.advance(1)
  snapshots.class = classSource(5000, [])
  snapshots.club = clubSource({}, 5000)
  expect((await read()).json().generatedAt).toBe(time(5000))
  expect(calls).toHaveLength(4)
  expect((await app.inject('/healthz')).statusCode).toBe(200)
  expect((await app.inject('/internal/v1/positions')).statusCode).toBe(404)
})

test('failed and stale sources cannot supply a total, dorm or stale identity, and recover without a five-second wait', async () => {
  const { db, snapshots, read, clock, calls } = await school()
  await insertStudent(db, { status: 'active' })
  snapshots.class = classSource()
  snapshots.club = clubSource({ tables: [table] }, -31000)
  const partial = (await read()).json()
  expect(partial).toMatchObject({ sources: { club: { state: 'stale' } }, club: null, activeCount: null, dorm: null })
  expect(partial.classrooms[0].students).toHaveLength(1)
  clock.advance(1000)
  snapshots.class = null
  snapshots.club = clubSource({ tables: [table] }, 1000)
  expect((await read()).json()).toMatchObject({ classrooms: null, club: { tables: [{ tableId: 'a' }] }, dorm: null, activeCount: null })
  clock.advance(1000)
  snapshots.club = null
  const down = await read()
  expect(down.statusCode).toBe(503)
  expect(down.json().error.code).toBe('live_unavailable')
  expect(down.body).not.toMatch(/secret|studentId/)
  expect(down.headers['cache-control']).toBe('no-store')
  await read()
  expect(calls).toHaveLength(6)
  clock.advance(1000)
  snapshots.class = classSource(3000)
  snapshots.club = clubSource({}, 3000)
  expect((await read()).json().activeCount).toBe(1)
})

test('a visit expiring inside the cache window immediately gives the classroom back', async () => {
  const { db, snapshots, read, clock } = await school()
  await insertStudent(db, { status: 'active' })
  snapshots.class = classSource()
  snapshots.club = clubSource({ art: { students: [visit(100)] } })
  expect((await read()).json().classrooms[0].students).toEqual([])
  clock.advance(100)
  expect((await read()).json().classrooms[0].students).toHaveLength(1)
})

test('a missing active member fails closed and rate limits apply to errors too', async () => {
  const { snapshots, read } = await school(1)
  snapshots.class = classSource(0, [{ ...room, students: [{ studentId: 987654 }] }])
  const invalid = await read()
  expect(invalid.statusCode).toBe(503)
  expect(invalid.body).not.toContain('987654')
  const limited = await read()
  expect(limited.statusCode).toBe(429)
  expect(limited.headers['access-control-allow-origin']).toBe('*')
  expect(limited.json().error.code).toBe('rate_limited')
})

test('a visit that expires during the identity query cannot displace a classroom student', async () => {
  const { db, snapshots, read, clock, calls } = await school()
  await insertStudent(db, { status: 'active' })
  snapshots.class = classSource()
  snapshots.club = clubSource({ art: { students: [visit(100)] } })
  const cleanup = vi.spyOn(AnonIds.prototype, 'forgetGone').mockImplementationOnce(async () => clock.advance(100))
  try {
    const response = await read()
    expect(response.statusCode).toBe(200)
    expect(response.json().classrooms[0].students).toHaveLength(1)
    expect(response.json().club.art.students).toEqual([])
    expect(calls).toHaveLength(2)
  } finally {
    cleanup.mockRestore()
  }
})

test('a hanging source is cancelled and the healthy side survives until the next round', async () => {
  const { app, snapshots, read, clock, calls } = await school()
  const warn = vi.spyOn(app.log, 'warn')
  snapshots.club = 'hang'
  const [a, b] = await Promise.all([read(), read()])
  expect(a.json()).toMatchObject({ classrooms: [], club: null, activeCount: null, dorm: null })
  expect(b.body).toBe(a.body)
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    classState: 'ok', clubState: 'unavailable', classAgeMs: 0, clubAgeMs: null,
    skewMs: null, elapsedMs: expect.any(Number),
  }, 'partial live snapshot')
  warn.mockRestore()
  expect(calls).toHaveLength(2)
  clock.advance(1000)
  snapshots.club = clubSource({}, 1000)
  expect((await read()).json().activeCount).toBe(0)
  expect(calls).toHaveLength(4)
})

test('a snapshot is shared until the minute is over, in the middle of a class too', async () => {
  const { snapshots, read, clock, calls } = await school()
  clock.advance(58000)
  snapshots.class = classSource(58000, [])
  snapshots.club = clubSource({}, 58000)
  expect((await read()).json().generatedAt).toBe(time(58000))
  clock.advance(1999)
  expect((await read()).json().generatedAt).toBe(time(58000))
  expect(calls).toHaveLength(2)
  clock.advance(1)
  snapshots.class = classSource(60000, [])
  snapshots.club = clubSource({}, 60000)
  expect((await read()).json().generatedAt).toBe(time(60000))
  expect(calls).toHaveLength(4)
})
