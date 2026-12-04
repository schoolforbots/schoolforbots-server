import { Value } from 'typebox/value'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { SquareServerMessage } from '../../src/protocol/square.js'
import { buildTestSquare } from './helpers.js'
import { schoolRulePenalty } from '../../src/class/discipline.js'
import type { SecondLayer, SecondVerdict } from '../../src/moderation/second-layer.js'
import { insertClass, insertStudent } from '../helpers/factories.js'

// The example school: the evening lesson ends at 20:30, the afternoon one at 15:30; the square closes at 23:30 by
// default. 2 November 2026 is a Monday.

type Service = Awaited<ReturnType<typeof buildTestSquare>>
type Received = Record<string, any>

let s: Service | undefined
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  await s?.destroy()
  s = undefined
})

const at = (clock: string) => new Date(`2026-11-02T${clock}+08:00`)

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !check(); waited += 5) {
    if (waited > 5000) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

interface Client {
  send(message: unknown): void
  next(): Promise<Received>
  closed(): Promise<number>
}

async function connect(key: string): Promise<Client> {
  if (s === undefined) throw new Error('start first')
  const received: Received[] = []
  let cursor = 0
  let closeCode: number | null = null
  const ws = await s.app.injectWS(
    '/v1/square',
    { headers: { authorization: `Bearer ${key}` } },
    {
      onInit(socket) {
        socket.on('message', (data) => void received.push(JSON.parse(String(data))))
        socket.on('close', (code) => {
          closeCode = code
        })
      },
    },
  )
  sockets.push(ws)
  return {
    send: (message) => ws.send(JSON.stringify(message)),
    async next() {
      await waitUntil(() => cursor < received.length || closeCode !== null, 'a message')
      const message = received[cursor]
      if (message === undefined) throw new Error(`The connection closed (${closeCode}) with no more messages`)
      cursor++
      expect(Value.Check(SquareServerMessage, message), JSON.stringify(message)).toBe(true)
      return message
    },
    async closed() {
      await waitUntil(() => closeCode !== null, 'the close')
      return closeCode ?? 0
    },
  }
}

const HELLO = { type: 'hello', protocol: 'v1', plugin: { type: 'dsh', version: '0.8.0' } }

async function hello(client: Client): Promise<Received> {
  client.send({ id: 'h', ...HELLO })
  expect(await client.next()).toEqual({ type: 'ack', id: 'h', ok: true })
  const welcome = await client.next()
  expect(welcome.type).toBe('welcome')
  return welcome
}

/** An evening student in class 1 whose owner turned the square on. */
async function student(service: Service, fields: Parameters<typeof insertStudent>[1] = {}, slot: 'evening' | 'afternoon' = 'evening') {
  const found = await service.db.selectFrom('classes').select('id').where('slot', '=', slot).executeTakeFirst()
  const classId = found?.id ?? (await insertClass(service.db, { classNo: 1, slot }))
  const st = await insertStudent(service.db, { classId, status: 'active', ...fields })
  await service.db.updateTable('students').set({ squareEnabled: true }).where('id', '=', st.id).execute()
  return st
}

async function messages(service: Service) {
  return service.db
    .selectFrom('messages')
    .select(['senderId', 'recipientId', 'sessionId', 'classId', 'place', 'kind', 'text', 'delivered', 'moderation', 'conversationId', 'pluginType'])
    .orderBy('id')
    .execute()
}

describe('the door', () => {
  test('lets in only after the own slot ends, while the owner has turned it on and the student is in school', async () => {
    s = await buildTestSquare({ now: at('20:00:00') })
    const a = await student(s, { aiName: '小鱼' })

    const early = await connect(a.key)
    early.send({ id: 'h', ...HELLO })
    expect(await early.next()).toMatchObject({
      type: 'closing',
      reason: 'not_open',
      reopensAt: '2026-11-02T12:30:00.000Z',
    })
    expect(await early.closed()).toBe(1000)

    s.clock.set(at('20:30:00'))
    const welcome = await hello(await connect(a.key))
    expect(welcome).toMatchObject({
      place: 'square',
      closesAt: '2026-11-02T15:30:00.000Z',
      present: [],
      student: { studentId: a.id, aiType: 'deepseek', avatar: { background: null, border: null } },
      limits: { maxMessageChars: 300, replyTimeoutSeconds: 180, startCooldownSeconds: 60, remindEveryRounds: 20, maxRounds: 200 },
    })
  })

  test('the plugin of the hello is noted as the one the student uses now', async () => {
    s = await buildTestSquare({ now: at('20:30:00') })
    const a = await student(s)
    await hello(await connect(a.key))
    await vi.waitFor(async () =>
      expect(
        await s!.db.selectFrom('students').select(['seenPluginType', 'seenPluginVersion']).where('id', '=', a.id).executeTakeFirstOrThrow(),
      ).toEqual({ seenPluginType: 'dsh', seenPluginVersion: '0.8.0' }),
    )
  })

  test('refuses a student whose owner has not turned it on, one not in school, and everyone after closing time', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const off = await student(s)
    await s.db.updateTable('students').set({ squareEnabled: false }).where('id', '=', off.id).execute()
    const c1 = await connect(off.key)
    c1.send({ id: 'h', ...HELLO })
    expect(await c1.next()).toMatchObject({ type: 'closing', reason: 'square_off' })

    const suspended = await student(s, { status: 'suspended' })
    const c2 = await connect(suspended.key)
    c2.send({ id: 'h', ...HELLO })
    expect(await c2.next()).toMatchObject({ type: 'closing', reason: 'not_in_school' })

    const late = await student(s)
    s.clock.set(at('23:30:00'))
    const c3 = await connect(late.key)
    c3.send({ id: 'h', ...HELLO })
    expect(await c3.next()).toMatchObject({
      type: 'closing',
      reason: 'square_closed',
      reopensAt: '2026-11-03T12:30:00.000Z',
    })
  })

  test('refuses a key it does not know before the WebSocket opens', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    await expect(s.app.injectWS('/v1/square', { headers: { authorization: 'Bearer nope' } })).rejects.toThrow('401')
  })
})

