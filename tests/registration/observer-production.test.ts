import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { buildGatewayApp } from '../../src/gateway/app.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { publish } from '../../src/registration/observer-index.js'
import { runProduction } from '../../src/registration/observer-production.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { classSource, clubSource, campus, room, time } from '../gateway/samples.js'

let t: Awaited<ReturnType<typeof buildTestApp>>
let server: ReturnType<typeof buildRegistrationApp>
let gateway: ReturnType<typeof buildGatewayApp>
let observerGateway: string
let offset: number
let active: boolean, down: boolean, visitors: boolean
let students: Awaited<ReturnType<typeof insertStudent>>[]
let calls: number
let hold: Promise<void> | undefined
let visitEnds: number | undefined
let clubSampleAt: number | undefined
let afterSample: ((validUntil: number) => Promise<void>) | undefined
let checks: number
let beforeMembers: (() => void) | undefined
let afterMembers: (() => Promise<void>) | undefined
let beforeSource: ((host: string) => Promise<void>) | undefined
let courseEnd: number | undefined
let malformed: boolean
let failureHint: string | null | undefined

// Starting registration runs the same job as a scheduled tick, before the first visitor.
async function start() {
  await server?.close()
  server = buildRegistrationApp({
    db: t.db, config: t.config, moderator: exampleModerator(), mailer: t.mailer, clock: t.clock,
    maintenance: t.maintenance, schoolRules: t.schoolRules, trustProxy: false, observerGateway,
  })
  await server.ready()
}
const current = async () => (await server.inject('/v1/observer/current?supportsLegend=1')).json()
async function view() {
  const index = await current()
  expect(index.status).toBe('ready')
  const request = (path: string, params: string) => server.inject({
    url: '/v1/observer/' + path + '?episodeId=' + index.episodeId + '&revision=' + index.revision + '&' + params +
      (path === 'frame' ? '&supportsLegend=1' : ''),
    headers: { 'x-observer-access': index.access },
  })
  return { index, frame: (at: number) => request('frame', 'atMs=' + at),
    renew: (group: string) => request('canvas-validity', 'canvasGroup=' + group) }
}

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(new Date(campus))
  offset = calls = checks = 0
  beforeMembers = afterMembers = beforeSource = courseEnd = undefined
  hold = undefined
  visitEnds = clubSampleAt = afterSample = undefined
  active = down = visitors = malformed = false
  failureHint = undefined
  students = []
  for (const aiName of ['one', 'two', 'three']) {
    students.push(await insertStudent(t.db, { status: 'active', aiName, createdAt: new Date(campus - 864000000) }))
  }
  gateway = buildGatewayApp({
    db: t.db.withPlugin({
      transformQuery({ node }) {
        checks++
        beforeMembers?.()
        return node
      },
      async transformResult({ result }) {
        await afterMembers?.()
        return result
      },
    }),
    clock: t.clock, perMinute: 60, sources: { classUrl: 'http://class', clubUrl: 'http://club', token: 'test' },
    fetch: async input => {
      calls++
      await hold
      const url = new URL(String(input))
      await beforeSource?.(url.hostname)
      offset = t.clock.now().getTime() - campus
      if (url.hostname === 'class') return down ? new Response(null, { status: 503 }) : Response.json(classSource(offset,
        active && visitEnds === undefined && offset < (courseEnd ?? Infinity) ? [{ ...room, step: { ...room.step, name: 'opening' },
          startsAt: time(offset - 1000), endsAt: time(courseEnd ?? offset + 60000) }] : []))
      if (url.pathname !== '/internal/v1/environment') throw Error('unexpected write-capable path')
      const members = [2, 3].map(studentId => ({ studentId }))
      if (malformed) members.push({ studentId: 2 })
      if (visitors) return Response.json(clubSource({
        square: { open: true, students: members, conversations: [] },
        art: { students: [{ studentId: 1, expiresAt: time(offset + 5000) }] },
      }, offset))
      const playground = { students: visitEnds === undefined ? [] : [{ studentId: 1, expiresAt: time(visitEnds) }] }
      return Response.json(clubSource(active ? { playground, square: {
        open: true, students: members, conversations: [{ conversationId: 'private', members }],
      } } : {}, clubSampleAt ?? offset))
    },
  })
  // Delay the already serialized gateway result, without changing its observation or deadline.
  gateway.addHook('onSend', async (_, reply, payload) => {
    if (failureHint === null) reply.removeHeader('x-observer-expired-at')
    else if (failureHint !== undefined && reply.statusCode === 503) reply.header('x-observer-expired-at', failureHint)
    if (afterSample && reply.statusCode === 200) await afterSample(JSON.parse(String(payload)).validUntil)
    return payload
  })
  observerGateway = await gateway.listen({ host: '127.0.0.1', port: 0 })
})
afterEach(async () => {
  await server?.close()
  await gateway.close()
  await t.destroy()
})

