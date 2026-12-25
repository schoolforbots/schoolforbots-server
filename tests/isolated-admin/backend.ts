import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { base32Encode, hashPassword, totpNow } from '../../src/admin/auth.js'
import type { AdminDeps } from '../../src/admin/app.js'
import { parseChainTopics, parseCipai, parsePoemleLines } from '../../src/club/poetry-bank.js'
import { acceptPasted, setTopic, type GeneratorDeps } from '../../src/lessons/generator.js'
import { approve, saveDraft } from '../../src/lessons/store.js'
import { loadPrompts } from '../../src/llm/prompts.js'
import { LlmUnavailable } from '../../src/llm/provider.js'
import { parseInjectionPatterns, parseWordList } from '../../src/moderation/load.js'
import { createModerator } from '../../src/moderation/moderator.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { MemoryMailer } from '../../src/registration/mailer.js'
import type { Clock } from '../../src/shared/clock.js'
import { loadEnv, loadSchoolConfig, type Division, type SchoolConfig } from '../../src/shared/config.js'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { isDateText, localDate } from '../../src/shared/local-time.js'
import { startMaintenanceWatch } from '../../src/shared/maintenance.js'
import type { AdminRole } from '../../src/shared/schema.js'
import { loadSchoolRules } from '../../src/shared/school-rules.js'
import { startSwitches } from '../../src/shared/switches.js'
import { insertClass, insertSession } from '../helpers/factories.js'
import { PRESET, START, type PresetLesson } from './preset.js'

// The back office for trying things out by hand: the service's own code and the built pages, over a database made for
// the run, with a clock, a calendar and a few faults that `/control` sets. See README.md. Nothing here is in the image.

/** Made up, like everything else here. */
export const ADMIN_PATH = '/isolated-admin'
const PASSWORD = 'isolated-only'
const TOTP_SECRET = base32Encode(Buffer.from('isolated-admin-totp!'))
const ACCOUNTS: { name: string; roles: AdminRole[]; note: string }[] = [
  { name: 'teacher1', roles: ['teach'], note: '教务' },
  { name: 'teacher2', roles: ['teach'], note: '教务' },
  { name: 'helper', roles: ['cs'], note: '没有审课权限' },
]
const DIVISIONS: Division[] = ['primary', 'junior', 'senior']
const NEVER_MS = 2_000_000_000

const fromRoot = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url))
const page = readFileSync(new URL('./control.html', import.meta.url))

/** What `/control` was asked for and will not do, said to whoever asked. */
class Refused extends Error {}

/** A clock that runs on from where it was set. */
function runningClock(start: Date): Clock & { set(to: Date): void } {
  let shift = start.getTime() - Date.now()
  return {
    now: () => new Date(Date.now() + shift),
    set: (to) => { shift = to.getTime() - Date.now() },
  }
}

/** The example prompts, even where the school's own lie next to them: those are not shown here. */
export function examplePrompts(): GeneratorDeps['prompts'] {
  const from = fromRoot('data/prompts')
  const dir = mkdtempSync(join(tmpdir(), 'example-prompts-'))
  try {
    for (const file of readdirSync(from)) {
      if (file.endsWith('.example.md')) copyFileSync(join(from, file), join(dir, file.replace('.example.md', '.md')))
    }
    return loadPrompts(dir)
  } finally {
    rmSync(dir, { recursive: true })
  }
}

/** The poetry club's example files, for its part of the planning page. */
export function examplePoetry(): AdminDeps['poetry'] {
  const read = (name: string) => readFileSync(fromRoot(`data/poetry/${name}`), 'utf8')
  const cipai = parseCipai(read('cipai.example.txt'), 'cipai.example.txt')
  return {
    bank: {
      poemle: parsePoemleLines(read('poemle.example.json'), 'poemle.example.json'),
      topics: parseChainTopics(read('chain-topics.example.txt'), 'chain-topics.example.txt', cipai),
    },
    cipai,
  }
}

async function runSql(url: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(statement)
  } finally {
    await client.end()
  }
}

