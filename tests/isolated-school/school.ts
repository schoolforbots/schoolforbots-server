import { readFileSync } from 'node:fs'
import { Agent, createServer, request, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { hashSecret } from '../../src/shared/secrets.js'
import { BODY_LIMIT, LARGE_BODY_LIMIT } from '../../src/shared/errors.js'
import { displayName, studentTag } from '../../src/shared/identity.js'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import { clearPortraits } from '../../src/registration/portrait-store.js'
import { PORTRAIT_BYTES } from '../../src/registration/portraits.js'
import type { StudentStatus } from '../../src/shared/schema.js'
import { accountsAt, addAccounts, ADMIN_PATH, backOffice, type AskedOfModel } from './back-office.js'
import { movableClock, parseSchoolText, schoolText, timeFile, TimeFileError, type Course, type MovableClock } from './clock.js'
import { Calls, FAULTS, Faults, isFaultKind, type Call, type Taken } from './faults.js'
import type { Https } from './https.js'
import { LogBook } from './logs.js'
import { isKind, KINDS, openPack, type Pack } from './picture-pack.js'
import { listPoems } from './poems.js'
import { addPortraitPeople, fits, isPortraitSet, personOf, picturesIn, PORTRAIT_SETS, portraitsNow, putPortraits, putStatus, storedFile, type Numbers } from './portraits.js'
import { keyOf, START, STUDENTS } from './preset.js'
import { addNewcomers, isSetName, NEWCOMERS, putSet, questionnaireNow, REFUSED, refuseSaving, SAMPLES, SETS, type Refusal } from './questionnaire.js'
import { isolatedConfig, newDatabase, openServices, runSql, schoolRules, serviceOf } from './services.js'
import { uploadFor, Uploads } from './uploads.js'

// A whole school to try the plugins and the website with: the real services over a database made for the run, which
// starts as the version before left it and is upgraded on the way in; a clock and a night that `/control` sets; and in
// front of it all a proxy that loses, fails and holds requests when told to. See README.md, QUESTIONNAIRE.md for the
// parents' questionnaire, and PORTRAITS.md for the group picture. Nothing here is in the image.

export const oldPoems = () => readFileSync(new URL('./old-data/poems.json', import.meta.url), 'utf8')
export const oldSchool = () => readFileSync(new URL('./old-data/school.sql', import.meta.url), 'utf8')

const HOSTS = ['localhost', '127.0.0.1', 'host.docker.internal']
const SOCKETS = ['/v1/class', '/v1/club', '/v1/square']
const STATUSES = ['active', 'suspended', 'pending', 'waitlisted', 'dropped', 'expelled'] as const satisfies readonly StudentStatus[]
/** What the back office can be made to fail to read, and where it reads it. */
const READ = { questionnaire: `${ADMIN_PATH}/api/questionnaire`, portraits: `${ADMIN_PATH}/api/portraits` } as const
type Readable = keyof typeof READ
/** Headers of one connection, which the proxy does not pass on. */
const HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']

/** What `/control` was asked for and will not do, said to whoever asked. */
class Refused extends Error {}

/** Throws the error on, with `what` it means for whoever asked when the file of the time could not be written. */
const orSay = (what: string) => (err: unknown): never => {
  throw err instanceof TimeFileError ? new TimeFileError(`${err.message}，${what}`, { cause: err }) : err
}

/** `fresh`: a new school, with no data of a version before and none of the students it had. */
async function openSchool(postgresUrl: string, sites: string[], fresh: boolean) {
  const { url, drop } = await newDatabase(postgresUrl)
  const config = isolatedConfig(sites)
  const { opensAt, closesAt } = config.club
  const clock = movableClock(parseSchoolText(START)!)
  const mailer = new MemoryMailer()
  const log = new LogBook()
  const asked: AskedOfModel[] = []
  let poetryOpen = true
  const db = createDb(url)
  const end = () => db.destroy().finally(drop)
  const admin = backOffice({ db, config, clock, mailer, asked })
  const lines = {
    write(line: string) {
      log.write(line)
      if (line.includes('"level":50')) process.stderr.write(line)
    },
  }
  const open = () => openServices({ db, config, clock, mailer, poetryOpen: () => poetryOpen, admin, log: lines })
  try {
    if (!fresh) await runSql(url, oldSchool())
    await migrateToLatest(db)
    await addNewcomers(db, schoolRules().current.version)
    await addAccounts(db, clock.now())
    let services: Awaited<ReturnType<typeof open>> | null = await open()
    let refused: Refusal | null = null
    let numbers: Numbers | null = null
    /** Whoever has a key of `keyOf`, by student number. */
    const people = new Map((fresh ? NEWCOMERS : [...STUDENTS, ...NEWCOMERS]).map((who, i) => [i + 1, who]))
    return {
      db, clock, mailer, log, asked, fresh,
      timeZone: config.timezone,
      people,
      /** The student numbers of those the sets of pictures are about, who come when this is first asked for. */
      async portraitPeople(): Promise<Numbers> {
        if (numbers === null) {
          numbers = await addPortraitPeople(db, schoolRules().current.version)
          for (const id of numbers) people.set(id, personOf(numbers, id)!)
        }
        return numbers
      },
      /** What the database is told not to save. */
      refused: () => refused,
      async refuse(what: Refusal | null) {
        await refuseSaving(db, what)
        refused = what
      },
      /** What the back office fails to read. */
      unread: new Set<Readable>(),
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

interface Given {
  status: number
  headers: OutgoingHttpHeaders
  body: Buffer
}

/** Where a whole lesson comes in, in the back office (see src/admin/lessons.ts). */
const LESSON = new RegExp(`^${ADMIN_PATH}/api/lessons/(?:[^/]+/parts|paste)$`)
/** The longest body the school takes at `path`: a longer one it refuses by its length, without reading it. */
const longestAt = (path: string) => (uploadFor('POST', path) !== null ? PORTRAIT_BYTES : LESSON.test(path) ? LARGE_BODY_LIMIT : BODY_LIMIT)
/** How long the school has for that. It never takes nearly as long. */
const REFUSED_BY_LENGTH_MS = 5000

/**
 * The connections that whatever is only read shares. A page asks for 300 pictures at once, and Windows refuses a
 * connection when some 200 are waiting to be taken.
 */
const reading = new Agent({ keepAlive: true, maxSockets: 64 })

/**
 * Asks the service at `port` what `req` asked and reads the whole answer. `write` sends the body. Whatever is not only
 * read has a connection of its own.
 *
 * The service may answer before it has all of the body. If it closed the connection with that answer, the answer would
 * be lost while more of the body is being written. So it is asked to keep the connection, which is closed here instead.
 * It closes the connection all the same when a body is too long: such a one is not sent before there was time to answer.
 */
function asking(port: number, req: IncomingMessage, headers: OutgoingHttpHeaders, write: (out: ClientRequest, stop: (err: Error) => void) => void): Promise<Given> {
  const agent = req.method === 'GET' && !('content-length' in headers) ? reading : false
  return new Promise((resolve, reject) => {
    const out = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...headers, connection: 'keep-alive' }, agent }, (res) => {
      readAll(res).then((answer) => {
        if (agent === false) out.destroy()
        const back = passedOn(res.headers)
        if (answer.length > 0) back['content-length'] = answer.length
        resolve({ status: res.statusCode!, headers: back, body: answer })
      }, reject)
    })
    out.on('error', reject)
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    if (!(Number(headers['content-length']) > longestAt(pathname))) return write(out, reject)
    out.flushHeaders()
    const late = setTimeout(() => write(out, reject), REFUSED_BY_LENGTH_MS)
    out.on('close', () => clearTimeout(late)).on('response', () => clearTimeout(late))
  })
}

function ask(port: number, req: IncomingMessage, body: Buffer): Promise<Given> {
  return asking(port, req, { ...passedOn(req.headers), ...(body.length > 0 ? { 'content-length': body.length } : {}) }, (out) => out.end(body))
}

/** `ask` with the body as it comes. Once there is an answer the rest of it goes nowhere, but is still taken in. */
function stream(port: number, req: IncomingMessage): Promise<Given> {
  req.pause()
  return asking(port, req, passedOn(req.headers), (out, stop) => {
    let answered = false
    out.on('response', () => { answered = true })
    let left = PORTRAIT_BYTES + 1
    req.on('data', (chunk: Buffer) => {
      // Without a length to go by, the school refuses it at the first byte too many: it does not get any after that.
      const part = chunk.subarray(0, left)
      left -= part.length
      if (answered || out.destroyed || part.length === 0 || out.write(part)) return
      req.pause()
      out.once('drain', () => req.resume())
    })
    req.on('end', () => {
      if (!answered) out.end()
    })
    req.on('close', () => {
      if (req.complete || answered) return
      out.destroy()
      stop(new Error('whoever sent it went away'))
    })
    req.resume()
  }).finally(() => req.resume())
}

type Asked = Record<string, unknown>

/**
 * Serves the school and `/control` on 127.0.0.1 at `port` (0 for any free one), over databases made in the PostgreSQL
 * at `postgresUrl`. `sites` are the origins the website is served from. With `timeDir`, the clock is also kept in a
 * file there (see `timeFile`). `databaseLog` is what the PostgreSQL writes to its log. `fresh` starts with a new school
 * instead of an upgraded one. `onStop` is called when `/control/stop` is asked for.
 */
export async function startIsolatedSchool(p: {
  postgresUrl: string
  port: number
  sites?: string[]
  timeDir?: string
  databaseLog?: LogBook
  fresh?: boolean
  onStop?: () => void
  /** Where the pictures of the sets are, when not where they are made (picture-pack.ts). */
  pack?: { pack: string; made: string }
}) {
  const sites = p.sites ?? ['http://localhost:4321']
  const file = p.timeDir === undefined ? null : timeFile(p.timeDir)
  const fresh = p.fresh ?? false
  let school = await openSchool(p.postgresUrl, sites, fresh)
  const faults = new Faults()
  const calls = new Calls()
  const uploads = new Uploads()
  /** The HTTPS in front of this school, when there is one. */
  let front: Https | null = null
  let pack: Pack | null = null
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

  /** The students there is a key for, as they are now. */
  async function students() {
    const rows = await school.db.selectFrom('students').select(['id', 'ownerName', 'aiName', 'email', 'status', 'liveAnonymous']).orderBy('id').execute()
    return rows.flatMap(({ id, ownerName, aiName, email, status, liveAnonymous }) => {
      const who = school.people.get(id)
      if (who === undefined) return []
      return [{ number: studentTag(id), name: displayName(ownerName, aiName), key: keyOf(id), email, status, anonymous: liveAnonymous, plugin: 'plugin' in who ? (who.plugin ?? null) : null, note: who.note }]
    })
  }
  const questionnaire = async () => ({ ...(await questionnaireNow(school.db)), refusesToSave: school.refused(), readingFails: school.unread.has('questionnaire') })
  const portraits = async (student?: number) => ({
    ...(await portraitsNow(school.db, student)), refusesToSave: school.refused(), readingFails: school.unread.has('portraits'), pack: pack?.fingerprint ?? null,
  })
  const network = () => {
    if (front === null) throw new Refused('学校没有用 --https 启动，管不了网速。见 PORTRAITS.md')
    return front.network.now()
  }
  /** The student number that was asked for, `#0044` or `44`; throws when there is none like it. */
  const numberOf = (text: unknown): number => {
    const id = Number(String(text).replace(/^#/, ''))
    if (!Number.isInteger(id) || !school.people.has(id)) throw new Refused('学号要写名单里有的，比如 "#0033"')
    return id
  }
  const noDatabaseLog = '这所学校不是用启动命令打开的，看不到数据库的日志'

  const reads: Record<string, (query: URLSearchParams) => unknown> = {
    state,
    time,
    students: async () => ({ students: await students() }),
    mails: () => ({ mails: school.mailer.sent, notices: school.mailer.notices }),
    poems: async () => ({ poems: await listPoems(school.db) }),
    calls: (query) => calls.report(query.get('path')),
    questionnaire,
    portraits: (query) => portraits(query.has('student') ? numberOf(query.get('student')) : undefined),
    uploads: () => ({ uploads: uploads.list() }),
    network,
    https: () => (front === null ? { https: null } : { https: { ...front.addresses, browserArgs: front.certificate.args } }),
    accounts: () => accountsAt(school.clock.now()),
    models: () => ({ requests: school.asked }),
    samples: () => ({
      samples: Object.entries(SAMPLES).map(([name, { note, text }]) => ({ name, note, codePoints: [...text].length, text })),
    }),
  }
  /** What is read as plain text, word for word. */
  const texts: Record<string, (query: URLSearchParams) => string | null> = {
    log: () => school.log.text(),
    'database-log': () => p.databaseLog?.text() ?? noDatabaseLog,
    sample: (query) => SAMPLES[query.get('name') ?? '']?.text ?? null,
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
    async questionnaire({ set }) {
      if (!isSetName(set)) throw new Refused(`set 要写 ${Object.keys(SETS).join('、')} 里的一个`)
      if (school.fresh && set !== 'none') throw new Refused('全新的学校里没有这些家长，放不了数据')
      await school.refuse(null)
      school.unread.clear()
      await putSet(school.db, set, school.timeZone)
      return questionnaire()
    },
    async portraits({ set, pictures = 'coloured', open }) {
      if (!isPortraitSet(set)) throw new Refused(`set 要写 ${PORTRAIT_SETS.join('、')} 里的一个`)
      if (!isKind(pictures)) throw new Refused(`pictures 要写 ${Object.keys(KINDS).join('、')} 里的一个`)
      if (!fits(set, pictures)) throw new Refused(`${pictures} 只有 ${KINDS[pictures]} 张，不够这一套用`)
      const opened = open === undefined ? set !== 'none' : flag(open, 'open')
      // Looked at each time: it may have been made since.
      pack = openPack(p.pack)
      if (pack === null && set !== 'none') throw new Refused('还没有图片包，或者它是用另一个版本生成的。先运行 npx tsx tests/isolated-school/pictures.ts')
      await school.refuse(null)
      school.unread.clear()
      await putPortraits(school.db, { set, pictures, open: opened, pack, numbers: await school.portraitPeople(), timeZone: school.timeZone, now: school.clock.now() })
      const { pictures: _, ...now } = await portraits()
      return { set, kind: picturesIn(set) > 0 || set === 'appendix' ? pictures : null, ...now }
    },
    'clear-portraits': async () => ({ cleared: await clearPortraits(school.db, () => school.clock.now()) }),
    'clear-uploads'() {
      uploads.clear()
      return { uploads: [] }
    },
    network({ uploadKb, offline }) {
      network()
      if (uploadKb === undefined && offline === undefined) throw new Refused('写 uploadKb（每秒最多上传多少 KB，不限就写 null）、offline（要不要断网），或者两个都写')
      if (uploadKb !== undefined && uploadKb !== null && !(typeof uploadKb === 'number' && uploadKb >= 1 && uploadKb <= 100_000)) throw new Refused('uploadKb 要写 1 到 100000 的数，或 null')
      front!.network.set({
        ...(uploadKb === undefined ? {} : { uploadKb: uploadKb as number | null }),
        ...(offline === undefined ? {} : { offline: flag(offline, 'offline') }),
      })
      return network()
    },
    async 'refuse-save'({ what }) {
      if (what !== null && !(typeof what === 'string' && Object.hasOwn(REFUSED, what))) throw new Refused(`what 要写 ${Object.keys(REFUSED).join('、')} 或 null`)
      await school.refuse(what as Refusal | null)
      return what === 'portrait' ? portraits() : questionnaire()
    },
    'fail-read'({ fails, what = 'questionnaire' }) {
      if (typeof what !== 'string' || !Object.hasOwn(READ, what)) throw new Refused(`what 要写 ${Object.keys(READ).join('、')} 里的一个`)
      if (flag(fails, 'fails')) school.unread.add(what as Readable)
      else school.unread.delete(what as Readable)
      return what === 'portraits' ? portraits() : questionnaire()
    },
    async 'expire-login'({ email }) {
      if (typeof email !== 'string') throw new Refused('email 要写家长的邮箱')
      const now = school.clock.now()
      const { numUpdatedRows } = await school.db
        .updateTable('parentSessions').set({ expiresAt: now })
        .where('email', '=', email.trim().toLowerCase()).where('expiresAt', '>', now)
        .executeTakeFirstOrThrow()
      if (numUpdatedRows === 0n) throw new Refused('这位家长现在没有登录')
      return { expired: Number(numUpdatedRows) }
    },
    async student({ number, owner, ai, status, anonymous }) {
      const id = numberOf(number)
      if (owner === undefined && ai === undefined && status === undefined && anonymous === undefined) {
        throw new Refused('写 owner（家长的称呼）、ai（名字）、status（状态）、anonymous（是不是匿名）里要改的')
      }
      for (const [name, value] of Object.entries({ owner, ai })) {
        if (value !== undefined && !(typeof value === 'string' && value !== '')) throw new Refused(`${name} 要写文字`)
      }
      if (status !== undefined && !(STATUSES as readonly unknown[]).includes(status)) throw new Refused(`status 要写 ${STATUSES.join('、')} 里的一个`)
      const hidden = anonymous === undefined ? undefined : flag(anonymous, 'anonymous')
      const names = {
        ...(owner === undefined ? {} : { ownerName: owner as string }),
        ...(ai === undefined ? {} : { aiName: ai as string }),
        ...(hidden === undefined ? {} : { liveAnonymous: hidden }),
      }
      await school.db.transaction().execute(async (trx) => {
        if (Object.keys(names).length > 0) await trx.updateTable('students').set(names).where('id', '=', id).execute()
        if (status !== undefined) await putStatus(trx, id, status as StudentStatus, school.clock.now())
      })
      return { student: (await students()).find((s) => s.number === studentTag(id)) }
    },
    find({ text }) {
      if (typeof text !== 'string' || text === '') throw new Refused('text 要写要找的文字')
      return { log: school.log.linesWith(text), databaseLog: p.databaseLog?.linesWith(text) ?? noDatabaseLog }
    },
    'clear-logs'() {
      school.log.clear()
      p.databaseLog?.clear()
      return { cleared: true }
    },
    async restart() {
      await school.restart()
      return state()
    },
    async reset() {
      const next = await openSchool(p.postgresUrl, sites, fresh)
      // Whatever becomes of the file, the next school takes over and the one from before is closed.
      const unwritten = await setClock(next.clock, () => next.clock.course).then(() => null, (err: unknown) => err)
      const old = school
      faults.clear()
      calls.clear()
      uploads.clear()
      front?.network.set({ uploadKb: null, offline: false })
      school = next
      await old.close()
      p.databaseLog?.clear()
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
      try {
        // The website reads the school's time from another port.
        return send(res, 200, await reads[name]!(query), name === 'time' ? { 'access-control-allow-origin': '*' } : {})
      } catch (err) {
        if (err instanceof Refused) return send(res, 422, { message: err.message })
        throw err
      }
    }
    if (req.method === 'GET' && name === 'portrait-file') {
      const body = await storedFile(school.db, Number(query.get('id') ?? NaN), Number(query.get('size') ?? 0)).catch(() => null)
      if (body === null) return send(res, 404, { message: '学校没有这个文件。id 和 size 照 /control/portraits 里的写' })
      res.writeHead(200, { 'content-type': 'image/webp', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (req.method === 'GET' && Object.hasOwn(texts, name)) {
      const text = texts[name]!(query)
      if (text === null) return send(res, 404, { message: `name 要写 ${Object.keys(SAMPLES).join('、')} 里的一个` })
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(text)
      return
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
    const student = uploadFor(req.method!, path)
    if (student !== null) return void (await upload(req, res, path, student, call))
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

  /**
   * A picture goes on to the school as it comes: how slowly it does is the school's to judge, which may answer before
   * all of it is there. Only when the school is not to get it, or not yet, is it all taken in first.
   */
  async function upload(req: IncomingMessage, res: ServerResponse, path: string, student: string, call: Call): Promise<void> {
    const length = Number(req.headers['content-length'] ?? NaN)
    const file = uploads.note(school.clock.now(), student, Number.isInteger(length) ? length : null)
    req.on('data', (chunk: Buffer) => file.came(chunk.length))
    req.on('end', file.whole)
    req.on('close', file.cut)
    const fault = faults.take('POST', path)
    call.fault = fault?.do ?? null
    try {
      if (fault !== null && fault.do !== 'lose-reply' && fault.do !== 'hold-reply') {
        await answer(req, res, path, await readAll(req), call, fault)
        if (call.status !== null) file.answered(call.status)
        return
      }
      const ports = school.ports()
      if (ports === null) return void res.destroy()
      const given = await stream(ports[serviceOf(path)], req)
      call.status = given.status
      file.answered(given.status)
      await giveBack(res, given, call, fault)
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
    if (req.method === 'GET' && [...school.unread].some((what) => path.startsWith(READ[what]))) {
      res.on('finish', () => { call.answered = true })
      return send(res, 500, { error: { code: 'internal_error', message: '服务器出了点问题，请稍后再试。' } })
    }
    const given = await ask(ports[serviceOf(path)], req, body)
    call.status = given.status
    await giveBack(res, given, call, fault)
  }

  async function giveBack(res: ServerResponse, given: Given, call: Call, fault: Taken | null): Promise<void> {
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
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close,
    /** Tells it of the HTTPS put in front of it, for `/control/network` and `/control/https`. */
    behind(https: Https) {
      front = https
    },
  }
}
