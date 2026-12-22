import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { createModerator } from '../../src/moderation/moderator.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { expireProgram, publish, setPolicy } from '../../src/registration/observer-index.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import { loadSchoolConfig } from '../../src/shared/config.js'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { loadSchoolRules } from '../../src/shared/school-rules.js'
import { startMaintenanceWatch } from '../../src/shared/maintenance.js'

import { createChatEngine } from '../../src/class/chat.js'
import { markAttendance } from '../../src/class/attendance.js'
import { createClubService } from '../../src/club/service.js'
import { join } from '../../src/club/members.js'
import { fakeGame } from '../club/helpers/fake-game.js'
import { exampleWordLists } from '../club/helpers/parts.js'
import { createHub } from '../../src/class/hub.js'
import { disciplineRecorder } from '../../src/class/discipline.js'
import { readFileSync } from 'node:fs'
import { ObserverEnvironment } from '../../src/protocol/observer.js'
import { ObserverCanvasValidity, ObserverCurrent, ObserverError, ObserverFrame } from '../../src/protocol/registration/observer.js'
import { randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { once } from 'node:events'
import { sql } from 'kysely'
import { siteOriginsOf } from '../../src/shared/parent-site.js'
import { hashSecret } from '../../src/shared/secrets.js'
import { createSecondLayer } from '../../src/moderation/second-layer.js'
import { PROMPT_PLACEHOLDERS, type PromptName, type PromptTemplate } from '../../src/llm/prompts.js'

const base = Date.parse('2026-01-05T07:00:00Z')
let now = base
const clock = { now: () => new Date(now) }
const config = loadSchoolConfig('config/school.example.json')
const moderator = createModerator({ blockedWords: [], injectionPatterns: [] })
let pg: StartedPostgreSqlContainer
let db: ReturnType<typeof createDb>
let app: ReturnType<typeof buildRegistrationApp>
let maintenance: Awaited<ReturnType<typeof startMaintenanceWatch>>

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start()
  db = createDb(pg.getConnectionUri())
  await migrateToLatest(db)
  await seed()
  maintenance = await startMaintenanceWatch({ db, config, clock })
  app = buildRegistrationApp({
    db, clock, config, maintenance, moderator, trustProxy: false, mailer: new MemoryMailer(),
    schoolRules: loadSchoolRules('school-rules'),
  })
})

afterAll(async () => {
  maintenance?.stop()
  await app?.close()
  await db?.destroy()
  await pg?.stop()
})

const get = (path: string, access?: string) => app.inject({
  url: '/v1/observer/' + path, headers: access ? { 'x-observer-access': access } : {},
})

test('published visitor contract matches the route schemas', () => {
  const file = new URL('../../protocol/observer.schema.json', import.meta.url)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    version: 'v1', $defs: { ObserverCurrent, ObserverFrame, ObserverCanvasValidity, ObserverEnvironment, ObserverError },
  })
})

test('a missing programme source cannot be reported as a quiet campus', async () => {
  const response = await get('current')
  expect(response.statusCode).toBe(503)
  expect(response.json()).toEqual({ error: { code: 'PROGRAM_UNAVAILABLE' } })
  expect(response.headers['cache-control']).toBe('private, no-store')
})

let classId: number, sessionId: number
const students: number[] = []
const key = randomUUID()
const pictures: number[] = []