/** A school of its own: a new database, the example config with no holidays, and the preset lessons. */
async function openSchool(postgresUrl: string, distDir: string | undefined) {
  const name = `isolated_${randomBytes(8).toString('hex')}`
  await runSql(postgresUrl, `create database ${name}`)
  const url = new URL(postgresUrl)
  url.pathname = `/${name}`
  const db = createDb(url.toString())
  const drop = async () => {
    await db.destroy()
    await runSql(postgresUrl, `drop database ${name} with (force)`)
  }

  try {
    await migrateToLatest(db)
    const example = loadSchoolConfig(fromRoot('config/school.example.json'))
    // Lessons are pasted in, never written by a model.
    const config: SchoolConfig = {
      ...example,
      calendar: { breaks: [] },
      lessonGeneration: { ...example.lessonGeneration, mode: 'manual' },
    }
    const clock = runningClock(new Date(`${START}:00+08:00`))
    const moderator = createModerator({
      blockedWords: parseWordList(readFileSync(fromRoot('data/moderation/blocked-words.example.txt'), 'utf8')),
      injectionPatterns: parseInjectionPatterns(readFileSync(fromRoot('data/moderation/injection-patterns.example.txt'), 'utf8')),
    })
    const prompts = examplePrompts()
    const passwordHash = hashPassword(PASSWORD)
    // Every setting is given here: neither a .env file nor the shell's variables are read.
    const env = loadEnv(
      {
        DATABASE_URL: 'postgres://unused',
        MAIL_TRANSPORT: 'console',
        ADMIN_PATH,
        ADMIN_PASSWORD_HASH: passwordHash,
        ADMIN_TOTP_SECRET: TOTP_SECRET,
      },
      () => {},
    )
    const mailer = new MemoryMailer()
    const maintenance = await startMaintenanceWatch({ db, config, clock }, { refreshMs: NEVER_MS })
    const switches = await startSwitches({ db, config, clock }, { refreshMs: NEVER_MS })
    const app = buildRegistrationApp({
      db, config, moderator, mailer, clock, maintenance, trustProxy: false,
      schoolRules: loadSchoolRules(fromRoot('school-rules')),
      admin: { db, config, clock, env, llm: null, prompts, poetry: examplePoetry(), moderator, switches, maintenance, mailer, distDir },
    })
    await app.ready()

    const now = clock.now()
    for (const { name, roles } of ACCOUNTS) {
      await db.insertInto('adminAccounts').values({
        name, roles, passwordHash, totpSecret: TOTP_SECRET, createdAt: now, credentialsSetAt: now, lastLoginAt: null, disabledAt: null,
      }).execute()
    }
    const noModel = {
      call: () => Promise.reject(new LlmUnavailable('No model here')),
      recordManual: () => Promise.resolve(),
    }
    const log = { info() {}, warn() {}, error() {} }
    await addLessons({ db, config, clock, moderator, prompts, llm: noModel, log })

    return {
      app, db, config, clock,
      async close() {
        maintenance.stop()
        switches.stop()
        await app.close()
        await drop()
      },
    }
  } catch (err) {
    await drop()
    throw err
  }
}

async function addLessons(deps: GeneratorDeps): Promise<void> {
  const lessonOf = (p: PresetLesson, title: string) => ({
    title,
    segments: Array.from({ length: deps.config.lesson.segmentMinutes.length }, (_, i) => ({
      text: `这是《${title}》第 ${i + 1} 段的模拟讲稿，只用来试后台。${p.flagged && i === 0 ? '这里有一个示例违禁词。' : ''}`,
      gist: `《${title}》第 ${i + 1} 段的要点`,
    })),
    callOnQuestions: { review: `《${title}》前面讲了什么？`, extension: `从《${title}》还能想到什么？` },
  })
  for (const p of PRESET) {
    const { date, division, topic, title } = p
    if (topic !== undefined) await setTopic(deps, date, division, topic)
    if (title === undefined) continue
    if (topic === undefined) {
      const subject = deps.config.lesson.weekdaySubjects[new Date(`${date}T00:00:00Z`).getUTCDay() - 1]!
      await saveDraft(deps, { date, division }, { ...lessonOf(p, title), subject }, { source: 'manual', change: 'generate' })
    } else {
      await acceptPasted(deps, { date, division, kind: 'generate' }, JSON.stringify(lessonOf(p, title)))
    }
    if (p.approved !== true) continue
    const { id, version } = await deps.db.selectFrom('lessons').select(['id', 'version'])
      .where('date', '=', date).where('division', '=', division).executeTakeFirstOrThrow()
    await approve(deps, id, version)
  }
}

type Asked = Record<string, unknown>

/**
 * Serves the back office and `/control` on 127.0.0.1 at `port` (0 for any free one), over databases made in the
 * PostgreSQL at `postgresUrl`. `distDir` is where the built pages are, `admin/dist` unless given.
 */