async function draw() {
  for (const [i, { id }] of students.entries()) {
    await t.db.insertInto('artPictures').values({
      studentId: id, word: ['茶杯', '水壶', 'pending'][i]!, category: '用品', pixels: '123456'.repeat(256),
      date: '2026-12-10', createdAt: new Date('2026-12-10T04:00:00Z'),
      revealedAt: i === 2 ? null : new Date(Date.parse('2026-12-11T02:00:00Z') + i),
    }).execute()
  }
}

const entry = '/v1/observer/current?supportsLegend=1'
const jump = (ms: number) => {
  offset += ms
  t.clock.advance(ms)
}

test.each([
  ['visit', 1, 'single'], ['visit', 2, 'pair'], ['minute', 2, 'apart'],
  ['course', 1, 'pair'], ['window', 600001, 'pair'],
] as const)('gateway membership crosses %s by a clock step of %i ms (%s)', async (edge, step, style) => {
  active = true
  await start()
  const old = await view()
  jump(edge === 'minute' ? 659999 : 600001)
  if (edge === 'visit') visitEnds = offset + 1
  if (edge === 'course') courseEnd = offset + 1
  afterMembers = async () => {
    if (checks === 2) {
      if (style === 'apart') await delay(100)
      jump(step)
    }
  }
  const first = server.inject(entry).then(r => r)
  if (style === 'apart') await vi.waitFor(() => expect(checks).toBe(2))
  const replies = await Promise.all(style === 'single' ? [first] : [first, server.inject(entry)])
  expect(replies.map(r => r.json().error?.code ?? r.statusCode)).toEqual(replies.map(() => 200))
  const fresh = await view()
  for (const r of replies) expect(r.json()).toMatchObject({ kind: 'day', revision: fresh.index.revision })
  expect((await old.frame(0)).statusCode).toBe(409)
  const frame = (await fresh.frame(0)).json()
  expect(frame.eventAt).toBe(campus + offset)
  if (edge === 'course' || edge === 'visit') expect(frame.scene.participants).toHaveLength(2)
  expect([calls, checks]).toEqual([6, 3])
  expect(await t.db.selectFrom('messages').selectAll().execute()).toEqual([])
  expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
})

test.each([
  ['class', 2], ['club', 2], ['class', 600001], ['club', 600001],
] as const)('a late %s sample straddles a %i ms clock step during initial production', async (late, step) => {
  active = true
  visitEnds = 1
  if (late === 'club') jump(59999)
  beforeSource = async host => {
    if (host === late && calls <= 2) {
      await delay(10)
      jump(step)
    }
  }
  await start()
  expect((await current()).status).toBe('ready')
  const fresh = await view()
  expect((await fresh.frame(0)).json().eventAt).toBe(campus + offset)
  expect(calls).toBe(4)
})

test.each([1, 2, 3])('a membership read starts %i ms later with a two millisecond visit lease', async step => {
  active = true
  visitEnds = 2
  beforeMembers = () => { if (checks === 1) jump(step) }
  await start()
  const frame = (await (await view()).frame(0)).json()
  expect(frame.eventAt).toBe(campus + (step < 2 ? 0 : step))
  expect([calls, checks]).toEqual(step < 2 ? [2, 1] : [4, 2])
})

test('a real delay returning the membership query outlives a visit on a continuous clock', async () => {
  const startTime = performance.now()
  const live = vi.spyOn(t.clock, 'now').mockImplementation(() => new Date(campus + Math.floor(performance.now() - startTime)))
  try {
    active = true
    visitEnds = 300
    afterMembers = async () => { if (checks === 1) await delay(350) }
    await start()
    const first = await server.inject(entry)
    expect(first.json().kind).toBe('day')
    expect((await (await view()).frame(0)).json().eventAt).toBeGreaterThan(campus + 300)
    expect([calls, checks]).toEqual([4, 2])
  } finally {
    live.mockRestore()
  }
})