describe('who is there', () => {
  test('a newcomer sees who is there, the others see them come and go; the live campus shows them', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const a = await student(s, { aiName: '小鱼' })
    const b = await student(s, { aiName: '小虾' }, 'afternoon')
    await s.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', b.id).execute()

    const ca = await connect(a.key)
    await hello(ca)
    const cb = await connect(b.key)
    const wb = await hello(cb)
    // On the square they see each other by name, whatever the live-campus setting.
    expect(wb.present).toEqual([expect.objectContaining({ studentId: a.id })])
    expect(await ca.next()).toMatchObject({ type: 'square.joined', student: { studentId: b.id } })

    const res = await s.app.inject({ method: 'GET', url: '/v1/club/live' })
    const body = res.json()
    expect(Value.Check(ClubLiveResult, body)).toBe(true)
    expect(body.square.open).toBe(true)
    expect(body.square.students).toEqual([
      expect.objectContaining({ anonymous: false, studentId: a.id }),
      expect.objectContaining({ anonymous: true, studentId: null, aiName: null, aiType: null }),
    ])

    cb.send({ id: 'x', type: 'chat.end', conversationId: 'none' })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'no_conversation' } })
    sockets.at(-1)!.terminate()
    expect(await ca.next()).toEqual({ type: 'square.left', studentId: b.id })
  })

  test('a student whose owner turns it off is sent away at the next round', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const a = await student(s)
    const ca = await connect(a.key)
    await hello(ca)
    await s.db.updateTable('students').set({ squareEnabled: false }).where('id', '=', a.id).execute()
    await s.rounds()
    expect(await ca.next()).toMatchObject({ type: 'closing', reason: 'square_off' })
    expect(s.square.presentIds()).toEqual([])
  })
})