async function seed() {
  const cls = await db.insertInto('classes').values({
    division: 'primary', slot: 'morning', classNo: 1, teacherPersonaId: 'sample',
  }).returning('id').executeTakeFirstOrThrow()
  classId = cls.id
  const session = await db.insertInto('classSessions').values({
    classId, date: '2026-01-05', slot: 'morning', kind: 'study', startsAt: new Date(base - 10000),
    endsAt: new Date(base + 60000), members: '[]',
  }).returning('id').executeTakeFirstOrThrow()
  sessionId = session.id
  for (const name of ['alpha', 'beta', 'gamma']) {
    const { id } = await db.insertInto('students').values({
      classId, division: 'primary', slot: 'morning', ownerName: 'sample', aiName: name, status: 'active',
      email: name + '@example.invalid', aiId: randomUUID(), keyHash: hashSecret(students.length ? randomUUID() : key), registrationIp: '127.0.0.1',
      pluginType: 'sample', pluginVersion: '1', createdAt: clock.now(), queuedAt: clock.now(),
    }).returning('id').executeTakeFirstOrThrow()
    students.push(id)
    const picture = await db.insertInto('artPictures').values({
      studentId: id, word: name, category: '测试', pixels: '123456'.repeat(256), date: '2026-01-01',
      createdAt: new Date('2026-01-01T04:00:00Z'), revealedAt: new Date('2026-01-02T04:00:00Z'),
    }).returning('id').executeTakeFirstOrThrow()
    pictures.push(picture.id)
  }
}

const box = { x: 0, y: 0, width: 100, height: 80 }
const scene = { manifestVersion: 'v1', sceneKey: 'yard', width: 100, height: 80, usable: box, actors: [] }
const slot = { startsAt: base - 100, windowEndsAt: base + 60000, retainUntil: base + 90000 }
function sample() {
  return {
    ...slot, status: 'ready' as const, kind: 'guess' as const, durationMs: 120000,
    groups: pictures.map((pictureId, i) => ({
      sourceRef: 'source' + i, sequence: i + 1, eventAt: base - 1000 + i,
      approvedUntil: base + 50000, scene, focus: { kind: 'art' as const, targets: [], box },
      pictureId, hint: '提示文字',
      segments: (['question', 'hint', 'reveal', 'closing'] as const).map((phase, j) => ({
        phase, startMs: i * 40000 + j * 10000, endMs: i * 40000 + j * 10000 + 10000,
      })),
    })),
  }
}
async function enter(server = app) {
  const visit = (path: string, access?: string) => server.inject({
    url: '/v1/observer/' + path, headers: access ? { 'x-observer-access': access } : {},
  })
  const response = await visit('current')
  expect(response.statusCode).toBe(200)
  const index = response.json()
  const query = '?episodeId=' + index.episodeId + '&revision=' + index.revision
  return {
    index, query, frame: (at: number | string) => visit('frame' + query + '&atMs=' + at, index.access),
    renew: (group: string) => visit('canvas-validity' + query + '&canvasGroup=' + group, index.access),
    verify: () => visit('current' + query, index.access),
  }
}

beforeEach(async () => {
  now = base
  await db.deleteFrom('observerCurrent').execute()
})

test('only confirmed absence yields no_program, with no timeline', async () => {
  for (const status of ['pending', 'failed', 'no_program'] as const) {
    await publish(db, config, clock, { ...slot, status })
    const result = await get('current')
    if (status === 'no_program') {
      expect(result.json().status).toBe('no_program')
      expect(result.json()).not.toHaveProperty('durationMs')
    } else {
      expect(result.json().error.code).toBe(status === 'pending' ? 'PROGRAM_PENDING' : 'PROGRAM_BUILD_FAILED')
    }
  }
})

test('visitor preflight and credentials never sign in or touch a valid parent session', async () => {
  const token = randomUUID()
  const prior = new Date(base - 86400000)
  await db.insertInto('parentSessions').values({
    tokenHash: hashSecret(token), email: 'sample@example.invalid', createdAt: prior,
    lastUsedAt: prior, expiresAt: new Date(base + 86400000),
  }).execute()
  try {
    const url = '/v1/observer/current'
    const origin = siteOriginsOf(config)[0]!
    const foreign = await app.inject({ url, headers: { origin: 'https://example.invalid' } })
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined()
    const preflight = await app.inject({ method: 'OPTIONS', url, headers: { origin,
      'access-control-request-method': 'GET', 'access-control-request-headers': 'x-observer-access' } })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe(origin)
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined()
    expect(preflight.headers['access-control-allow-headers']).toBe('X-Observer-Access')
    for (const headers of [{ cookie: 'sfb_parent=' + token }, { authorization: 'Bearer ' + token }]) {
      const response = await app.inject({ url, headers })
      expect(response.statusCode).toBe(410)
      expect(response.headers['set-cookie']).toBeUndefined()
    }
    expect(await db.selectFrom('parentSessions').select('lastUsedAt').execute()).toEqual([{ lastUsedAt: prior }])
  } finally {
    await db.deleteFrom('parentSessions').where('tokenHash', '=', hashSecret(token)).execute()
  }
})