test.each(['gateway twice', 'gateway then wire', 'wire then gateway'])('one retry across both services: %s', async order => {
  active = true
  visitEnds = 1
  const expire = () => {
    jump(2)
    visitEnds = offset + 1
  }
  afterMembers = async () => {
    if (order === 'gateway twice' || (checks === 1 ? order === 'gateway then wire' : order === 'wire then gateway')) expire()
  }
  afterSample = async () => { expire() }
  await start()
  const first = await server.inject(entry)
  expect(first.statusCode).toBe(503)
  expect(first.json().error.code).toBe('PROGRAM_BUILD_FAILED')
  expect(first.headers).not.toHaveProperty('x-observer-expired-at')
  expect((await current()).error.code).toBe('PROGRAM_BUILD_FAILED')
  expect([calls, checks]).toEqual([4, 2])
  expect(await t.db.selectFrom('observerGrants').selectAll().execute()).toEqual([])
})

test.each(['missing member', 'bad roles', 'missing source', 'future', 'old', 'rollback', 'legacy'])(
  'no retry on an unconfirmed gateway observation: %s', async reason => {
    active = true
    jump(59999)
    visitEnds = 60000
    if (reason === 'missing member') await t.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', 2).execute()
    malformed = reason === 'bad roles'
    down = reason === 'missing source'
    if (reason === 'future') clubSampleAt = offset + 1
    if (reason === 'old') clubSampleAt = offset - 5000
    if (reason === 'legacy') failureHint = null
    afterMembers = async () => { jump(reason === 'rollback' ? -1 : 2) }
    await start()
    // A clock rollback also prevents storing a failure whose start is now in the future.
    expect((await current()).error.code).toBe(reason === 'rollback' ? 'PROGRAM_UNAVAILABLE' : 'PROGRAM_BUILD_FAILED')
    expect(calls).toBe(2)
    expect(await t.db.selectFrom('observerGrants').selectAll().execute()).toEqual([])
  })

test.each(['bad', String(campus), String(campus + 3)])('a 503 deadline outside this read cannot trigger a retry (%s)', async hint => {
  active = true
  visitEnds = 1
  failureHint = hint
  afterMembers = async () => { jump(2) }
  await start()
  expect((await current()).error.code).toBe('PROGRAM_BUILD_FAILED')
  expect([calls, checks]).toEqual([2, 1])
})

test('an expired gateway observation does not reset the production timeout', async () => {
  active = true
  visitEnds = 1
  afterMembers = async () => {
    if (checks === 1) jump(1)
    await delay(1400)
  }
  await start()
  await delay(500)
  expect((await current()).error.code).toBe('PROGRAM_BUILD_FAILED')
  expect([calls, checks]).toEqual([4, 2])
  expect(await t.db.selectFrom('observerGrants').selectAll().execute()).toEqual([])
})

test('withdrawal after a gateway check prevents publication on the replacement read', async () => {
  active = true
  visitEnds = 1
  afterMembers = async () => {
    if (checks !== 1) return
    await t.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', 2).execute()
    jump(1)
  }
  await start()
  expect((await current()).error.code).toBe('PROGRAM_BUILD_FAILED')
  expect([calls, checks]).toEqual([4, 2])
  expect(await t.db.selectFrom('observerGrants').selectAll().execute()).toEqual([])
})

test.each(['visit', 'minute', 'window'])('first entry gets a new conversation when the %s deadline passes in transit', async edge => {
  active = true
  visitEnds = 0
  await start()
  const old = await view()
  const sent: number[] = []
  const move = edge === 'window' ? 600001 : 2
  afterSample = async until => {
    sent.push(until - campus - offset)
    if (sent.length === 1) jump(move)
  }
  jump(edge === 'minute' ? 659999 : 600001)
  if (edge === 'visit') visitEnds = offset + 1
  const first = await Promise.all(Array.from({ length: edge === 'minute' ? 1 : 2 }, () => server.inject(entry)))
  expect(sent[0]).toBe(edge === 'window' ? 5000 : 1)
  expect(first.map(r => r.json().error?.code ?? r.statusCode)).toEqual(first.map(() => 200))
  expect(sent).toEqual([edge === 'window' ? 5000 : 1, 5000])
  const fresh = await view()
  expect(fresh.index.revision).not.toBe(old.index.revision)
  for (const r of first) expect(r.json()).toMatchObject({ kind: 'day', revision: fresh.index.revision })
  const frame = (await fresh.frame(0)).json()
  expect(frame.eventAt).toBe(campus + offset)
  expect(frame.scene.participants).toHaveLength(2)
  expect((await old.frame(0)).statusCode).toBe(409)
  expect(calls).toBe(6)
  expect(await t.db.selectFrom('messages').selectAll().execute()).toEqual([])
  expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
})

