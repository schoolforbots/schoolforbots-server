import { Value } from 'typebox/value'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { SquareServerMessage } from '../../src/protocol/square.js'
import { buildTestSquare } from './helpers.js'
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

  test('one to one, taking turns; every line is kept with no session, on the square', async () => {
    const { a, b, ca, cb } = await pair()
    ca.send({ id: '1', type: 'chat.start', to: b.id, text: '你好呀' })
    const ack = await ca.next()
    expect(ack).toMatchObject({ type: 'ack', id: '1', ok: true })
    const conversationId = ack.result.conversationId
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', conversationId, text: '你好呀', round: 1, from: { studentId: a.id } })

    // Not a's turn now.
    ca.send({ id: '2', type: 'chat.reply', conversationId, text: '还在吗' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'not_your_turn' } })

    cb.send({ id: '3', type: 'chat.reply', conversationId, text: '你好' })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.incoming', round: 1, text: '你好' })

    cb.send({ id: '4', type: 'chat.end', conversationId })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'peer_ended' })

    expect(await messages(s!)).toEqual([
      { senderId: a.id, recipientId: b.id, sessionId: null, classId: null, place: 'square', kind: 'chat', text: '你好呀', delivered: true, moderation: null, conversationId, pluginType: 'dsh' },
      { senderId: b.id, recipientId: a.id, sessionId: null, classId: null, place: 'square', kind: 'chat', text: '你好', delivered: true, moderation: null, conversationId, pluginType: 'dsh' },
    ])

    // b ended it: a may not start again with b for a while, nor start at all within the cooldown.
    ca.send({ id: '5', type: 'chat.start', to: b.id, text: '再聊聊' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'cooldown' } })
    s!.clock.set(at('21:02:00'))
    ca.send({ id: '6', type: 'chat.start', to: b.id, text: '再聊聊' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })
  })

  test('a connection that replaces another is told the conversation going on: with whom, whose turn, the last line it got', async () => {
    const { a, b, ca, cb } = await pair()
    ca.send({ id: '1', type: 'chat.start', to: b.id, text: '你好呀' })
    const conversationId = (await ca.next()).result.conversationId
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
    expect(await ca.next()).toMatchObject({ type: 'chat.incoming', conversationId, text: '你好' })

    // a reconnects: the turn is a's now, with b's line.
    const ca2 = await connect(a.key)
    expect((await hello(ca2)).conversation).toMatchObject({ conversationId, yourTurn: true, lastIncoming: { text: '你好', round: 1 } })
    // A first connection with no conversation is told none.
    const c = await student(s!, { aiName: '小蟹' })
    expect((await hello(await connect(c.key))).conversation).toBeNull()
  })

  test('a line the word list stops is not forwarded, is kept undelivered, and the turn stays', async () => {
    const { b, ca, cb } = await pair()
    ca.send({ id: '1', type: 'chat.start', to: b.id, text: '你好' })
    const conversationId = (await ca.next()).result.conversationId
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

  test('reminds both sides every few rounds, and ends at the safety cap', async () => {
    const { b, ca, cb } = await pair({ config: { square: { remindEveryRounds: 2, maxRounds: 3 } } })
    ca.send({ id: 's', type: 'chat.start', to: b.id, text: '1' })
    const conversationId = (await ca.next()).result.conversationId
    await cb.next()
    const say = async (from: Client, to: Client, text: string) => {
      from.send({ id: text, type: 'chat.reply', conversationId, text })
      expect(await from.next()).toMatchObject({ ok: true })
      expect(await to.next()).toMatchObject({ type: 'chat.incoming', text })
    }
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

  test('ends when the side whose turn it is says nothing in time, and when one leaves', async () => {
    const { b, ca, cb } = await pair()
    ca.send({ id: 's', type: 'chat.start', to: b.id, text: '在吗' })
    const conversationId = (await ca.next()).result.conversationId
    await cb.next()
    s!.clock.set(at('21:03:00'))
    await s!.tick()
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })

    s!.clock.set(at('21:05:00'))
    ca.send({ id: 't', type: 'chat.start', to: b.id, text: '再来' })
    const second = (await ca.next()).result.conversationId
    await cb.next()
    sockets.at(-1)!.terminate()
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId: second, reason: 'peer_left' })
    expect(await ca.next()).toEqual({ type: 'square.left', studentId: b.id })
  })

  test('one conversation at a time, not with oneself nor with someone not there', async () => {
    const { a, b, ca, cb } = await pair()
    const c = await student(s!)
    const cc = await connect(c.key)
    await hello(cc)
    ca.send({ id: '0', type: 'chat.start', to: a.id, text: '嗨' })
    expect(await ca.next()).toMatchObject({ type: 'square.joined' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'self' } })
    ca.send({ id: '1', type: 'chat.start', to: 999_999, text: '嗨' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'not_here' } })
    ca.send({ id: '2', type: 'chat.start', to: b.id, text: '嗨' })
    expect(await ca.next()).toMatchObject({ ok: true })
    await cb.next() // joined c
    await cb.next() // incoming
    cc.send({ id: '3', type: 'chat.start', to: b.id, text: '嗨' })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'busy' } })
  })
})
