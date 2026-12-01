import { afterEach, describe, expect, test } from 'vitest'
import { sql } from 'kysely'
import { maskEmail, maskIp } from '../../src/admin/actions.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'

// The masks on a student's email and the addresses, the admin's way to the whole of them, and the record of what the
// accounts did that touches a person.

const NOW = new Date('2026-12-02T12:00:00+08:00')

let t: Awaited<ReturnType<typeof buildAdminTestApp>> | undefined
afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const send = (cookie: string, method: string, path: string, payload?: object) =>
  t!.app.inject({ method: method as 'GET', url: t!.url(path), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

describe('the masks', () => {
  test('keep the start of an email and its domain, and an address but its last part', () => {
    expect(maskEmail('owner12@example.com')).toBe('ow***@example.com')
    expect(maskEmail('xm@example.com')).toBe('x***@example.com')
    expect(maskEmail('a@qq.com')).toBe('a***@qq.com')
    expect(maskEmail('not-an-email')).toBe('***')
    expect(maskIp('203.0.113.7')).toBe('203.0.113.*')
    expect(maskIp('::ffff:198.51.100.20')).toBe('198.51.100.*')
    expect(maskIp('2001:db8:85a3:0:0:8a2e:370:7334')).toBe('2001:db8:85a3:*')
  })
})

describe('the record', () => {
  test('the admin sees the whole email or address only by asking, and each asking is recorded', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const { id } = await insertStudent(t.db, { email: 'owner12@example.com' })

    expect((await send(admin, 'GET', `api/students/${id}`)).json()).toMatchObject({ email: 'ow***@example.com', registrationIp: '127.0.0.*' })
    const email = await send(admin, 'POST', `api/students/${id}/reveal`, { field: 'email' })
    expect([email.statusCode, email.json(), email.headers['cache-control']]).toEqual([200, { value: 'owner12@example.com' }, 'no-store'])
    expect((await send(admin, 'POST', `api/students/${id}/reveal`, { field: 'registrationIp' })).json()).toEqual({ value: '127.0.0.1' })
    expect((await send(admin, 'POST', `api/students/${id}/reveal`, { field: 'aiId' })).statusCode).toBe(400)
    expect((await send(admin, 'POST', 'api/students/99999/reveal', { field: 'email' })).statusCode).toBe(404)

    const rows = await t.db.selectFrom('adminActions').selectAll().orderBy('id').execute()
    expect(rows.map((r) => [r.accountName, r.action, r.targetKind, r.targetId])).toEqual([
      ['admin', 'reveal_email', 'student', String(id)],
      ['admin', 'reveal_registration_ip', 'student', String(id)],
    ])
    expect(JSON.stringify(rows)).not.toContain('owner12@')
  })

  test('customer service sees the masks, and cannot ask for the whole', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const cs = await t.sessionAs(['cs'], 'cs1')
    const { id } = await insertStudent(t.db, { email: 'owner12@example.com' })
    const found = await send(cs, 'GET', `api/students?q=${encodeURIComponent('owner12@example.com')}`)
    expect(found.json().students[0].email).toBe('ow***@example.com')
    expect((await send(cs, 'POST', `api/students/${id}/reveal`, { field: 'email' })).statusCode).toBe(403)
  })

  test('records who gave back the tries, who punished, who opened a conversation, and whose address was shown', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const cs = await t.sessionAs(['cs'], 'cs1')
    const classId = await insertClass(t.db, { classNo: 1 })
    const sessionId = await insertSession(t.db, { classId, date: '2026-12-02', startsAt: NOW, endsAt: new Date(NOW.getTime() + 3_600_000) })
    const a = await insertStudent(t.db, { status: 'active', classId })
    const b = await insertStudent(t.db, { status: 'active', classId })
    const message = await t.db
      .insertInto('messages')
      .values({ sessionId, classId, senderId: a.id, recipientId: b.id, kind: 'chat', text: '你好', delivered: true, moderation: null, matchedTerm: null, ip: '198.51.100.20', pluginType: 'test', pluginVersion: '1', createdAt: NOW, conversationId: 'c0ffee12-3456', place: null })
      .returning('id')
      .executeTakeFirstOrThrow()

    await send(cs, 'POST', `api/students/${a.id}/intro-attempts`)
    await send(cs, 'POST', `api/messages/${message.id}/conversation`, { reason: 'appeal' })
    await send(admin, 'POST', `api/students/${a.id}/suspend`, { days: 3 })
    const ip = await send(admin, 'POST', `api/messages/${message.id}/ip`)
    expect(ip.json()).toEqual({ ip: '198.51.100.20' })
    const messages = (await send(admin, 'GET', `api/students/${a.id}/messages`)).json().messages
    expect(messages[0].ip).toBe('198.51.100.*')

    const listed = await send(admin, 'GET', 'api/actions')
    expect(listed.json().actions.map((r: { account: string; text: string; target: { kind: string } }) => [r.account, r.text, r.target.kind])).toEqual([
      ['admin', '看了一条消息的完整 IP', 'message'],
      ['admin', '手动停课', 'student'],
      ['cs1', '查看了完整私聊', 'message'],
      ['cs1', '恢复了交介绍的次数', 'student'],
    ])
    expect(listed.body).not.toContain('198.51.100.20')
    expect(listed.body).not.toContain('你好')

    // One account's, on asking.
    const mine = (await send(admin, 'GET', 'api/actions?account=cs1')).json().actions
    expect(mine).toHaveLength(2)
    // The record is the admin's alone.
    expect((await send(cs, 'GET', 'api/actions')).statusCode).toBe(403)
  })

  test('a page at a time, newest first', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const { id } = await insertStudent(t.db)
    for (let i = 0; i < 55; i++) await send(admin, 'POST', `api/students/${id}/reveal`, { field: 'email' })
    const first = (await send(admin, 'GET', 'api/actions')).json()
    expect(first.actions).toHaveLength(50)
    const second = (await send(admin, 'GET', `api/actions?before=${first.nextBefore}`)).json()
    expect([second.actions.length, second.nextBefore]).toEqual([5, null])
    expect((await send(admin, 'GET', 'api/actions?before=abc')).statusCode).toBe(400)
  })
})

describe('an action and its record', () => {
  test('are written together: a record that cannot be written leaves the student as they were', async () => {
    t = await buildAdminTestApp({ now: NOW })
    const admin = await t.session()
    const { id } = await insertStudent(t.db, { status: 'active' })
    // The record's table refuses every row, as a failing write would.
    await t.db.schema.alterTable('admin_actions').addCheckConstraint('refuse_all', sql`false`).execute()

    expect((await send(admin, 'POST', `api/students/${id}/suspend`, { days: 3 })).statusCode).toBe(500)
    expect((await send(admin, 'POST', `api/students/${id}/withdraw`)).statusCode).toBe(500)
    const row = await t.db.selectFrom('students').select(['status', 'suspendedUntil']).where('id', '=', id).executeTakeFirstOrThrow()
    expect(row).toEqual({ status: 'active', suspendedUntil: null })
    expect(await t.db.selectFrom('disciplineRecords').select('id').where('studentId', '=', id).execute()).toEqual([])
  })
})