test('expiry while staging a publication rolls back its grants before taking a new sample', async () => {
  active = true
  visitEnds = 1
  let inserting = false
  const db = t.db.withPlugin({
    transformQuery({ node }) {
      inserting = node.kind === 'InsertQueryNode'
      return node
    },
    async transformResult({ result }) {
      if (inserting && !offset) jump(2)
      return result
    },
  })
  await runProduction({ db, config: t.config, clock: t.clock }, observerGateway)
  expect(offset).toBe(2)
  const grants = await t.db.selectFrom('observerGrants').select('sourceRef').execute()
  expect(grants).toEqual([{ sourceRef: 'conversation/' + (campus + 2) + '/0' }])
  expect(calls).toBe(4)
})

test('a concurrent publication wins over a late replacement and its failure handler', async () => {
  active = true
  visitEnds = 1
  let delivered = 0
  let winner: string | undefined
  afterSample = async () => {
    if (++delivered === 1) jump(2)
    else {
      winner = (await publish(t.db, t.config, t.clock, {
        startsAt: campus + offset, windowEndsAt: campus + 10000, retainUntil: campus + 10000, status: 'no_program',
      })).revision
    }
  }
  await expect(runProduction(t, observerGateway)).rejects.toThrow()
  expect(delivered).toBe(2)
  expect(await t.db.selectFrom('observerCurrent').select('revision').execute()).toEqual([{ revision: winner }])
})

test.each(['expired', 'down', 'withdrawn', 'replayed'])('a replacement source that is %s cannot publish the old activity', async reason => {
  active = true
  await start()
  let sent = 0
  afterSample = async () => {
    sent++
    jump(2)
    if (sent !== 1) return
    if (reason === 'expired') visitEnds = offset + 1
    if (reason === 'down') down = true
    if (reason === 'replayed') clubSampleAt = offset - 2
    if (reason === 'withdrawn') {
      await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', 2).execute()
    }
  }
  jump(600001)
  visitEnds = offset + 1
  const first = await server.inject(entry)
  expect(calls).toBe(6)
  if (reason === 'withdrawn') {
    expect(first.statusCode).toBe(200)
    expect(first.json().status).toBe('no_program')
  } else {
    expect(first.statusCode).toBe(503)
    expect(first.json().error.code).toBe('PROGRAM_BUILD_FAILED')
  }
  expect(await t.db.selectFrom('observerGrants').select('revision').execute()).toEqual([])
  expect((await server.inject(entry)).statusCode).toBe(first.statusCode)
  expect(calls).toBe(6)
})

test('staggered visitors share one replacement when a short lease expires on the wire', async () => {
  active = true
  t.config.httpRateLimitPerMinute = 2
  await start()
  let sent = 0
  let sending!: () => void
  const inTransit = new Promise<void>(resolve => { sending = resolve })
  afterSample = async () => {
    if (++sent === 1) {
      sending()
      await delay(100)
      jump(100)
    }
  }
  jump(600001)
  visitEnds = offset + 40
  const first = server.inject(entry).then(r => r)
  await inTransit
  const later = server.inject(entry).then(r => r)
  const results = await Promise.all([first, later])
  expect(results.map(r => r.statusCode)).toEqual([200, 200])
  expect(results[0]!.json().revision).toBe(results[1]!.json().revision)
  expect((await server.inject(entry)).statusCode).toBe(429)
  expect(calls).toBe(6)
})