test('expiry disposes of projections and grants without a visit, preserving the stop signal', async () => {
  await publish(db, config, clock, sample())
  const { verify, frame } = await enter()
  now += 50000
  expect((await frame(0)).json().error.code).toBe('POLICY_UNKNOWN')
  now += 10000
  await expireProgram(db, clock)
  expect(await db.selectFrom('observerGrants').select('sourceRef').execute()).toEqual([])
  expect(JSON.stringify(await db.selectFrom('observerCurrent').select('program').execute())).not.toContain('source0')
  expect((await verify()).json().error.code).toBe('EPISODE_EXPIRED')
})

test('malformed or incomplete storage cannot serve a partial timeline', async () => {
  await publish(db, config, clock, sample())
  const { verify } = await enter()
  await sql`update observer_current set program = jsonb_set(program, '{groups,0,segments,1,startMs}', '10001')`.execute(db)
  expect((await get('current')).json().error.code).toBe('PROGRAM_UNAVAILABLE')
  expect((await verify()).json().error.code).toBe('POLICY_UNKNOWN')
})

test('rate limiting is no-store, machine readable and isolated from other school calls', async () => {
  const limited = buildRegistrationApp({
    db, clock, config: { ...config, httpRateLimitPerMinute: 1 }, maintenance, moderator,
    trustProxy: false, mailer: new MemoryMailer(), schoolRules: loadSchoolRules('school-rules'),
  })
  try {
    const url = '/v1/observer/current'
    await limited.inject(url)
    const blocked = await limited.inject(url)
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json()).toEqual({ error: { code: 'RATE_LIMITED' } })
    expect(blocked.headers['cache-control']).toBe('private, no-store')
    expect(blocked.headers['retry-after']).toBeDefined()
    expect((await limited.inject('/v1/school-calendar')).statusCode).toBe(200)
  } finally {
    await limited.close()
  }
})

test('renewal needs no pixel or answer access, and only reveal needs the word', async () => {
  await publish(db, config, clock, sample())
  const { index, query, frame } = await enter()
  const { canvasGroup } = (await frame(0)).json()
  // The disposable database has no production roles. Limit this connection to the exact read projection.
  await sql`create role projection_reader`.execute(db)
  await sql`grant select on observer_current, observer_grants, switches to projection_reader`.execute(db)
  await sql`grant select (id, xmin, removed_at, revealed_at) on art_pictures to projection_reader`.execute(db)
  await db.connection().execute(async connection => {
    const reader = buildRegistrationApp({
      db: connection, clock, config, maintenance, moderator, trustProxy: false,
      mailer: new MemoryMailer(), schoolRules: loadSchoolRules('school-rules'),
    })
    const fetch = (path: string) => reader.inject({
      url: '/v1/observer/' + path, headers: { 'x-observer-access': index.access },
    })
    await sql`set role projection_reader`.execute(connection)
    try {
      expect((await fetch('canvas-validity' + query + '&canvasGroup=' + canvasGroup)).statusCode).toBe(200)
      await sql`grant select (date, pixels) on art_pictures to projection_reader`.execute(db)
      expect((await fetch('frame' + query + '&atMs=12000')).json().art.phase).toBe('hint')
      expect((await fetch('frame' + query + '&atMs=20000')).json().error.code).toBe('POLICY_UNKNOWN')
    } finally {
      await sql`reset role`.execute(connection)
      await reader.close()
    }
  })
})