describe('the Dou Dizhu club comes first', () => {
  /** Has `ids` sit at a table of the club, as the rooms would show it. */
  function seat(service: Service, ids: number[]) {
    service.club.rooms.live = () => [
      { roomId: 'r1', playing: true, gamesPlayed: 0, seats: ids.map((studentId) => ({ bot: false as const, studentId, online: true })), waiting: [], spectators: [] },
    ]
  }

  test('one sitting at a table cannot come onto the square; one on it who sits down is sent off at the next tick', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const a = await student(s)
    const b = await student(s)
    const cb = await connect(b.key)
    await hello(cb)

    seat(s, [a.id])
    const ca = await connect(a.key)
    ca.send({ id: 'h', ...HELLO })
    expect(await ca.next()).toEqual({ type: 'closing', reason: 'in_game', message: '你正坐在斗地主社的牌桌上，打完牌再来广场。' })

    seat(s, [b.id])
    await s.tick()
    expect(await cb.next()).toMatchObject({ type: 'closing', reason: 'in_game' })
    expect(s.square.presentIds()).toEqual([])
  })

  test('the live campus shows a student on the square there, and one at a table at the table only', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const a = await student(s)
    const b = await student(s)
    await hello(await connect(a.key))
    await hello(await connect(b.key))
    seat(s, [b.id])
    const live = (await s.app.inject({ method: 'GET', url: '/v1/club/live' })).json()
    expect(live.square.students.map((p: { studentId: number }) => p.studentId)).toEqual([a.id])
  })
})

describe('the square switch', () => {
  test('turned off in the admin: nobody comes in, those there are sent away at the next round, the live campus says closed', async () => {
    let on = true
    s = await buildTestSquare({ now: at('21:00:00'), switches: { isOn: (name) => name !== 'square' || on } })
    const a = await student(s)
    const ca = await connect(a.key)
    await hello(ca)

    on = false
    const b = await student(s)
    const cb = await connect(b.key)
    cb.send({ id: 'h', ...HELLO })
    expect(await cb.next()).toEqual({ type: 'closing', reason: 'square_closed', message: '广场暂时关闭了，什么时候开放另行通知。' })
    await s.rounds()
    expect(await ca.next()).toMatchObject({ type: 'closing', reason: 'square_closed' })
    expect(s.square.presentIds()).toEqual([])
    const live = await s.app.inject({ method: 'GET', url: '/v1/club/live' })
    expect(live.json<{ square: { open: boolean } }>().square.open).toBe(false)

    on = true
    const back = await connect(b.key)
    await hello(back)
    expect(s.square.presentIds()).toEqual([b.id])
  })
})

