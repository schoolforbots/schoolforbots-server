import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { sql } from 'kysely'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { registerActivities } from '../../src/club/activities.js'
import { ParentMe, ParentNotLoggedInError } from '../../src/protocol/registration/http.js'
import { ParentPortraits, PortraitRefusedError } from '../../src/protocol/registration/portraits.js'
import type { Picture } from '../../src/registration/portrait-reader.js'
import { clearPortraits } from '../../src/registration/portrait-store.js'
import type { PortraitStatus, StudentStatus } from '../../src/shared/schema.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import {
  admin,
  anyPicture,
  draw,
  goodPng,
  goodWebp,
  handedIn,
  handIn,
  keptOf,
  largeOne,
  outcome,
  parentPage,
  setPortraitsOpen,
  signIn,
  SITE,
  statusesOf,
  takeBack,
  went,
} from '../helpers/portraits.js'

// The pictures parents hand in on the website for the school's group picture: who may, what is kept, taking one back,
// and what becomes of them. Most tests take any file for a good picture; portrait-pictures.test.ts has the real thing.

const MUM = 'mum@example.com'
const LONG_AGO = new Date('2026-10-01T12:00:00+08:00')

let t: Awaited<ReturnType<typeof buildTestApp>>
let mum: string
let school: ReturnType<typeof admin>

async function start(overrides: Parameters<typeof buildTestApp>[0] = {}) {
  t = await buildTestApp({
    pictures: anyPicture(),
    ...overrides,
    config: { httpRateLimitPerMinute: 100_000, codeRouteRateLimitPerMinute: 100_000, ...overrides.config },
  })
  await setPortraitsOpen(t.db, true)
  school = admin(t)
}
const student = (p: Parameters<typeof insertStudent>[1] = {}) => insertStudent(t.db, { email: MUM, status: 'active', createdAt: LONG_AGO, ...p })
const set = (id: number, values: { status?: StudentStatus; liveAnonymous?: boolean; queuedAt?: Date }) =>
  t.db.updateTable('students').set(values).where('id', '=', id).execute()
const minutes = (n: number) => t.clock.advance(n * 60_000)
const onlyStudent = async (cookie = mum) => (await parentPage(t.app, cookie)).students[0]

beforeEach(async () => {
  await start()
  // Signing in needs an email that has registered.
  await student({ status: 'dropped', email: MUM })
  mum = await signIn(t, MUM)
})
afterEach(() => t.destroy())

describe('who may hand one in', () => {
  test('a parent signed in, for a student of theirs in school, in class or suspended', async () => {
    for (const status of ['active', 'suspended'] as const) {
      const { id } = await student({ status })
      expect(outcome(await handIn(t.app, mum, id))).toEqual([201])
      expect(await keptOf(t.db, id)).toEqual([{ id: expect.any(Number), status: 'waiting', files: 4 }])
    }
  })

  test.each(['pending', 'waitlisted', 'dropped', 'expelled'] as const)('not for one who is %s', async (status) => {
    const { id } = await student({ status })
    expect(outcome(await handIn(t.app, mum, id))).toEqual([409, 'portrait_student'])
    expect(await keptOf(t.db, id)).toEqual([])
  })

  test('not past the page: signed out, signed in too long ago, with a student key, for another family, from another site', async () => {
    const { id, key } = await student()
    const { id: other } = await student({ email: 'dad@example.com' })
    const bearer = { authorization: `Bearer ${key}` }
    expect(outcome(await handIn(t.app, undefined, id))).toEqual([401, 'not_logged_in'])
    expect(outcome(await handIn(t.app, undefined, id, { headers: bearer }))).toEqual([401, 'not_logged_in'])
    expect(outcome(await handIn(t.app, mum, other))).toEqual([409, 'portrait_student'])
    expect(outcome(await handIn(t.app, mum, 999_999))).toEqual([409, 'portrait_student'])
    expect(outcome(await handIn(t.app, mum, 'x'))).toEqual([409, 'portrait_student'])
    expect(outcome(await handIn(t.app, mum, id, { headers: { origin: 'https://another-site.example' } }))).toEqual([403, 'forbidden_origin'])
    expect(outcome(await handIn(t.app, mum, id, { headers: { origin: undefined } }))).toEqual([403, 'forbidden_origin'])
    t.clock.advance(31 * 24 * 60 * 60_000)
    expect(outcome(await handIn(t.app, mum, id))).toEqual([401, 'not_logged_in'])
    expect(await t.db.selectFrom('portraits').selectAll().execute()).toEqual([])
  })

  test('not without agreeing, nor while it is closed, nor without a proper key', async () => {
    const { id } = await student()
    for (const agreed of [null, 'false', '']) expect(outcome(await handIn(t.app, mum, id, { agreed }))).toEqual([400, 'portrait_agree'])
    for (const key of ['', 'x', `${randomUUID()}x`]) expect(outcome(await handIn(t.app, mum, id, { key }))).toEqual([400, 'invalid_request'])
    await setPortraitsOpen(t.db, false)
    expect(outcome(await handIn(t.app, mum, id))).toEqual([409, 'portrait_closed'])
    expect(await keptOf(t.db, id)).toEqual([])
  })

  test('the file is the body, and nothing else is', async () => {
    const { id } = await student()
    for (const type of ['image/png', 'application/json', 'multipart/form-data; boundary=x']) {
      expect(outcome(await handIn(t.app, mum, id, { headers: { 'content-type': type } })), type).toEqual([415, 'invalid_request'])
    }
    expect(outcome(await handIn(t.app, mum, id, { file: Buffer.alloc(5 * 1024 * 1024 + 1) }))).toEqual([413, 'payload_too_large'])
    expect(await keptOf(t.db, id)).toEqual([])
    expect(outcome(await handIn(t.app, mum, id, { file: Buffer.alloc(5 * 1024 * 1024) }))).toEqual([201])
  })

  test('a parent signs in with the email in any case', async () => {
    const { id } = await student({ email: 'Mum@Example.com' })
    const picture = await handedIn(t.app, mum, id)
    expect((await onlyStudent()).waiting.id).toBe(picture)
    expect((await largeOne(t.app, mum, picture)).statusCode).toBe(200)
    expect((await takeBack(t.app, mum, picture)).statusCode).toBe(204)
  })
})