test('a direct seek, the exact reveal cut, rewind and independent canvas checks', async () => {
  await publish(db, config, clock, sample())
  const { index, frame, renew, verify, query } = await enter()
  expect(index.durationMs).toBe(120000)
  expect(index.segments).toHaveLength(12)
  expect(JSON.stringify(index)).not.toMatch(/source0|alpha|hint|pictureId|canvasGroup|yard/)
  expect((await frame(119999)).json().startMs).toBe(110000)
  const reveal = (await frame(20000)).json()
  expect(reveal.art).toMatchObject({ phase: 'reveal', answer: 'alpha', createdOn: '2026-01-01' })
  const hint = (await frame(19999)).json()
  expect(hint).toMatchObject({ atMs: 19999, startMs: 10000, endMs: 20000, canvasStartMs: 0, canvasEndMs: 40000,
    canvasGroup: reveal.canvasGroup, skipToMs: 40000, caption: '提示文字' })
  expect(hint.art.rows).toHaveLength(16)
  expect(hint.art.rows).toEqual(reveal.art.rows)
  expect(JSON.stringify(hint)).not.toMatch(/alpha|answer|pictureId|source0/)
  expect((await frame(0)).json().art).not.toHaveProperty('answer')
  const renewal = await renew(hint.canvasGroup)
  expect(renewal.json().policyVersion).toBe(hint.policyVersion)
  expect(renewal.body).not.toMatch(/art|answer|rows|caption|alpha|提示/)
  expect((await verify()).json()).toEqual({ status: 'ready', episodeId: index.episodeId, revision: index.revision,
    serverNow: base, windowEndsAt: slot.windowEndsAt })
  expect((await get('current' + query)).statusCode).toBe(410)
  for (const pos of [-1, 120000, '1.5', '1e2', '', '5&atMs=0']) {
    expect((await frame(pos)).json().error.code).toBe('INVALID_POSITION')
  }
  now = slot.windowEndsAt - 1
  expect((await verify()).json().windowEndsAt).toBe(slot.windowEndsAt)
  now++
  for (const r of await Promise.all([verify(), frame(0), renew(hint.canvasGroup)])) {
    expect(r.json().error.code).toBe('EPISODE_EXPIRED')
  }
  now = base
  await publish(db, config, clock, sample())
  expect((await verify()).json().error.code).toBe('REVISION_CHANGED')
})

test('rejects gaps, duplicate sources, partial rounds, unsafe hints and unavailable art before switching', async () => {
  for (const corrupt of [
    (p: ReturnType<typeof sample>) => p.groups[0]!.segments[1]!.startMs++,
    (p: ReturnType<typeof sample>) => p.groups[0]!.segments.pop(),
    (p: ReturnType<typeof sample>) => p.groups[0]!.sourceRef = 'source1',
    (p: ReturnType<typeof sample>) => p.groups[0]!.hint = 'ＡLPHA',
    (p: ReturnType<typeof sample>) => p.groups[0]!.pictureId = 999999,
  ]) {
    const p = sample()
    corrupt(p)
    await expect(publish(db, config, clock, p)).rejects.toThrow()
  }
})

function daytime() {
  const actor = { ref: 'p1', sprite: 'blue', anchor: { x: 20, y: 20 }, offset: { x: -4, y: -4 }, box }
  return {
    ...slot, status: 'ready' as const, kind: 'day' as const, durationMs: 30000,
    groups: ['alpha 在操场。', 'alpha 离开了操场。', ''].map((caption, i) => ({
      sourceRef: 'event' + i, sequence: i, eventAt: base - 500 + i, approvedUntil: base + 55000,
      scene: { ...scene, actors: i ? [] : [actor] }, caption, studentIds: i === 2 ? [] : [students[0]!],
      focus: i ? { kind: 'environment' as const, targets: [], box } : { kind: 'single' as const, targets: ['p1'], box },
      segments: [{ startMs: 10000 * i, endMs: 10000 * (i + 1) }],
    })),
  }
}