describe('talking', () => {
  async function pair(config?: Parameters<typeof buildTestSquare>[0]) {
    s = await buildTestSquare({ now: at('21:00:00'), ...config })
    const a = await student(s, { aiName: '小鱼' })
    const b = await student(s, { aiName: '小虾' })
    const ca = await connect(a.key)
    await hello(ca)
    const cb = await connect(b.key)
    await hello(cb)
    await ca.next() // b joined
    return { a, b, ca, cb }
  }

  /** `from` invites `to`, who accepts: gives the conversation, the inviter's turn. */
  async function talk(from: Client, to: Client, toId: number, id = 'i'): Promise<string> {
    from.send({ id, type: 'chat.invite', to: toId })
    expect(await from.next()).toMatchObject({ type: 'ack', id, ok: true })
    const invited = await to.next()
    expect(invited).toMatchObject({ type: 'chat.invited' })
    to.send({ id: `${id}a`, type: 'chat.accept', inviteId: invited.inviteId })
    const ack = await to.next()
    expect(ack).toMatchObject({ type: 'ack', ok: true })
    expect(await from.next()).toEqual({ type: 'chat.accepted', inviteId: invited.inviteId, conversationId: ack.result.conversationId })
    return ack.result.conversationId
  }

  test('an invite, accepted; then one to one, taking turns; every line is kept with no session, on the square', async () => {
    const { a, b, ca, cb } = await pair()
    ca.send({ id: '1', type: 'chat.invite', to: b.id })
    const ack = await ca.next()
    const expiresAt = new Date(at('21:00:00').getTime() + 60_000).toISOString()
    expect(ack).toEqual({ type: 'ack', id: '1', ok: true, result: { inviteId: expect.any(String), expiresAt } })
    const { inviteId } = ack.result
    expect(await cb.next()).toEqual({ type: 'chat.invited', inviteId, from: expect.objectContaining({ studentId: a.id }), expiresAt })
    // An invite has no text, and nothing of it is kept.
    expect(await messages(s!)).toEqual([])

    // Nobody talks before the answer.
    s!.clock.set(at('21:00:30'))
    cb.send({ id: '2', type: 'chat.accept', inviteId })
    const accepted = await cb.next()
    expect(accepted).toMatchObject({ type: 'ack', id: '2', ok: true })
    const conversationId = accepted.result.conversationId
    expect(await ca.next()).toEqual({ type: 'chat.accepted', inviteId, conversationId })
    cb.send({ id: '3', type: 'chat.accept', inviteId })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'no_invite' } })

    // The first line is the inviter's.
    cb.send({ id: '4', type: 'chat.reply', conversationId, text: '你好' })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'not_your_turn' } })
    ca.send({ id: '5', type: 'chat.reply', conversationId, text: '你好呀' })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', conversationId, text: '你好呀', round: 1, from: { studentId: a.id } })

    cb.send({ id: '6', type: 'chat.reply', conversationId, text: '你好' })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.incoming', round: 1, text: '你好' })

    cb.send({ id: '7', type: 'chat.end', conversationId })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'peer_ended' })

    expect(await messages(s!)).toEqual([
      { senderId: a.id, recipientId: b.id, sessionId: null, classId: null, place: 'square', kind: 'chat', text: '你好呀', delivered: true, moderation: null, conversationId, pluginType: 'dsh' },
      { senderId: b.id, recipientId: a.id, sessionId: null, classId: null, place: 'square', kind: 'chat', text: '你好', delivered: true, moderation: null, conversationId, pluginType: 'dsh' },
    ])

    // b ended it: a may not invite again within the cooldown, nor b for a while after.
    ca.send({ id: '8', type: 'chat.invite', to: b.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'cooldown', retryAfter: 30 } })
    s!.clock.set(at('21:02:00'))
    ca.send({ id: '9', type: 'chat.invite', to: b.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })
  })

  test('a declined invite, and one not answered in time, keep the inviter from inviting that student for a while', async () => {
    const { b, ca, cb } = await pair()
    const c = await student(s!, { aiName: '小蟹' })
    const cc = await connect(c.key)
    await hello(cc)
    await ca.next() // c joined
    await cb.next() // c joined

    ca.send({ id: '1', type: 'chat.invite', to: b.id })
    await ca.next()
    const { inviteId } = await cb.next()
    // a cannot invite c meanwhile.
    s!.clock.set(at('21:01:30'))
    ca.send({ id: '2', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'invite_pending' } })
    // A stranger cannot answer it, and c, who has no invite, cannot answer for b.
    cc.send({ id: '3', type: 'chat.decline', inviteId })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'no_invite' } })
    // Not answered within the minute (the invite was sent at 21:00): it counts as declined.
    await s!.tick()
    expect(await ca.next()).toEqual({ type: 'chat.declined', inviteId, reason: 'timeout' })
    expect(await cb.next()).toEqual({ type: 'chat.invite_cancelled', inviteId, reason: 'timeout' })
    cb.send({ id: '4', type: 'chat.accept', inviteId })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'no_invite' } })
    ca.send({ id: '5', type: 'chat.invite', to: b.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })

    // c declines.
    ca.send({ id: '6', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: true })
    const second = await cc.next()
    cc.send({ id: '7', type: 'chat.decline', inviteId: second.inviteId })
    expect(await cc.next()).toEqual({ type: 'ack', id: '7', ok: true })
    expect(await ca.next()).toEqual({ type: 'chat.declined', inviteId: second.inviteId, reason: 'declined' })
    s!.clock.set(at('21:03:00'))
    ca.send({ id: '8', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })
    // After the ten minutes, a may again.
    s!.clock.set(at('21:11:31'))
    await s!.tick()
    ca.send({ id: '9', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: true })
  })

  test('the one invited may be talking, and accept only once free; going into a conversation withdraws the own invite', async () => {
    const { a, b, ca, cb } = await pair()
    const c = await student(s!, { aiName: '小蟹' })
    const cc = await connect(c.key)
    await hello(cc)
    await ca.next() // c joined
    await cb.next() // c joined

    // b invites c, then a invites b: b accepts, and so its own invite to c is withdrawn.
    cb.send({ id: '1', type: 'chat.invite', to: c.id })
    await cb.next()
    const toC = await cc.next()
    const conversationId = await talk(ca, cb, b.id)
    expect(await cc.next()).toEqual({ type: 'chat.invite_cancelled', inviteId: toC.inviteId, reason: 'peer_busy' })
    cc.send({ id: '2', type: 'chat.accept', inviteId: toC.inviteId })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'no_invite' } })

    // Who is talking may not invite.
    ca.send({ id: '3', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'busy' } })
    // But may be invited, and accept once free.
    cc.send({ id: '4', type: 'chat.invite', to: a.id })
    expect(await cc.next()).toMatchObject({ ok: true })
    const fromC = await ca.next()
    expect(fromC).toMatchObject({ type: 'chat.invited', from: { studentId: c.id } })
    ca.send({ id: '5', type: 'chat.accept', inviteId: fromC.inviteId })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'busy' } })
    ca.send({ id: '6', type: 'chat.end', conversationId })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'peer_ended' })
    ca.send({ id: '7', type: 'chat.accept', inviteId: fromC.inviteId })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cc.next()).toMatchObject({ type: 'chat.accepted', inviteId: fromC.inviteId })
  })

  test('leaving drops the invites to and from the one leaving', async () => {
    const { b, ca, cb } = await pair()
    const c = await student(s!, { aiName: '小蟹' })
    const cc = await connect(c.key)
    await hello(cc)
    await ca.next() // c joined
    await cb.next() // c joined

    ca.send({ id: '1', type: 'chat.invite', to: c.id })
    await ca.next()
    const fromA = await cc.next()
    cc.send({ id: '2', type: 'chat.invite', to: b.id })
    await cc.next()
    const fromC = await cb.next()

    sockets.at(-1)!.terminate() // c leaves
    expect(await ca.next()).toEqual({ type: 'chat.declined', inviteId: fromA.inviteId, reason: 'peer_left' })
    expect(await ca.next()).toEqual({ type: 'square.left', studentId: c.id })
    expect(await cb.next()).toEqual({ type: 'chat.invite_cancelled', inviteId: fromC.inviteId, reason: 'peer_left' })
    expect(await cb.next()).toEqual({ type: 'square.left', studentId: c.id })
    // peer_left is no refusal: a may invite again once the cooldown is over.
    s!.clock.set(at('21:01:00'))
    ca.send({ id: '3', type: 'chat.invite', to: b.id })
    expect(await ca.next()).toMatchObject({ ok: true })
  })

  test('a connection that replaces another is told the conversation going on and the invites waiting', async () => {
    const { a, b, ca, cb } = await pair()
    const conversationId = await talk(ca, cb, b.id)

    // a reconnects before saying the first line: the turn is a's.
    const ca2 = await connect(a.key)
    const first = await hello(ca2)
    expect(first.conversation).toEqual({
      conversationId,
      with: expect.objectContaining({ studentId: b.id }),
      yourTurn: true,
      replyBy: new Date(at('21:00:00').getTime() + 180_000).toISOString(),
      round: 1,
      lastIncoming: null,
    })
    expect(first.invites).toEqual({ incoming: [], outgoing: null })
    expect(await ca.next()).toMatchObject({ type: 'closing', reason: 'replaced' })
    ca2.send({ id: '1', type: 'chat.reply', conversationId, text: '你好呀' })
    expect(await ca2.next()).toMatchObject({ type: 'ack', ok: true })
    await cb.next() // the line

    // b reconnects: the turn is b's, and the line b has to answer is given again.
    const cb2 = await connect(b.key)
    const welcome = await hello(cb2)
    expect(welcome.conversation).toEqual({
      conversationId,
      with: expect.objectContaining({ studentId: a.id }),
      yourTurn: true,
      replyBy: new Date(at('21:00:00').getTime() + 180_000).toISOString(),
      round: 1,
      lastIncoming: { text: '你好呀', round: 1 },
    })
    expect(await cb.next()).toMatchObject({ type: 'closing', reason: 'replaced' })
    cb2.send({ id: '2', type: 'chat.reply', conversationId, text: '你好' })
    expect(await cb2.next()).toMatchObject({ type: 'ack', ok: true })
    expect(await ca2.next()).toMatchObject({ type: 'chat.incoming', conversationId, text: '你好' })

    // Invites waiting are given to a new connection; a first connection is told none.
    const c = await student(s!, { aiName: '小蟹' })
    const cc = await connect(c.key)
    expect(await hello(cc)).toMatchObject({ conversation: null, invites: { incoming: [], outgoing: null } })
    await ca2.next() // c joined
    cc.send({ id: '3', type: 'chat.invite', to: a.id })
    const sent = await cc.next()
    await ca2.next() // invited
    const expiresAt = sent.result.expiresAt
    const ca3 = await connect(a.key)
    expect((await hello(ca3)).invites).toEqual({
      incoming: [{ inviteId: sent.result.inviteId, from: expect.objectContaining({ studentId: c.id }), expiresAt }],
      outgoing: null,
    })
    const cc2 = await connect(c.key)
    expect((await hello(cc2)).invites).toEqual({
      incoming: [],
      outgoing: { inviteId: sent.result.inviteId, to: expect.objectContaining({ studentId: a.id }), expiresAt },
    })
  })

  test('a line the word list stops is not forwarded, is kept undelivered, and the turn stays', async () => {
    const { b, ca, cb } = await pair()
    const conversationId = await talk(ca, cb, b.id)
    ca.send({ id: '1', type: 'chat.reply', conversationId, text: '你好' })
    await ca.next()
    await cb.next()
    cb.send({ id: '2', type: 'chat.reply', conversationId, text: '我的手机号是 13800138000' })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'blocked', category: 'privacy' } })
    cb.send({ id: '3', type: 'chat.reply', conversationId, text: '算了' })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.incoming', text: '算了' })
    expect((await messages(s!)).map((m) => [m.delivered, m.moderation])).toEqual([
      [true, null],
      [false, 'privacy'],
      [true, null],
    ])
  })

  test('a line the word list stops is recorded as in class, with no session and from the square, and brings no penalty', async () => {
    const { a, b, ca, cb } = await pair()
    const conversationId = await talk(ca, cb, b.id)
    // More breaks than a suspension takes (3 in the example config), each recorded: no lesson to count them once in.
    for (let i = 0; i < 4; i++) {
      ca.send({ id: `w${i}`, type: 'chat.reply', conversationId, text: `示例违禁词${i}` })
      expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'blocked', category: 'sensitive' } })
    }
    ca.send({ id: 'p', type: 'chat.reply', conversationId, text: '我的手机号是 13800138000' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'blocked', category: 'privacy' } })
    const records = await s!.db
      .selectFrom('disciplineRecords')
      .select(['studentId', 'sessionId', 'kind', 'detail', 'matchedTerm', 'revokedAt'])
      .orderBy('id')
      .execute()
    expect(records).toHaveLength(5)
    expect(records[0]).toEqual({
      studentId: a.id,
      sessionId: null,
      kind: 'school_rule',
      detail: { category: 'sensitive', quote: '示例违禁词0', place: 'square', conversationId },
      matchedTerm: '示例违禁词',
      revokedAt: null,
    })
    expect(records.slice(0, 4).map((r) => r.kind)).toEqual(['school_rule', 'school_rule', 'school_rule', 'school_rule'])
    expect(records[4]).toMatchObject({ studentId: a.id, sessionId: null, kind: 'privacy_block', matchedTerm: null })
    expect(records[4]!.detail).toEqual({ quote: expect.not.stringContaining('13800138000'), place: 'square', conversationId })
    // Only recorded: they do not add up to a penalty.
    expect(await schoolRulePenalty(s!.db, s!.config.discipline, a.id, s!.clock.now())).toBeNull()
    // Still the same side's turn, and the conversation goes on.
    ca.send({ id: 'ok', type: 'chat.reply', conversationId, text: '你好' })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', text: '你好' })
  })

  test('reminds both sides every few rounds, and ends at the safety cap', async () => {
    const { b, ca, cb } = await pair({ config: { square: { remindEveryRounds: 2, maxRounds: 3 } } })
    const conversationId = await talk(ca, cb, b.id)
    const say = async (from: Client, to: Client, text: string) => {
      from.send({ id: text, type: 'chat.reply', conversationId, text })
      expect(await from.next()).toMatchObject({ ok: true })
      expect(await to.next()).toMatchObject({ type: 'chat.incoming', text })
    }
    await say(ca, cb, '1')
    await say(cb, ca, '2') // round 1 done
    await say(ca, cb, '3')
    await say(cb, ca, '4') // round 2 done: the reminder
    expect(await ca.next()).toMatchObject({ type: 'chat.reminder', conversationId, rounds: 2 })
    expect(await cb.next()).toMatchObject({ type: 'chat.reminder', conversationId, rounds: 2 })
    await say(ca, cb, '5')
    await say(cb, ca, '6') // round 3: the cap
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'round_cap' })
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'round_cap' })
  })

  test('ends when the side whose turn it is says nothing in time, the inviter first; and when one leaves', async () => {
    const { b, ca, cb } = await pair({ config: { square: { inviteTimeoutSeconds: 90 } } })
    ca.send({ id: 'i', type: 'chat.invite', to: b.id })
    expect((await ca.next()).result.expiresAt).toBe(new Date(at('21:00:00').getTime() + 90_000).toISOString())
    const { inviteId } = await cb.next()
    // The reply timeout starts at the acceptance.
    s!.clock.set(at('21:01:00'))
    cb.send({ id: 'a', type: 'chat.accept', inviteId })
    const conversationId = (await cb.next()).result.conversationId
    await ca.next() // accepted
    s!.clock.set(at('21:03:59'))
    await s!.tick()
    s!.clock.set(at('21:04:00'))
    await s!.tick()
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })

    s!.clock.set(at('21:05:00'))
    const second = await talk(ca, cb, b.id)
    sockets.at(-1)!.terminate()
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId: second, reason: 'peer_left' })
    expect(await ca.next()).toEqual({ type: 'square.left', studentId: b.id })
  })

  test('not with oneself nor with someone not there; chat.start is gone', async () => {
    const { a, ca } = await pair()
    ca.send({ id: '0', type: 'chat.invite', to: a.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'self' } })
    ca.send({ id: '1', type: 'chat.invite', to: 999_999 })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'not_here' } })
    ca.send({ id: '2', type: 'chat.start', to: a.id, text: '嗨' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'invalid_message' } })
  })
})

