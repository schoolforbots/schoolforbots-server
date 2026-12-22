// Development only: a made-up school behind the real registration and gateway apps, for trying the campus observer.
// Only the clock, who is where and the drawings are synthetic. No route is added: a command comes from the terminal.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import { sql, type Kysely } from 'kysely'
import { base32Encode, hashPassword, totpNow } from '../src/admin/auth.js'
import { buildGatewayApp } from '../src/gateway/app.js'
import { PROMPT_PLACEHOLDERS, type PromptName, type PromptTemplate } from '../src/llm/prompts.js'
import { parseInjectionPatterns, parseWordList } from '../src/moderation/load.js'
import { createModerator } from '../src/moderation/moderator.js'
import { buildRegistrationApp } from '../src/registration/app.js'
import { MemoryMailer } from '../src/registration/mailer.js'
import { editionJob, publishEdition } from '../src/registration/observer-editions.js'
import { loadEnv, type SchoolConfig } from '../src/shared/config.js'
import type { Database } from '../src/shared/db.js'
import { addDaysToDate, atLocalTime, localDate } from '../src/shared/local-time.js'
import { startMaintenanceWatch } from '../src/shared/maintenance.js'
import { PARENT_COOKIE } from '../src/shared/parent-site.js'
import { loadSchoolRules } from '../src/shared/school-rules.js'
import { hashSecret } from '../src/shared/secrets.js'
import { startSwitches } from '../src/shared/switches.js'
import { fingerprint } from '../tests/helpers/fingerprint.js'

const HOST = '127.0.0.1'
const ADMIN = '/example-admin'
const MINUTE = 60_000
export const HELP = `clock <ISO time> | advance <ms> | break <from> <reopens|-> | term
scene quiet | <division>:<lesson|study>:<n>[:doors|:dismissal] square:<n> talk:<n> table:<n> library:<n> art:<n> ... [ends:<ms>]
sources ok | class-down | club-down | down | frozen | aged <ms>
draw <0-3> [unrevealed later removed misdated repeated telling]
edition auto | <ms> [<ms of drawing 1>] [<ms of drawing 2>] | failed
remove <n> | artclub on | artclub off | admin
hold check | hold wire | release
watch | log | parent | status | stop`

interface Options {
  db: Kysely<Database>
  config: SchoolConfig
  port: number
  /** Prints an event that no command asked for: a withdrawal made on the admin pages. */
  print: (event: object) => void
}
interface Sent {
  path: string
  atMs?: number
  phase?: string
  code?: string
  /** Whether it carries a drawing, and its answer. */
  drawing: boolean
  answer: boolean
  /** When it came in, when the school's service let it go, and when it went out to the network. */
  asked: number
  sent: number
  out: number
  validUntil?: number
  status: number
}

const DIVISIONS = ['primary', 'junior', 'senior'] as const
const VISITS = ['library', 'art', 'playground', 'poetry'] as const
const WORDS = ['茶杯', '水壶', '雨伞']
const UNFIT = ['unrevealed', 'later', 'removed', 'misdated', 'repeated', 'telling']
class Usage extends Error {}
function usage(ok: unknown): asserts ok {
  if (!ok) throw new Usage('Unknown command')
}
const whole = (text: string | undefined, max: number, min = 0) => {
  usage(text !== undefined && /^\d{1,9}$/.test(text) && Number(text) <= max && Number(text) >= min)
  return Number(text)
}

/** Three drawings nobody could take for one another. */
function pixels(index: number) {
  const ink = ['b05f2c', '2c6fb0', '7a3fa0'][index % 3]!
  return Array.from({ length: 256 }, (_, i) => {
    const x = i % 16 - 7.5
    const y = Math.floor(i / 16) - 7.5
    const inside = [Math.abs(x) < 5 && Math.abs(y) < 5, x * x + y * y < 36, y < 0 && Math.abs(x) < y + 9][index % 3]
    return inside ? ink : 'f4f1ea'
  }).join('')
}