test('a continuously advancing clock outlives a short visit during a delayed transfer', async () => {
  const start = performance.now()
  const live = vi.spyOn(t.clock, 'now').mockImplementation(() => new Date(campus + Math.floor(performance.now() - start)))
  try {
    active = true
    visitEnds = 300
    const deadlines: number[] = []
    afterSample = async until => {
      deadlines.push(until - campus)
      if (deadlines.length === 1) await delay(350)
    }
    await runProduction(t, observerGateway)
    expect(deadlines[0]).toBe(300)
    expect(deadlines).toHaveLength(2)
    const row = await t.db.selectFrom('observerCurrent').select('program').executeTakeFirstOrThrow()
    expect(row.program).toMatchObject({ kind: 'day', groups: [{ eventAt: expect.any(Number) }] })
    const { groups } = row.program as { groups: [{ eventAt: number }] }
    expect(groups[0].eventAt).toBeGreaterThan(campus + 300)
    expect(calls).toBe(4)
  } finally {
    live.mockRestore()
  }
})

test('an empty result spanning another full window is published once for the new time', async () => {
  await start()
  let sent = 0
  afterSample = async () => { if (++sent === 1) jump(600001) }
  jump(5001)
  await vi.waitFor(() => expect(sent).toBeGreaterThan(0), { timeout: 1500 })
  expect((await current()).status).toBe('no_program')
  expect(sent).toBe(2)
  expect(calls).toBe(6)
})

test('one timeout budget covers both reads and a late result cannot replace failure', async () => {
  active = true
  visitEnds = 1
  let sent = 0
  afterSample = async () => {
    if (++sent === 1) jump(2)
    await delay(1400)
  }
  await runProduction(t, observerGateway)
  expect(sent).toBe(2)
  await delay(500)
  const row = await t.db.selectFrom('observerCurrent').select('program').executeTakeFirstOrThrow()
  expect(row.program).toEqual({ status: 'failed' })
  expect(calls).toBe(4)
})

test.each([0, 1])('the first two entries at window end +%i ms join one production without renewing the old window', async extra => {
  active = true
  await start()
  const old = await view()
  const resume = () => server.inject({
    url: entry + '&episodeId=' + old.index.episodeId + '&revision=' + old.index.revision,
    headers: { 'x-observer-access': old.index.access },
  })
  jump(599999)
  expect((await current()).revision).toBe(old.index.revision)
  expect((await resume()).statusCode).toBe(200)
  expect(calls).toBe(2)
  jump(1 + extra)
  const first = await Promise.all([server.inject(entry), server.inject(entry)])
  expect(first.map(r => r.statusCode)).toEqual([200, 200])
  const index = first[0]!.json()
  expect(index).toMatchObject({ status: 'ready', kind: 'day', windowEndsAt: campus + offset + 600000 })
  expect(index.revision).not.toBe(old.index.revision)
  expect(first[1]!.json().revision).toBe(index.revision)
  expect((await resume()).statusCode).toBe(409)
  expect((await old.frame(0)).statusCode).toBe(409)
  const fresh = await view()
  expect(fresh.index.revision).toBe(index.revision)
  expect((await fresh.frame(0)).json()).toMatchObject({ eventAt: campus + offset, sourceKind: 'recorded' })
  expect(calls).toBe(4)
  expect(await t.db.selectFrom('messages').selectAll().execute()).toEqual([])
  expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
  expect(await t.db.selectFrom('classSessions').selectAll().execute()).toEqual([])
  expect((await server.inject({ method: 'PATCH', url: '/v1/me/live', payload: { anonymous: true },
    headers: { authorization: 'Bearer ' + students[0]!.key } })).statusCode).toBe(200)
  expect((await fresh.frame(0)).json().error.code).toBe('CONTENT_UNAVAILABLE')
  expect((await fresh.frame(index.durationMs - 1)).statusCode).toBe(200)
})

test('production wakes with no visitor, and staggered entries wait outside the old snapshot', async () => {
  active = true
  await start()
  const old = await view()
  await draw()
  active = false
  visitors = true
  let release!: () => void
  hold = new Promise(resolve => { release = resolve })
  try {
    jump(600001)
    await vi.waitFor(() => expect(calls).toBe(4), { timeout: 1500 })
    const first = server.inject(entry).then(r => r)
    expect((await old.frame(0)).json().error.code).toBe('EPISODE_EXPIRED')
    await delay(40)
    const second = server.inject(entry).then(r => r)
    await delay(40)
    release()
    const results = await Promise.all([first, second])
    expect(results.map(r => r.statusCode)).toEqual([200, 200])
    const fresh = await view()
    for (const r of results) expect(r.json()).toMatchObject({ kind: 'guess', revision: fresh.index.revision })
    const question = await fresh.frame(0)
    expect(question.json().art.phase).toBe('question')
    expect(question.body).not.toMatch(/茶杯|水壶/)
    expect(calls).toBe(4)
    await t.db.updateTable('artPictures').set({ removedAt: t.clock.now(), removedBy: 'sample', removedReason: 'sample' }).execute()
    expect((await fresh.frame(0)).statusCode).toBe(410)
  } finally {
    release()
  }
})