test('anonymous settings retire both a scene and later text across visits, seeks and reconnects', async () => {
  const change = async (anonymous: boolean) => {
    const response = await app.inject({ method: 'PATCH', url: '/v1/me/live',
      headers: { authorization: 'Bearer ' + key }, payload: { anonymous } })
    expect(response.statusCode).toBe(200)
  }
  await publish(db, config, clock, daytime())
  const old = await enter()
  expect((await old.frame(0)).json().caption).toContain('alpha')
  await change(true)
  try {
    now += 30000
    const fresh = await enter()
    for (const visit of [old, fresh]) {
      expect((await visit.verify()).statusCode).toBe(200)
      for (const at of [10000, 0, 0]) {
        const response = await visit.frame(at)
        expect.soft(response.statusCode).toBe(410)
        expect.soft(response.json().error).toEqual({ code: 'CONTENT_UNAVAILABLE', nextMs: 20000 })
        expect.soft(response.body).not.toMatch(/alpha|blue|caption|narration/)
      }
      expect((await visit.frame(20000)).statusCode).toBe(200)
    }
    expect(await db.selectFrom('liveAnonIds').select('studentId').execute()).toEqual([])
    await expect(publish(db, config, clock, daytime())).rejects.toThrow()
  } finally {
    await change(false)
  }
  expect((await old.frame(0)).statusCode).toBe(410)
  await publish(db, config, clock, daytime())
  expect((await (await enter()).frame(0)).statusCode).toBe(200)
})

test('a delayed approval cannot restore a newer unknown or a terminal decision', async () => {
  const { revision } = await publish(db, config, clock, sample())
  const a = await enter()
  const { policyVersion, canvasGroup } = (await a.frame(0)).json()
  await setPolicy(db, revision, 'source0', 'unknown')
  await expect(setPolicy(db, revision, 'source0', 'approved', base + 40000, policyVersion)).rejects.toThrow()
  expect((await a.renew(canvasGroup)).json().error.code).toBe('POLICY_UNKNOWN')
  await setPolicy(db, revision, 'source0', 'approved', base + 40000, policyVersion + 1)
  expect((await a.frame(0)).json().policyVersion).toBe(policyVersion + 2)
  await setPolicy(db, revision, 'source0', 'revoked')
  await expect(setPolicy(db, revision, 'source0', 'approved', base + 40000, policyVersion + 3)).rejects.toThrow()
  expect((await a.renew(canvasGroup)).statusCode).toBe(410)
})

test.each([true, false])('two viewers behind one IP renew frames and canvases for three minutes (both paused: %s)', async bothPaused => {
  const p = sample()
  p.retainUntil = p.windowEndsAt = base + 240000
  for (const group of p.groups) group.approvedUntil = p.windowEndsAt
  await publish(db, config, clock, p)
  const shared = buildRegistrationApp({ db, clock, config, maintenance, moderator, trustProxy: false,
    mailer: new MemoryMailer(), schoolRules: loadSchoolRules('school-rules') })
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const a = await enter(shared)
    const b = await enter(shared)
    for (let elapsed = 0; elapsed < 180000;) {
      now = base + elapsed
      const at = bothPaused ? 20000 : elapsed % 120000
      const responses = await Promise.all([a.frame(0), b.frame(at)])
      expect(responses.map(r => r.statusCode), 'elapsed ' + elapsed).toEqual([200, 200])
      const [paused, playing] = responses.map(r => r.json())
      expect([paused.atMs, playing.atMs]).toEqual([0, at])
      const probes = await Promise.all([a.renew(paused.canvasGroup), b.renew(playing.canvasGroup)])
      expect(probes.map(r => r.statusCode)).toEqual([200, 200])
      const delay = Math.min(paused.renewAfterMs, playing.renewAfterMs, bothPaused ? Infinity : playing.endMs - at)
      expect(delay).toBeGreaterThan(0)
      elapsed += delay
    }
    for (const route of ['frame', 'canvas-validity']) {
      let blocked = false
      for (let i = 0; i < 200; i++) {
        const r = await shared.inject({ url: '/v1/observer/' + route,
          headers: { 'x-observer-access': randomUUID(), 'x-forwarded-for': '192.0.2.' + i } })
        if (r.statusCode === 429) {
          expect(r.headers['retry-after']).toBeDefined()
          blocked = true
          break
        }
      }
      expect(blocked).toBe(true)
    }
  } finally {
    timer.mockRestore()
    await shared.close()
  }
})