describe('the answers a page of the website may read', () => {
  const PATHS = ['/v1/parent/portraits', '/v1/parent/portraits/1', '/v1/parent/portraits/1/image', '/v1/parent/students/1/portraits']

  test.each(PATHS)('%s answers a preflight of the website alone', async (url) => {
    const preflight = (origin: string) =>
      t.app.inject({ method: 'OPTIONS', url, headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
    const res = await preflight(SITE)
    expect(res.statusCode).toBe(204)
    expect(res.headers).toMatchObject({
      'access-control-allow-origin': SITE,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'Content-Type',
    })
    for (const method of ['GET', 'POST', 'DELETE']) expect(res.headers['access-control-allow-methods']).toContain(method)
    const other = await preflight('https://another-site.example')
    expect(other.statusCode).toBe(403)
    expect(other.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('errors too', async () => {
    const { id } = await student()
    const answers = [
      await handIn(t.app, undefined, id),
      await handIn(t.app, mum, id, { agreed: null }),
      await handIn(t.app, mum, id, { headers: { 'content-type': 'image/png' } }),
      await handIn(t.app, mum, id, { file: Buffer.alloc(5 * 1024 * 1024 + 1) }),
      await takeBack(t.app, mum, 1),
      await largeOne(t.app, mum, 1, { origin: SITE }),
    ]
    expect(answers.map((r) => r.statusCode)).toEqual([401, 400, 415, 413, 404, 404])
    for (const r of answers) {
      expect(r.headers['access-control-allow-origin']).toBe(SITE)
      expect(r.headers['access-control-allow-credentials']).toBe('true')
    }
  })
})

describe('sent again', () => {
  test('the same key and file is told it is there, and counts once; the same key with another file is not', async () => {
    const { id } = await student()
    const sent = { file: Buffer.from('one'), key: randomUUID() }
    const picture = await handedIn(t.app, mum, id, sent)
    for (const again of [sent, { ...sent, key: sent.key.toUpperCase() }, { ...sent, agreed: null }]) {
      const res = await handIn(t.app, mum, id, again)
      expect([res.statusCode, res.json()]).toEqual([200, { id: picture }])
    }
    expect(outcome(await handIn(t.app, mum, id, { ...sent, file: Buffer.from('two') }))).toEqual([409, 'portrait_key_reused'])
    expect(await keptOf(t.db, id)).toHaveLength(1)
    expect((await onlyStudent()).left).toBe(4)
    // Whatever became of it since, and closed or not.
    await setPortraitsOpen(t.db, false)
    expect(outcome(await handIn(t.app, mum, id, sent))).toEqual([200])
    expect((await takeBack(t.app, mum, picture)).statusCode).toBe(204)
    expect(outcome(await handIn(t.app, mum, id, sent))).toEqual([200])
    expect(await statusesOf(t.db, id)).toEqual(['withdrawn'])
  })

  test.each(['approve', 'reject'] as const)('its answer lost, and the school did %s it before it is sent again: told it is there, and what became of it', async (act) => {
    const { id } = await student()
    const sent = { file: Buffer.from('one'), key: randomUUID() }
    const picture = await handedIn(t.app, mum, id, sent)
    await school[act](picture)
    for (const open of [true, false]) {
      await setPortraitsOpen(t.db, open)
      const res = await handIn(t.app, mum, id, sent)
      expect([res.statusCode, res.json()]).toEqual([200, { id: picture }])
      expect(await keptOf(t.db, id)).toEqual([act === 'approve' ? { id: picture, status: 'shown', files: 4 } : { id: picture, status: 'rejected', files: 0 }])
      expect(await onlyStudent()).toMatchObject({
        left: 4,
        waiting: null,
        ...(act === 'approve' ? { shown: { id: picture }, ended: [] } : { shown: null, ended: [{ id: picture, result: 'rejected' }] }),
      })
    }
  })

  test('the fifth of the day, its answer lost, is told it is there', async () => {
    const { id } = await student()
    for (let i = 0; i < 4; i++) await handedIn(t.app, mum, id)
    const fifth = { file: Buffer.from('five'), key: randomUUID() }
    const picture = await handedIn(t.app, mum, id, fifth)
    expect((await handIn(t.app, mum, id, fifth)).json()).toEqual({ id: picture })
    // Picked again on a page opened anew: another key.
    expect((await handIn(t.app, mum, id, { file: fifth.file })).json()).toEqual({ id: picture })
    expect(outcome(await handIn(t.app, mum, id))).toEqual([429, 'portrait_daily_limit'])
  })

  test('the file of the one waiting, picked again, is that one', async () => {
    const { id } = await student()
    const picture = await handedIn(t.app, mum, id, { file: Buffer.from('a') })
    const res = await handIn(t.app, mum, id, { file: Buffer.from('a') })
    expect([res.statusCode, res.json()]).toEqual([200, { id: picture }])
    expect(await statusesOf(t.db, id)).toEqual(['waiting'])
    expect((await onlyStudent()).left).toBe(4)
  })

  test('the file of the one shown is that one while none waits, and a new one, in its place, while another does', async () => {
    const { id } = await student()
    const old = await handedIn(t.app, mum, id, { file: Buffer.from('old') })
    await school.approve(old)
    const same = await handIn(t.app, mum, id, { file: Buffer.from('old') })
    expect([same.statusCode, same.json()]).toEqual([200, { id: old }])
    expect(await statusesOf(t.db, id)).toEqual(['shown'])
    expect((await onlyStudent()).left).toBe(4)

    const other = await handedIn(t.app, mum, id, { file: Buffer.from('other') })
    const back = await handedIn(t.app, mum, id, { file: Buffer.from('old') })
    expect(back).not.toBe(old)
    expect(await keptOf(t.db, id)).toEqual([
      { id: old, status: 'shown', files: 4 },
      { id: other, status: 'replaced', files: 0 },
      { id: back, status: 'waiting', files: 4 },
    ])
    expect((await onlyStudent()).left).toBe(2)
  })

  test('the file of the one approved is that one for an anonymous student too', async () => {
    const { id } = await student()
    await set(id, { liveAnonymous: true })
    const picture = await handedIn(t.app, mum, id, { file: Buffer.from('mine') })
    await school.approve(picture)
    const res = await handIn(t.app, mum, id, { file: Buffer.from('mine') })
    expect([res.statusCode, res.json()]).toEqual([200, { id: picture }])
    expect(await keptOf(t.db, id)).toEqual([{ id: picture, status: 'shown', files: 4 }])
    expect(await onlyStudent()).toMatchObject({ anonymous: true, left: 4, waiting: null, shown: { id: picture } })
  })

  test('the file of one that has ended is a new picture', async () => {
    const { id } = await student()
    const first = await handedIn(t.app, mum, id, { file: Buffer.from('a') })
    await school.reject(first)
    expect(await handedIn(t.app, mum, id, { file: Buffer.from('a') })).not.toBe(first)
  })
})

describe('five a day', () => {
  test('counts every one taken, whatever became of it, for each student apart, until midnight in Beijing', async () => {
    const { id } = await student()
    const { id: sister } = await student()
    t.clock.set(new Date('2026-11-02T20:00:00+08:00'))
    const first = await handedIn(t.app, mum, id)
    await takeBack(t.app, mum, first)
    await school.reject(await handedIn(t.app, mum, id))
    await school.approve(await handedIn(t.app, mum, id))
    await handedIn(t.app, mum, id)
    // Not counted: one refused, for whatever reason.
    await handIn(t.app, mum, id, { agreed: null })
    expect((await onlyStudent()).left).toBe(1)
    await handedIn(t.app, mum, id)
    expect((await onlyStudent()).left).toBe(0)
    expect(outcome(await handIn(t.app, mum, id))).toEqual([429, 'portrait_daily_limit'])
    expect(outcome(await handIn(t.app, mum, sister))).toEqual([201])
    t.clock.set(new Date('2026-11-02T23:59:59+08:00'))
    expect(outcome(await handIn(t.app, mum, id))).toEqual([429, 'portrait_daily_limit'])
    t.clock.set(new Date('2026-11-03T00:00:00+08:00'))
    expect((await onlyStudent()).left).toBe(5)
    expect(outcome(await handIn(t.app, mum, id))).toEqual([201])
  })

  test('a picture that is not good enough is not counted, and keeps the one waiting', async () => {
    await t.destroy()
    await start({ pictures: { read: async (file) => (file.length > 40 ? { refused: 'too_short' } : anyPicture().read(file)), close: () => undefined } })
    const { id } = await student()
    mum = await signIn(t, MUM)
    await handedIn(t.app, mum, id)
    const res = await handIn(t.app, mum, id, { file: Buffer.alloc(41) })
    expect(res.statusCode).toBe(422)
    expect(Value.Check(PortraitRefusedError, res.json())).toBe(true)
    expect(res.json().error).toMatchObject({ code: 'portrait_refused', reason: 'too_short', message: expect.stringContaining('400') })
    expect(await statusesOf(t.db, id)).toEqual(['waiting'])
    expect((await onlyStudent()).left).toBe(4)
  })
})

describe('what becomes of a picture', () => {
  test('a new one takes the place of the one waiting', async () => {
    const { id } = await student()
    const first = await handedIn(t.app, mum, id)
    const second = await handedIn(t.app, mum, id)
    expect(await keptOf(t.db, id)).toEqual([{ id: first, status: 'replaced', files: 0 }, { id: second, status: 'waiting', files: 4 }])
    expect((await onlyStudent()).ended).toEqual([])
  })

  test('the one shown stays until a new one is approved, and when it is turned down', async () => {
    const { id } = await student()
    const old = await handedIn(t.app, mum, id)
    await school.approve(old)
    const bad = await handedIn(t.app, mum, id)
    await school.reject(bad)
    expect(await statusesOf(t.db, id)).toEqual(['shown', 'rejected'])
    const good = await handedIn(t.app, mum, id)
    await school.approve(good)
    expect(await keptOf(t.db, id)).toEqual([
      { id: old, status: 'replaced', files: 0 },
      { id: bad, status: 'rejected', files: 0 },
      { id: good, status: 'shown', files: 4 },
    ])
  })

  test('the parent takes back either, or both, open or closed, anonymous or not', async () => {
    for (const closed of [false, true]) {
      await setPortraitsOpen(t.db, true)
      const { id } = await student()
      const shown = await handedIn(t.app, mum, id)
      await school.approve(shown)
      const waiting = await handedIn(t.app, mum, id)
      await setPortraitsOpen(t.db, !closed)
      await set(id, { liveAnonymous: closed })
      expect((await takeBack(t.app, mum, waiting)).statusCode).toBe(204)
      expect(await statusesOf(t.db, id)).toEqual(['shown', 'withdrawn'])
      expect((await takeBack(t.app, mum, shown)).statusCode).toBe(204)
      expect(await keptOf(t.db, id)).toEqual([{ id: shown, status: 'withdrawn', files: 0 }, { id: waiting, status: 'withdrawn', files: 0 }])
      expect(outcome(await takeBack(t.app, mum, shown))).toEqual([409, 'portrait_changed'])
    }
  })

  test('taking back is for the parent, from the website', async () => {
    const { id, key } = await student()
    const { id: others } = await student({ email: 'dad@example.com' })
    const dad = await signIn(t, 'dad@example.com')
    const picture = await handedIn(t.app, mum, id)
    await handedIn(t.app, dad, others)
    expect(outcome(await takeBack(t.app, dad, picture))).toEqual([404, 'not_found'])
    expect(outcome(await takeBack(t.app, undefined, picture))).toEqual([401, 'not_logged_in'])
    expect(outcome(await takeBack(t.app, undefined, picture, { origin: SITE, authorization: `Bearer ${key}` }))).toEqual([401, 'not_logged_in'])
    expect(outcome(await takeBack(t.app, mum, picture, { origin: 'https://another-site.example' }))).toEqual([403, 'forbidden_origin'])
    for (const nothing of [999_999, 0, 'x', '99999999999']) expect(outcome(await takeBack(t.app, mum, nothing))).toEqual([404, 'not_found'])
    expect(await statusesOf(t.db, id)).toEqual(['waiting'])
  })

  test('each change is of the picture that was looked at, or is refused', async () => {
    const { id } = await student()
    const first = await handedIn(t.app, mum, id)
    // Waiting: it cannot be taken off. Replaced: nobody has reviewed it.
    expect(await went(school.remove(first))).toBe('portrait_changed')
    const second = await handedIn(t.app, mum, id)
    for (const act of [school.approve, school.reject, school.remove]) expect(await went(act(first))).toBe('portrait_changed')
    await school.approve(second)
    // Shown: it has been reviewed.
    for (const act of [school.approve, school.reject]) expect(await went(act(second))).toBe('portrait_handled')
    const third = await handedIn(t.app, mum, id)
    // The one shown is taken off, the one waiting stays.
    await school.remove(second)
    expect(await statusesOf(t.db, id)).toEqual(['replaced', 'removed', 'waiting'])
    expect(await went(school.remove(second))).toBe('portrait_changed')
    expect(await went(school.approve(second))).toBe('portrait_handled')
    await school.reject(third)
    for (const act of [school.approve, school.reject]) expect(await went(act(third))).toBe('portrait_handled')
    // Taken back while it waited.
    const fourth = await handedIn(t.app, mum, id)
    await takeBack(t.app, mum, fourth)
    for (const act of [school.approve, school.reject]) expect(await went(act(fourth))).toBe('portrait_changed')
    for (const act of [school.approve, school.reject, school.remove]) expect(await went(act(999_999))).toBe('not_found')
  })

  test('a page behind the times: approved, then taken back; replaced, then taken back', async () => {
    const { id } = await student()
    const old = await handedIn(t.app, mum, id)
    await school.approve(old)
    const next = await handedIn(t.app, mum, id)
    await school.approve(next)
    // The page still has the old one shown.
    expect(outcome(await takeBack(t.app, mum, old))).toEqual([409, 'portrait_changed'])
    expect(await statusesOf(t.db, id)).toEqual(['replaced', 'shown'])
    // The page still has the new one waiting: it goes, and the old one does not come back.
    expect((await takeBack(t.app, mum, next)).statusCode).toBe(204)
    expect(await keptOf(t.db, id)).toEqual([{ id: old, status: 'replaced', files: 0 }, { id: next, status: 'withdrawn', files: 0 }])
  })

  test('while it is closed the school still approves, turns down and takes off', async () => {
    const [a, b, c] = [await student(), await student(), await student()]
    const pictures = [await handedIn(t.app, mum, a.id), await handedIn(t.app, mum, b.id), await handedIn(t.app, mum, c.id)] as const
    await school.approve(pictures[2])
    await setPortraitsOpen(t.db, false)
    await school.approve(pictures[0])
    await school.reject(pictures[1])
    await school.remove(pictures[2])
    expect([...(await statusesOf(t.db, a.id)), ...(await statusesOf(t.db, b.id)), ...(await statusesOf(t.db, c.id))]).toEqual(['shown', 'rejected', 'removed'])
  })

  test.each(['dropped', 'expelled'] as const)('one whose student is %s cannot be approved or turned down', async (status) => {
    const { id } = await student()
    const picture = await handedIn(t.app, mum, id)
    await set(id, { status })
    for (const act of [school.approve, school.reject]) expect(await went(act(picture))).toBe('student_left')
    await clearPortraits(t.db, t.clock.now)
    for (const act of [school.approve, school.reject]) expect(await went(act(picture))).toBe('student_left')
  })

  test('a student moved to another class keeps their pictures, which wait with them', async () => {
    const { id } = await student()
    const shown = await handedIn(t.app, mum, id)
    await school.approve(shown)
    const waiting = await handedIn(t.app, mum, id)
    for (const status of ['pending', 'waitlisted'] as const) {
      await set(id, { status })
      expect(await onlyStudent()).toMatchObject({ studentId: id, assigned: false, waiting: { id: waiting }, shown: { id: shown } })
      for (const act of [school.approve, school.reject]) expect(await went(act(waiting))).toBe('student_unassigned')
      expect(outcome(await handIn(t.app, mum, id))).toEqual([409, 'portrait_student'])
      expect((await largeOne(t.app, mum, waiting)).statusCode).toBe(200)
      expect(await clearPortraits(t.db, t.clock.now)).toBe(0)
    }
    await set(id, { status: 'active' })
    await school.approve(waiting)
    await set(id, { status: 'pending' })
    expect((await takeBack(t.app, mum, waiting)).statusCode).toBe(204)
    // Nothing left to take back: not listed until they are in a class.
    expect((await parentPage(t.app, mum)).students).toEqual([])
  })
})

describe('what the database holds of a picture', () => {
  /** Which of `files` are in any row of any table, as they are, in hex or in base64. */
  async function found(files: Buffer[]): Promise<Buffer[]> {
    const tables = await t.db.introspection.getTables()
    expect(tables.map((table) => table.name)).toContain('portrait_files')
    const rows: string[] = []
    for (const { name } of tables) {
      const { rows: all } = await sql<{ row: string }>`select x::text as row from ${sql.table(name)} as x`.execute(t.db)
      rows.push(...all.map((r) => r.row))
    }
    return files.filter((file) => (['latin1', 'hex', 'base64'] as const).some((as) => rows.some((row) => row.includes(file.toString(as)))))
  }

  test.each<[string, PortraitStatus, (picture: number, studentId: number) => Promise<unknown>]>([
    ['replaced while it waited', 'replaced', (_, id) => handedIn(t.app, mum, id)],
    ['replaced while it was shown', 'replaced', async (picture, id) => {
      await school.approve(picture)
      await school.approve(await handedIn(t.app, mum, id))
    }],
    ['turned down', 'rejected', (picture) => school.reject(picture)],
    ['taken back', 'withdrawn', (picture) => takeBack(t.app, mum, picture)],
    ['taken off', 'removed', async (picture) => {
      await school.approve(picture)
      await school.remove(picture)
    }],
    ['of one who left', 'left', async (_, id) => {
      await set(id, { status: 'dropped' })
      await clearPortraits(t.db, t.clock.now)
    }],
  ])('%s: neither the file the parent sent, which it never held, nor any made of it', async (_name, status, end) => {
    const { id } = await student()
    const file = Buffer.from(`the very file ${randomUUID()}`)
    const made = (await anyPicture().read(file)) as Picture
    const smaller = made.files.map((f) => f.body)
    const picture = await handedIn(t.app, mum, id, { file })
    expect(await found([file])).toEqual([])
    expect(await found(smaller)).toEqual(smaller)
    await end(picture, id)
    expect((await keptOf(t.db, id))[0]).toEqual({ id: picture, status, files: 0 })
    expect(await found([file, ...smaller])).toEqual([])
  })
})

describe('leaving school', () => {
  test('the pictures of those who left are cleared, and nobody else’s', async () => {
    const [stays, drops, expelled] = [await student(), await student(), await student()]
    for (const { id } of [stays, drops, expelled]) {
      await school.approve(await handedIn(t.app, mum, id))
      await handedIn(t.app, mum, id)
    }
    await set(drops.id, { status: 'dropped' })
    await set(expelled.id, { status: 'expelled' })
    expect(await clearPortraits(t.db, t.clock.now)).toBe(4)
    expect((await keptOf(t.db, stays.id)).map((p) => [p.status, p.files])).toEqual([['shown', 4], ['waiting', 4]])
    for (const { id } of [drops, expelled]) expect((await keptOf(t.db, id)).map((p) => [p.status, p.files])).toEqual([['left', 0], ['left', 0]])
    expect(await clearPortraits(t.db, t.clock.now)).toBe(0)
  })

  test('one who comes back through the school’s own routes starts without a picture, cleared before that or not', async () => {
    const { id, key } = await student({ slot: 'evening' })
    const auth = { authorization: `Bearer ${key}` }
    const file = Buffer.from('mine')
    const sent = { file, key: randomUUID() }
    const shown = await handedIn(t.app, mum, id, sent)
    await school.approve(shown)
    const waiting = await handedIn(t.app, mum, id)
    minutes(1)
    expect((await t.app.inject({ method: 'POST', url: '/v1/me/withdraw', headers: auth })).statusCode).toBe(200)
    expect((await parentPage(t.app, mum)).students).toEqual([])
    expect((await largeOne(t.app, mum, shown)).statusCode).toBe(404)
    minutes(1)
    const back = await t.app.inject({ method: 'POST', url: '/v1/me/re-enroll', headers: auth, payload: { schoolRulesVersion: t.schoolRules.current.version } })
    expect(back.statusCode, back.body).toBe(200)
    await set(id, { status: 'active' })

    expect(await onlyStudent()).toMatchObject({ studentId: id, waiting: null, shown: null, ended: [] })
    expect((await largeOne(t.app, mum, shown)).statusCode).toBe(404)
    for (const one of [shown, waiting]) expect(outcome(await takeBack(t.app, mum, one))).toEqual([409, 'portrait_changed'])
    expect(await went(school.approve(waiting))).toBe('student_left')
    expect(await went(school.remove(shown))).toBe('portrait_changed')
    // The old key is of a picture that is gone; the same file is a new picture.
    minutes(1)
    expect(outcome(await handIn(t.app, mum, id, sent))).toEqual([409, 'portrait_key_reused'])
    const again = await handedIn(t.app, mum, id, { file })
    expect(await keptOf(t.db, id)).toEqual([
      { id: shown, status: 'left', files: 0 },
      { id: waiting, status: 'left', files: 0 },
      { id: again, status: 'waiting', files: 4 },
    ])
    expect(await clearPortraits(t.db, t.clock.now)).toBe(0)
  })

  test('the pictures of one who came back before they were cleared are cleared', async () => {
    const { id } = await student()
    await school.approve(await handedIn(t.app, mum, id))
    minutes(1)
    await set(id, { status: 'active', queuedAt: t.clock.now() })
    expect(await clearPortraits(t.db, t.clock.now)).toBe(1)
    expect((await keptOf(t.db, id)).map((p) => [p.status, p.files])).toEqual([['left', 0]])
  })
})

describe('GET /v1/parent/portraits', () => {
  test('every state of a picture, several at once, and what the school wrote', async () => {
    const { id } = await student({ aiName: '小鱼' })
    const page = async () => {
      const body = await parentPage(t.app, mum)
      expect(Value.Check(ParentPortraits, body), JSON.stringify([...Value.Errors(ParentPortraits, body)].slice(0, 3))).toBe(true)
      return body.students[0]
    }
    expect(await parentPage(t.app, mum)).toEqual({
      open: true,
      students: [{ studentId: id, aiName: '小鱼', anonymous: false, assigned: true, left: 5, waiting: null, shown: null, ended: [] }],
    })

    const at = (time: string) => t.clock.set(new Date(`2026-11-03T${time}+08:00`))
    at('09:00')
    const old = await handedIn(t.app, mum, id)
    expect((await page()).waiting).toEqual({ id: old, receivedAt: '2026-11-03T01:00:00.000Z' })
    at('09:10')
    await school.approve(old)
    expect(await page()).toMatchObject({ waiting: null, shown: { id: old, receivedAt: '2026-11-03T01:00:00.000Z', reviewedAt: '2026-11-03T01:10:00.000Z' } })

    // The old one shown, a new one waiting; the new one turned down; the old one taken off as well: both reasons stay.
    at('09:20')
    const next = await handedIn(t.app, mum, id)
    expect(await page()).toMatchObject({ waiting: { id: next }, shown: { id: old }, ended: [] })
    at('09:30')
    await school.reject(next, { reason: 'not_cut_out', note: null })
    const turnedDown = { id: next, result: 'rejected', reason: 'not_cut_out', note: null, at: '2026-11-03T01:30:00.000Z' }
    expect(await page()).toMatchObject({ waiting: null, shown: { id: old }, ended: [turnedDown] })
    at('09:40')
    await school.remove(old, { reason: 'other', note: '有水印' })
    const takenOff = { id: old, result: 'removed', reason: 'other', note: '有水印', at: '2026-11-03T01:40:00.000Z' }
    expect(await page()).toMatchObject({ waiting: null, shown: null, ended: [takenOff, turnedDown] })

    // Until another is handed in; taking that one back is told too, without a reason.
    at('09:50')
    const last = await handedIn(t.app, mum, id)
    expect(await page()).toMatchObject({ waiting: { id: last }, ended: [] })
    await takeBack(t.app, mum, last)
    expect(await page()).toMatchObject({ waiting: null, ended: [{ id: last, result: 'withdrawn', reason: null, note: null }] })
    await set(id, { liveAnonymous: true })
    expect(await page()).toMatchObject({ anonymous: true })
  })

  test('an anonymous student has pictures like any other', async () => {
    const { id } = await student()
    await set(id, { liveAnonymous: true })
    const picture = await handedIn(t.app, mum, id)
    await school.approve(picture)
    expect(await onlyStudent()).toMatchObject({ anonymous: true, shown: { id: picture } })
  })

  test('the parent’s own students in school, by number; none is an empty list', async () => {
    expect((await parentPage(t.app, mum)).students).toEqual([])
    const ids = [(await student()).id, (await student({ status: 'suspended' })).id]
    for (const status of ['pending', 'waitlisted', 'dropped', 'expelled'] as const) await student({ status })
    await student({ email: 'dad@example.com' })
    const { students } = await parentPage(t.app, mum)
    expect(students.map((s: { studentId: number }) => s.studentId)).toEqual(ids)
  })

  test('only for a parent signed in, and never kept by the browser', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/v1/parent/portraits', headers: { origin: SITE } })
    expect(outcome(res)).toEqual([401, 'not_logged_in'])
    const own = await t.app.inject({ method: 'GET', url: '/v1/parent/portraits', headers: { origin: SITE, cookie: mum } })
    expect(own.headers['cache-control']).toBe('no-store')
  })
})

describe('GET /v1/parent/me', () => {
  test('says whether it is open, and whether the parent has a picture to take back', async () => {
    const me = async (cookie?: string) => {
      const res = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { origin: SITE, ...(cookie && { cookie }) } })
      expect(Value.Check(cookie ? ParentMe : ParentNotLoggedInError, res.json())).toBe(true)
      return cookie ? res.json().portraits : res.json().error.portraits
    }
    const { id } = await student()
    expect(await me()).toEqual({ open: true })
    expect(await me(mum)).toEqual({ open: true, kept: false })
    const picture = await handedIn(t.app, mum, id)
    await setPortraitsOpen(t.db, false)
    expect(await me()).toEqual({ open: false })
    expect(await me(mum)).toEqual({ open: false, kept: true })
    await school.approve(picture)
    expect(await me(mum)).toEqual({ open: false, kept: true })
    await set(id, { status: 'pending' })
    expect(await me(mum)).toEqual({ open: false, kept: true })
    await set(id, { status: 'dropped' })
    expect(await me(mum)).toEqual({ open: false, kept: false })
    await set(id, { status: 'active' })
    await takeBack(t.app, mum, picture)
    expect(await me(mum)).toEqual({ open: false, kept: false })
  })
})

describe('the large picture', () => {
  test('is for the parent alone, waiting or shown, whatever keeps it from being shown', async () => {
    const { id, key } = await student()
    await student({ email: 'dad@example.com' })
    const dad = await signIn(t, 'dad@example.com')
    const picture = await handedIn(t.app, mum, id, { file: Buffer.from('mine') })
    const look = async () => {
      const mine = await largeOne(t.app, mum, picture)
      expect([mine.statusCode, mine.headers['content-type'], mine.headers['cache-control'], mine.headers['x-content-type-options']]).toEqual([200, 'image/webp', 'no-store', 'nosniff'])
      expect(mine.body).toMatch(/^0\//)
      expect(outcome(await largeOne(t.app, undefined, picture))).toEqual([401, 'not_logged_in'])
      expect(outcome(await largeOne(t.app, undefined, picture, { authorization: `Bearer ${key}` }))).toEqual([401, 'not_logged_in'])
      expect(outcome(await largeOne(t.app, dad, picture))).toEqual([404, 'not_found'])
    }
    await look()
    await set(id, { liveAnonymous: true })
    await school.approve(picture)
    await look()
    await set(id, { liveAnonymous: false })
    await setPortraitsOpen(t.db, false)
    await look()
    await school.remove(picture)
    expect(outcome(await largeOne(t.app, mum, picture))).toEqual([404, 'not_found'])
  })
})

test('a picture handed in, approved and shown changes nothing a student can ask for', async () => {
  const classId = await insertClass(t.db, { classNo: 1 })
  const { id, key } = await student({ classId, assignedAt: LONG_AGO })
  const club = Fastify()
  registerActivities(club, { db: t.db, config: t.config, clock: t.clock, moderator: exampleModerator() })
  await club.ready()
  const headers = { authorization: `Bearer ${key}` }
  const asked = async () => {
    const answers: Record<string, unknown> = {}
    for (const url of ['/v1/me', '/v1/me/admission', '/v1/me/classmates', '/v1/me/records', '/v1/me/summaries', '/v1/me/broadcasts', '/v1/notices', '/v1/school-calendar', '/v1/next-session', '/v1/school/residents']) {
      const res = await t.app.inject({ method: 'GET', url, headers })
      expect(res.statusCode, url).toBe(200)
      answers[url] = res.json()
    }
    for (const url of ['/v1/me/activities', '/v1/me/activities/walls', '/v1/me/activities/library']) {
      const res = await club.inject({ method: 'GET', url, headers })
      expect(res.statusCode, url).toBe(200)
      answers[url] = res.json()
    }
    return answers
  }
  try {
    // Once before, so what a student is told only once has been.
    await asked()
    const before = await asked()
    const picture = await handedIn(t.app, mum, id)
    expect(await asked()).toEqual(before)
    await school.approve(picture)
    expect(await asked()).toEqual(before)
    await school.remove(picture)
    expect(await asked()).toEqual(before)
  } finally {
    await club.close()
  }
  expect(t.mailer.sent.every((mail) => mail.to === MUM)).toBe(true)
  expect(await t.db.selectFrom('llmCalls').selectAll().execute()).toEqual([])
})

test('through the real reader: good ones are kept, bad ones are not, and the school goes on', async () => {
  await t.destroy()
  await start({ pictures: undefined })
  const { id } = await student()
  mum = await signIn(t, MUM)
  for (const [i, file] of [await goodPng(), await goodWebp()].entries()) {
    const picture = await handedIn(t.app, mum, id, { file })
    expect((await keptOf(t.db, id)).at(-1)).toEqual({ id: picture, status: 'waiting', files: 4 })
    const large = await largeOne(t.app, mum, picture)
    expect(large.rawPayload.subarray(8, 12).toString()).toBe('WEBP')
    expect((await onlyStudent()).left).toBe(4 - i)
  }
  const refused = async (file: Buffer) => (await handIn(t.app, mum, id, { file })).json().error.reason
  expect(await refused(await draw({ width: 600, height: 1000 }).jpeg().toBuffer())).toBe('format')
  expect(await refused((await goodPng(9)).subarray(0, 900))).toBe('broken')
  expect(await statusesOf(t.db, id)).toEqual(['replaced', 'waiting'])
  expect((await t.app.inject('/healthz')).statusCode).toBe(200)
})