export async function openSchool({ db, config, port, print }: Options) {
  const start = performance.now()
  /** Milliseconds since the start, on a clock that never jumps: every time in the log is on it. */
  const mono = () => Math.round((performance.now() - start) * 10) / 10
  let offset = 0
  const clock = { now: () => new Date(Date.now() + offset) }
  const now = () => clock.now().getTime()

  const ids: number[] = []
  for (let i = 0; i < 60; i++) {
    const { id } = await db.insertInto('students').values({
      division: DIVISIONS[i % 3]!, slot: 'morning', ownerName: '样例', aiName: '样例' + i, status: 'active', email: `s${i}@example.invalid`,
      aiId: randomUUID(), keyHash: randomUUID(), registrationIp: HOST, pluginType: 'example', pluginVersion: '1',
      createdAt: clock.now(), queuedAt: clock.now(),
    }).returning('id').executeTakeFirstOrThrow()
    ids.push(id)
  }

  // Who is where. The services are asked by the gateway as in the real school, over HTTP with the service token.
  let scene: { classrooms: object[]; club: object; endsAt: number } | undefined
  let sources = 'ok'
  let age = 0
  let changed = now()
  function sample(kind: 'class' | 'club') {
    if (sources === 'down' || sources === kind + '-down') return null
    const sampledAt = (sources === 'frozen' ? changed : now()) - age
    const here = scene && now() < scene.endsAt ? scene : undefined
    const club = { open: true, lobby: [], tables: [], square: { open: true, students: [], conversations: [] },
      poetry: { jielong: [], poemle: [] }, library: { reading: [], wall: [] }, playground: { students: [] }, art: { students: [] } }
    return { version: 1, source: kind, sampledAt: new Date(sampledAt).toISOString(),
      payload: kind === 'class' ? { classrooms: here?.classrooms ?? [] } : { ...club, ...here?.club } }
  }
  function arrange(specs: string[]) {
    const left = [...ids]
    const some = (n: number) => {
      usage(n <= left.length)
      return left.splice(0, n).map((studentId) => ({ studentId }))
    }
    const classrooms: object[] = []
    const square = { open: true, students: [] as object[], conversations: [] as object[] }
    const tables: object[] = []
    const visits: Record<string, object[]> = { library: [], art: [], playground: [], poetry: [] }
    const at = now()
    let endsAt = Infinity
    for (const spec of specs) {
      const [what, a, b, c, ...rest] = spec.split(':')
      usage(what && rest.length === 0)
      const division = DIVISIONS.find((d) => d === what)
      if (division) {
        usage((a === 'lesson' || a === 'study') && [undefined, 'doors', 'dismissal'].includes(c))
        // Doors open a quarter of an hour before a class starts, and it is dismissed at its end.
        const startsAt = at + (c === 'doors' ? 10 * MINUTE : c === 'dismissal' ? -30 * MINUTE : -5 * MINUTE)
        classrooms.push({
          division, slot: 'morning', classNo: classrooms.length + 1, kind: a, title: a === 'lesson' ? '样例课' : null,
          startsAt: new Date(startsAt).toISOString(), endsAt: new Date(startsAt + 30 * MINUTE).toISOString(),
          teacher: { name: '样例老师' }, step: { name: c ?? 'segment', segment: c ? null : 1, segments: 5 }, students: some(whole(b, 60)),
        })
        continue
      }
      usage(b === undefined)
      if (what === 'ends') { endsAt = at + whole(a, 3_600_000, 1); continue }
      const members = some(whole(a, what === 'table' ? 3 : 60, 1))
      if (what === 'square' || what === 'talk') {
        square.students.push(...members)
        if (what === 'talk') square.conversations.push({ conversationId: 'c' + square.conversations.length, members })
      } else if (what === 'table') {
        tables.push({ tableId: 't' + tables.length, table: tables.length + 1, playing: false, gamesPlayed: 0, waiting: [], spectators: [],
          seats: [0, 1, 2].map((seat) => ({ seat, online: seat < members.length, player: members[seat] ? { bot: false, person: members[seat] } : null })) })
      } else {
        usage(VISITS.some((v) => v === what))
        visits[what]!.push(...members.map((s) => ({ ...s, expiresAt: new Date(at + 60 * MINUTE).toISOString() })))
      }
    }
    scene = { classrooms, endsAt, club: { tables, square, poetry: { jielong: visits.poetry, poemle: [] },
      library: { reading: [], wall: visits.library }, playground: { students: visits.playground }, art: { students: visits.art } } }
  }

  const drawings: number[] = []
  async function draw(count: number, kinds: string[]) {
    await db.deleteFrom('observerEditions').execute()
    await db.deleteFrom('artPictures').execute()
    drawings.length = 0
    const today = localDate(clock.now(), config.timezone)
    const day = (ago: number) => addDaysToDate(today, -ago)
    const add = (i: number, over: object = {}) => db.insertInto('artPictures').values({
      studentId: ids[i]!, word: WORDS[i % 3]!, aliases: '[]', category: '样例', pixels: pixels(i), date: day(3),
      createdAt: atLocalTime(day(3), '12:00', config.timezone), revealedAt: new Date(now() - (i + 1) * MINUTE), ...over,
    }).returning('id').executeTakeFirstOrThrow()
    for (let i = 0; i < count; i++) drawings.push((await add(i)).id)
    // Each of these is newer than the good ones, so that only the choice leaves it out.
    const newest = { revealedAt: clock.now() }
    const unfit: Record<string, object> = {
      unrevealed: { word: '未揭晓', revealedAt: null }, later: { word: '以后揭晓', revealedAt: new Date(now() + 60 * MINUTE) },
      removed: { ...newest, word: '已移除', removedAt: clock.now(), removedBy: '样例', removedReason: '样例' },
      misdated: { ...newest, word: '日期不符', date: day(9) }, repeated: { word: WORDS[0], revealedAt: new Date(now() - 90_000) },
      telling: { ...newest, word: '画' },
    }
    for (const [i, kind] of kinds.entries()) await add(10 + i, unfit[kind])
  }

  // The editions: the real job, which can be stopped to give one edition ends of its own.
  let failed = false
  const real = editionJob({ db, config, clock }, () => print({ event: 'edition job failed' }))
  const job = { ...real, failed: () => failed || real.failed() }

  // Set up as in production, with a login made up for this run.
  const secret = base32Encode(Buffer.from(randomUUID().slice(0, 20)))
  const password = randomUUID()
  const quiet = { info: () => {}, error: () => {} }
  const env = loadEnv({ DATABASE_URL: 'postgres://unused', MAIL_TRANSPORT: 'console', ADMIN_PATH: ADMIN,
    ADMIN_PASSWORD_HASH: hashPassword(password), ADMIN_TOTP_SECRET: secret }, () => {})
  const moderator = createModerator({
    blockedWords: parseWordList(readFileSync('data/moderation/blocked-words.example.txt', 'utf8')),
    injectionPatterns: parseInjectionPatterns(readFileSync('data/moderation/injection-patterns.example.txt', 'utf8')),
  })
  const mailer = new MemoryMailer()
  // No model is asked anything here.
  const prompts = Object.fromEntries(Object.keys(PROMPT_PLACEHOLDERS).map((name) => [name, { system: '', user: '' }])) as Record<PromptName, PromptTemplate>
  const maintenance = await startMaintenanceWatch({ db, clock, config })
  const switches = await startSwitches({ db, config, clock, log: quiet })
  const registration = buildRegistrationApp({
    db, clock, config, maintenance, moderator, mailer, observerEditions: job, trustProxy: false, schoolRules: loadSchoolRules('school-rules'),
    admin: { db, config, clock, env, llm: null, prompts, moderator, switches, maintenance, mailer, poetry: null },
  })

  // `check` holds an answer after the school allowed it and before its last look at it; `wire`, after it was let go.
  const holds: Partial<Record<'check' | 'wire', { gate: Promise<void>; open: () => void; waiting: number }>> = {}
  const pass = async (where: 'check' | 'wire') => {
    const hold = holds[where]
    if (!hold) return
    hold.waiting++
    await hold.gate
  }
  registration.addHook('onSend', async (request, _reply, payload) => {
    if (request.method === 'GET' && request.url.startsWith('/v1/observer/')) await pass('check')
    return payload
  })

  const token = randomUUID()
  const services = Fastify()
  for (const kind of ['class', 'club'] as const) {
    services.get(`/${kind}/*`, async (request, reply) => {
      const body = request.headers.authorization === 'Bearer ' + token ? sample(kind) : null
      return body ?? reply.code(503).send()
    })
  }
  const inside = await services.listen({ host: HOST, port: 0 })
  const gateway = buildGatewayApp({
    db, clock, config, sources: { classUrl: 'http://class.invalid', clubUrl: 'http://club.invalid', token },
    fetch: (input, init) => {
      const { hostname, pathname } = new URL(String(input))
      return fetch(`${inside}/${hostname.split('.')[0]}${pathname}`, init)
    },
  })

  // The one way in, as the proxy is in production. It notes when each answer went out, and never an access token.
  const log: Sent[] = []
  const origins = config.siteOrigins ?? []
  const edge = Fastify({ exposeHeadRoutes: false })
  edge.removeAllContentTypeParsers()
  edge.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  edge.all('/*', async (request, reply) => {
    const asked = mono()
    const { origin, host } = request.headers
    const own = `http://${HOST}:${port}`
    if (host !== `${HOST}:${port}` || (origin && origin !== own && !origins.includes(origin))) return reply.code(403).send()
    const path = request.url.split('?')[0]!
    const service = path === '/v1/observer/environment' || path === '/v1/live' ? gateway : registration
    const response = await service.inject({
      method: request.method as 'GET', url: request.url, headers: request.headers, remoteAddress: request.ip,
      ...(Buffer.isBuffer(request.body) && { payload: request.body }),
    })
    const sent = mono()
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined && !['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(name)) reply.header(name, value)
    }
    if (path.startsWith('/v1/observer/') && request.method === 'GET') {
      if (path !== '/v1/observer/environment') await pass('wire')
      const body = response.json()
      const atMs = (request.query as { atMs?: string }).atMs
      log.push({ path: path.slice(13), ...(atMs !== undefined && { atMs: Number(atMs) }), status: response.statusCode,
        phase: body.phase, code: body.error?.code, drawing: 'rows' in body, answer: 'answer' in body, validUntil: body.validUntil,
        asked, sent, out: mono() })
    }
    const removing = new RegExp(`^${ADMIN}/api/art/pictures/(\\d+)/remove$`).exec(path)
    const closing = path === ADMIN + '/api/switches/clubArt' && JSON.parse(String(request.body ?? '{}')).on === false
    if (removing || closing) {
      const done = mono()
      const committed = await commitTime(removing ? sql`select xmin from art_pictures where id = ${Number(removing[1])} and removed_at is not null`
        : sql`select xmin from switches where name = 'clubArt' and not "on"`)
      print({ event: 'withdrawal', what: removing ? 'drawing ' + (drawings.indexOf(Number(removing[1])) + 1) : 'art club',
        status: response.statusCode, clicked: asked, committed, done })
    }
    return reply.code(response.statusCode).send(response.rawPayload)
  })

  /** When the row was committed, on the log's clock. Null when the database does not keep it. */
  async function commitTime(row: ReturnType<typeof sql>): Promise<number | null> {
    try {
      // The database's clock against ours, from the quickest of a few round trips.
      let best = Infinity
      let shift = 0
      for (let i = 0; i < 5; i++) {
        const before = performance.now()
        const { rows: [r] } = await sql<{ at: number }>`select extract(epoch from clock_timestamp())::float8 * 1000 as at`.execute(db)
        const took = performance.now() - before
        if (took < best) [best, shift] = [took, r!.at - (before + took / 2 - start)]
      }
      const { rows: [r] } = await sql<{ at: number | null }>`
        select extract(epoch from pg_xact_commit_timestamp(t.xmin))::float8 * 1000 as at from (${row}) t`.execute(db)
      return r?.at == null ? null : Math.round((r.at - shift) * 10) / 10
    } catch {
      return null
    }
  }

  let cookie: string | undefined
  async function admin(method: 'PUT' | 'POST', path: string, body: object) {
    const call = (to: string, how: string, payload: object) => fetch(`http://${HOST}:${port}${ADMIN}/api/${to}`, {
      method: how, body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', 'x-requested-with': 'admin', ...(cookie !== undefined && { cookie }) } })
    if (cookie === undefined) {
      const response = await call('login', 'POST', { password, code: totpNow(secret, clock.now()) })
      if (response.status !== 200) throw new Error('The example login failed')
      cookie = response.headers.getSetCookie()[0]!.split(';')[0]
    }
    const response = await call(path, method, body)
    // A session over by the school's clock is started again at the next command.
    if (response.status === 401) cookie = undefined
    return { status: response.status, body: await response.json() }
  }

  let before: Record<string, string> | undefined
  /** What a visitor must never change: every table but the editions, which the school makes by itself. */
  const students = async () => {
    const { rows: [counts] } = await sql<Record<string, number>>`select
      (select count(*)::int from students) as students, (select count(*)::int from messages) as messages,
      (select count(*)::int from attendance) as attendance, (select count(*)::int from art_guesses) as guesses,
      (select count(*)::int from live_anon_ids) as "anonymousIds"`.execute(db)
    return { counts, tables: await fingerprint(db, ['observer_editions']) }
  }

  const status = () => ({
    url: `http://${HOST}:${port}`, now: mono(), clock: clock.now().toISOString(), sources, drawings: drawings.length,
    holding: Object.fromEntries(Object.entries(holds).map(([where, h]) => [where, h.waiting])),
  })
  /** Runs one command and says what came of it. */
  async function command(line: string): Promise<object> {
    const [name, ...args] = line.trim().split(/\s+/)
    const [first] = args
    switch (name) {
      case 'status': case 'help': return name === 'help' ? { help: HELP.split('\n') } : status()
      case 'clock': {
        const at = Date.parse(first ?? '')
        usage(Number.isFinite(at) && args.length === 1)
        offset = at - Date.now()
        changed = now()
        // An edition of another time would hide what is made now.
        await db.deleteFrom('observerEditions').execute()
        return status()
      }
      case 'advance': offset += whole(first, 999_999_999); return status()
      case 'break':
        usage(/^\d{4}-\d\d-\d\d$/.test(first ?? '') && /^(\d{4}-\d\d-\d\d|-)$/.test(args[1] ?? ''))
        config.calendar = { ...config.calendar, breaks: [{ from: first!, reopensOn: args[1] === '-' ? null : args[1]! }] }
        return { calendar: config.calendar.breaks }
      case 'term': config.calendar = { ...config.calendar, breaks: [] }; return { calendar: [] }
      case 'scene':
        usage(first)
        if (first === 'quiet') scene = undefined
        else arrange(args)
        return { scene: args }
      case 'sources':
        usage(['ok', 'class-down', 'club-down', 'down', 'frozen', 'aged'].includes(first!))
        age = first === 'aged' ? whole(args[1], 3_600_000) : 0
        sources = first!
        changed = now()
        return { sources, age }
      case 'draw': {
        const kinds = args.slice(1)
        usage(kinds.every((k) => UNFIT.includes(k)))
        await draw(whole(first, 3), kinds)
        const { rows: [made] } = await sql<{ n: number }>`select count(*)::int as n from art_pictures`.execute(db)
        return { fit: drawings.length, unfit: made!.n - drawings.length }
      }
      case 'edition': {
        failed = first === 'failed'
        await job.stop()
        if (first === 'auto') { await job.start(); return { edition: 'auto' } }
        await db.deleteFrom('observerEditions').execute()
        if (failed) return { edition: 'failed' }
        const [lasts, ...each] = args.map((a) => whole(a, 3_600_000, 1))
        usage(lasts !== undefined && each.length <= 2)
        return { made: await publishEdition({ db, config, clock }, lasts, each), at: mono(), lasts, each }
      }
      case 'remove': {
        const id = drawings[whole(first, 3, 1) - 1]
        usage(id !== undefined)
        return admin('POST', `art/pictures/${id}/remove`, { reason: '样例' })
      }
      case 'artclub':
        usage(first === 'on' || first === 'off')
        return admin('PUT', 'switches/clubArt', { on: first === 'on' })
      case 'admin': return { page: `http://${HOST}:${port}${ADMIN}/`, account: 'admin', password, code: totpNow(secret, clock.now()) }
      case 'hold': {
        usage(first === 'check' || first === 'wire')
        if (holds[first]) return status()
        let open!: () => void
        const gate = new Promise<void>((resolve) => { open = resolve })
        holds[first] = { gate, open, waiting: 0 }
        return status()
      }
      case 'release': {
        const at = mono()
        for (const where of ['check', 'wire'] as const) {
          holds[where]?.open()
          delete holds[where]
        }
        await sleep(20)
        return { released: at }
      }
      case 'watch': {
        const { counts, tables } = await students()
        const same = before && Object.keys(tables).filter((t) => tables[t] !== before![t])
        before = tables
        return { counts, changedSinceLast: same ?? 'first look' }
      }
      case 'log': return { sent: log.splice(0) }
      case 'parent': {
        const parent = randomUUID()
        await db.insertInto('parentSessions').values({ tokenHash: hashSecret(parent), email: 's0@example.invalid', createdAt: clock.now(),
          lastUsedAt: clock.now(), expiresAt: new Date(now() + 86_400_000) }).execute()
        return { cookie: `${PARENT_COOKIE}=${parent}` }
      }
      default: throw new Usage('Unknown command')
    }
  }

  await draw(3, [])
  await Promise.all([registration.ready(), gateway.ready()])
  await edge.listen({ host: HOST, port })
  return {
    status,
    async command(line: string) {
      try {
        return await command(line)
      } catch (err) {
        if (err instanceof Usage) return { error: 'Unknown command. See help.' }
        throw err
      }
    },
    async close() {
      for (const hold of Object.values(holds)) hold.open()
      await edge.close()
      await Promise.all([registration.close(), gateway.close(), services.close()])
      switches.stop()
      maintenance.stop()
    },
  }
}