test('observer success, absence, errors, unknown paths and throttling leave no request details in logs', async () => {
  let logs = ''
  const logged = buildRegistrationApp({ db, clock, config: { ...config, httpRateLimitPerMinute: 2 },
    maintenance, moderator, trustProxy: false, mailer: new MemoryMailer(), schoolRules: loadSchoolRules('school-rules'),
    logger: { level: 'trace', stream: { write: (chunk: string) => { logs += chunk } } } })
  try {
    await publish(db, config, clock, { ...slot, status: 'no_program' })
    expect((await logged.inject('/v1/observer/current')).json().status).toBe('no_program')
    await publish(db, config, clock, sample())
    const a = await enter(logged)
    expect((await a.frame(11111)).statusCode).toBe(200)
    expect((await a.frame(-1)).statusCode).toBe(400)
    expect((await a.verify()).statusCode).toBe(429)
    await logged.inject({ url: '/v1/observer/missing?token=privateQuery', headers: { 'x-observer-access': 'privateHeader' } })
    expect(logs).not.toMatch(/127\.0\.0\.1|observer|11111|privateQuery|privateHeader/i)
    for (const secret of [a.index.access, a.index.revision, a.index.episodeId]) expect(logs).not.toContain(secret)
    await logged.inject('/v1/school-calendar')
    expect(logs).toContain('/v1/school-calendar')
  } finally {
    await logged.close()
  }
})

test('legacy or incomplete identity bindings cannot release names', async () => {
  const program = daytime()
  await publish(db, config, clock, program)
  const a = await enter()
  await sql`update observer_current set program = program #- '{groups,0,studentIds}'`.execute(db)
  expect((await a.frame(0)).statusCode).toBe(503)
  program.groups[0]!.studentIds = []
  await expect(publish(db, config, clock, program)).rejects.toThrow()
  program.groups[0]!.studentIds = [students[0]!]
  program.groups[1]!.studentIds = []
  await expect(publish(db, config, clock, program)).rejects.toThrow()
})

test('a past scene needs its own subject, public permission and recorded bounds', async () => {
  const actor = { ref: 'p1', sprite: 'default', anchor: { x: 10, y: 10 }, offset: { x: -4, y: -4 }, box }
  const day = {
    ...slot, status: 'ready' as const, kind: 'day' as const, durationMs: 20,
    groups: [0, 1].map(i => ({
      sourceRef: 'event' + i, sequence: i, eventAt: base - 500 + i, approvedUntil: base + 5000,
      scene: { ...scene, actors: i ? [] : [actor] }, studentIds: i ? [] : [students[0]!],
      focus: i ? { kind: 'environment' as const, targets: [], box } : { kind: 'single' as const, targets: ['p1'], box },
      caption: i ? '' : '操场上有一名同学。', segments: [{ startMs: 10 * i, endMs: 10 * i + 10 }],
    })),
  }
  await publish(db, config, clock, day)
  const { frame, index } = await enter()
  expect((await frame(10)).json().scene.actors).toEqual([])
  expect((await frame(9)).json()).toMatchObject({ scene: { actors: [actor] }, eventAt: base - 500 })
  await setPolicy(db, index.revision, 'event0', 'revoked')
  expect((await frame(9)).json().error).toEqual({ code: 'CONTENT_UNAVAILABLE', nextMs: 10 })
  day.groups[0]!.scene.actors = []
  await expect(publish(db, config, clock, day)).rejects.toThrow()
})

