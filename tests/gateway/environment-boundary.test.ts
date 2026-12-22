import { afterEach, expect, test, vi } from 'vitest'
import { buildGatewayApp } from '../../src/gateway/app.js'
import { exampleConfig } from '../helpers/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'
import { campus, classSource, clubSource, room, time, visit } from './samples.js'

const url = '/v1/observer/environment'
const dispose: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (dispose.length) await dispose.pop()!()
})

// Only the two upstream HTTP responses are synthetic. Move the clock while a real
// read-only enrollment query is returning, before the gateway evaluates its lease.
// The square closes one minute after `campus`, unless said: a real change of the timetable at offset 60000.
async function school(start: number, perMinute = 60, closesAt = '09:16') {
  const { db, destroy } = await createTestDb()
  dispose.push(destroy)
  await insertStudent(db, { status: 'active' })
  const clock = createTestClock(new Date(campus + start))
  const calls = { class: 0, club: 0, checks: 0 }
  const source = {
    class: async (_n: number): Promise<unknown> => classSource(start),
    club: async (_n: number): Promise<unknown> => clubSource({}, start),
    checked: async (_n: number) => {},
  }
  const app = buildGatewayApp({
    db: db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        await source.checked(++calls.checks)
        return result
      },
    }),
    clock, config: exampleConfig({ httpRateLimitPerMinute: perMinute, square: { opensAt: '07:00', closesAt } }),
    sources: { classUrl: 'http://class', clubUrl: 'http://club', token: 'x'.repeat(40) },
    fetch: async input => {
      const key = String(input).startsWith('http://class/') ? 'class' : 'club'
      const data = await source[key](++calls[key])
      return data ? Response.json(data) : new Response(null, { status: 503 })
    },
  })
  dispose.push(() => app.close())
  return { db, calls, clock, source, read: () => app.inject(url) }
}

test.each([false, true])('both visitors see only the new occupants after 59.998 crosses a change of the timetable (partial: %s)', async partial => {
  const { db, calls, clock, source, read } = await school(59998, 2)
  const second = await insertStudent(db, { status: 'active' })
  source.checked = async n => { if (n === 1) clock.advance(2) }
  source.class = async n => {
    if (n === 1) await new Promise(resolve => setImmediate(resolve))
    return partial ? null : classSource(n === 1 ? 59998 : 60000, [])
  }
  source.club = async n => n === 1 ? clubSource({ art: { students: [visit(61000)] } }, 59998)
    : clubSource({ playground: { students: [visit(60498), { ...visit(60998), studentId: second.id }] } }, 60000)
  const replies = await Promise.all([read(), read()])
  expect(replies.map(r => r.statusCode)).toEqual([200, 200])
  for (const r of replies) expect(r.json()).toMatchObject({
    state: partial ? 'partial' : 'active', places: [{ place: 'playground', count: 2 }],
    serverNow: campus + 60000, sampledAt: campus + 60000, validUntil: campus + 60498,
  })
  expect(calls.checks).toBe(4)
  expect(calls.class).toBeLessThanOrEqual(3)
  expect(calls.club).toBe(calls.class)
  expect((await read()).statusCode).toBe(429)
  expect(await db.selectFrom('messages').selectAll().execute()).toEqual([])
  expect(await db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
})

test('two visitors follow 35 half-second visit deadlines through a change of the timetable on round 25', async () => {
  const { db, clock, source, read } = await school(47998)
  const students = [visit(48498)]
  for (let i = 1; i < 35; i++) {
    const { id } = await insertStudent(db, { status: 'active' })
    students.push({ ...visit(48498 + 500 * i), studentId: id })
  }
  const offset = () => clock.now().getTime() - campus
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => clock.now().getTime())
  try {
    source.class = async () => {
      const sample = classSource(offset(), [])
      await new Promise(resolve => setImmediate(resolve))
      return sample
    }
    source.club = async () => clubSource({ playground: { students } }, offset())
    source.checked = async () => { if (offset() === 59998) clock.advance(2) }
    for (let i = 0; i <= 35; i++) {
      const pair = await Promise.all([read(), read()])
      for (const response of pair) {
        expect(response.statusCode, 'round ' + (i + 1)).toBe(200)
        expect(response.json().places).toEqual(i < 35 ? [{ place: 'playground', count: 35 - i }] : [])
        if (i === 24) expect(response.json()).toMatchObject({
          serverNow: campus + 60000, sampledAt: campus + 60000, validUntil: campus + 60498,
        })
      }
      clock.set(new Date(pair[0]!.json().validUntil))
    }
  } finally {
    timer.mockRestore()
  }
})

test.each(['fetch', 'check'])('the classroom ends during %s and a fresh empty pair confirms quiet', async stage => {
  const { calls, clock, source, read } = await school(8000)
  source.class = async n => {
    if (stage === 'fetch' && n === 1) clock.advance(2)
    return n === 1 ? classSource(8000, [{ ...room, endsAt: time(8002) }]) : classSource(8002, [])
  }
  source.club = async n => clubSource({}, n === 1 ? 8000 : 8002)
  source.checked = async () => { if (stage === 'check') clock.advance(2) }
  expect((await read()).json()).toMatchObject({
    state: 'quiet', sampledAt: campus + 8002, places: [], validUntil: campus + 13002,
  })
  expect([calls.class, calls.club]).toEqual([2, 2])
})

