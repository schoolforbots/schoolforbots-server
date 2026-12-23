import { readFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { hashSecret } from '../../src/shared/secrets.js'
import { displayName, studentTag } from '../../src/shared/identity.js'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import { movableClock, parseSchoolText, schoolText, timeFile, TimeFileError, type Course, type MovableClock } from './clock.js'
import { Calls, FAULTS, Faults, isFaultKind, type Call, type Taken } from './faults.js'
import { listPoems } from './poems.js'
import { keyOf, START, STUDENTS } from './preset.js'
import { isolatedConfig, newDatabase, openServices, runSql, serviceOf } from './services.js'

// A whole school to try the plugins and the website with: the real services over a database made for the run, which
// starts as the version before left it and is upgraded on the way in; a clock and a night that `/control` sets; and in
// front of it all a proxy that loses, fails and holds requests when told to. See README.md. Nothing here is in the image.

export const oldPoems = () => readFileSync(new URL('./old-data/poems.json', import.meta.url), 'utf8')
export const oldSchool = () => readFileSync(new URL('./old-data/school.sql', import.meta.url), 'utf8')

const HOSTS = ['localhost', '127.0.0.1', 'host.docker.internal']
const SOCKETS = ['/v1/class', '/v1/club', '/v1/square']
/** Headers of one connection, which the proxy does not pass on. */
const HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']

/** What `/control` was asked for and will not do, said to whoever asked. */
class Refused extends Error {}

/** Throws the error on, with `what` it means for whoever asked when the file of the time could not be written. */
const orSay = (what: string) => (err: unknown): never => {
  throw err instanceof TimeFileError ? new TimeFileError(`${err.message}，${what}`, { cause: err }) : err
}

async function openSchool(postgresUrl: string, sites: string[]) {
  const { url, drop } = await newDatabase(postgresUrl)
  const config = isolatedConfig(sites)
  const { opensAt, closesAt } = config.club
  const clock = movableClock(parseSchoolText(START)!)
  const mailer = new MemoryMailer()
  let poetryOpen = true
  const db = createDb(url)
  const end = () => db.destroy().finally(drop)
  const open = () => openServices({ db, config, clock, mailer, poetryOpen: () => poetryOpen })
  try {
    await runSql(url, oldSchool())
    await migrateToLatest(db)
    let services: Awaited<ReturnType<typeof open>> | null = await open()
    return {
      db, clock, mailer,
      /** Null while the services are being restarted. */
      ports: () => services?.ports ?? null,
      night: () => config.club.opensAt !== config.club.closesAt,
      setNight(closes: boolean) {
        // No night at all when the two are the same.
        Object.assign(config.club, closes ? { opensAt, closesAt } : { opensAt: '00:00', closesAt: '00:00' })
      },
      poetry: () => poetryOpen,
      setPoetry(open: boolean) {
        poetryOpen = open
      },
      async restart() {
        const last = services
        if (last === null) throw new Refused('学校正在重启')
        services = null
        await last.close()
        services = await open()
      },
      async close() {
        try {
          await services?.close()
        } finally {
          await end()
        }
      },
    }
  } catch (err) {
    await end()
    throw err
  }
}

async function readAll(stream: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(part as Buffer)
  return Buffer.concat(parts)
}

function passedOn(headers: IncomingMessage['headers']): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP.includes(name)))
}

/** Asks the service at `port` what `req` asked, with a connection of its own, and reads the whole answer. */
function ask(port: number, req: IncomingMessage, body: Buffer): Promise<{ status: number; headers: OutgoingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const headers = passedOn(req.headers)
    if (body.length > 0) headers['content-length'] = body.length
    const out = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent: false }, (res) => {
      readAll(res).then((answer) => {
        const back = passedOn(res.headers)
        if (answer.length > 0) back['content-length'] = answer.length
        resolve({ status: res.statusCode!, headers: back, body: answer })
      }, reject)
    })
    out.on('error', reject)
    out.end(body)
  })
}

type Asked = Record<string, unknown>

/**
 * Serves the school and `/control` on 127.0.0.1 at `port` (0 for any free one), over databases made in the PostgreSQL
 * at `postgresUrl`. `sites` are the origins the website is served from. With `timeDir`, the clock is also kept in a
 * file there (see `timeFile`). `onStop` is called when `/control/stop` is asked for.
 */
