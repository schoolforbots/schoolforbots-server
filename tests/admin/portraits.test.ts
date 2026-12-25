import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { setTimeout as nap } from 'node:timers/promises'
import { afterEach, describe, expect, test } from 'vitest'
import type { PortraitPage, PortraitSwitchView, PortraitView } from '../../src/admin/portraits.js'
import { dropFromSchool } from '../../src/registration/me.js'
import { clearPortraits } from '../../src/registration/portrait-store.js'
import type { AdminRole, StudentStatus } from '../../src/shared/schema.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { exampleConfig } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'
import {
  anyPicture,
  goodPng,
  handedIn,
  handIn,
  keptOf,
  largeOne,
  outcome,
  parentPage,
  setPortraitsOpen,
  signIn,
  statusesOf,
  takeBack,
} from '../helpers/portraits.js'

// 大合照 in the admin: who may use it, the two lists, what the school decides and what the parent reads of it, pictures
// that changed after the page showed them, the switch, and what the records and the logs say. Every change goes through
// the routes, some through two instances of the service on one database.

type School = Awaited<ReturnType<typeof buildAdminTestApp>>
let t: School
afterEach(async () => {
  await t.destroy()
})

/** The school with pictures taken and shown, and no limit on requests that a test would reach. */
async function school(opts: Parameters<typeof buildAdminTestApp>[0] = {}) {
  t = await buildAdminTestApp({
    pictures: anyPicture(),
    config: exampleConfig({ codeRouteRateLimitPerMinute: 100_000, httpRateLimitPerMinute: 100_000 }),
    ...opts,
  })
  await setPortraitsOpen(t.db, true)
  return t.session()
}

