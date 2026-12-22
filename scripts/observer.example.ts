// Development only. No application entry point imports this file or accepts fixture commands.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { sql } from 'kysely'
import { environmentRoutes } from '../src/gateway/environment.js'
import { observerRoutes } from '../src/registration/observer.js'
import { publish, setPolicy } from '../src/registration/observer-index.js'
import { systemClock as clock } from '../src/shared/clock.js'
import { loadSchoolConfig } from '../src/shared/config.js'
import { createDb, migrateToLatest } from '../src/shared/db.js'
import { hashSecret } from '../src/shared/secrets.js'
import { pictures, pixels, sampleProgram } from './observer-program.example.js'

const [flag, webPort = '4321', modeFlag, runtimePort = '18085', ...extra] = process.argv.slice(2)
const runtime = modeFlag === '--runtime'
const validPort = (p: string) => /^[1-9]\d{0,4}$/.test(p) && Number(p) <= 65535
if (process.env.NODE_ENV !== 'test' || flag !== '--isolated' || extra.length ||
    (modeFlag !== undefined && !runtime) ||
    !validPort(webPort) || (runtime && (!validPort(runtimePort) || runtimePort === webPort)) ||
    process.env.DATABASE_URL || process.env.DOCKER_HOST || Object.keys(process.env).some(k => /^PG[A-Z]/.test(k))) {
  console.error('Requires an isolated test environment, --isolated and no database or Docker host overrides.')
  process.exit(1)
}

const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
  encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
}).trim()
const revision = run('git', 'rev-parse', 'HEAD')
const dirty = !!run('git', 'status', '--porcelain')
const context = run('docker', 'context', 'show')
const endpoint = run('docker', 'context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}')
if (!/^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/.test(endpoint)) throw Error('Local Docker required')
const docker = (...args: string[]) => run('docker', '--context', context, ...args)
const host = '127.0.0.1'
const port = runtime ? Number(runtimePort) : 18084
const name = 'observer-example-' + randomUUID()
const password = randomUUID()
const now = () => clock.now().getTime()
const config = loadSchoolConfig('config/school.example.json')
const siteOrigins = config.siteOrigins = ['http://' + host + ':' + webPort, 'http://localhost:' + webPort]
const input = createInterface({ input: process.stdin, terminal: false })
const stop = () => input.close()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
let stopped = false
input.once('close', () => { stopped = true })
const app = Fastify({ logger: false })