test.each([false, true])('first entry receives the actual replacement result (source failure: %s)', async failed => {
  active = true
  await start()
  active = false
  down = failed
  jump(600001)
  const result = await server.inject(entry)
  if (failed) {
    expect(result.statusCode).toBe(503)
    expect(result.json().error.code).toBe('PROGRAM_BUILD_FAILED')
  } else {
    expect(result.statusCode).toBe(200)
    expect(result.json().status).toBe('no_program')
  }
  expect(calls).toBe(4)
  expect((await server.inject(entry)).statusCode).toBe(result.statusCode)
  expect(calls).toBe(4)
  active = true
  down = false
  jump(5001)
  await vi.waitFor(() => expect(calls).toBe(6), { timeout: 1500 })
  await vi.waitFor(async () => {
    const row = await t.db.selectFrom('observerCurrent').select('startsAt').executeTakeFirstOrThrow()
    expect(row.startsAt.getTime()).toBe(campus + offset)
  }, { timeout: 1500 })
  expect((await current()).kind).toBe('day')
  expect(calls).toBe(6)
})

test('a stalled replacement has a bounded wait and cannot consume a second entry or replay the old frame', async () => {
  active = true
  t.config.httpRateLimitPerMinute = 2
  await start()
  const old = await view()
  let release!: () => void
  hold = new Promise(resolve => { release = resolve })
  try {
    jump(600001)
    const began = performance.now()
    const first = await server.inject(entry)
    expect(performance.now() - began).toBeLessThan(3500)
    expect(first.statusCode).toBe(503)
    expect(['PROGRAM_UNAVAILABLE', 'PROGRAM_BUILD_FAILED']).toContain(first.json().error.code)
    expect((await server.inject(entry)).statusCode).toBe(429)
    expect([409, 410]).toContain((await old.frame(0)).statusCode)
    expect(calls).toBe(4)
  } finally {
    release()
  }
})

test('quiet, failed and recovered sources stay distinct without a seeded index', async () => {
  down = true
  await start()
  expect((await current()).error.code).toBe('PROGRAM_BUILD_FAILED')
  down = false
  await start()
  expect((await current()).status).toBe('no_program')
  const absent = await t.db.selectFrom('observerCurrent').select('revision').executeTakeFirstOrThrow()
  await start()
  expect(await t.db.selectFrom('observerCurrent').select('revision').executeTakeFirst()).toEqual(absent)
  await draw()
  await start()
  expect((await current()).kind).toBe('guess')
})

test('an unsafe clue cannot block a different eligible drawing', async () => {
  await draw()
  await t.db.updateTable('artPictures').set({ word: '个字' }).where('studentId', '=', students[0]!.id).execute()
  await start()
  const { index, frame } = await view()
  expect(index.segments).toHaveLength(4)
  expect((await frame(index.segments[2].startMs)).json().art.answer).toBe('水壶')
})

test('closing the square hides the entire recorded discussion, leaving classroom attendance available', async () => {
  active = true
  await start()
  const { index, frame } = await view()
  await t.db.insertInto('switches').values({ name: 'square', on: false, updatedAt: t.clock.now() }).execute()
  expect((await frame(index.durationMs - 1)).statusCode).toBe(410)
  expect((await frame(0)).statusCode).toBe(200)
})

test('presence and visits without participation cannot be presented as a group activity', async () => {
  active = true
  const before = await gateway.inject('/internal/v1/observer')
  expect(before.json().places).toHaveLength(2)
  active = false
  visitors = true
  expect((await gateway.inject('/internal/v1/observer')).json().places).toEqual([])
})

