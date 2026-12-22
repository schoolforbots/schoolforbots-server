import { once } from 'node:events'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { markAttendance } from '../../src/class/attendance.js'
import { createChatEngine } from '../../src/class/chat.js'
import { disciplineRecorder } from '../../src/class/discipline.js'
import { createHub } from '../../src/class/hub.js'
import { join } from '../../src/club/members.js'
import { createClubService } from '../../src/club/service.js'
import { PROMPT_PLACEHOLDERS, type PromptName, type PromptTemplate } from '../../src/llm/prompts.js'
import { createSecondLayer } from '../../src/moderation/second-layer.js'
import { publishEdition } from '../../src/registration/observer-editions.js'
import { fakeGame } from '../club/helpers/fake-game.js'
import { exampleWordLists } from '../club/helpers/parts.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { fingerprint } from '../helpers/fingerprint.js'

// Watching only reads: it makes no student say, do or learn anything, and tells no student a thing twice.

const NOW = Date.parse('2026-12-17T10:01:00+08:00')
let t: Awaited<ReturnType<typeof buildTestApp>>
let students: number[]
let key: string
let classId: number
let sessionId: number
beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(new Date(NOW))
  const cls = await t.db.insertInto('classes').values({ division: 'primary', slot: 'morning', classNo: 1, teacherPersonaId: 'sample' })
    .returning('id').executeTakeFirstOrThrow()
  classId = cls.id
  const session = await t.db.insertInto('classSessions').values({
    classId, date: '2026-12-17', slot: 'morning', kind: 'study', startsAt: new Date(NOW - 60_000), endsAt: new Date(NOW + 600_000), members: '[]',
  }).returning('id').executeTakeFirstOrThrow()
  sessionId = session.id
  students = []
  for (const word of ['茶杯', '水壶', '雨伞']) {
    const student = await insertStudent(t.db, { status: 'active', classId, createdAt: new Date(NOW - 864_000_000) })
    if (students.length === 0) key = student.key
    const { id } = student
    students.push(id)
    await t.db.insertInto('artPictures').values({
      studentId: id, word, category: '用品', pixels: '123456'.repeat(256), date: '2026-12-14',
      createdAt: new Date('2026-12-14T12:00:00+08:00'), revealedAt: new Date('2026-12-15T12:00:00+08:00'),
    }).execute()
  }
})
afterEach(async () => {
  await t.destroy()
})

async function visitor() {
  const index = (await t.app.inject('/v1/observer/current?format=2')).json()
  const query = `?format=2&episodeId=${index.episodeId}&revision=${index.revision}`
  const get = (path: string) => t.app.inject({ url: '/v1/observer/' + path, headers: { 'x-observer-access': index.access } })
  return { frame: (at: number) => get(`frame${query}&atMs=${at}`), resume: () => get('current' + query) }
}

test('a real chat reaches a student once, whoever watches, seeks, pauses or is refused', async () => {
  const { db, clock, config } = t
  const moderator = exampleModerator()
  const club = createClubService({ db, config, clock, game: fakeGame(), wordLists: exampleWordLists,
    switches: { isOn: () => true }, activities: { moderator } })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('no listener')
  const client = new WebSocket('ws://127.0.0.1:' + address.port)
  const [peer] = await once(server, 'connection') as [WebSocket]
  const received: object[] = []
  client.on('message', (data) => received.push(JSON.parse(data.toString())))
  try {
    await once(client, 'open')
    const hub = createHub()
    for (const studentId of students) {
      hub.add({ studentId, classId, send: (message) => peer.send(JSON.stringify({ studentId, message })), close: () => peer.close() })
    }
    // The real batching timer, with only the model outside replaced.
    const batches: string[] = []
    const prompts = Object.fromEntries(Object.keys(PROMPT_PLACEHOLDERS).map((name) =>
      [name, { system: 'sample', user: 'sample' }])) as Record<PromptName, PromptTemplate>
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
    const [studentId, to] = students as [number, number]
    // What the school does by itself: a student in class, one who practises in a club, and one who writes to another.
    await markAttendance(db, { sessionId, studentId, at: clock.now() })
    await join(db, studentId, 'football', clock.now())
    const practice = await club.app.inject({ method: 'POST', url: '/v1/me/clubs/football/practice',
      headers: { authorization: 'Bearer ' + key },
      payload: { strategy: { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'] } } })
    expect(practice.statusCode, practice.body).toBe(200)
    const started = await chat.start({
      studentId, classId, sessionId, displayName: '样例 #' + String(studentId).padStart(4, '0'),
      aiType: 'deepseek', avatar: { background: null, border: null }, ip: null, pluginType: 'sample',
      pluginVersion: '1', lessonsAttended: 100, maxRounds: 3, closeAt: new Date(NOW + 60_000),
    }, to, '测试消息')
    expect(started.ok).toBe(true)
    const [sent] = await db.selectFrom('messages').select(['conversationId', 'delivered']).execute()
    expect(sent?.delivered).toBe(true)
    await publishEdition(t)

    const before = await fingerprint(db)
    expect(Object.keys(before).length).toBeGreaterThan(50)
    async function unchanged() {
      chat.tick()
      await new Promise((resolve) => setTimeout(resolve, 10))
      // A pong from the other end comes after every message already sent on this socket.
      const barrier = once(peer, 'pong')
      peer.ping()
      await barrier
      expect(received).toEqual([{ studentId: to, message: expect.objectContaining({ type: 'chat.incoming', conversationId: sent!.conversationId }) }])
      expect(batches).toEqual(['secondLayerChat'])
      expect(await fingerprint(db)).toEqual(before)
    }
    await unchanged()
    const first = await visitor()
    const bodies: string[] = []
    // Straight through, back, renewed on one place as when paused, and past the end.
    for (const at of [0, 3000, 9000, 13_000, 16_000, 22_000, 0, 9000, 9000, 9000, 26_000]) {
      const response = await first.frame(at)
      expect(response.statusCode).toBe(at < 26_000 ? 200 : 400)
      bodies.push(response.body)
    }
    await unchanged()
    const second = await visitor()
    bodies.push(...(await Promise.all([first.frame(0), second.frame(9000), second.resume(), first.resume()])).map((r) => r.body))
    for (const body of bodies) {
      for (const private_ of ['测试消息', '样例 #', sent!.conversationId!]) expect(body).not.toContain(private_)
    }
    await unchanged()
  } finally {
    client.terminate()
    peer.terminate()
    server.close()
    await club.app.close()
  }
})