const send = (cookie: string, method: string, path: string, payload?: object, by: FastifyInstance = t.app) =>
  by.inject({ method: method as 'GET', url: t.url(`api/${path}`), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

async function read<T>(cookie: string, path: string): Promise<T> {
  const res = await send(cookie, 'GET', path)
  expect(res.statusCode, res.body).toBe(200)
  return res.json<T>()
}

const list = (cookie: string, state: 'waiting' | 'shown', after?: number) =>
  read<PortraitPage>(cookie, `portraits?state=${state}${after === undefined ? '' : `&after=${after}`}`)
const idsOf = (page: { portraits: PortraitView[] }) => page.portraits.map((one) => one.id)

const WHY = { reason: 'not_cut_out' }
const approve = (cookie: string, id: number, by?: FastifyInstance) => send(cookie, 'POST', `portraits/${id}/approve`, undefined, by)
const reject = (cookie: string, id: number, body: object = WHY, by?: FastifyInstance) => send(cookie, 'POST', `portraits/${id}/reject`, body, by)
const remove = (cookie: string, id: number, body: object = WHY, by?: FastifyInstance) => send(cookie, 'POST', `portraits/${id}/remove`, body, by)

/** The code and the words of a refusal; only `ok` of what went through. */
function said(res: { statusCode: number; body: string }): string[] {
  if (res.statusCode === 200) return ['ok']
  const { code, message } = (JSON.parse(res.body) as { error: { code: string; message: string } }).error
  return [code, message]
}

let n = 0
/** A student of `email`, or of a parent of their own. */
async function enrol(more: { email?: string; aiName?: string; status?: StudentStatus } = {}) {
  const email = more.email ?? `parent${++n}@example.com`
  const { id, key } = await insertStudent(t.db, { status: 'active', createdAt: new Date('2026-10-01T12:00:00+08:00'), ...more, email })
  return { id, key, email }
}
/** And the parent signed in. */
async function family(more: Parameters<typeof enrol>[0] = {}) {
  const student = await enrol(more)
  return { ...student, cookie: await signIn(t, student.email) }
}
type Family = Awaited<ReturnType<typeof family>>

const hand = (f: Family) => handedIn(t.app, f.cookie, f.id)
/** One shown, and a new one waiting. */
async function shownAndWaiting(admin: string, f: Family) {
  const old = await hand(f)
  expect(said(await approve(admin, old))).toEqual(['ok'])
  return { old, next: await hand(f) }
}

const setStatus = (id: number, status: StudentStatus) => t.db.updateTable('students').set({ status }).where('id', '=', id).execute()
const leave = (id: number) => t.db.transaction().execute((trx) => dropFromSchool(trx, { id, slot: 'evening' }))

const records = async () =>
  (await t.db.selectFrom('adminActions').selectAll().orderBy('id').execute()).map((row) => ({
    at: row.at.toISOString(),
    account: row.accountName,
    action: row.action,
    target: `${row.targetKind} ${row.targetId}`,
    detail: row.detail,
  }))

/** Those in the group picture as anyone reads it, once what is kept of it has run out. */
async function crowd(): Promise<{ studentId: number; image: string }[]> {
  t.clock.advance(10_000)
  return (await t.app.inject({ method: 'GET', url: '/v1/school/crowd' })).json<{ students: { studentId: number; image: string }[] }>().students
}
const publicPicture = async (token: string) => (await t.app.inject({ method: 'GET', url: `/v1/school/crowd/${token}/320.webp` })).statusCode

describe('who may use it', () => {
  test('the admin alone: every other account, a parent, a student and nobody at all are refused, the picture too', async () => {
    const admin = await school()
    const f = await family()
    const { old, next } = await shownAndWaiting(admin, f)
    const before = await records()
    const all: [string, string, object?][] = [
      ['GET', 'portraits?state=waiting'],
      ['GET', 'portraits?state=shown'],
      ['GET', `portraits/${next}/image`],
      ['GET', `portraits/${old}/image`],
      ['HEAD', `portraits/${next}/image`],
      ['POST', `portraits/${next}/approve`],
      ['POST', `portraits/${next}/reject`, WHY],
      ['POST', `portraits/${old}/remove`, WHY],
      ['GET', 'portraits/switch'],
      ['PUT', 'portraits/switch', { open: false }],
    ]
    const roles: AdminRole[] = ['board', 'ops', 'teach', 'cs', 'maintain']
    for (const held of [...roles.map((role) => [role]), roles]) {
      t.passLoginLimit()
      const cookie = await t.sessionAs(held)
      for (const [method, path, body] of all) {
        const res = await send(cookie, method, path, body)
        expect(res.statusCode, `${held.join()}: ${method} ${path}`).toBe(403)
        if (method !== 'HEAD') expect(outcome(res)).toEqual([403, 'admin_forbidden'])
        expect(res.headers['content-type']).not.toContain('image')
      }
    }
    for (const cookie of ['', f.cookie, `sfb_admin=${f.key}`]) {
      for (const [method, path, body] of all) expect((await send(cookie, method, path, body)).statusCode, `${method} ${path}`).toBe(401)
    }
    const byKey = await t.app.inject({ method: 'GET', url: t.url(`api/portraits/${next}/image`), headers: { authorization: `Bearer ${f.key}` } })
    expect(outcome(byKey)).toEqual([401, 'admin_login_required'])
    // A form of another site's cannot send the header the pages do.
    const elsewhere = await t.app.inject({ method: 'POST', url: t.url(`api/portraits/${next}/approve`), headers: { cookie: admin } })
    expect(outcome(elsewhere)).toEqual([403, 'admin_csrf'])

    // Nothing refused was done, or recorded as if it were.
    expect((await keptOf(t.db, f.id)).map((one) => one.status)).toEqual(['shown', 'waiting'])
    expect(await read<PortraitSwitchView>(admin, 'portraits/switch')).toMatchObject({ open: true })
    expect(await records()).toEqual(before)
  })

  test('its switch is not among those maintenance may change', async () => {
    await school()
    const maintain = await t.sessionAs(['maintain'])
    const { switches } = await read<{ switches: { name: string }[] }>(maintain, 'switches')
    expect(switches.map((one) => one.name)).not.toContain('portraits')
    expect(outcome(await send(maintain, 'PUT', 'switches/portraits', { on: false }))).toEqual([404, 'not_found'])
  })
})

describe('the lists', () => {
  test('the first handed in first, with whose it is and whether it would replace one; nothing of the parent', async () => {
    const admin = await school()
    expect(await list(admin, 'waiting')).toEqual({ portraits: [], nextAfter: null, totals: { waiting: 0, shown: 0 } })
    const a = await family({ aiName: '<b>小鱼</b>"' })
    const b = await family({ aiName: '团子' })
    const { old, next } = await shownAndWaiting(admin, b)
    t.clock.advance(60_000)
    const first = await hand(a)
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', b.id).execute()

    const waiting = await list(admin, 'waiting')
    expect(waiting).toEqual({
      portraits: [
        { id: next, studentId: b.id, aiName: '团子', receivedAt: expect.any(String), reviewedAt: null, anonymous: true, hasOther: true },
        { id: first, studentId: a.id, aiName: '<b>小鱼</b>"', receivedAt: t.clock.now().toISOString(), reviewedAt: null, anonymous: false, hasOther: false },
      ],
      nextAfter: null,
      totals: { waiting: 2, shown: 1 },
    })
    const shown = await list(admin, 'shown')
    expect(shown.portraits).toEqual([
      { id: old, studentId: b.id, aiName: '团子', receivedAt: expect.any(String), reviewedAt: expect.any(String), anonymous: true, hasOther: true },
    ])
    expect(JSON.stringify([waiting, shown])).not.toMatch(/example\.com|主人/)
    for (const query of ['', '?state=ended', '?state=waiting&after=x', '?state=waiting&after=-1']) {
      expect((await send(admin, 'GET', `portraits${query}`)).statusCode, query).toBe(400)
    }
  })

  test('a hundred waiting are each read once, though some are handled and more handed in meanwhile', async () => {
    const admin = await school()
    const students: Family[] = []
    const { cookie, email } = await family()
    for (let i = 0; i < 101; i++) students.push({ ...(await enrol({ email })), cookie })
    const ids: number[] = []
    for (const [i, one] of students.slice(0, 100).entries()) {
      // Some of the same moment, so the time alone does not order them.
      if (i % 3 === 0) t.clock.advance(1000)
      ids.push(await hand(one))
    }

    const read: number[] = []
    let page = await list(admin, 'waiting')
    expect(page.totals.waiting).toBe(100)
    let late = 0
    for (let pages = 1; ; pages++) {
      read.push(...idsOf(page))
      if (page.nextAfter === null) {
        expect(pages).toBe(5)
        break
      }
      expect(page.portraits).toHaveLength(20)
      if (pages === 1) {
        // The one the page ended at, one before it, one still to come; and a new one.
        for (const id of [ids[19]!, ids[3]!]) expect(said(await approve(admin, id))).toEqual(['ok'])
        expect(said(await reject(admin, ids[50]!))).toEqual(['ok'])
        t.clock.advance(1000)
        late = await hand(students[100]!)
      }
      if (pages === 2) expect(outcome(await takeBack(t.app, cookie, ids[39]!))).toEqual([204])
      page = await list(admin, 'waiting', page.nextAfter)
    }
    expect(read).toEqual([...ids.filter((id) => id !== ids[50]), late])
    expect(page.totals).toEqual({ waiting: 97, shown: 2 })
  }, 60_000)

  test('a student who left, or waits for a class, is in neither; one back in a class is in both again', async () => {
    const admin = await school()
    const both = async () => [(await list(admin, 'waiting')).portraits, (await list(admin, 'shown')).portraits].map((l) => l.map((one) => one.studentId))
    const f = await family()
    const { old, next } = await shownAndWaiting(admin, f)
    expect(await both()).toEqual([[f.id], [f.id]])
    await setStatus(f.id, 'suspended')
    expect(await both()).toEqual([[f.id], [f.id]])

    await setStatus(f.id, 'pending')
    expect(await both()).toEqual([[], []])
    expect((await list(admin, 'waiting')).totals).toEqual({ waiting: 0, shown: 0 })
    // A page opened before still shows them, and can decide nothing.
    for (const id of [old, next]) expect((await send(admin, 'GET', `portraits/${id}/image`)).statusCode).toBe(200)
    for (const res of [await approve(admin, next), await reject(admin, next)]) {
      expect(said(res)).toEqual(['student_unassigned', '这名学生正在等分班，分好班再审。'])
    }
    await setStatus(f.id, 'active')
    expect(await both()).toEqual([[f.id], [f.id]])
    expect((await keptOf(t.db, f.id)).map((one) => one.files)).toEqual([4, 4])

    for (const status of ['dropped', 'expelled'] as const) {
      await setStatus(f.id, status)
      expect(await both()).toEqual([[], []])
      for (const id of [old, next]) expect(outcome(await send(admin, 'GET', `portraits/${id}/image`))).toEqual([404, 'not_found'])
    }
  })

  test('the picture is the large one, which nothing may keep; an ended one is gone', async () => {
    const admin = await school({ pictures: undefined })
    const f = await family()
    const id = await handedIn(t.app, f.cookie, f.id, { file: await goodPng() })
    const res = await send(admin, 'GET', `portraits/${id}/image`)
    expect(res.statusCode).toBe(200)
    expect(res.headers).toMatchObject({ 'content-type': 'image/webp', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    expect(res.headers).not.toHaveProperty('etag')
    expect(res.rawPayload.equals((await largeOne(t.app, f.cookie, id)).rawPayload)).toBe(true)
    expect(said(await reject(admin, id))).toEqual(['ok'])
    for (const path of [String(id), '999999', '0', 'x', '99999999999']) {
      const gone = await send(admin, 'GET', `portraits/${path}/image`)
      expect(outcome(gone), path).toEqual([404, 'not_found'])
      expect(gone.headers['cache-control']).toBe('no-store')
    }
  })
})

describe('turning down and taking off', () => {
  const REASONS = ['real_person', 'unsuitable', 'not_cut_out', 'infringement', 'other']
  const HUNDRED = '字'.repeat(98) + '𠮷😀'

  test.each(['reject', 'remove'] as const)('%s: each reason, which the parent reads as it was written', async (how) => {
    const admin = await school()
    const f = await family()
    const decide = how === 'reject' ? reject : remove
    const result = how === 'reject' ? 'rejected' : 'removed'
    for (const [i, reason] of REASONS.entries()) {
      const id = await hand(f)
      if (how === 'remove') expect(said(await approve(admin, id))).toEqual(['ok'])
      const note = [undefined, '  <b>"请换一张"</b> & \'别的\'\r\n第二行  ', '   ', undefined, HUNDRED][i]
      expect(said(await decide(admin, id, note === undefined ? { reason } : { reason, note }))).toEqual(['ok'])
      const { ended, waiting, shown } = (await parentPage(t.app, f.cookie)).students[0]
      expect([waiting, shown]).toEqual([null, null])
      expect(ended).toEqual([{ id, result, reason, note: [null, '<b>"请换一张"</b> & \'别的\'\n第二行', null, null, HUNDRED][i], at: t.clock.now().toISOString() }])
    }
    expect((await keptOf(t.db, f.id)).every((one) => one.status === result && one.files === 0)).toBe(true)
  })

  test('without a reason, 其他 without words, or more than a hundred of them: refused, and nothing changes', async () => {
    const admin = await school()
    const { old, next } = await shownAndWaiting(admin, await family())
    const before = await records()
    const bad: [object, string][] = [
      [{ reason: 'other' }, '选“其他”时要写说明。'],
      [{ reason: 'other', note: ' \n ' }, '选“其他”时要写说明。'],
      [{ reason: 'other', note: HUNDRED + '一' }, '说明最多 100 个字。'],
      [{ reason: 'unsuitable', note: '字'.repeat(101) }, '说明最多 100 个字。'],
      [{ reason: 'other', note: 'a\u0000b' }, '说明里有不能显示的字符，请删掉后再试。'],
      [{ reason: 'ugly' }, expect.any(String) as string],
      [{ reason: null }, expect.any(String) as string],
      [{ note: '没有原因' }, expect.any(String) as string],
      [{}, expect.any(String) as string],
    ]
    for (const [body, words] of bad) {
      for (const res of [await reject(admin, next, body), await remove(admin, old, body)]) {
        expect(res.statusCode).toBe(400)
        expect(said(res), JSON.stringify(body)).toEqual(['invalid_request', words])
      }
    }
    expect((await list(admin, 'waiting')).totals).toEqual({ waiting: 1, shown: 1 })
    expect(await records()).toEqual(before)
    for (const path of ['999999', 'x', '0']) expect(outcome(await approve(admin, path as unknown as number))).toEqual([404, 'not_found'])
  })
})

describe('a picture that changed after the page showed it', () => {
  const REPLACED = '图片已变化：家长换了一张新图，这张不用再审。请刷新列表，看新的那张。'
  const TAKEN_BACK = '图片已变化：家长把这张图撤回了。这次操作没有生效。'
  const SWAPPED = '图片已变化：这名学生的新图已经通过并换上，现在展示的是新图。这次操作没有生效。'
  const TAKEN_OFF = '图片已变化：这张图已经被取下了，不用再操作。'
  const HANDLED = '这张图已经处理过了，请刷新后再看。'
  const LEFT = '这名学生已经离校，不能再审这张图。'

  test('the page is told which: another handed in, taken back, handled by somebody else, or the student gone', async () => {
    const admin = await school()
    const other = await t.another()
    const decisions = [approve, (cookie: string, id: number, by?: FastifyInstance) => reject(cookie, id, WHY, by)]
    for (const decide of decisions) {
      const f = await family()
      const first = await hand(f)
      const second = await hand(f)
      const replaced = await decide(admin, first, other)
      expect(said(replaced)).toEqual(['portrait_changed', REPLACED])
      expect(replaced.json()).toMatchObject({ error: { became: 'replaced' } })
      expect(outcome(await takeBack(t.app, f.cookie, second))).toEqual([204])
      expect(said(await decide(admin, second, other))).toEqual(['portrait_changed', TAKEN_BACK])
      expect(await statusesOf(t.db, f.id)).toEqual(['replaced', 'withdrawn'])

      for (const theirs of decisions) {
        const third = await hand(await family())
        expect(said(await theirs(admin, third, other))).toEqual(['ok'])
        expect(said(await decide(admin, third))).toEqual(['portrait_handled', HANDLED])
      }

      const gone = await family()
      const last = await hand(gone)
      await leave(gone.id)
      expect(said(await decide(admin, last, other))).toEqual(['student_left', LEFT])
      expect(await clearPortraits(t.db, t.clock.now)).toBe(1)
      expect(said(await decide(admin, last, other))).toEqual(['student_left', LEFT])
      await setStatus(gone.id, 'expelled')
      expect(said(await decide(admin, last))).toEqual(['student_left', LEFT])
    }
  })

  test('taking off the old one: the new one that took its place stays, and one waiting stays too', async () => {
    const admin = await school()
    const other = await t.another()
    const f = await family()
    const { old, next } = await shownAndWaiting(admin, f)
    expect(said(await approve(admin, next, other))).toEqual(['ok'])
    const late = await remove(admin, old)
    expect(said(late)).toEqual(['portrait_changed', SWAPPED])
    expect(late.json()).toMatchObject({ error: { became: 'replaced' } })
    expect(await statusesOf(t.db, f.id)).toEqual(['replaced', 'shown'])

    const third = await hand(f)
    expect(said(await remove(admin, next, WHY, other))).toEqual(['ok'])
    expect(said(await remove(admin, next))).toEqual(['portrait_changed', TAKEN_OFF])
    expect(await keptOf(t.db, f.id)).toMatchObject([{ status: 'replaced', files: 0 }, { status: 'removed', files: 0 }, { id: third, status: 'waiting', files: 4 }])
    expect(idsOf(await list(admin, 'waiting'))).toEqual([third])

    expect(said(await approve(admin, third))).toEqual(['ok'])
    expect(outcome(await takeBack(t.app, f.cookie, third))).toEqual([204])
    expect(said(await remove(admin, third, WHY, other))).toEqual(['portrait_changed', TAKEN_BACK])

    const gone = await family()
    const last = await hand(gone)
    await approve(admin, last)
    await leave(gone.id)
    await clearPortraits(t.db, t.clock.now)
    expect(said(await remove(admin, last))).toEqual(['portrait_changed', '图片已变化：这名学生已经离校，图已经删掉了。'])
  })

  const ROUNDS = 16
  /** The two at once, through the two instances, each a little ahead in half of the rounds; a record for each that went through. */
  async function race(
    setup: (admin: string, f: Family) => Promise<{ old: number; next: number }>,
    one: (admin: string, p: { old: number; next: number }) => Promise<{ statusCode: number; body: string }>,
    two: (admin: string, p: { old: number; next: number }, other: FastifyInstance, f: Family) => Promise<{ statusCode: number; body: string }>,
    twoIsAdmin: boolean,
    check: (r: { one: string; two: string; status: Record<'old' | 'next', string | undefined> }) => void,
  ) {
    const admin = await school()
    const other = await t.another()
    for (let round = 0; round < ROUNDS; round++) {
      const f = await family()
      const p = await setup(admin, f)
      const before = (await records()).length
      const late = nap(Math.random() * 4)
      const [a, b] = await Promise.all([
        (round % 2 === 0 ? Promise.resolve() : late).then(() => one(admin, p)),
        (round % 2 === 0 ? late : Promise.resolve()).then(() => two(admin, p, other, f)),
      ])
      const kept = await keptOf(t.db, f.id)
      for (const { status, files } of kept) expect(files).toBe(status === 'waiting' || status === 'shown' ? 4 : 0)
      const went = { one: a.statusCode < 300 ? 'ok' : said(a)[0]!, two: b.statusCode < 300 ? 'ok' : said(b)[0]! }
      const of = (id: number) => kept.find((k) => k.id === id)?.status
      check({ ...went, status: { old: of(p.old), next: of(p.next) } })
      expect((await records()).length - before).toBe(Number(went.one === 'ok') + Number(twoIsAdmin && went.two === 'ok'))
    }
  }
  const waitingOnly = async (_admin: string, f: Family) => ({ old: 0, next: await hand(f) })

  test('at once, one admin approves and another turns it down: the first one counts, and is the one recorded', async () => {
    await race(waitingOnly, (admin, p) => approve(admin, p.next), (admin, p, other) => reject(admin, p.next, WHY, other), true, ({ one, two, status }) => {
      expect([one, two].sort()).toEqual(['ok', 'portrait_handled'])
      expect(status.next).toBe(one === 'ok' ? 'shown' : 'rejected')
    })
  }, 60_000)

  test('at once, the parent takes it back: it is gone', async () => {
    await race(waitingOnly, (admin, p) => approve(admin, p.next), (_admin, p, other, f) => takeBack(other, f.cookie, p.next), false, ({ one, two, status }) => {
      expect(two).toBe('ok')
      expect(['ok', 'portrait_changed']).toContain(one)
      expect(status.next).toBe('withdrawn')
    })
  }, 60_000)

  test('at once, the parent hands in another: the one nobody looked at is not shown', async () => {
    await race(waitingOnly, (admin, p) => approve(admin, p.next), (_admin, _p, other, f) => handIn(other, f.cookie, f.id), false, ({ one, two, status }) => {
      expect(two).toBe('ok')
      expect([one, status.next]).toEqual(one === 'ok' ? ['ok', 'shown'] : ['portrait_changed', 'replaced'])
    })
  }, 60_000)

  test('at once, one admin takes the old one off and another approves the new one: the new one is shown', async () => {
    await race(shownAndWaiting, (admin, p) => remove(admin, p.old), (admin, p, other) => approve(admin, p.next, other), true, ({ one, two, status }) => {
      expect([two, status.next]).toEqual(['ok', 'shown'])
      expect([one, status.old]).toEqual(one === 'ok' ? ['ok', 'removed'] : ['portrait_changed', 'replaced'])
    })
  }, 60_000)

  test('at once, the student leaves: nothing of them is shown', async () => {
    const admin = await school()
    for (let round = 0; round < ROUNDS; round++) {
      const f = await family()
      const id = await hand(f)
      const [res] = await Promise.all([approve(admin, id), nap(Math.random() * 4).then(() => leave(f.id))])
      expect(['ok', 'student_left']).toContain(said(res)[0])
      expect((await list(admin, 'shown')).portraits).toEqual([])
    }
  }, 60_000)
})

describe('the switch, and what is shown', () => {
  test('closed until it is first opened; what it already is changes and records nothing', async () => {
    const admin = await school()
    await t.db.deleteFrom('switches').execute()
    expect(await read(admin, 'portraits/switch')).toEqual({ open: false, changedAt: null })
    expect((await send(admin, 'PUT', 'portraits/switch', { open: false })).json()).toEqual({ open: false, changedAt: null })
    expect(await records()).toEqual([])
    const at = t.clock.now().toISOString()
    expect((await send(admin, 'PUT', 'portraits/switch', { open: true })).json()).toEqual({ open: true, changedAt: at })
    t.clock.advance(60_000)
    expect((await send(admin, 'PUT', 'portraits/switch', { open: true })).json()).toEqual({ open: true, changedAt: at })
    expect((await records()).map((one) => one.action)).toEqual(['open_portraits'])
    for (const body of [{}, { open: 'true' }, { open: null }, { on: true }]) expect((await send(admin, 'PUT', 'portraits/switch', body)).statusCode).toBe(400)
  })

  test('closed, all three decisions are still made; what was approved is shown once it is open, and taken off is gone', async () => {
    const admin = await school()
    const families: Family[] = []
    for (let i = 0; i < 8; i++) families.push(await family())
    const ids: number[] = []
    for (const f of families) ids.push(await hand(f))
    expect(said(await send(admin, 'PUT', 'portraits/switch', { open: false }))).toEqual(['ok'])
    expect(outcome(await handIn(t.app, families[0]!.cookie, families[0]!.id))).toEqual([409, 'portrait_closed'])

    for (const id of ids.slice(0, 7)) expect(said(await approve(admin, id))).toEqual(['ok'])
    expect(said(await reject(admin, ids[7]!))).toEqual(['ok'])
    expect(said(await remove(admin, ids[6]!))).toEqual(['ok'])
    expect(await crowd()).toEqual([])

    expect(said(await send(admin, 'PUT', 'portraits/switch', { open: true }))).toEqual(['ok'])
    const shown = await crowd()
    expect(shown.map((one) => one.studentId).sort((a, b) => a - b)).toEqual(families.slice(0, 6).map((f) => f.id))
    const seventh = await hand(families[6]!)
    expect(said(await approve(admin, seventh))).toEqual(['ok'])
    const all = await crowd()
    expect(all).toHaveLength(7)

    // Taken off: out of the group picture and its address dead when that is next read, ten seconds on.
    const { image } = all.find((one) => one.studentId === families[0]!.id)!
    expect(await publicPicture(image)).toBe(200)
    expect(said(await remove(admin, ids[0]!))).toEqual(['ok'])
    expect((await crowd()).map((one) => one.studentId)).not.toContain(families[0]!.id)
    expect(await publicPicture(image)).toBe(404)

    expect(said(await send(admin, 'PUT', 'portraits/switch', { open: false }))).toEqual(['ok'])
    expect(await crowd()).toEqual([])
    expect(await publicPicture(all[1]!.image)).toBe(404)
  })
})

describe('the records', () => {
  test('each of the five says when and which account, and of a picture whose it is; never the words written', async () => {
    const admin = await school()
    const f = await family()
    const second = await family()
    const expected: object[] = []
    const does = async (action: string, target: string, detail: object, work: Promise<{ statusCode: number; body: string }>) => {
      expect(said(await work)).toEqual(['ok'])
      expected.push({ at: t.clock.now().toISOString(), account: 'admin', action, target, detail })
      t.clock.advance(61_000)
    }
    await does('close_portraits', 'portraits switch', {}, send(admin, 'PUT', 'portraits/switch', { open: false }))
    await does('open_portraits', 'portraits switch', {}, send(admin, 'PUT', 'portraits/switch', { open: true }))
    const a = await hand(f)
    await does('approve_portrait', `student ${f.id}`, { portraitId: a }, approve(admin, a))
    const b = await hand(second)
    await does('reject_portrait', `student ${second.id}`, { portraitId: b, reason: 'other' }, reject(admin, b, { reason: 'other', note: '写给家长的话' }))
    await does('remove_portrait', `student ${f.id}`, { portraitId: a, reason: 'infringement' }, remove(admin, a, { reason: 'infringement', note: '写给家长的话' }))
    expect(await records()).toEqual(expected)

    const { actions } = await read<{ actions: { text: string; target: object; account: string }[] }>(admin, 'actions')
    expect(actions.map((one) => one.text)).toEqual(['取下了学生的形象图', '没通过学生的形象图', '通过了学生的形象图', '打开了首页大合照', '关闭了首页大合照'])
    expect(actions[0]!.target).toEqual({ kind: 'student', id: String(f.id) })
    expect(JSON.stringify(actions)).not.toMatch(/写给家长的话|example\.com/)
  })

  test('what cannot be recorded is not done, and the log has nothing of the picture or the words', async () => {
    const logs = captureLogs()
    const admin = await school({ logger: { level: 'info', stream: logs.stream } })
    const f = await family()
    const { old, next } = await shownAndWaiting(admin, f)
    const state = async () => [await keptOf(t.db, f.id), await records(), await read(admin, 'portraits/switch'), await parentPage(t.app, f.cookie)]
    const before = await state()
    const { sha256, token } = await t.db.selectFrom('portraits').select(['sha256', 'token']).where('id', '=', old).executeTakeFirstOrThrow()

    // First the record cannot be saved, then the picture's own change.
    for (const [table, check, code] of [['admin_actions', 'false', '23514'], ['portraits', "status in ('waiting', 'left')", '23514']] as const) {
      await sql.raw(`alter table ${table} add constraint refuse_all check (${check}) not valid`).execute(t.db)
      const words = { reason: 'other', note: '写给家长的话' }
      const all = [await approve(admin, next), await reject(admin, next, words), await remove(admin, old, words)]
      if (table === 'admin_actions') all.push(await send(admin, 'PUT', 'portraits/switch', { open: false }))
      for (const res of all) expect(outcome(res)).toEqual([500, 'internal_error'])
      await sql.raw(`alter table ${table} drop constraint refuse_all`).execute(t.db)
      expect(await state()).toEqual(before)
      const errors = logs.entries().filter((entry) => entry.level === 50)
      expect(errors.splice(-all.length).map((entry) => entry.err)).toEqual(all.map(() => expect.objectContaining({ type: 'PortraitFailure', code, table })))
    }
    const log = JSON.stringify(logs.entries())
    for (const text of ['写给家长的话', sha256, token!, f.email, 'Failing row']) expect(log).not.toContain(text)

    // And with nothing in the way, it all goes through.
    expect(said(await remove(admin, old))).toEqual(['ok'])
    expect(said(await approve(admin, next))).toEqual(['ok'])
  })
})

test('nothing a student can ask for says that their picture was looked at, shown, turned down or taken off', async () => {
  const admin = await school()
  const at = new Date('2026-10-01T12:00:00+08:00')
  const classId = await insertClass(t.db, { classNo: 1 })
  const { id, key } = await insertStudent(t.db, { email: 'mum@example.com', status: 'active', createdAt: at, classId, assignedAt: at })
  const f: Family = { id, key, email: 'mum@example.com', cookie: await signIn(t, 'mum@example.com') }
  const urls = ['/v1/me', '/v1/me/admission', '/v1/me/classmates', '/v1/me/records', '/v1/me/summaries', '/v1/me/broadcasts', '/v1/notices', '/v1/school-calendar', '/v1/next-session', '/v1/school/residents']
  const asked = async () => {
    const answers: Record<string, unknown> = {}
    for (const url of urls) {
      const res = await t.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } })
      expect(res.statusCode, url).toBe(200)
      answers[url] = res.json()
    }
    return answers
  }
  // Once before, so what a student is told only once has been.
  await asked()
  const before = await asked()
  const { old, next } = await shownAndWaiting(admin, f)
  expect(await asked()).toEqual(before)
  expect(said(await remove(admin, old, { reason: 'other', note: '看不清' }))).toEqual(['ok'])
  expect(said(await reject(admin, next))).toEqual(['ok'])
  expect(await asked()).toEqual(before)
})