async function serve(db: ReturnType<typeof createDb>) {
  for (let i = 0; ; i++) {
    if (stopped) return
    try {
      await sql`select 1`.execute(db)
      break
    } catch {
      if (i === 60) throw Error('Temporary database unavailable')
      await delay(250)
    }
  }
  await migrateToLatest(db)
  const key = randomUUID()
  const { id } = await db.insertInto('students').values({
    division: 'primary', slot: 'morning', ownerName: 'sample', aiName: 'sample', status: 'active',
    email: 'fixture@example.invalid', aiId: randomUUID(), keyHash: hashSecret(key), registrationIp: host,
    pluginType: 'sample', pluginVersion: '1', createdAt: clock.now(), queuedAt: clock.now(),
  }).returning('id').executeTakeFirstOrThrow()
  const ids: number[] = []
  const other = await db.insertInto('students').values({
    division: 'primary', slot: 'morning', ownerName: 'sample', aiName: 'second', status: 'active',
    email: 'second@example.invalid', aiId: randomUUID(), keyHash: randomUUID(), registrationIp: host,
    pluginType: 'sample', pluginVersion: '1', createdAt: clock.now(), queuedAt: clock.now(),
  }).returning('id').executeTakeFirstOrThrow()
  for (const [index, { date, word }] of pictures.entries()) {
    const row = await db.insertInto('artPictures').values({
      studentId: id, date, word, category: '示例', pixels: pixels(index),
      createdAt: new Date(date + 'T12:00:00+08:00'), revealedAt: new Date('2026-01-03T00:00:00+08:00'),
    }).returning('id').executeTakeFirstOrThrow()
    ids.push(row.id)
  }

  // Only synthetic inputs. Never expose a command over HTTP.
  app.addHook('onRequest', async (request, reply) => {
    const { origin } = request.headers
    if (request.headers.host !== host + ':' + port || (origin && !siteOrigins.includes(origin))) {
      return reply.code(403).header('cache-control', 'private, no-store').send()
    }
    reply.header('x-observer-example', revision + (dirty ? '-dirty' : ''))
  })
  if (runtime) {
    const { serveRuntime } = await import('./observer-runtime.example.js')
    if (!stopped) await serveRuntime({ app, db, config, host, port, input, revision, dirty, key,
      students: [id, other.id], pictures: ids })
    return
  }
  let mode = 'quiet'
  let changed = now()
  let kind: 'day' | 'guess' | 'none' = 'day'
  let edition = await publish(db, config, clock, sampleProgram(kind, now(), ids, [id, other.id]))
  app.register(observerRoutes({ db, clock, config }))
  app.register(environmentRoutes({
    db, clock, siteOrigins, perMinute: config.httpRateLimitPerMinute,
    sources: { classUrl: 'http://class.invalid', clubUrl: 'http://club.invalid', token: 'sample' },
    fetch: async input => {
      const lesson = new URL(String(input)).hostname === 'class.invalid'
      if (mode === 'down' || (mode === 'partial' && lesson)) return new Response(null, { status: 503 })
      const sampledAt = new Date(mode === 'stale' ? changed - 5001 : now()).toISOString()
      const students = mode === 'quiet' ? [] : [{ studentId: id }]
      return Response.json({
        version: 1, sampledAt, source: lesson ? 'class' : 'club',
        payload: lesson ? { classrooms: [] } : {
          open: true, lobby: [], tables: [], square: { open: true, students, conversations: [] },
          poetry: { jielong: [], poemle: [] }, library: { reading: [], wall: [] },
          playground: { students: [] }, art: { students: [] },
        },
      })
    },
  }))
  if (stopped) return
  const url = await app.listen({ host, port })
  const status = () => console.log(JSON.stringify({ url, revision, dirty, kind, edition, mode, changed, serverNow: now() }))
  console.log('day guess none revoke1 revoke2 active quiet partial stale down status stop')
  status()
  if (stopped) return
  for await (const line of input) {
    const command = line.trim()
    if (command === 'stop') break
    if (command === 'day' || command === 'guess' || command === 'none') {
      edition = await publish(db, config, clock, sampleProgram(command, now(), ids, [id, other.id]))
      kind = command
    } else if (command === 'revoke1' || command === 'revoke2') {
      if (kind !== 'guess') { console.log('Select guess first'); continue }
      try {
        await setPolicy(db, edition.revision, 'drawing' + command.at(-1), 'revoked')
      } catch {
        console.log('Withdrawal not confirmed. Check the edition and current policy.')
        continue
      }
    } else if (['active', 'quiet', 'partial', 'stale', 'down'].includes(command)) {
      mode = command
    } else if (command === 'status') {
      status()
      continue
    } else {
      console.log('Unknown command')
      continue
    }
    changed = now()
    status()
  }
}

async function main() {
  console.log('Disposable container: ' + name)
  const container = docker('run', '--pull=never', '--rm', '-d', '--name', name,
    '--tmpfs', '/var/lib/postgresql/data', '-p', host + '::5432',
    '-e', 'POSTGRES_PASSWORD=' + password, 'postgres:17-alpine')
  try {
    const address = docker('port', container, '5432/tcp')
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw Error('Unsafe database binding')
    const db = createDb('postgres://postgres:' + password + '@' + address + '/postgres', undefined, 1000)
    try {
      await serve(db)
    } finally {
      try { await app.close() } finally { await db.destroy() }
    }
  } finally {
    docker('rm', '-f', container)
    console.log('Removed ' + name)
  }
}

main().catch(() => {
  console.error('Example failed. Check local Docker, the cached image, port and cleanup for ' + name)
  process.exitCode = 1
}).finally(stop)