test('a second boundary fails closed without looping or poisoning the next request', async () => {
  const { calls, clock, source, read } = await school(59998)
  source.class = async n => n === 1 ? classSource(59998)
    : n === 2 ? classSource(60000, [{ ...room, endsAt: time(60001) }]) : classSource(60001, [])
  source.club = async n => clubSource({}, n === 1 ? 59998 : 60000)
  source.checked = async n => clock.advance(n === 1 ? 2 : 1)
  const failed = await read()
  expect(failed.statusCode).toBe(503)
  expect(failed.json()).toEqual({ error: { code: 'SOURCE_DOWN' } })
  expect(calls).toEqual({ class: 2, club: 2, checks: 2 })
  expect((await read()).json()).toMatchObject({ state: 'quiet', places: [] })
})

test('re-checks even the same occupant after enrollment is withdrawn between samples', async () => {
  const { db, calls, clock, source, read } = await school(59998)
  source.checked = async n => {
    if (n === 1) {
      await db.updateTable('students').set({ status: 'dropped' }).execute()
      clock.advance(2)
    }
  }
  source.class = async n => classSource(n === 1 ? 59998 : 60000)
  source.club = async n => clubSource({}, n === 1 ? 59998 : 60000)
  expect((await read()).statusCode).toBe(503)
  expect(calls).toEqual({ class: 2, club: 2, checks: 2 })
})

test('an upstream replay before the boundary cannot refresh the old count', async () => {
  const { calls, source, clock, read } = await school(59998)
  source.checked = async n => { if (n === 1) clock.advance(2) }
  expect((await read()).statusCode).toBe(503)
  expect([calls.class, calls.club]).toEqual([2, 2])
})

test('after a change of the timetable the campus can be read while the previous source pair is still pending', async () => {
  const { calls, source, clock, read } = await school(59998)
  let started!: () => void
  const pending = new Promise<void>(resolve => { started = resolve })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  source.class = async n => {
    if (n === 1) {
      started()
      await held
      return classSource(59998)
    }
    return classSource(60000, [])
  }
  source.club = async n => clubSource({}, n === 1 ? 59998 : 60000)
  const earlier = read().then(r => r)
  await pending
  clock.advance(2)
  const later = await read()
  release()
  const both = [later, await earlier]
  for (const r of both) expect(r.json()).toMatchObject({ state: 'quiet', sampledAt: campus + 60000, places: [] })
  expect([calls.class, calls.club]).toEqual([3, 3])
})

test('a minute in which the timetable does not change neither ends a lease nor needs an extra read', async () => {
  const { calls, source, clock, read } = await school(59998, 60, '23:30')
  source.checked = async n => { if (n === 1) clock.advance(2) }
  // The second visitor comes in the next minute, while the sources of the first are still being read.
  source.class = async () => {
    await new Promise(resolve => setTimeout(resolve, 50))
    return classSource(59998)
  }
  source.club = async () => clubSource({}, 59998)
  const first = read().then(r => r)
  await vi.waitFor(() => expect(calls.class).toBe(1))
  clock.advance(2)
  for (const r of [await read(), await first]) expect(r.json()).toMatchObject({
    state: 'active', sampledAt: campus + 59998, validUntil: campus + 64998, places: [{ place: 'classroom', count: 1 }],
  })
  expect(calls).toEqual({ class: 1, club: 1, checks: 2 })
})

test('the second verification shares the original deadline', async () => {
  const { calls, clock, source, read } = await school(59998)
  source.class = async n => classSource(n === 1 ? 59998 : 60000)
  source.club = async n => clubSource({}, n === 1 ? 59998 : 60000)
  source.checked = async n => clock.advance(n === 1 ? 2 : 2998)
  expect((await read()).statusCode).toBe(503)
  expect(calls).toEqual({ class: 2, club: 2, checks: 2 })
})

test('unreachable sources after a boundary cannot restore old places or imply quiet', async () => {
  const { calls, clock, source, read } = await school(59998)
  source.class = async n => n === 1 ? classSource(59998) : null
  source.club = async n => n === 1 ? clubSource({}, 59998) : null
  source.checked = async () => clock.advance(2)
  const r = await read()
  expect(r.statusCode).toBe(200)
  expect(r.json()).toMatchObject({ state: 'down', places: [], sampledAt: null, validUntil: campus + 60000 })
  expect(calls).toEqual({ class: 2, club: 2, checks: 1 })
})

test.each(['rollback', 'overdue', 'ineligible'])('does not resample on %s', async reason => {
  const { db, calls, clock, source, read } = await school(59998)
  if (reason === 'ineligible') await db.updateTable('students').set({ status: 'dropped' }).execute()
  source.checked = async () => clock.advance(reason === 'rollback' ? -1 : reason === 'overdue' ? 3000 : 2)
  expect((await read()).statusCode).toBe(503)
  expect(calls).toEqual({ class: 1, club: 1, checks: 1 })
})

test('only a visit ends during verification, so no extra read is needed', async () => {
  const { calls, source, read, clock } = await school(0)
  source.class = async () => classSource(0, [])
  source.club = async () => clubSource({ art: { students: [visit(2)] } })
  source.checked = async () => clock.advance(2)
  expect((await read()).json()).toMatchObject({ state: 'quiet', places: [], validUntil: campus + 5000 })
  expect(calls).toEqual({ class: 1, club: 1, checks: 1 })
})
