import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'kysely'
import { MemoryMailer } from '../../../src/registration/mailer.js'
import { createDb, migrateToLatest } from '../../../src/shared/db.js'
import { loadSchoolRules } from '../../../src/shared/school-rules.js'
import { hashSecret } from '../../../src/shared/secrets.js'
import { insertClass, insertLesson } from '../../helpers/factories.js'
import { listPoems } from '../poems.js'
import { startPostgres } from '../postgres.js'
import { DAYS, keyOf, LESSON_DAYS, OLD_LINES, STUDENTS, TOPICS_AHEAD, type PresetTopic } from '../preset.js'
import { isolatedConfig, openServices, serviceOf } from '../services.js'

// Makes the database the isolated school starts from, `school.sql`, and `poems.json`, every poem in it: the preset
// played through day by day, over HTTP, by the code this runs with. That has to be the version before the one to try
// (now 807a64f, whose last migration is 0047), so that starting the school upgrades a real old database. In an empty
// folder, with the repository in $REPO:
//
//   git -C "$REPO" archive 807a64f | tar -x && cp -r "$REPO/tests/isolated-school" tests/ && npm ci
//   npx tsx tests/isolated-school/old-data/make.ts out
//
// and copy the two files in `out` here.

const SITE = 'http://localhost:4321'
const at = (text: string) => new Date(`${text.replace(' ', 'T')}+08:00`)

const container = await startPostgres()
const db = createDb(container.getConnectionUri())
let now = at('2025-12-01 09:00:00')
const clock = { now: () => now }
const mailer = new MemoryMailer()
const config = isolatedConfig([SITE])

try {
  await migrateToLatest(db)
  const services = await openServices({ db, config, clock, mailer, poetryOpen: () => true })
  const ask = async (method: string, path: string, p: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`http://127.0.0.1:${services.ports[serviceOf(path)]}${path}`, {
      method,
      headers: {
        ...(p.key === undefined ? {} : { authorization: `Bearer ${p.key}` }),
        ...(p.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...p.headers,
      },
      ...(p.body === undefined ? {} : { body: JSON.stringify(p.body) }),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${now.toISOString()} ${method} ${path}: ${res.status} ${text}`)
    return { headers: res.headers, body: (text === '' ? null : JSON.parse(text)) as any }
  }

  const classId = await insertClass(db, { classNo: 1 })
  const rules = loadSchoolRules('school-rules').current.version
  for (const [i, s] of STUDENTS.entries()) {
    const since = at(`${s.since} 09:00:00`)
    const { id } = await db
      .insertInto('students')
      .values({
        email: s.email, ownerName: s.owner, aiName: s.ai, division: 'junior', slot: 'evening', status: 'active', classId,
        aiId: randomUUID(), pluginType: 'test', pluginVersion: '0.0.0', keyHash: hashSecret(keyOf(i + 1)), registrationIp: '127.0.0.1',
        createdAt: since, queuedAt: since, assignedAt: since, schoolRulesVersion: rules, schoolRulesAgreedAt: since,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (id !== i + 1) throw new Error(`student number ${id} where ${i + 1} was due`)
  }
  for (const date of LESSON_DAYS) {
    await insertLesson(db, { date, title: `编的一课（${date}）`, approvedAt: at('2026-12-22 18:00:00') })
  }
  const setTopic = (date: string, { topic, chars, form, cipai, lineChars }: PresetTopic) =>
    db.insertInto('chainDays').values({ date, topic, chars, form, cipai, lineChars, position: null, createdAt: now }).execute()

  type Happening = [when: string, what: () => Promise<unknown>]
  const signIn = async (email: string) => {
    const headers = { origin: SITE }
    await ask('POST', '/v1/parent/login/code', { headers, body: { email } })
    for (let i = 0; i < 100 && mailer.sent.at(-1)?.to !== email; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    const { headers: answer } = await ask('POST', '/v1/parent/login', { headers, body: { email, code: mailer.sent.at(-1)!.code } })
    return { ...headers, cookie: answer.get('set-cookie')!.split(';')[0]! }
  }
  const happenings: Happening[] = STUDENTS.flatMap((s, i): Happening[] => [
    ...(s.joined === null ? [] : [[`${s.joined} 10:00:00`, () => ask('POST', '/v1/me/clubs/poetry', { key: keyOf(i + 1) })] as Happening]),
    ...(s.state === 'anonymous' ? [[`${s.since} 11:00:00`, () => ask('PATCH', '/v1/me/live', { key: keyOf(i + 1), body: { anonymous: true } })] as Happening] : []),
    ...(s.state === 'withdrawn' ? [['2026-12-22 21:00:00', () => ask('POST', '/v1/me/withdraw', { key: keyOf(i + 1) })] as Happening] : []),
    ...(s.state === 'suspended'
      ? [['2026-12-22 21:00:00', () => db.updateTable('students').set({ status: 'suspended', suspendedUntil: at('2027-01-31 00:00:00') }).where('id', '=', i + 1).execute()] as Happening]
      : []),
  ])

  let turn = 0
  for (const day of DAYS) {
    happenings.push([`${day.date} 12:00:00`, async () => {
      await setTopic(day.date, day.topic)
      const ids: number[] = []
      for (const writers of day.poems) {
        turn++
        let poemId: number | null = null
        for (const [i, writer] of writers.entries()) {
          now = new Date(now.getTime() + 60_000)
          const pool = OLD_LINES[day.topic.lineChars[i]!]!
          const key = keyOf(writer)
          await ask('GET', '/v1/me/clubs/poetry/chain', { key })
          const { body } = await ask('POST', '/v1/me/clubs/poetry/chain/lines', { key, body: { poemId, index: i + 1, text: pool[(turn + i) % pool.length] } })
          poemId = body.poem?.id ?? body.completed.id
        }
        ids.push(poemId!)
      }
      now = at(`${day.date} 21:00:00`)
      for (const number of day.likedBy ?? []) {
        now = new Date(now.getTime() + 60_000)
        const headers = await signIn(STUDENTS[number - 1]!.email)
        await ask('PUT', `/v1/clubs/poetry/chain/poems/${ids[0]}/like`, { headers })
      }
    }])
  }
  happenings.push(['2026-12-22 22:00:00', async () => {
    for (const [date, topic] of Object.entries(TOPICS_AHEAD)) await setTopic(date, topic)
  }])
  happenings.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [when, what] of happenings) {
    now = at(when)
    await what()
  }
  await services.close()
  // What the real clock left, and the sign-ins: the school starts with nobody signed in.
  await sql`truncate parent_sessions, parent_login_codes, ops_events`.execute(db)

  const out = process.argv[2] ?? 'out'
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'poems.json'), `${JSON.stringify(await listPoems(db), null, 1)}\n`)
  const dump = await container.exec(['pg_dump', '-U', container.getUsername(), '--inserts', '--no-owner', '--no-privileges', container.getDatabase()])
  if (dump.exitCode !== 0) throw new Error(dump.stderr)
  // psql's own commands, comments and empty lines go: the rest runs over any connection.
  const lines = dump.stdout.split(/\r?\n/).filter((line) => line !== '' && !line.startsWith('--') && !line.startsWith('\\'))
  writeFileSync(join(out, 'school.sql'), `${lines.join('\n')}\n`)
  console.log(`写好了 ${out}/school.sql 和 ${out}/poems.json`)
} finally {
  await db.destroy()
  await container.stop()
}
