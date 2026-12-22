// Opt-in local exercise of the normal apps. Only the source observations, clock and school are synthetic.
// Commands change inputs on stdin. They never publish editions, touch grants or add service routes.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Interface } from 'node:readline'
import Fastify, { type FastifyInstance } from 'fastify'
import { ACTIVITY_PRESENCE_MS, ActivityPresence } from '../src/club/presence.js'
import { buildGatewayApp } from '../src/gateway/app.js'
import { parseInjectionPatterns, parseWordList } from '../src/moderation/load.js'
import { createModerator } from '../src/moderation/moderator.js'
import { buildRegistrationApp } from '../src/registration/app.js'
import { MemoryMailer } from '../src/registration/mailer.js'
import type { SchoolConfig } from '../src/shared/config.js'
import type { createDb } from '../src/shared/db.js'
import { startMaintenanceWatch } from '../src/shared/maintenance.js'
import { loadSchoolRules } from '../src/shared/school-rules.js'

interface Options {
  app: FastifyInstance
  db: ReturnType<typeof createDb>
  config: SchoolConfig
  host: '127.0.0.1'
  port: number
  input: Interface
  revision: string
  dirty: boolean
  key: string
  students: number[]
  pictures: number[]
}

// Only stdin starts a series. Reads use the same absolute deadlines as the club service.
export function visitSchedule(ids: number[], start: number, irregular: boolean) {
  const presence = new ActivityPresence()
  const gaps = irregular ? [1, 67, 409, 750, 143, 200, 500] : [500]
  let expiry = start
  ids.forEach((id, i) => {
    expiry += gaps[i % gaps.length]!
    presence.note(id, { place: 'playground' }, expiry - ACTIVITY_PRESENCE_MS)
  })
  return (now: number) => presence.here(now, false)
    .map(({ studentId, expiresAt }) => ({ studentId, expiresAt: new Date(expiresAt).toISOString() }))
}

export async function serveRuntime({ app, db, config, host, port, input, revision, dirty, key, students, pictures }: Options) {
  let mode = 'active'
  let visitors: number[] = []
  let visits: ReturnType<typeof visitSchedule> | undefined
  let offset = 0
  const clock = { now: () => new Date(Date.now() + offset) }
  let changed = clock.now().getTime()
  const token = randomUUID()
  const sources = Fastify({ logger: false })
  for (const lesson of [true, false]) {
    sources.get(lesson ? '/internal/v1/positions' : '/internal/v1/environment', async (request, reply) => {
      if (request.headers.authorization !== 'Bearer ' + token) return reply.code(401).send()
      if (mode === 'down' || (lesson && (mode === 'partial' || mode === 'visits-partial'))) return reply.code(503).send()
      const now = clock.now().getTime()
      const sampledAt = new Date(mode === 'stale' ? changed - 30001 : mode === 'future' ? now + 30000 : now).toISOString()
      const members = mode === 'quiet' || visits ? [] : students.map(studentId => ({ studentId }))
      const payload = lesson ? { classrooms: [] } : {
        open: true, lobby: [], tables: [],
        square: { open: true, students: members, conversations: members.length ? [{ conversationId: '1', members }] : [] },
        poetry: { jielong: [], poemle: [] }, library: { reading: [], wall: [] },
        playground: { students: visits?.(now) ?? [] }, art: { students: [] },
      }
      return { version: 1, source: lesson ? 'class' : 'club', sampledAt, payload }
    })
  }
  const maintenance = await startMaintenanceWatch({ db, clock, config })
  const services: FastifyInstance[] = [sources]
  try {
    const origin = await sources.listen({ host, port: 0 })
    const gateway = buildGatewayApp({
      db, clock, sources: { classUrl: origin, clubUrl: origin, token },
      perMinute: config.httpRateLimitPerMinute, siteOrigins: config.siteOrigins,
    })
    services.push(gateway)
    const observerGateway = await gateway.listen({ host, port: 0 })
    const registration = buildRegistrationApp({
      db, clock, config, maintenance, observerGateway, trustProxy: false, mailer: new MemoryMailer(),
      schoolRules: loadSchoolRules('school-rules'), moderator: createModerator({
        blockedWords: parseWordList(readFileSync('data/moderation/blocked-words.example.txt', 'utf8')),
        injectionPatterns: parseInjectionPatterns(readFileSync('data/moderation/injection-patterns.example.txt', 'utf8')),
      }),
    })
    services.push(registration)
    await registration.ready()
    // One loopback origin, only these public reads. Fastify dispatch runs all original hooks and IP limits.
    for (const path of ['current', 'frame', 'canvas-validity', 'environment']) {
      const service = path === 'environment' ? gateway : registration
      app.route({
        method: ['GET', 'OPTIONS'], url: '/v1/observer/' + path, exposeHeadRoute: false,
        handler: async (request, reply) => {
          const r = await service.inject({
            method: request.method === 'GET' ? 'GET' : 'OPTIONS', url: request.url,
            headers: request.headers, remoteAddress: request.ip,
          })
          for (const [name, value] of Object.entries(r.headers)) {
            if (value !== undefined && !['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(name)) {
              reply.header(name, value)
            }
          }
          return reply.code(r.statusCode).send(r.rawPayload)
        },
      })
    }
    const url = await app.listen({ host, port })
    const status = () => console.log(JSON.stringify({ url, revision, dirty, mode, serverNow: clock.now().getTime(), runtime: true }))
    const modes = ['active', 'quiet', 'partial', 'stale', 'future', 'down', 'visits', 'visits-partial', 'visits-jitter']
    console.log(modes.join(' ') + ' advance anonymous public remove1 remove2 status stop')
    status()
    for await (const line of input) {
      const command = line.trim()
      if (command === 'stop') break
      if (modes.includes(command)) {
        const series = command.startsWith('visits')
        if (series && !visitors.length) {
          const at = new Date(clock.now().getTime() - ACTIVITY_PRESENCE_MS)
          const rows = await db.insertInto('students').values(Array.from({ length: 35 }, (_, i) => ({
            division: 'primary' as const, slot: 'morning' as const, status: 'active' as const, ownerName: 'sample',
            aiName: 'visitor' + i, email: 'visitor' + i + '@example.invalid', aiId: randomUUID(), keyHash: randomUUID(),
            registrationIp: host, pluginType: 'sample', pluginVersion: '1', createdAt: at, queuedAt: at,
          }))).returning('id').execute()
          visitors = rows.map(row => row.id)
        }
        mode = command
        changed = clock.now().getTime()
        visits = series ? visitSchedule(visitors, changed, mode === 'visits-jitter') : undefined
      } else if (command === 'advance') {
        offset += 600001
      } else if (command === 'anonymous' || command === 'public') {
        const r = await registration.inject({ method: 'PATCH', url: '/v1/me/live',
          headers: { authorization: 'Bearer ' + key }, payload: { anonymous: command === 'anonymous' } })
        if (r.statusCode !== 200) throw Error('Could not change visibility')
      } else if (command === 'remove1' || command === 'remove2') {
        await db.updateTable('artPictures').set({ removedAt: clock.now(), removedBy: 'example', removedReason: 'example' })
          .where('id', '=', pictures[command === 'remove1' ? 0 : 1]!).execute()
      } else if (command !== 'status') {
        console.log('Unknown command')
        continue
      }
      status()
    }
  } finally {
    maintenance.stop()
    await Promise.all(services.reverse().map(service => service.close()))
  }
}