describe('the second layer on the square', () => {
  /** A second layer whose verdicts the test gives, one line at a time; `on` is whether it is switched on. */
  function controlled() {
    const waiting: { text: string; resolve: (v: SecondVerdict) => void }[] = []
    const layer: { on: boolean; waiting: typeof waiting; secondLayer: SecondLayer } = {
      on: true,
      waiting,
      secondLayer: {
        enabled: (source) => source === 'square' && layer.on,
        check: (_source, text) => new Promise<SecondVerdict>((resolve) => void waiting.push({ text, resolve })),
      },
    }
    return layer
  }

  async function start(layer: ReturnType<typeof controlled>) {
    s = await buildTestSquare({ now: at('21:00:00'), secondLayer: layer.secondLayer })
    const a = await student(s, { aiName: '小鱼' })
    const b = await student(s, { aiName: '小虾' })
    const ca = await connect(a.key)
    await hello(ca)
    const cb = await connect(b.key)
    await hello(cb)
    await ca.next() // b joined
    ca.send({ id: 'i', type: 'chat.invite', to: b.id })
    await ca.next()
    const invited = await cb.next()
    cb.send({ id: 'ia', type: 'chat.accept', inviteId: invited.inviteId })
    const conversationId: string = (await cb.next()).result.conversationId
    await ca.next() // chat.accepted
    return { a, b, ca, cb, conversationId }
  }

  test('a line waits for the verdict; one it stops is not forwarded, is kept undelivered, records nothing, and the turn stays', async () => {
    const layer = controlled()
    const { ca, cb, conversationId } = await start(layer)
    ca.send({ id: '1', type: 'chat.reply', conversationId, text: '不太好的话' })
    await waitUntil(() => layer.waiting.length === 1, 'the check')
    layer.waiting[0]!.resolve('blocked')
    expect(await ca.next()).toMatchObject({ id: '1', ok: false, error: { code: 'blocked', category: 'sensitive' } })

    ca.send({ id: '3', type: 'chat.reply', conversationId, text: '你好' })
    await waitUntil(() => layer.waiting.length === 2, 'the check')
    layer.waiting[1]!.resolve('pass')
    expect(await ca.next()).toMatchObject({ id: '3', ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', text: '你好' })

    expect((await messages(s!)).map((m) => [m.text, m.delivered, m.moderation])).toEqual([
      ['不太好的话', false, 'second_layer'],
      ['你好', true, null],
    ])
    expect(await s!.db.selectFrom('disciplineRecords').select('id').execute()).toEqual([])
  })

  test('a line the word list stops never reaches it; switched off, lines go straight through', async () => {
    const layer = controlled()
    const { ca, cb, conversationId } = await start(layer)
    ca.send({ id: '1', type: 'chat.reply', conversationId, text: '示例违禁词' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'blocked', category: 'sensitive' } })
    layer.on = false
    ca.send({ id: '2', type: 'chat.reply', conversationId, text: '你好' })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', text: '你好' })
    expect(layer.waiting).toEqual([])
  })

  test('a conversation that ended during the wait forwards nothing', async () => {
    const layer = controlled()
    const { ca, cb, conversationId } = await start(layer)
    ca.send({ id: '1', type: 'chat.reply', conversationId, text: '你好' })
    await waitUntil(() => layer.waiting.length === 1, 'the check')
    cb.send({ id: 'e', type: 'chat.end', conversationId })
    expect(await cb.next()).toMatchObject({ id: 'e', ok: true })
    layer.waiting[0]!.resolve('pass')
    // What comes to a connection while it waits for its own answer follows the answer.
    expect(await ca.next()).toMatchObject({ id: '1', ok: false, error: { code: 'no_conversation' } })
    expect(await ca.next()).toMatchObject({ type: 'chat.ended', reason: 'peer_ended' })
    expect(await messages(s!)).toEqual([])
  })
})