export async function startIsolatedSchool(p: { postgresUrl: string; port: number; sites?: string[]; timeDir?: string; onStop?: () => void }) {
  const sites = p.sites ?? ['http://localhost:4321']
  const file = p.timeDir === undefined ? null : timeFile(p.timeDir)
  let school = await openSchool(p.postgresUrl, sites)
  const faults = new Faults()
  const calls = new Calls()
  /** One change at a time: a reset and a restart never run into each other. */
  let last: Promise<unknown> = Promise.resolve()

  const time = () => {
    const now = school.clock.now()
    return { now: now.toISOString(), schoolTime: schoolText(now), frozen: school.clock.frozen, aheadMs: school.clock.aheadMs() }
  }
  const state = () => ({ ...time(), closesAtNight: school.night(), poetryOpen: school.poetry(), faults: faults.list() })
  /** Sets `clock` on a course, in the file first: when that cannot be written, the clock stays as it is. */
  const setClock = async (clock: MovableClock, course: () => Course) => clock.take(file === null ? course() : await file.write(course))

  const flag = (value: unknown, name: string): boolean => {
    if (typeof value !== 'boolean') throw new Refused(`${name} 要写 true 或 false`)
    return value
  }

  const reads: Record<string, (query: URLSearchParams) => unknown> = {
    state,
    time,
    students: () => ({
      students: STUDENTS.map((s, i) => ({
        number: studentTag(i + 1), name: displayName(s.owner, s.ai), key: keyOf(i + 1), email: s.email, plugin: s.plugin ?? null, note: s.note,
      })),
    }),
    mails: () => ({ mails: school.mailer.sent }),
    poems: async () => ({ poems: await listPoems(school.db) }),
    calls: (query) => calls.report(query.get('path')),
  }

  const changes: Record<string, (asked: Asked) => unknown> = {
    async time({ to, frozen }) {
      if (to === undefined && frozen === undefined) throw new Refused('写 to（要拨到的时间）、frozen（要不要冻结），或者两个都写')
      const still = frozen === undefined ? school.clock.frozen : flag(frozen, 'frozen')
      const asked = typeof to === 'string' ? parseSchoolText(to) : null
      if (to !== undefined && asked === null) throw new Refused('时间要写成 2026-12-23 23:59:30 这样')
      await setClock(school.clock, () => {
        const now = school.clock.now()
        if (asked !== null && asked < now) throw new Refused(`学校时间已经是 ${schoolText(now)}，不能往回拨。要回到开头请用重置`)
        return { at: (asked ?? now).getTime(), since: still ? null : Date.now() }
      }).catch(orSay('学校时间没有变。先停掉占着这个文件的程序，再试一次'))
      return state()
    },
    night({ closes }) {
      school.setNight(flag(closes, 'closes'))
      return state()
    },
    poetry({ open }) {
      school.setPoetry(flag(open, 'open'))
      return state()
    },
    fault({ do: what, method, path, times = 1, manual = false }) {
      if (!isFaultKind(what)) throw new Refused(`do 要写 ${Object.keys(FAULTS).join('、')} 里的一个`)
      if (method !== undefined && !(typeof method === 'string' && /^[A-Z]+$/.test(method))) throw new Refused('method 要写成 GET、POST 这样，不写就是都算')
      if (typeof path !== 'string' || !path.startsWith('/v1/')) throw new Refused('path 要写接口的路径，从 /v1/ 开始，不带问号后面的部分')
      if (SOCKETS.includes(path)) throw new Refused('上课、斗地主和课后广场的长连接不能加故障')
      if (typeof times !== 'number' || !Number.isInteger(times) || times < 1 || times > 1000) throw new Refused('times 要写 1 到 1000 的整数')
      if (what.startsWith('hold') && times === 1 && manual === false) throw new Refused('只扣一个又不写 manual，一到就放行，等于没扣。要等自己放行就加上 "manual":true，要等几个到齐一起放行就把 times 写成 2 或更多')
      faults.add({ do: what, method: (method as string | undefined) ?? null, path, left: times, manual: flag(manual, 'manual') })
      return state()
    },
    release: () => ({ released: faults.release(), ...state() }),
    'clear-faults'() {
      faults.clear()
      return state()
    },
    'clear-calls'() {
      calls.clear()
      return state()
    },
    async restart() {
      await school.restart()
      return state()
    },
    async reset() {
      const next = await openSchool(p.postgresUrl, sites)
      // Whatever becomes of the file, the next school takes over and the one from before is closed.
      const unwritten = await setClock(next.clock, () => next.clock.course).then(() => null, (err: unknown) => err)
      const old = school
      faults.clear()
      calls.clear()
      school = next
      await old.close()
      if (unwritten !== null) orSay('学校已经重置，文件里还是原来的时间。先停掉占着这个文件的程序，再重置一次')(unwritten)
      return state()
    },
    stop() {
      if (p.onStop === undefined) throw new Refused('这所学校不是用启动命令打开的，关掉打开它的程序就好')
      setTimeout(p.onStop, 100)
      return { stopping: true }
    },
  }

  function send(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end(JSON.stringify(body))
  }

  async function control(req: IncomingMessage, res: ServerResponse, name: string, query: URLSearchParams): Promise<void> {
    if (req.method === 'GET' && Object.hasOwn(reads, name)) {
      // The website reads the school's time from another port.
      return send(res, 200, await reads[name]!(query), name === 'time' ? { 'access-control-allow-origin': '*' } : {})
    }
    if (req.method !== 'POST' || !Object.hasOwn(changes, name)) return send(res, 404, { message: '没有这个控制项' })
    // A page of another site cannot send this type without asking first, and is never answered.
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 415, { message: '请求体要用 application/json' })
    const text = (await readAll(req)).toString('utf8')
    try {
      const asked: unknown = JSON.parse(text === '' ? '{}' : text)
      const turn = last.then(() => changes[name]!(typeof asked === 'object' && asked !== null ? (asked as Asked) : {}))
      last = turn.catch(() => {})
      send(res, 200, await turn)
    } catch (err) {
      if (err instanceof Refused) send(res, 422, { message: err.message })
      else if (err instanceof TimeFileError) send(res, 503, { message: err.message })
      else if (err instanceof SyntaxError) send(res, 400, { message: '请求体不是 JSON' })
      else throw err
    }
  }

  /** The number of the student a key is of, for the list of calls. */
  async function studentOf(req: IncomingMessage): Promise<string | null> {
    const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (key === undefined) return null
    const row = await school.db.selectFrom('students').select('id').where('keyHash', '=', hashSecret(key)).executeTakeFirst()
    return row === undefined ? null : studentTag(row.id)
  }

  async function pass(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const call = calls.note(school.clock.now(), req.method!, path)
    const body = await readAll(req)
    call.student = await studentOf(req).catch(() => null)
    const fault = faults.take(req.method!, path)
    call.fault = fault?.do ?? null
    try {
      await answer(req, res, path, body, call, fault)
    } finally {
      fault?.done()
    }
  }

  async function answer(req: IncomingMessage, res: ServerResponse, path: string, body: Buffer, call: Call, fault: Taken | null): Promise<void> {
    if (fault?.do === 'lose-request') return void res.destroy()
    if (fault?.do === 'fail') {
      res.on('finish', () => { call.answered = true })
      return send(res, 500, { error: { code: 'internal', message: '测试学校按要求出错了' } })
    }
    // Whoever asked may give up meanwhile: the request is on its way all the same.
    if (fault?.do === 'hold-request' && !(await fault.hold())) return void res.destroy()
    const ports = school.ports()
    if (ports === null) return void res.destroy()
    const given = await ask(ports[serviceOf(path)], req, body)
    call.status = given.status
    if (fault?.do === 'lose-reply') return void res.destroy()
    if (fault?.do === 'hold-reply' && !(await fault.hold())) return void res.destroy()
    if (res.destroyed) return
    res.on('finish', () => { call.answered = true })
    res.writeHead(given.status, given.headers)
    res.end(given.body)
  }

  /** What the real proxy answers itself: the live map has a service of its own, which this school does not run. */
  function closedHere(path: string): number | null {
    if (path === '/v1/live') return 503
    if (path === '/v1/class/live' || path === '/v1/club/live') return 410
    return path.startsWith('/internal/') ? 404 : null
  }

  const allowed = (req: IncomingMessage) => HOSTS.includes((req.headers.host ?? '').replace(/:\d+$/, ''))

  const server = createServer((req, res) => {
    if (!allowed(req)) return send(res, 403, { message: '只能从本机打开' })
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    if (path.startsWith('/control/')) {
      control(req, res, path.slice('/control/'.length), url.searchParams).catch((err: unknown) => {
        console.error(err)
        send(res, 500, { message: '测试学校出错了，看终端里的说明' })
      })
      return
    }
    const closed = closedHere(path)
    if (closed !== null) return send(res, closed, {}, { 'access-control-allow-origin': '*' })
    // A service that is not there, or goes away meanwhile, is a connection that breaks.
    pass(req, res, path).catch(() => res.destroy())
  })

  const sockets = new Set<Duplex>()
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const ports = school.ports()
    if (!allowed(req) || !SOCKETS.includes(path) || ports === null) return void socket.destroy()
    const call = calls.note(school.clock.now(), 'WS', path)
    studentOf(req).then((student) => { call.student = student }, () => {})
    const out = connect(ports[serviceOf(path)], '127.0.0.1', () => {
      const headers: string[] = []
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      out.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) out.write(head)
      socket.pipe(out).pipe(socket)
    })
    out.once('data', (first: Buffer) => {
      call.status = Number(/^HTTP\/1\.1 (\d{3})/.exec(first.toString('latin1'))?.[1] ?? 0) || null
      call.answered = true
    })
    for (const [one, other] of [[socket, out], [out, socket]] as const) {
      sockets.add(one)
      one.on('error', () => other.destroy())
      one.on('close', () => {
        sockets.delete(one)
        other.destroy()
      })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(p.port, '127.0.0.1', resolve)
  }).catch(async (err: unknown) => {
    // The file stays: the port may be taken by another school, whose file it is.
    await school.close()
    throw err
  })

  const close = async () => {
    await last
    faults.clear()
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    try {
      await school.close()
    } finally {
      file?.remove()
    }
  }
  try {
    await setClock(school.clock, () => school.clock.course).catch(orSay('测试学校没有启动。先停掉占着这个文件的程序，再启动一次'))
  } catch (err) {
    await close()
    throw err
  }
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, close }
}
