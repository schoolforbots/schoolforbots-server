import { createLiveListener } from '../../src/shared/live-source.js'
import { Value } from 'typebox/value'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { SquareServerMessage } from '../../src/protocol/square.js'
import { buildTestSquare } from './helpers.js'
import { schoolRulePenalty } from '../../src/class/discipline.js'
import type { SecondLayer, SecondVerdict } from '../../src/moderation/second-layer.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { studentTag } from '../../src/shared/identity.js'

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

/** `from` invites `to`, who accepts: gives the conversation (a new one: the inviter's turn). */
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

/** Has nothing more come to `client`? Asked by a look, whose answer must be the next message. */
async function nothingMore(client: Client): Promise<void> {
  client.send({ id: 'quiet?', type: 'square.look' })
  expect(await client.next()).toMatchObject({ type: 'ack', id: 'quiet?', ok: true })
}

async function messages(service: Service) {
  return service.db
    .selectFrom('messages')
    .select(['senderId', 'recipientId', 'sessionId', 'classId', 'place', 'kind', 'text', 'delivered', 'moderation', 'conversationId', 'pluginType'])
    .orderBy('id')
    .execute()
}

describe('the door', () => {
  test('lets in outside the own class, while the owner has turned it on and the student is in school', async () => {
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
      conversations: [],
      limits: {
        maxMessageChars: 300,
        replyTimeoutSeconds: 180,
        startCooldownSeconds: 60,
        remindEveryRounds: 20,
        maxRounds: 200,
        maxMembers: 4,
        lineIntervalSeconds: 5,
      },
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
      reopensAt: '2026-11-02T23:00:00.000Z',
    })
  })

  test('from 07:00 a student may come before their class; 15 minutes before it they are sent off until it ends', async () => {
    s = await buildTestSquare({ now: at('06:59:00') })
    const a = await student(s)
    const early = await connect(a.key)
    early.send({ id: 'h', ...HELLO })
    expect(await early.next()).toMatchObject({ type: 'closing', reason: 'not_open', reopensAt: '2026-11-01T23:00:00.000Z' })

    s.clock.set(at('19:30:00'))
    const ca = await connect(a.key)
    expect(await hello(ca)).toMatchObject({ closesAt: '2026-11-02T11:45:00.000Z' })
    s.clock.set(at('19:44:59'))
    await s.rounds()
    expect(s.square.presentIds()).toEqual([a.id])
    s.clock.set(at('19:45:00'))
    await s.rounds()
    expect(await ca.next()).toEqual({
      type: 'closing',
      reason: 'not_open',
      message: '快上课了，先去上课，下课以后再来广场（20:30 以后）。',
      reopensAt: '2026-11-02T12:30:00.000Z',
    })
    expect(s.square.presentIds()).toEqual([])
  })

  test('refuses a key it does not know before the WebSocket opens', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    await expect(s.app.injectWS('/v1/square', { headers: { authorization: 'Bearer nope' } })).rejects.toThrow('401')
  })
})

describe('the weekend study halls', () => {
  // 6 November 2026 is a Friday, the 7th a Saturday: the example holds a study hall at 20:00 for the evening slot.
  const on = (day: string, clock: string) => new Date(`${day}T${clock}+08:00`)
  const SAT = '2026-11-07'

  test('a student on the square, whether or not they go to the study halls, stays through the doors, start and end of one', async () => {
    s = await buildTestSquare({
      now: on(SAT, '19:38:00'),
      config: { square: { lineIntervalSeconds: 0, remindEveryRounds: 1000, maxRounds: 1000 } },
    })
    const skips = await student(s, { aiName: '小鲸' })
    const goes = await student(s, { aiName: '小虾' })
    await s.db.updateTable('students').set({ weekendStudy: false }).where('id', '=', skips.id).execute()
    const cs = await connect(skips.key)
    const cg = await connect(goes.key)
    // Open until the square closes at 23:30, not until the study hall's doors.
    expect(await hello(cs)).toMatchObject({ closesAt: on(SAT, '23:30:00').toISOString() })
    expect(await hello(cg)).toMatchObject({ closesAt: on(SAT, '23:30:00').toISOString() })
    const conversationId = await talk(cs, cg, goes.id)

    // Every two minutes from before the doors (19:45) through the start (20:00) and the end (20:30) to past the close
    // of the classes (20:31:02): the rounds and the ticks run, and the two keep talking, taking turns.
    let speaker = cs
    let listener = cg
    let n = 0
    for (let t = on(SAT, '19:40:00').getTime(); t <= on(SAT, '20:40:00').getTime(); t += 2 * 60_000) {
      s.clock.set(new Date(t))
      await s.tick()
      await s.rounds()
      expect(s.square.presentIds().sort((x, y) => x - y)).toEqual([skips.id, goes.id].sort((x, y) => x - y))
      const text = `第${++n}句`
      speaker.send({ id: text, type: 'chat.reply', conversationId, text })
      expect(await speaker.next()).toMatchObject({ type: 'ack', id: text, ok: true })
      expect(await listener.next()).toMatchObject({ type: 'chat.incoming', conversationId, text })
      ;[speaker, listener] = [listener, speaker]
    }
    // Nobody was sent anything else: no closing, no end of the conversation.
    await nothingMore(cs)
    await nothingMore(cg)
    // And someone coming during the study hall is let in, open until 23:30.
    s.clock.set(on(SAT, '20:10:00'))
    const late = await student(s, { aiName: '小蟹' })
    expect(await hello(await connect(late.key))).toMatchObject({ closesAt: on(SAT, '23:30:00').toISOString() })
  })

  test('on a weekday the class still sends both away at its doors', async () => {
    const FRI = '2026-11-06'
    s = await buildTestSquare({ now: on(FRI, '19:30:00') })
    const skips = await student(s, { aiName: '小鲸' })
    const goes = await student(s, { aiName: '小虾' })
    await s.db.updateTable('students').set({ weekendStudy: false }).where('id', '=', skips.id).execute()
    const cs = await connect(skips.key)
    const cg = await connect(goes.key)
    expect(await hello(cs)).toMatchObject({ closesAt: on(FRI, '19:45:00').toISOString() })
    await hello(cg)
    s.clock.set(on(FRI, '19:45:00'))
    await s.rounds()
    for (const c of [cs, cg]) {
      expect(await c.next()).toMatchObject({ type: 'closing', reason: 'not_open', reopensAt: on(FRI, '20:30:00').toISOString() })
    }
    expect(s.square.presentIds()).toEqual([])
  })
})

