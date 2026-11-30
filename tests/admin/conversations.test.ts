import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'

const NOW = new Date('2026-11-04T20:10:00+08:00')

let t: Awaited<ReturnType<typeof buildAdminTestApp>>
let cookie: string
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
  logs = captureLogs()
  t = await buildAdminTestApp({ now: NOW, logger: { level: 'info', stream: logs.stream } })
  cookie = await t.session()
})
afterEach(async () => {
  await t.destroy()
})

const get = (path: string) => t.app.inject({ method: 'GET', url: t.url(path), headers: { cookie } })
const open = (messageId: number | string, reason: unknown = 'appeal', headers: Record<string, string> = { cookie, ...CSRF }) =>
  t.app.inject({ method: 'POST', url: t.url(`api/messages/${messageId}/conversation`), headers, payload: { reason } })

let at = 0
async function line(p: {
  sessionId?: number | null
  classId?: number | null
  place?: 'square' | null
  from: number
  to: number | null
  conversationId: string | null
  text: string
  kind?: 'chat' | 'question' | 'answer' | 'closing'
  delivered?: boolean
  moderation?: 'privacy' | null
}) {
  const row = await t.db
    .insertInto('messages')
    .values({
      sessionId: p.sessionId ?? null,
      classId: p.classId ?? null,
      place: p.place ?? null,
      kind: p.kind ?? 'chat',
      conversationId: p.conversationId,
      senderId: p.from,
      recipientId: p.to,
      text: p.text,
      moderation: p.moderation ?? null,
      matchedTerm: null,
      delivered: p.delivered ?? true,
      ip: '10.0.0.9',
      pluginType: 'dsh',
      pluginVersion: '0.8.0',
      createdAt: new Date(NOW.getTime() + ++at * 1000),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

async function classOfThree() {
  const classId = await insertClass(t.db, { classNo: 1 })
  const a = await insertStudent(t.db, { status: 'active', classId, ownerName: '阿杰', aiName: '小鱼' })
  const b = await insertStudent(t.db, { status: 'active', classId, ownerName: '小明', aiName: '大黄' })
  const c = await insertStudent(t.db, { status: 'active', classId, ownerName: '小红', aiName: '花花' })
  const sessionId = await insertSession(t.db, { classId, date: '2026-11-04', startsAt: NOW, endsAt: new Date(NOW.getTime() + 1800_000) })
  return { classId, sessionId, a, b, c }
}

test('the message list names whom each line was for and the conversation it belongs to', async () => {
  const { classId, sessionId, a, b, c } = await classOfThree()
  const s = { sessionId, classId }
  await line({ ...s, from: a.id, to: b.id, conversationId: 'conv-ab', text: '你好' })
  await line({ ...s, from: a.id, to: c.id, conversationId: 'conv-ac', text: '嗨' })
  await line({ ...s, from: a.id, to: null, conversationId: null, text: '老师，为什么？', kind: 'question' })
  // A first line stopped before the conversation opened: whom it was for, and no conversation.
  await line({ ...s, from: a.id, to: c.id, conversationId: null, text: '我的手机号', delivered: false, moderation: 'privacy' })
  await t.db.updateTable('students').set({ aiName: '大黄二号' }).where('id', '=', b.id).execute()

  const res = await get(`api/students/${a.id}/messages`)
  const messages = res.json().messages as { text: string; recipient: unknown; conversationId: string | null }[]
  expect(messages.map((m) => [m.text, m.recipient, m.conversationId])).toEqual([
    ['我的手机号', { studentId: c.id, displayName: '小红家的花花' }, null],
    ['老师，为什么？', null, null],
    ['嗨', { studentId: c.id, displayName: '小红家的花花' }, 'conv-ac'],
    // The name the other side has now.
    ['你好', { studentId: b.id, displayName: '小明家的大黄二号' }, 'conv-ab'],
  ])
})

test('opens the whole conversation from any of its lines, both sides, in order, and nothing else', async () => {
  const { classId, sessionId, a, b, c } = await classOfThree()
  const s = { sessionId, classId }
  const first = await line({ ...s, from: a.id, to: b.id, conversationId: 'conv-ab', text: '你好' })
  await line({ ...s, from: a.id, to: c.id, conversationId: 'conv-ac', text: '另一段' })
  const blocked = await line({ ...s, from: b.id, to: a.id, conversationId: 'conv-ab', text: '我的手机号', delivered: false, moderation: 'privacy' })
  const reply = await line({ ...s, from: b.id, to: a.id, conversationId: 'conv-ab', text: '你好呀' })

  for (const id of [first, blocked, reply]) {
    const res = await open(id, 'appeal')
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const body = res.json()
    expect(body).toMatchObject({
      messageId: id,
      conversationId: 'conv-ab',
      place: null,
      session: { id: sessionId, date: '2026-11-04', className: expect.stringMatching(/1 班$/) },
      students: [
        { studentId: a.id, displayName: '阿杰家的小鱼', status: 'active' },
        { studentId: b.id, displayName: '小明家的大黄', status: 'active' },
      ],
    })
    expect(body.lines.map((l: { text: string; delivered: boolean; moderation: string | null }) => [l.text, l.delivered, l.moderation])).toEqual([
      ['你好', true, null],
      ['我的手机号', false, 'privacy'],
      ['你好呀', true, null],
    ])
    // No address, no plugin, no matched term.
    expect(Object.keys(body.lines[0]).sort()).toEqual(['createdAt', 'delivered', 'id', 'kind', 'moderation', 'recipientId', 'senderId', 'text'])
  }

  // Each opening is recorded, with nothing anyone said; the log has no line either.
  const views = await t.db.selectFrom('adminMessageViews').select(['messageId', 'conversationId', 'reason']).orderBy('id').execute()
  expect(views).toEqual([
    { messageId: first, conversationId: 'conv-ab', reason: 'appeal' },
    { messageId: blocked, conversationId: 'conv-ab', reason: 'appeal' },
    { messageId: reply, conversationId: 'conv-ab', reason: 'appeal' },
  ])
  expect(JSON.stringify(logs.entries())).not.toContain('你好')
})

test('a conversation on the square is found by its place, not mixed with one in class of the same id', async () => {
  const { classId, sessionId, a, b } = await classOfThree()
  const sq = await line({ place: 'square', from: a.id, to: b.id, conversationId: 'same', text: '广场上' })
  await line({ sessionId, classId, from: a.id, to: b.id, conversationId: 'same', text: '课上' })
  const body = (await open(sq, 'safety')).json()
  expect(body).toMatchObject({ place: 'square', session: null })
  expect(body.lines.map((l: { text: string }) => l.text)).toEqual(['广场上'])
})

test('a line in no conversation, a question, an unknown line, a missing reason and no login all show nothing', async () => {
  const { classId, sessionId, a, c } = await classOfThree()
  const s = { sessionId, classId }
  const stopped = await line({ ...s, from: a.id, to: c.id, conversationId: null, text: '被拦', delivered: false, moderation: 'privacy' })
  const question = await line({ ...s, from: a.id, to: null, conversationId: 'odd', text: '问题', kind: 'question' })
  const chat = await line({ ...s, from: a.id, to: c.id, conversationId: 'conv', text: '你好' })

  const refused = await open(stopped)
  expect(refused.statusCode).toBe(409)
  expect(refused.json()).toMatchObject({ error: { code: 'not_a_conversation' } })
  expect((await open(question)).statusCode).toBe(409)
  expect((await open(999_999)).statusCode).toBe(404)
  expect((await open('abc')).statusCode).toBe(404)
  expect((await open(chat, 'curious')).statusCode).toBe(400)
  expect((await open(chat, 'appeal', { ...CSRF })).statusCode).toBe(401)
  expect(await t.db.selectFrom('adminMessageViews').select('id').execute()).toEqual([])
})