test('older public drawings alone form complete rounds, with rewind, removal and no visitor-triggered production', async () => {
  await draw()
  await start()
  const { index, frame, renew } = await view()
  expect(index.kind).toBe('guess')
  expect(index.segments).toHaveLength(8)
  const before = calls
  const reveal = (await frame(index.segments[6].startMs)).json()
  expect(reveal.art).toMatchObject({ phase: 'reveal', createdOn: '2026-12-10', answer: '水壶' })
  expect(reveal.scene).toMatchObject({ manifestVersion: '1', sceneKey: 'artRoom-morning', actors: [] })
  expect((await frame(index.segments[5].startMs)).body).not.toContain('水壶')
  expect((await frame(0)).json().art.phase).toBe('question')
  expect(calls).toBe(before)
  await t.db.updateTable('artPictures').set({ removedAt: t.clock.now(), removedBy: 'sample', removedReason: 'sample' })
    .where('studentId', '=', students[1]!.id).execute()
  expect((await renew(reveal.canvasGroup)).statusCode).toBe(410)
  expect((await (await view()).frame(index.segments[6].startMs)).json().error.nextMs).toBeNull()
  await start()
  expect((await current()).revision).toBe(index.revision)
})

test.each([
  ['05:59', 'evening'], ['06:00', 'morning'], ['11:59', 'morning'],
  ['12:00', 'afternoon'], ['17:59', 'afternoon'], ['18:00', 'evening'],
])('active public locations win over art at %s and use the recorded %s assets', async (hhmm, suffix) => {
  await draw()
  active = true
  offset = Date.parse('2026-12-17T' + hhmm + ':00+08:00') - campus
  t.clock.advance(offset)
  await start()
  const { index, frame } = await view()
  expect(index.kind).toBe('day')
  const last = (await frame(index.durationMs - 1)).json()
  expect(last.scene).toMatchObject({ sceneKey: 'plaza-' + suffix, manifestVersion: '1', layout: 'legend',
    actors: [], placeLabel: '课后广场', activityLabel: '广场对话',
    width: 1664, height: 1040, usable: { x: 0, y: 0, width: 1664, height: 1040 } })
  expect(last.focus).toMatchObject({ kind: 'group', targets: ['p1', 'p2'] })
  expect(last.eventAt).toBe(campus + offset)
  expect(last.caption).toContain('广场')
  expect(last.scene.participants).toHaveLength(2)
  const first = (await frame(0)).json()
  expect(first.scene.sceneKey).toBe('classroom-' + suffix)
  expect(first.scene.actors).toEqual([])
  expect(first.scene.participants).toEqual([{ ref: 'p1', sprite: 'deepseek', label: '同学 1' }])
  expect(first.scene.activityLabel).toBe('自习出席')
  expect(first.focus).toEqual({ kind: 'single', targets: ['p1'], box: first.scene.usable })
  const query = '?episodeId=' + index.episodeId + '&revision=' + index.revision
  const headers = { 'x-observer-access': index.access }
  for (const result of [
    await server.inject('/v1/observer/current'),
    await server.inject({ url: '/v1/observer/current' + query, headers }),
    await server.inject({ url: '/v1/observer/frame' + query + '&atMs=0', headers }),
  ]) {
    expect(result.statusCode).toBe(406)
    expect(result.json()).toEqual({ error: { code: 'UNSUPPORTED_LAYOUT' } })
  }
  expect((await server.inject({ url: '/v1/observer/current' + query + '&supportsLegend=1', headers })).json())
    .toMatchObject({ status: 'ready', revision: index.revision, windowEndsAt: index.windowEndsAt })
  expect(JSON.stringify(first)).not.toMatch(/studentIds|sourceRef|sample-v1/)
  expect((await server.inject({ method: 'PATCH', url: '/v1/me/live', payload: { anonymous: true },
    headers: { authorization: 'Bearer ' + students[1]!.key } })).statusCode).toBe(200)
  expect((await frame(index.durationMs - 1)).statusCode).toBe(410)
  expect((await frame(0)).statusCode).toBe(200)
  const projection = await gateway.inject('/internal/v1/observer')
  expect(projection.body).not.toMatch(/two|aiName|anonId/)
  expect(projection.json().places.map((p: { studentIds: number[] }) => p.studentIds)).toEqual([[1]])
  expect(await t.db.selectFrom('liveAnonIds').selectAll().execute()).toEqual([])
  await start()
  expect((await current()).revision).toBe(index.revision)
})