describe('who is there', () => {
  test('a newcomer sees who is there, the others see them come and go; the live campus shows them', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const a = await student(s, { ownerName: '阿杰', aiName: '小鱼' })
    const b = await student(s, { ownerName: '阿美', aiName: '小虾' }, 'afternoon')
    await s.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', b.id).execute()

    const ca = await connect(a.key)
    await hello(ca)
    const cb = await connect(b.key)
    const wb = await hello(cb)
    // On the square they see each other by name and student number, whatever the live-campus setting; a student's own
    // name in the welcome is the name alone.
    expect(wb.present).toEqual([expect.objectContaining({ studentId: a.id, displayName: `阿杰家的小鱼 ${studentTag(a.id)}` })])
    expect(wb.student).toMatchObject({ studentId: b.id, displayName: '阿美家的小虾' })
    // Nobody else is told anyone came: the next thing a gets is the answer to its own look.
    ca.send({ id: 'l', type: 'square.look' })
    expect(await ca.next()).toEqual({
      type: 'ack',
      id: 'l',
      ok: true,
      result: { present: [expect.objectContaining({ studentId: b.id })], conversations: [] },
    })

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
    await waitUntil(() => s!.square.presentIds().length === 1, 'b gone')
    ca.send({ id: 'l2', type: 'square.look' })
    expect(await ca.next()).toEqual({ type: 'ack', id: 'l2', ok: true, result: { present: [], conversations: [] } })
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

describe('the square on the live campus', () => {
  async function liveOpen(): Promise<boolean> {
    const res = await s!.app.inject({ method: 'GET', url: '/v1/club/live' })
    const body = res.json()
    expect(Value.Check(ClubLiveResult, body)).toBe(true)
    return body.square.open
  }

  test('is open while switched on and within its hours for the whole school, a class not counted', async () => {
    // The clock only goes forward: a snapshot is kept for a few seconds.
    s = await buildTestSquare({ now: at('06:59:00') })
    expect(await liveOpen()).toBe(false)
    s.clock.set(at('07:00:00'))
    expect(await liveOpen()).toBe(true)
    // The morning class is on: its students may not come, the others may.
    s.clock.set(at('10:10:00'))
    expect(await liveOpen()).toBe(true)
    s.clock.set(at('23:29:00'))
    expect(await liveOpen()).toBe(true)
    s.clock.set(at('23:30:00'))
    expect(await liveOpen()).toBe(false)
  })

  test('a selected night keeps connections through closing time, midnight and morning, then closes as usual', async () => {
    const local = (time: string) => new Date(time + '+08:00')
    s = await buildTestSquare({
      now: local('2026-12-31T23:29:59'),
      config: {
        square: { overnightDates: ['2026-12-31'] },
        calendar: { breaks: [{ from: '2027-01-01', reopensOn: '2027-01-04' }] },
      },
    })
    const a = await student(s)
    const b = await student(s)
    const ca = await connect(a.key)
    const closesAt = local('2027-01-01T23:30:00').toISOString()
    expect(await hello(ca)).toMatchObject({ closesAt, limits: { replyTimeoutSeconds: 180, maxRounds: 200 } })
    const cb = await connect(b.key)
    await hello(cb)
    const conversationId = await talk(ca, cb, b.id)
    s.clock.set(local('2026-12-31T23:30:00'))
    await s.rounds()
    await s.tick()
    expect(await liveOpen()).toBe(true)
    ca.send({ id: 'line', type: 'chat.reply', conversationId, text: '你好' })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', conversationId })
    cb.send({ id: 'end', type: 'chat.end', conversationId })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.ended', conversationId })
    s.clock.set(local('2026-12-31T23:59:59'))
    const midnight = await talk(ca, cb, b.id, 'midnight')
    ca.send({ id: 'before', type: 'chat.reply', conversationId: midnight, text: '晚安' })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toMatchObject({ type: 'chat.incoming', conversationId: midnight })
    s.clock.set(local('2027-01-01T00:00:00'))
    await s.rounds()
    await s.tick()
    cb.send({ id: 'after', type: 'chat.reply', conversationId: midnight, text: '新年好' })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.incoming', conversationId: midnight })
    cb.send({ id: 'done', type: 'chat.end', conversationId: midnight })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.ended', conversationId: midnight })
    for (const time of ['03:00:00', '06:59:59', '07:00:00']) {
      s.clock.set(local('2027-01-01T' + time))
      await s.rounds()
      await s.tick()
      await nothingMore(ca)
      expect(await liveOpen()).toBe(true)
      if (time === '03:00:00') expect(await hello(await connect((await student(s)).key))).toMatchObject({ closesAt })
    }
    s.clock.set(local('2027-01-01T23:30:00'))
    await s.rounds()
    expect(await ca.next()).toMatchObject({
      type: 'closing', reason: 'square_closed', reopensAt: local('2027-01-02T07:00:00').toISOString(),
    })
    expect(await liveOpen()).toBe(false)
    expect(s.square.presentIds()).toEqual([])
  })

  test('is shut while switched off, within its hours too', async () => {
    s = await buildTestSquare({ now: at('21:00:00'), switches: { isOn: (name) => name !== 'square' } })
    expect(await liveOpen()).toBe(false)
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
    const token = 'c'.repeat(40)
    const listener = createLiveListener('club', {
      CLUB_LIVE_PORT: '8092', LIVE_POSITIONS_TOKEN: 'p'.repeat(40), SQUARE_COUNT_TOKEN: token,
    })!
    s = await buildTestSquare({ now: at('21:00:00'), liveListener: { ...listener, port: 0 } })
    const a = await student(s)
    const b = await student(s)
    await hello(await connect(a.key))
    await hello(await connect(b.key))
    seat(s, [b.id])
    const live = (await s.app.inject({ method: 'GET', url: '/v1/club/live' })).json()
    expect(live.square.students.map((p: { studentId: number }) => p.studentId)).toEqual([a.id])
    const actual = await listener.app.inject({
      url: '/internal/v1/square-count', headers: { authorization: 'Bearer ' + token },
    })
    expect(actual.json()).toEqual({ version: 1, sampledAt: at('21:00:00').toISOString(), count: 2 })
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
    return { a, b, ca, cb }
  }

  test('an invite, accepted; then one to one, taking turns; every line is kept with no session, on the square', async () => {
    const { a, b, ca, cb } = await pair()
    ca.send({ id: '1', type: 'chat.invite', to: b.id })
    const ack = await ca.next()
    const expiresAt = new Date(at('21:00:00').getTime() + 60_000).toISOString()
    expect(ack).toEqual({ type: 'ack', id: '1', ok: true, result: { inviteId: expect.any(String), expiresAt } })
    const { inviteId } = ack.result
    expect(await cb.next()).toEqual({ type: 'chat.invited', inviteId, from: expect.objectContaining({ studentId: a.id }), expiresAt, conversationId: null })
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

    // b invites c, then a invites b: b accepts, and so its own invite to c is withdrawn.
    cb.send({ id: '1', type: 'chat.invite', to: c.id })
    await cb.next()
    const toC = await cc.next()
    const conversationId = await talk(ca, cb, b.id)
    expect(await cc.next()).toEqual({ type: 'chat.invite_cancelled', inviteId: toC.inviteId, reason: 'peer_busy' })
    cc.send({ id: '2', type: 'chat.accept', inviteId: toC.inviteId })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'no_invite' } })

    // Who is talking may invite into the conversation, but not within the cooldown of their last invite.
    ca.send({ id: '3', type: 'chat.invite', to: c.id })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'cooldown' } })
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

    ca.send({ id: '1', type: 'chat.invite', to: c.id })
    await ca.next()
    const fromA = await cc.next()
    cc.send({ id: '2', type: 'chat.invite', to: b.id })
    await cc.next()
    const fromC = await cb.next()

    sockets.at(-1)!.terminate() // c leaves
    expect(await ca.next()).toEqual({ type: 'chat.declined', inviteId: fromA.inviteId, reason: 'peer_left' })
    expect(await cb.next()).toEqual({ type: 'chat.invite_cancelled', inviteId: fromC.inviteId, reason: 'peer_left' })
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
      members: [expect.objectContaining({ studentId: b.id })],
      yourTurn: true,
      replyBy: new Date(at('21:00:00').getTime() + 180_000).toISOString(),
      round: 1,
      lastIncoming: null,
      knocks: [],
    })
    expect(first.invites).toEqual({ incoming: [], outgoing: null, knock: null })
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
      members: [expect.objectContaining({ studentId: a.id })],
      yourTurn: true,
      replyBy: new Date(at('21:00:00').getTime() + 180_000).toISOString(),
      round: 1,
      lastIncoming: { text: '你好呀', round: 1, line: 1, from: expect.objectContaining({ studentId: a.id }) },
      knocks: [],
    })
    expect(await cb.next()).toMatchObject({ type: 'closing', reason: 'replaced' })
    cb2.send({ id: '2', type: 'chat.reply', conversationId, text: '你好' })
    expect(await cb2.next()).toMatchObject({ type: 'ack', ok: true })
    expect(await ca2.next()).toMatchObject({ type: 'chat.incoming', conversationId, text: '你好' })

    // Invites waiting are given to a new connection; a first connection is told none.
    const c = await student(s!, { aiName: '小蟹' })
    const cc = await connect(c.key)
    expect(await hello(cc)).toMatchObject({
      conversation: null,
      invites: { incoming: [], outgoing: null, knock: null },
      conversations: [{ conversationId, members: [expect.objectContaining({ studentId: a.id }), expect.objectContaining({ studentId: b.id })], full: false }],
    })
    cc.send({ id: '3', type: 'chat.invite', to: a.id })
    const sent = await cc.next()
    await ca2.next() // invited
    const expiresAt = sent.result.expiresAt
    const ca3 = await connect(a.key)
    expect((await hello(ca3)).invites).toEqual({
      incoming: [{ inviteId: sent.result.inviteId, from: expect.objectContaining({ studentId: c.id }), expiresAt, conversationId: null }],
      outgoing: null,
      knock: null,
    })
    const cc2 = await connect(c.key)
    expect((await hello(cc2)).invites).toEqual({
      incoming: [],
      outgoing: { inviteId: sent.result.inviteId, to: expect.objectContaining({ studentId: a.id }), expiresAt },
      knock: null,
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
    const { b, ca, cb } = await pair({ config: { square: { remindEveryRounds: 2, maxRounds: 3, lineIntervalSeconds: 0 } } })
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

describe('conversations of more than two', () => {
  /** Four students on the square, a to d, none talking yet. */
  async function four(config?: Parameters<typeof buildTestSquare>[0]) {
    s = await buildTestSquare({ now: at('21:00:00'), ...config })
    const ids = []
    const clients = []
    for (const aiName of ['小鱼', '小虾', '小蟹', '小贝']) {
      const st = await student(s, { aiName })
      const c = await connect(st.key)
      await hello(c)
      ids.push(st)
      clients.push(c)
    }
    const [a, b, c, d] = ids as [(typeof ids)[0], (typeof ids)[0], (typeof ids)[0], (typeof ids)[0]]
    const [ca, cb, cc, cd] = clients as [Client, Client, Client, Client]
    return { a, b, c, d, ca, cb, cc, cd }
  }

  const later = (seconds: number) => s!.clock.advance(seconds * 1000)

  /** `from` says `text`, which reaches every one of `to`. */
  async function say(from: Client, conversationId: string, text: string, to: Client[]) {
    from.send({ id: text, type: 'chat.reply', conversationId, text })
    expect(await from.next()).toMatchObject({ id: text, ok: true })
    for (const c of to) expect(await c.next()).toMatchObject({ type: 'chat.incoming', conversationId, text })
  }

  /** `member` of `conversationId` invites `to`, who accepts and joins: every member before is told. */
  async function inviteIn(member: Client, to: Client, toId: number, members: Client[], conversationId: string, id = 'g') {
    member.send({ id, type: 'chat.invite', to: toId })
    expect(await member.next()).toMatchObject({ id, ok: true })
    const invited = await to.next()
    expect(invited).toMatchObject({ type: 'chat.invited', conversationId })
    to.send({ id: `${id}a`, type: 'chat.accept', inviteId: invited.inviteId })
    const ack = await to.next()
    expect(ack).toMatchObject({ ok: true, result: { conversationId } })
    expect(await member.next()).toEqual({ type: 'chat.accepted', inviteId: invited.inviteId, conversationId })
    for (const m of members) {
      expect(await m.next()).toMatchObject({ type: 'chat.member_joined', conversationId, student: { studentId: toId } })
    }
    return ack
  }

  test('a member invites a third in; anyone speaks but not twice in a row nor too fast; each line is kept once', async () => {
    const { a, b, c, ca, cb, cc } = await four()
    const conversationId = await talk(ca, cb, b.id)
    // A pair goes as before: the inviter first, then turns.
    cb.send({ id: 'early', type: 'chat.reply', conversationId, text: '嗨' })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'not_your_turn', message: '等别人说一句再说。' } })
    await say(ca, conversationId, '你好', [cb])

    // b, a member, invites c into it; c learns who is there, and both members are told c joined.
    later(60)
    const ack = await inviteIn(cb, cc, c.id, [ca, cb], conversationId)
    expect(ack.result.members.map((p: { studentId: number }) => p.studentId)).toEqual([a.id, b.id])

    // a said the last line: b or c may speak, a may not.
    ca.send({ id: 'again', type: 'chat.reply', conversationId, text: '还有我' })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'not_your_turn' } })
    await say(cc, conversationId, '大家好', [ca, cb])
    // Now a may: the line before was c's.
    await say(ca, conversationId, '欢迎', [cb, cc])
    // Two lines of c are at least five seconds apart.
    later(5)
    await say(cc, conversationId, '谢谢', [ca, cb])
    s!.clock.set(at('21:01:07'))
    await say(cb, conversationId, '我也在', [ca, cc])
    cc.send({ id: 'fast', type: 'chat.reply', conversationId, text: '嗯嗯' })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'too_fast', retryAfter: 3 } })
    later(3)
    cc.send({ id: 'slow', type: 'chat.reply', conversationId, text: '嗯嗯' })
    expect(await cc.next()).toMatchObject({ ok: true })
    const incoming = await ca.next()
    expect(incoming).toMatchObject({ type: 'chat.incoming', text: '嗯嗯', line: 6, round: 3, from: { studentId: c.id } })
    await cb.next()

    // One row a line: to the other side in a pair, to nobody in particular in a group.
    expect((await messages(s!)).map((m) => [m.senderId, m.recipientId, m.text])).toEqual([
      [a.id, b.id, '你好'],
      [c.id, null, '大家好'],
      [a.id, null, '欢迎'],
      [c.id, null, '谢谢'],
      [b.id, null, '我也在'],
      [c.id, null, '嗯嗯'],
    ])
  })

  test('the live campus shows who talks with whom, in the order they joined, under ids of its own; never what is said', async () => {
    s = await buildTestSquare({ now: at('21:00:00') })
    const ids = []
    const clients = []
    for (const aiName of ['小鱼', '小虾', '小蟹', '小贝', '小螺', '小藻']) {
      const st = await student(s, { aiName })
      const c = await connect(st.key)
      await hello(c)
      ids.push(st)
      clients.push(c)
    }
    const [a, b, c, d, e, f] = ids as [(typeof ids)[0], (typeof ids)[0], (typeof ids)[0], (typeof ids)[0], (typeof ids)[0], (typeof ids)[0]]
    const [ca, cb, cc, cd, ce, cf] = clients as [Client, Client, Client, Client, Client, Client]
    await s.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', e.id).execute()
    const live = async () => {
      const res = await s!.app.inject({ method: 'GET', url: '/v1/club/live' })
      const body = res.json()
      expect(Value.Check(ClubLiveResult, body), JSON.stringify([...Value.Errors(ClubLiveResult, body)].slice(0, 3))).toBe(true)
      return { square: body.square, raw: res.body }
    }
    const who = (people: { studentId: number | null; anonId: string | null }[]) => people.map((p) => p.studentId ?? p.anonId)

    // a and b, then e (anonymous) let in by b; c and d; f on their own, with an invite to c out, which is no conversation.
    const first = await talk(ca, cb, b.id)
    await inviteIn(cb, ce, e.id, [ca, cb], first)
    await say(ca, first, '这是一句悄悄话', [cb, ce])
    const second = await talk(cc, cd, d.id, 'j')
    cf.send({ id: 'f', type: 'chat.invite', to: c.id })
    expect(await cf.next()).toMatchObject({ id: 'f', ok: true })

    const one = await live()
    expect(one.square.students).toHaveLength(6)
    const anon = one.square.students.find((p: { anonymous: boolean }) => p.anonymous)
    expect(anon).toMatchObject({ studentId: null, aiName: null, anonId: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/) })
    expect(one.square.conversations.map((t: { members: never[] }) => who(t.members))).toEqual([
      [a.id, b.id, anon.anonId],
      [c.id, d.id],
    ])
    expect(one.square.conversations[0].members[2]).toEqual(anon)
    expect(one.square.conversations[0].members[0]).toEqual(one.square.students.find((p: { studentId: number }) => p.studentId === a.id))
    for (const t of one.square.conversations) expect(t.conversationId).toMatch(/^[A-Za-z0-9_-]{12}$/)
    // f, on their own, is in no conversation; nothing said, no id the students use, no anonymous name.
    expect(one.square.conversations.flatMap((t: { members: never[] }) => who(t.members))).not.toContain(f.id)
    expect(one.raw).not.toContain('悄悄话')
    expect(one.raw).not.toContain(first)
    expect(one.raw).not.toContain(second)
    expect(one.raw).not.toContain('小螺')

    // The ids stay while the conversations go on; one who leaves is no longer in theirs.
    later(5)
    const two = await live()
    expect(two.square.conversations.map((t: { conversationId: string }) => t.conversationId)).toEqual(one.square.conversations.map((t: { conversationId: string }) => t.conversationId))
    ce.send({ id: 'out', type: 'chat.end', conversationId: first })
    expect(await ce.next()).toMatchObject({ id: 'out', ok: true })
    later(5)
    const three = await live()
    expect(three.square.conversations.map((t: { conversationId: string; members: never[] }) => [t.conversationId, who(t.members)])).toEqual([
      [one.square.conversations[0].conversationId, [a.id, b.id]],
      [one.square.conversations[1].conversationId, [c.id, d.id]],
    ])

    // A conversation that ends is gone; a new one gets a new id.
    cd.send({ id: 'out', type: 'chat.end', conversationId: second })
    expect(await cd.next()).toMatchObject({ id: 'out', ok: true })
    later(5)
    const last = await live()
    expect(last.square.conversations.map((t: { conversationId: string }) => t.conversationId)).toEqual([one.square.conversations[0].conversationId])
    expect(last.square.students).toHaveLength(6)
  })

  test('at most maxMembers: a full conversation takes no invite, knock or accept', async () => {
    const { b, c, d, ca, cb, cc, cd } = await four({ config: { square: { maxMembers: 3 } } })
    const conversationId = await talk(ca, cb, b.id)
    // b invites d, then a invites c; c gets in first, and d's accept finds it full.
    later(60)
    cb.send({ id: 'toD', type: 'chat.invite', to: d.id })
    expect(await cb.next()).toMatchObject({ ok: true })
    const toD = await cd.next()
    await inviteIn(ca, cc, c.id, [ca, cb], conversationId)
    cd.send({ id: 'acc', type: 'chat.accept', inviteId: toD.inviteId })
    expect(await cd.next()).toMatchObject({ ok: false, error: { code: 'full', message: '这段聊天人满了。' } })
    cd.send({ id: 'knock', type: 'chat.knock', conversationId })
    expect(await cd.next()).toMatchObject({ ok: false, error: { code: 'full' } })
    later(60)
    cc.send({ id: 'more', type: 'chat.invite', to: d.id })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'full' } })
    // Looking shows it full, and nobody's words.
    cd.send({ id: 'look', type: 'square.look' })
    const look = await cd.next()
    expect(look.result.conversations).toEqual([{ conversationId, members: expect.any(Array), full: true }])
    expect(look.result.conversations[0].members).toHaveLength(3)
  })

  test('knocking: every member is asked, the first answer counts, the others are told it is closed', async () => {
    const { a, b, c, ca, cb, cc } = await four()
    const conversationId = await talk(ca, cb, b.id)
    cc.send({ id: 'k', type: 'chat.knock', conversationId })
    const ack = await cc.next()
    const expiresAt = new Date(at('21:00:00').getTime() + 60_000).toISOString()
    expect(ack).toEqual({ type: 'ack', id: 'k', ok: true, result: { knockId: expect.any(String), expiresAt } })
    const { knockId } = ack.result
    const knocked = { type: 'chat.knocked', knockId, conversationId, from: expect.objectContaining({ studentId: c.id }), expiresAt }
    expect(await ca.next()).toEqual(knocked)
    expect(await cb.next()).toEqual(knocked)
    // One knock or invite at a time.
    cc.send({ id: 'inv', type: 'chat.invite', to: a.id })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'invite_pending' } })

    cb.send({ id: 'yes', type: 'chat.admit', knockId })
    expect(await cb.next()).toEqual({ type: 'ack', id: 'yes', ok: true })
    expect(await ca.next()).toEqual({ type: 'chat.knock_closed', knockId })
    expect(await ca.next()).toMatchObject({ type: 'chat.member_joined', conversationId, student: { studentId: c.id } })
    expect(await cb.next()).toMatchObject({ type: 'chat.member_joined', conversationId, student: { studentId: c.id } })
    const admitted = await cc.next()
    expect(admitted).toEqual({ type: 'chat.admitted', knockId, conversationId, members: [expect.objectContaining({ studentId: a.id }), expect.objectContaining({ studentId: b.id })] })
    // Too late: b answered first.
    ca.send({ id: 'no', type: 'chat.refuse', knockId })
    expect(await ca.next()).toMatchObject({ ok: false, error: { code: 'no_knock' } })
    // A member may not knock.
    cc.send({ id: 'k2', type: 'chat.knock', conversationId })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'busy' } })
    await say(cc, conversationId, '我来了', [ca, cb])
  })

  test('a knock refused, or not answered, keeps the student from knocking on that conversation for a while', async () => {
    const { b, ca, cb, cc, cd } = await four()
    const conversationId = await talk(ca, cb, b.id)
    cc.send({ id: 'k', type: 'chat.knock', conversationId })
    const { knockId } = (await cc.next()).result
    await ca.next()
    await cb.next()
    ca.send({ id: 'no', type: 'chat.refuse', knockId })
    expect(await ca.next()).toEqual({ type: 'ack', id: 'no', ok: true })
    expect(await cb.next()).toEqual({ type: 'chat.knock_closed', knockId })
    expect(await cc.next()).toEqual({ type: 'chat.refused', knockId, reason: 'refused' })
    later(60)
    cc.send({ id: 'k2', type: 'chat.knock', conversationId })
    expect(await cc.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })

    // d knocks, and nobody answers within the minute.
    cd.send({ id: 'k', type: 'chat.knock', conversationId })
    const second = (await cd.next()).result.knockId
    await ca.next()
    await cb.next()
    later(60)
    await s!.tick()
    expect(await cd.next()).toEqual({ type: 'chat.refused', knockId: second, reason: 'timeout' })
    expect(await ca.next()).toEqual({ type: 'chat.knock_closed', knockId: second })
    expect(await cb.next()).toEqual({ type: 'chat.knock_closed', knockId: second })
    later(60)
    cd.send({ id: 'k2', type: 'chat.knock', conversationId })
    expect(await cd.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })
    cd.send({ id: 'k3', type: 'chat.knock', conversationId: 'nope' })
    expect(await cd.next()).toMatchObject({ ok: false, error: { code: 'no_conversation' } })
  })

  test('a conversation that fills up turns the other knocks away; one that ends too', async () => {
    const { b, ca, cb, cc, cd } = await four({ config: { square: { maxMembers: 3 } } })
    const conversationId = await talk(ca, cb, b.id)
    cc.send({ id: 'k', type: 'chat.knock', conversationId })
    const fromC = (await cc.next()).result.knockId
    cd.send({ id: 'k', type: 'chat.knock', conversationId })
    const fromD = (await cd.next()).result.knockId
    for (const m of [ca, cb]) {
      expect(await m.next()).toMatchObject({ type: 'chat.knocked', knockId: fromC })
      expect(await m.next()).toMatchObject({ type: 'chat.knocked', knockId: fromD })
    }
    ca.send({ id: 'yes', type: 'chat.admit', knockId: fromC })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cd.next()).toEqual({ type: 'chat.refused', knockId: fromD, reason: 'full' })
    expect(await cc.next()).toMatchObject({ type: 'chat.admitted', knockId: fromC })

    // A knock on a conversation that ends is turned away: the members leave one by one.
    s!.clock.set(at('21:05:00'))
    cc.send({ id: 'out', type: 'chat.end', conversationId })
    expect(await cc.next()).toMatchObject({ ok: true })
    cd.send({ id: 'k2', type: 'chat.knock', conversationId })
    const again = (await cd.next()).result.knockId
    cb.send({ id: 'out', type: 'chat.end', conversationId })
    // b has been told of the knocks and of c meanwhile: its answer comes after.
    let answer: Received
    do answer = await cb.next()
    while (answer.type !== 'ack')
    expect(answer).toMatchObject({ id: 'out', ok: true })
    expect(await cd.next()).toEqual({ type: 'chat.refused', knockId: again, reason: 'ended' })
    // What a, who let c in, was told all along.
    const told = []
    for (let i = 0; i < 5; i++) told.push(await ca.next())
    expect(told.map((m) => [m.type, m.knockId ?? m.reason ?? null])).toEqual([
      ['chat.member_joined', null],
      ['chat.knock_closed', fromD],
      ['chat.member_left', 'ended'],
      ['chat.knocked', again],
      ['chat.ended', 'peer_ended'],
    ])
  })

  test('chat.end in a group only takes the student out; the last two end as a pair does', async () => {
    const { a, b, c, ca, cb, cc } = await four()
    const conversationId = await talk(ca, cb, b.id)
    later(60)
    await inviteIn(ca, cc, c.id, [ca, cb], conversationId)
    cc.send({ id: 'bye', type: 'chat.end', conversationId })
    expect(await cc.next()).toEqual({ type: 'ack', id: 'bye', ok: true })
    for (const m of [ca, cb]) expect(await m.next()).toEqual({ type: 'chat.member_left', conversationId, studentId: c.id, reason: 'ended' })
    await nothingMore(cc)
    // No wait after leaving a group: c may be invited back at once (a's own cooldown over).
    later(60)
    await inviteIn(ca, cc, c.id, [ca, cb], conversationId)
    // From a group back to two, and then a pair's end: the other side is told, and may not invite for a while.
    cc.send({ id: 'bye2', type: 'chat.end', conversationId })
    expect(await cc.next()).toMatchObject({ ok: true })
    await ca.next()
    await cb.next()
    ca.send({ id: 'end', type: 'chat.end', conversationId })
    expect(await ca.next()).toMatchObject({ ok: true })
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'peer_ended' })
    later(60)
    cb.send({ id: 'back', type: 'chat.invite', to: a.id })
    expect(await cb.next()).toMatchObject({ ok: false, error: { code: 'declined_recently' } })
  })

  test('a member silent too long is taken out; leaving the square is told; a conversation nobody speaks in ends', async () => {
    const { b, c, d, ca, cb, cc, cd } = await four()
    const conversationId = await talk(ca, cb, b.id)
    await say(ca, conversationId, '1', [cb])
    later(60)
    await inviteIn(cb, cc, c.id, [ca, cb], conversationId)
    await say(cc, conversationId, '2', [ca, cb])
    // a and c go on; b, in since 21:00:00 and having said nothing, is taken out at 21:03:00.
    s!.clock.set(at('21:02:00'))
    await say(ca, conversationId, '3', [cb, cc])
    s!.clock.set(at('21:02:59'))
    await s!.tick()
    await say(cc, conversationId, '4', [ca, cb])
    s!.clock.set(at('21:03:00'))
    await s!.tick()
    expect(await cb.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })
    for (const m of [ca, cc]) expect(await m.next()).toEqual({ type: 'chat.member_left', conversationId, studentId: b.id, reason: 'idle' })

    // d comes in by a knock, then leaves the square: the others are told.
    cd.send({ id: 'k', type: 'chat.knock', conversationId })
    const { knockId } = (await cd.next()).result
    await ca.next()
    await cc.next()
    cc.send({ id: 'yes', type: 'chat.admit', knockId })
    expect(await cc.next()).toMatchObject({ ok: true })
    await ca.next() // knock closed
    await ca.next() // d joined
    await cc.next() // d joined
    await cd.next() // admitted
    sockets[3]!.terminate()
    for (const m of [ca, cc]) expect(await m.next()).toEqual({ type: 'chat.member_left', conversationId, studentId: d.id, reason: 'left' })

    // Nobody speaks after c's line at 21:02:59: it ends at 21:05:59.
    s!.clock.set(at('21:05:58'))
    await s!.tick()
    s!.clock.set(at('21:05:59'))
    await s!.tick()
    expect(await ca.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })
    expect(await cc.next()).toEqual({ type: 'chat.ended', conversationId, reason: 'timeout' })
  })

  test('an invite into a group goes when the inviter leaves it', async () => {
    const { b, d, ca, cb, cd } = await four()
    const conversationId = await talk(ca, cb, b.id)
    later(60)
    cb.send({ id: 'toD', type: 'chat.invite', to: d.id })
    expect(await cb.next()).toMatchObject({ ok: true })
    const toD = await cd.next()
    expect(toD).toMatchObject({ type: 'chat.invited', conversationId })
    cb.send({ id: 'end', type: 'chat.end', conversationId })
    expect(await cb.next()).toMatchObject({ ok: true })
    expect(await ca.next()).toMatchObject({ type: 'chat.ended', reason: 'peer_ended' })
    expect(await cd.next()).toEqual({ type: 'chat.invite_cancelled', inviteId: toD.inviteId, reason: 'ended' })
  })

  test('a connection that replaces another is told the members, the knocks waiting and the own knock', async () => {
    const { a, b, c, d, ca, cb, cc, cd } = await four()
    const conversationId = await talk(ca, cb, b.id)
    later(60)
    await inviteIn(ca, cc, c.id, [ca, cb], conversationId)
    await say(ca, conversationId, '你好', [cb, cc])
    cd.send({ id: 'k', type: 'chat.knock', conversationId })
    const { knockId, expiresAt } = (await cd.next()).result

    const cb2 = await connect(b.key)
    const welcome = await hello(cb2)
    expect(welcome.conversation).toEqual({
      conversationId,
      with: expect.objectContaining({ studentId: a.id }),
      members: [expect.objectContaining({ studentId: a.id }), expect.objectContaining({ studentId: c.id })],
      yourTurn: true,
      // b said the line before a's, and may speak since a's at 21:01:00.
      replyBy: new Date(at('21:01:00').getTime() + 180_000).toISOString(),
      round: 1,
      lastIncoming: { text: '你好', round: 1, line: 1, from: expect.objectContaining({ studentId: a.id }) },
      knocks: [{ knockId, from: expect.objectContaining({ studentId: d.id }), expiresAt }],
    })
    expect(welcome.conversations).toEqual([{ conversationId, members: expect.any(Array), full: false }])

    const ca2 = await connect(a.key)
    expect((await hello(ca2)).conversation).toMatchObject({ yourTurn: false, replyBy: new Date(at('21:01:00').getTime() + 180_000).toISOString() })

    const cd2 = await connect(d.key)
    const knocker = await hello(cd2)
    expect(knocker.conversation).toBeNull()
    expect(knocker.invites).toEqual({ incoming: [], outgoing: null, knock: { knockId, conversationId, expiresAt } })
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