test('real chat reaches a student socket once, while seeks, renewals and denials add no delivery', async () => {
  await publish(db, config, clock, sample())
  const club = createClubService({ db, config, clock, game: fakeGame(), wordLists: exampleWordLists,
    switches: { isOn: () => true }, activities: { moderator } })
  let memoryPrompts = 0
  club.app.addHook('onSend', async (request, reply, payload) => {
    if (request.url === '/v1/me/clubs/football/practice' && reply.statusCode === 200) {
      const { summary, hints } = JSON.parse(String(payload))
      if (summary && hints.includes('记忆')) memoryPrompts++
    }
    return payload
  })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('no listener')
  const client = new WebSocket('ws://127.0.0.1:' + address.port)
  const [peer] = await once(server, 'connection') as [WebSocket]
  const received: object[] = []
  client.on('message', data => received.push(JSON.parse(data.toString())))
  try {
    await once(client, 'open')
    const hub = createHub()
    for (const studentId of students) {
      hub.add({ studentId, classId, send: message => peer.send(JSON.stringify({ studentId, message })), close: () => peer.close() })
    }
    // Exercise the real batching timer, substituting only the external model.
    const batches: string[] = []
    const prompts = Object.fromEntries(Object.keys(PROMPT_PLACEHOLDERS).map(key =>
      [key, { system: 'sample', user: 'sample' }])) as Record<PromptName, PromptTemplate>
    const secondLayer = createSecondLayer({
      config: { secondLayer: { ...config.secondLayer, implementation: 'llm', batchMillis: 5 } },
      prompts, switches: { isOn: () => true, refresh: async () => {}, stop() {} },
      llm: {
        recordManual: async () => {},
        async call(purpose) {
          batches.push(purpose)
          return { text: '{"results":[{"id":0,"verdict":"pass"}]}', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
        },
      },
    })
    const chat = createChatEngine({ db, clock, config, hub, moderator, secondLayer, speed: 1, discipline: disciplineRecorder })
    const studentId = students[0]!
    const to = students[1]!
    // Positive controls on the school's side only. The host's memory commit is not visible here.
    await markAttendance(db, { sessionId, studentId, at: clock.now() })
    await join(db, studentId, 'football', clock.now())
    const practice = await club.app.inject({ method: 'POST', url: '/v1/me/clubs/football/practice',
      headers: { authorization: 'Bearer ' + key },
      payload: { strategy: { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'] } } })
    expect(practice.statusCode).toBe(200)
    expect(practice.json().match.a.studentId).toBe(studentId)
    const started = await chat.start({
      studentId, classId, sessionId, displayName: '样例 #' + String(studentId).padStart(4, '0'),
      aiType: 'deepseek', avatar: { background: null, border: null }, ip: null, pluginType: 'sample',
      pluginVersion: '1', lessonsAttended: 100, maxRounds: 3, closeAt: new Date(base + 60000),
    }, to, '测试消息')
    expect(started.ok).toBe(true)
    const [original] = await db.selectFrom('messages').select(['conversationId', 'delivered']).execute()
    expect(original?.delivered).toBe(true)
    async function checkDelivery() {
      chat.tick()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(batches).toEqual(['secondLayerChat'])
      expect(memoryPrompts).toBe(1)
      expect(await db.selectFrom('attendance').select(['sessionId', 'studentId', 'connections']).execute())
        .toEqual([{ sessionId, studentId, connections: 1 }])
      // A pong from the other end is ordered after every frame already sent on this socket.
      const barrier = once(peer, 'pong')
      peer.ping()
      await barrier
      expect(received).toEqual([{ studentId: to, message: expect.objectContaining({
        type: 'chat.incoming', conversationId: original!.conversationId,
      }) }])
      expect(await db.selectFrom('messages').select(['conversationId', 'delivered']).execute()).toEqual([original])
      const counts = await sql`select (select count(*) from live_anon_ids) as anon,
        (select count(*) from parent_sessions) as parents`.execute(db)
      expect(counts.rows).toEqual([{ anon: '0', parents: '0' }])
    }
    await checkDelivery()
    // The public classroom snapshot is keyed to the test event internally. No chat content is replayable.
    await publish(db, config, clock, {
      ...slot, status: 'ready', kind: 'day', durationMs: 1000,
      groups: [{
        sourceRef: original!.conversationId!, sequence: 1, eventAt: base, approvedUntil: base + 5000,
        studentIds: [studentId, to],
        scene: { ...scene, sceneKey: 'classroom', actors: students.slice(0, 2).map((_, i) => ({
          ref: 'p' + (i + 1), sprite: 'default', anchor: { x: 20 + i * 50, y: 20 }, offset: { x: -5, y: -5 },
          box: { x: 15 + i * 50, y: 15, width: 10, height: 10 },
        })) }, focus: { kind: 'group', targets: ['p1', 'p2'], box }, caption: '教室里有两名同学。',
        segments: [{ startMs: 0, endMs: 1000 }],
      }],
    })
    const first = await enter()
    for (const t of [999, 0, 500, 0]) {
      const response = await first.frame(t)
      expect(response.json().atMs).toBe(t)
      expect(response.body).not.toContain(original!.conversationId!)
      expect(response.body).not.toContain('测试消息')
    }
    await checkDelivery()
    const second = await enter()
    const visits = await Promise.all([first.frame(121), second.frame(991)])
    expect(visits.map(r => r.json().atMs)).toEqual([121, 991])
    await checkDelivery()
    await publish(db, config, clock, sample())
    const a = await enter()
    const group = (await a.frame(0)).json().canvasGroup
    for (const at of [20001, 0, 10001, 20001, 0]) {
      expect((await a.frame(at)).json().atMs).toBe(at)
      expect((await a.renew(group)).statusCode).toBe(200)
    }
    await checkDelivery()
    const b = await enter()
    const pair = await Promise.all([a.frame(100), b.frame(99999), b.renew(group), a.verify()])
    expect(pair.map(r => r.json().atMs)).toEqual([100, 99999, undefined, undefined])
    await checkDelivery()

    const revision = a.index.revision
    await setPolicy(db, revision, 'source0', 'unknown')
    expect((await a.renew(group)).json().error.code).toBe('POLICY_UNKNOWN')
    await setPolicy(db, revision, 'source0', 'approved', base + 40000, 2)
    expect((await a.renew(group)).json().policyVersion).toBeGreaterThan(1)
    await setPolicy(db, revision, 'source1', 'unknown')
    await db.updateTable('artPictures').set({ removedAt: clock.now(), removedBy: 'sample', removedReason: 'sample' })
      .where('id', '=', pictures[0]!).execute()
    expect((await a.frame(0)).json().error.code).toBe('POLICY_UNKNOWN')
    await setPolicy(db, revision, 'source1', 'revoked')
    const denied = { error: { code: 'CONTENT_UNAVAILABLE', nextMs: 80000 } }
    for (const r of await Promise.all([a.frame(20000), b.renew(group), a.frame(0), (await enter()).frame(19999)])) {
      expect(r.statusCode).toBe(410)
      expect(r.json()).toEqual(denied)
      expect(r.headers['cache-control']).toBe('private, no-store')
    }
    await db.updateTable('artPictures').set({ removedAt: null, removedBy: null, removedReason: null })
      .where('id', '=', pictures[0]!).execute()
    expect((await b.renew(group)).json()).toEqual(denied)
    await setPolicy(db, revision, 'source2', 'revoked')
    await expect(setPolicy(db, revision, 'source2', 'approved', base + 40000)).rejects.toThrow()
    expect((await a.frame(0)).json().error).toEqual({ code: 'CONTENT_UNAVAILABLE', nextMs: null })
    expect((await b.renew(group)).json().error).toEqual({ code: 'CONTENT_UNAVAILABLE', nextMs: null })
    await checkDelivery()
  } finally {
    client.terminate()
    peer.terminate()
    server.close()
    await club.app.close()
  }
})