export async function startIsolatedAdmin(p: { postgresUrl: string; port: number; distDir?: string }) {
  let school = await openSchool(p.postgresUrl, p.distDir)
  let queueFails = false
  let begun: string[] = []

  /** The school's day and time, as the control page shows and takes them. */
  const schoolTime = () => {
    const now = school.clock.now()
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: school.config.timezone, timeStyle: 'medium' }).format(now)
    return `${localDate(now, school.config.timezone)} ${time}`
  }
  const state = () => {
    const now = school.clock.now()
    return {
      adminUrl: `${ADMIN_PATH}/`,
      schoolTime: schoolTime(),
      queueFails,
      holidays: school.config.calendar!.breaks.map((b) => ({ from: b.from, reopensOn: b.reopensOn })),
      begun,
      accounts: ACCOUNTS.map(({ name, note }) => ({ name, note, password: PASSWORD, code: totpNow(TOTP_SECRET, now) })),
      codeChangesInSeconds: 30 - (Math.floor(now.getTime() / 1000) % 30),
    }
  }

  const dateOf = (value: unknown, what: string): string => {
    if (typeof value !== 'string' || !isDateText(value)) throw new Refused(`${what}要写成 2027-03-08 这样的日期`)
    return value
  }

  const controls: Record<string, (asked: Asked) => Promise<void> | void> = {
    time({ to }) {
      if (typeof to !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(to) || !isDateText(to.slice(0, 10))) {
        throw new Refused('时间要写成 2027-03-04 00:10 这样')
      }
      const at = new Date(`${to.replace(' ', 'T')}:00+08:00`)
      if (Number.isNaN(at.getTime())) throw new Refused('时间要写成 2027-03-04 00:10 这样')
      if (at < school.clock.now()) throw new Refused(`学校时间已经是 ${schoolTime()}，不能往回拨。要回到开头请用重置`)
      school.clock.set(at)
    },
    'add-holiday'(asked) {
      const from = dateOf(asked.from, '放假第一天')
      const reopensOn = asked.reopensOn === null || asked.reopensOn === '' ? null : dateOf(asked.reopensOn, '复课日')
      if (reopensOn !== null && reopensOn <= from) throw new Refused('复课日要晚于放假第一天')
      const breaks = school.config.calendar!.breaks
      if (breaks.some((b) => (reopensOn === null || b.from < reopensOn) && (b.reopensOn === null || from < b.reopensOn))) {
        throw new Refused('和已有的假期重叠了，先撤回那一段')
      }
      breaks.push({ from, reopensOn })
      breaks.sort((a, b) => a.from.localeCompare(b.from))
    },
    'remove-holiday'(asked) {
      const breaks = school.config.calendar!.breaks
      const at = breaks.findIndex((b) => b.from === asked.from)
      if (at < 0) throw new Refused('没有从这一天开始的假期')
      breaks.splice(at, 1)
    },
    queue({ fails }) {
      if (typeof fails !== 'boolean') throw new Refused('fails 要写 true 或 false')
      queueFails = fails
    },
    async begin(asked) {
      const date = dateOf(asked.date, '上课日')
      const division = DIVISIONS.find((d) => d === asked.division)
      if (division === undefined) throw new Refused('学部要写 primary、junior 或 senior')
      const slot = `${date} ${division}`
      if (begun.includes(slot)) throw new Refused('这一格已经是已开课')
      const lesson = await school.db.selectFrom('lessons').select(['id', 'approvedAt'])
        .where('date', '=', date).where('division', '=', division).executeTakeFirst()
      const taught = lesson?.approvedAt ? lesson.id : null
      const classId = await insertClass(school.db, { division, slot: 'morning', classNo: begun.length + 1 })
      await insertSession(school.db, {
        classId, date, slot: 'morning', kind: taught === null ? 'study' : 'lesson', lessonId: taught,
        startsAt: new Date(`${date}T10:00:00+08:00`), endsAt: new Date(`${date}T10:30:00+08:00`),
      })
      begun = [...begun, slot]
    },
    async reset() {
      const next = await openSchool(p.postgresUrl, p.distDir)
      const last = school
      school = next
      queueFails = false
      begun = []
      await last.close()
    },
  }

  function send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  async function control(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
    if (req.method === 'GET' && name === '') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
      return
    }
    if (req.method === 'GET' && name === 'state') return send(res, 200, state())
    const run = Object.hasOwn(controls, name) ? controls[name] : undefined
    if (req.method !== 'POST' || run === undefined) return send(res, 404, { message: '没有这个控制项' })
    // A page of another site cannot send this type without asking first, and is never answered.
    if (req.headers['content-type'] !== 'application/json') return send(res, 415, { message: '请求体要用 application/json' })
    let text = ''
    for await (const chunk of req.setEncoding('utf8')) text += chunk
    try {
      const asked: unknown = JSON.parse(text === '' ? '{}' : text)
      await run(typeof asked === 'object' && asked !== null ? (asked as Asked) : {})
      send(res, 200, state())
    } catch (err) {
      if (err instanceof Refused) send(res, 422, { message: err.message })
      else if (err instanceof SyntaxError) send(res, 400, { message: '请求体不是 JSON' })
      else throw err
    }
  }

  const server = createServer((req, res) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '')
    if (host !== 'localhost' && host !== '127.0.0.1') return send(res, 403, { message: '只能从本机打开' })
    const path = (req.url ?? '/').split('?')[0]!
    if (path === '/') {
      res.writeHead(302, { location: '/control' })
      res.end()
    } else if (path === '/control' || path.startsWith('/control/')) {
      control(req, res, path.slice('/control/'.length)).catch((err: unknown) => {
        console.error(err)
        send(res, 500, { message: '隔离后台出错了，看终端里的说明' })
      })
    } else if (queueFails && path === `${ADMIN_PATH}/api/lessons/queue`) {
      send(res, 503, { error: { code: 'internal', message: '隔离后台让课表读取失败' } })
    } else {
      school.app.routing(req, res)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(p.port, '127.0.0.1', resolve)
  }).catch(async (err: unknown) => {
    await school.close()
    throw err
  })

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await school.close()
    },
  }
}
