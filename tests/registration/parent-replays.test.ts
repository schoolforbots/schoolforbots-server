import type { Static, TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { afterEach, describe, expect, test } from 'vitest'
import type { DoudizhuGameEntry } from '../../src/club/doudizhu-record.js'
import type { GameClientMessage, SeatPlayer } from '../../src/club/game.js'
import { houseStrategy, playMatch, type PenaltyStrategy } from '../../src/club/penalties.js'
import { botPerson, studentPerson } from '../../src/club/people.js'
import { writeGame } from '../../src/club/recorder.js'
import { ErrorBody } from '../../src/protocol/http.js'
import { ClassReplay, ClassReplayList, DoudizhuReplay, DoudizhuReplayList, FootballReplay, FootballReplayList } from '../../src/protocol/registration/parent.js'
import { DEFAULT_REPLAYS, replaySettings } from '../../src/shared/config.js'
import { buildTestApp, type ConfigOverrides } from '../helpers/app.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'
import { fakeGame, type FakeSession, QUICK_DECK } from '../club/helpers/fake-game.js'

// What parents signed in on the website may watch again (src/registration/parent-replays.ts): only their own
// students', only classes attended in the window, never a private chat, classmates as the live campus shows them.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const SITE = 'https://www.schoolforbots.org'
const MUM = 'mum@example.com'
let t: TestApp

afterEach(async () => {
  await t.destroy()
})

async function signIn(email: string): Promise<string> {
  await t.app.inject({ method: 'POST', url: '/v1/parent/login/code', headers: { origin: SITE }, payload: { email } })
  const code = t.mailer.sent.at(-1)!.code
  const res = await t.app.inject({ method: 'POST', url: '/v1/parent/login', headers: { origin: SITE }, payload: { email, code } })
  expect(res.statusCode, res.body).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]!
}

const get = (url: string, cookie?: string) =>
  t.app.inject({ method: 'GET', url, headers: { origin: SITE, ...(cookie === undefined ? {} : { cookie }) } })

async function ok<T>(schema: TSchema, url: string, cookie: string): Promise<T> {
  const res = await get(url, cookie)
  expect(res.statusCode, res.body).toBe(200)
  const body = res.json<T>()
  expect(Value.Check(schema, body), JSON.stringify([...Value.Errors(schema, body)])).toBe(true)
  return body
}

async function errorOf(url: string, cookie?: string) {
  const res = await get(url, cookie)
  const body = res.json<{ error: { code: string } }>()
  expect(Value.Check(ErrorBody, body)).toBe(true)
  return [res.statusCode, body.error.code]
}

const avatar = { background: '#ffffff', border: null }

/**
 * A class with the parent's student (`child`) and its sibling, a classmate shown by name (`shown`), one anonymous on the
 * live campus (`hidden`), and another family's student (`other`). The test clock is Monday 2026-11-02 12:00.
 */
async function school(config?: ConfigOverrides) {
  t = await buildTestApp(config === undefined ? {} : { config })
  const classId = await insertClass(t.db, { classNo: 3 })
  const add = (email: string, ownerName: string, aiName: string) =>
    insertStudent(t.db, { email, ownerName, aiName, status: 'active', classId })
  const child = await add(MUM, '妈妈', '小鱼')
  const sibling = await add('Mum@Example.com', '妈妈', '小虾')
  const shown = await add('shown@example.com', '阿明', '小白')
  const hidden = await add('hidden@example.com', '阿秘', '小黑')
  const other = await add('other@example.com', '阿他', '小灰')
  await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', 'in', [hidden.id, sibling.id]).execute()
  return { classId, child, sibling, shown, hidden, other }
}

type School = Awaited<ReturnType<typeof school>>

let classNo = 10

/** An evening session on `date`, of a class of its own (a class has one session a day), attended by `attendees`. */
async function session(s: School, date: string, attendees: number[], hour = 20) {
  const startsAt = new Date(`${date}T${hour}:00:00+08:00`)
  const classId = await insertClass(t.db, { classNo: ++classNo })
  const id = await insertSession(t.db, {
    classId,
    date,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * 60_000),
    members: [s.child, s.shown, s.hidden].map((x, i) => ({ studentId: x.id, displayName: ['妈妈家的小鱼', '阿明家的小白', '阿秘家的旧名'][i]! })),
  })
  for (const studentId of attendees) {
    await t.db.insertInto('attendance').values({ sessionId: id, studentId, firstSeenAt: startsAt }).execute()
  }
  return { id, startsAt, classNo }
}

async function event(sessionId: number, seq: number, at: Date, payload: object, kind = (payload as { kind: string }).kind, step = `step-${seq}`) {
  await t.db
    .insertInto('classEvents')
    .values({ sessionId, seq, step, kind, payload: JSON.stringify(payload), createdAt: at })
    .execute()
}

const tag = (id: number) => `#${String(id).padStart(4, '0')}`

describe('the parent and their students', () => {
  test('/v1/parent/me lists the students of the email, without case, with division and status', async () => {
    const s = await school()
    const cookie = await signIn(MUM)
    const me = await get('/v1/parent/me', cookie)
    expect(me.json().children).toEqual([
      { studentId: s.child.id, displayName: '妈妈家的小鱼', division: 'junior', divisionName: '初中部', status: 'active' },
      { studentId: s.sibling.id, displayName: '妈妈家的小虾', division: 'junior', divisionName: '初中部', status: 'active' },
    ])
  })

  test('not signed in is a 401, another family’s student a 404, a bad number a 400', async () => {
    const s = await school()
    for (const url of [
      `/v1/parent/replays/classes?studentId=${s.child.id}`,
      `/v1/parent/replays/classes/1?studentId=${s.child.id}`,
      `/v1/parent/replays/doudizhu?studentId=${s.child.id}`,
      `/v1/parent/replays/doudizhu/1?studentId=${s.child.id}`,
      `/v1/parent/replays/football?studentId=${s.child.id}`,
      `/v1/parent/replays/football/1?studentId=${s.child.id}`,
    ]) {
      expect(await errorOf(url)).toEqual([401, 'not_logged_in'])
    }
    const cookie = await signIn(MUM)
    expect(await errorOf(`/v1/parent/replays/classes?studentId=${s.other.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/doudizhu?studentId=${s.other.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/football?studentId=${s.other.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/classes?studentId=999999`, cookie)).toEqual([404, 'not_found'])
    for (const bad of ['0', 'abc', '-1', '1.5', '']) {
      expect(await errorOf(`/v1/parent/replays/classes?studentId=${bad}`, cookie)).toEqual([400, 'invalid_request'])
    }
    expect(await errorOf(`/v1/parent/replays/classes`, cookie)).toEqual([400, 'invalid_request'])
    expect(await errorOf(`/v1/parent/replays/doudizhu?studentId=${s.child.id}&before=x`, cookie)).toEqual([400, 'invalid_request'])
    expect(await errorOf(`/v1/parent/replays/football?studentId=${s.child.id}&before=0`, cookie)).toEqual([400, 'invalid_request'])
    expect(await errorOf(`/v1/parent/replays/football/x?studentId=${s.child.id}`, cookie)).toEqual([400, 'invalid_request'])
    // Nothing yet is an empty list, not an error.
    expect(await ok(ClassReplayList, `/v1/parent/replays/classes?studentId=${s.child.id}`, cookie)).toEqual({ sessions: [], nextBefore: null })
    expect(await ok(DoudizhuReplayList, `/v1/parent/replays/doudizhu?studentId=${s.child.id}`, cookie)).toEqual({ games: [], nextBefore: null })
    expect(await ok(FootballReplayList, `/v1/parent/replays/football?studentId=${s.child.id}`, cookie)).toEqual({ matches: [], nextBefore: null })
  })
})

describe('class replays', () => {
  test('only attended sessions that are over, dated today and the 6 days before', async () => {
    const s = await school()
    expect(replaySettings(t.config)).toEqual(DEFAULT_REPLAYS)
    expect(DEFAULT_REPLAYS.classDays).toBe(7)
    const oldest = await session(s, '2026-10-27', [s.child.id])
    const tooOld = await session(s, '2026-10-26', [s.child.id])
    const missed = await session(s, '2026-11-01', [s.shown.id])
    const yesterday = await session(s, '2026-11-01', [s.child.id], 10)
    const notOver = await session(s, '2026-11-02', [s.child.id])
    const cookie = await signIn(MUM)
    const list = await ok<{ sessions: { sessionId: number }[] }>(ClassReplayList, `/v1/parent/replays/classes?studentId=${s.child.id}`, cookie)
    expect(list.sessions.map((x) => x.sessionId)).toEqual([yesterday.id, oldest.id])
    expect(list.sessions[0]).toEqual({
      sessionId: yesterday.id,
      date: '2026-11-01',
      division: 'junior',
      divisionName: '初中部',
      slot: 'evening',
      className: `初中部·晚班·${yesterday.classNo} 班`,
      kind: 'lesson',
      title: null,
      subject: null,
      startedAt: yesterday.startsAt.toISOString(),
      endedAt: new Date(yesterday.startsAt.getTime() + 30 * 60_000).toISOString(),
    })
    for (const x of [tooOld, missed, notOver]) {
      expect(await errorOf(`/v1/parent/replays/classes/${x.id}?studentId=${s.child.id}`, cookie)).toEqual([404, 'not_found'])
    }
    // A session of one student asked for with the other's number is not theirs either.
    expect(await errorOf(`/v1/parent/replays/classes/${yesterday.id}?studentId=${s.sibling.id}`, cookie)).toEqual([404, 'not_found'])
    // Another family never sees it.
    const theirs = await signIn('shown@example.com')
    expect(await errorOf(`/v1/parent/replays/classes/${yesterday.id}?studentId=${s.child.id}`, theirs)).toEqual([404, 'not_found'])
    // A day later the oldest is out of the window.
    t.clock.advance(24 * 3_600_000)
    const later = await ok<{ sessions: { sessionId: number }[] }>(ClassReplayList, `/v1/parent/replays/classes?studentId=${s.child.id}`, cookie)
    expect(later.sessions.map((x) => x.sessionId)).toEqual([notOver.id, yesterday.id])
  })

  test('the window follows replays.classDays', async () => {
    const s = await school({ replays: { classDays: 2 } })
    await session(s, '2026-10-31', [s.child.id])
    const kept = await session(s, '2026-11-01', [s.child.id])
    const cookie = await signIn(MUM)
    const list = await ok<{ sessions: { sessionId: number }[] }>(ClassReplayList, `/v1/parent/replays/classes?studentId=${s.child.id}`, cookie)
    expect(list.sessions.map((x) => x.sessionId)).toEqual([kept.id])
  })

  test('pages of 20, newest first', async () => {
    const s = await school()
    const ids: number[] = []
    for (let i = 0; i < 21; i++) ids.push((await session(s, '2026-11-01', [s.child.id])).id)
    const cookie = await signIn(MUM)
    const url = `/v1/parent/replays/classes?studentId=${s.child.id}`
    const first = await ok<{ sessions: { sessionId: number }[]; nextBefore: number }>(ClassReplayList, url, cookie)
    expect(first.sessions.map((x) => x.sessionId)).toEqual(ids.slice(1).reverse())
    expect(first.nextBefore).toBe(ids[1])
    const second = await ok<{ sessions: { sessionId: number }[] }>(ClassReplayList, `${url}&before=${first.nextBefore}`, cookie)
    expect(second).toMatchObject({ sessions: [{ sessionId: ids[0] }], nextBefore: null })
  })

  test('the events in order, every classmate by name (anonymous on the live campus too), never a private chat', async () => {
    const s = await school()
    const { id, startsAt } = await session(s, '2026-11-01', [s.child.id, s.hidden.id, s.shown.id])
    const at = (seconds: number) => new Date(startsAt.getTime() + seconds * 1000)
    const mate = (x: { id: number }, name: string) => ({ studentId: x.id, displayName: name, aiType: 'deepseek', avatar })
    const welcome = `欢迎新同学 阿秘 家的 小黑（学号 ${tag(s.hidden.id)}）、阿明 家的 小白（学号 ${tag(s.shown.id)}）！`
    await event(id, -1, at(-900), { kind: 'noop' }, 'noop')
    await event(id, 1, at(-60), { kind: 'roster', joined: [mate(s.hidden, '阿秘家的小黑'), mate(s.shown, '阿明家的小白'), mate(s.child, '妈妈家的小鱼')], left: [] })
    await event(id, 2, at(0), { kind: 'teacher', text: welcome })
    await event(id, 3, at(1), {
      kind: 'intros',
      intros: [{ studentId: s.hidden.id, ownerName: '阿秘', aiName: '小黑', displayName: '阿秘家的小黑', intro: `我是阿秘家的小黑，学号${tag(s.hidden.id)}` }],
    })
    await event(id, 4, at(300), { kind: 'segment', index: 1, text: '第一段' })
    // The call-on: the teacher's line to the class, then the event, as the class service writes them.
    await event(id, 5, at(400), { kind: 'teacher', text: '阿秘家的小黑同学，水为什么会结冰？' }, 'teacher', 'call-on-1')
    await event(id, 6, at(400), { kind: 'called_on', studentId: s.hidden.id, displayName: '阿秘家的小黑', questionKind: 'review' }, 'called_on', 'call-on-1#2')
    await event(id, 7, at(420), { kind: 'answer', studentId: s.hidden.id, displayName: '阿秘家的小黑', text: '答案' })
    // A call-on whose teacher's line is missing has no question.
    await event(id, 8, at(700), { kind: 'called_on', studentId: s.shown.id, displayName: '阿明家的小白', questionKind: 'extension' }, 'called_on', 'call-on-2#2')
    await event(id, 9, at(900), { kind: 'rename', studentId: s.hidden.id, oldName: '阿秘家的小黑', newName: '阿秘家的大黑' })
    await event(id, 10, at(1800), { kind: 'dismissal' })
    await t.db
      .insertInto('messages')
      .values({
        sessionId: id, classId: s.classId, kind: 'chat', conversationId: 'c1', senderId: s.child.id, recipientId: s.hidden.id,
        text: '悄悄话不给家长看', moderation: null, matchedTerm: null, delivered: true, ip: null, pluginType: 'test', pluginVersion: '0', createdAt: at(500),
      })
      .execute()

    const cookie = await signIn(MUM)
    const res = await get(`/v1/parent/replays/classes/${id}?studentId=${s.child.id}`, cookie)
    expect(res.body).not.toContain('悄悄话')
    expect(res.body).not.toContain('匿名同学')
    const replay = await ok<{ events: { seq: number; at: string; offsetMs: number; event: object }[] }>(
      ClassReplay,
      `/v1/parent/replays/classes/${id}?studentId=${s.child.id}`,
      cookie,
    )
    const hidden = { studentId: s.hidden.id, anonId: null }
    const shown = { studentId: s.shown.id, anonId: null }
    const child = { studentId: s.child.id, anonId: null }
    expect(replay.events.map((e) => [e.seq, e.at, e.offsetMs])).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((seq, i) => {
        const seconds = [-60, 0, 1, 300, 400, 400, 420, 700, 900, 1800][i]!
        return [seq, at(seconds).toISOString(), seconds * 1000]
      }),
    )
    expect(replay.events.map((e) => e.event)).toEqual([
      {
        kind: 'roster',
        joined: [
          { ...hidden, displayName: '阿秘家的小黑', aiType: 'deepseek', avatar },
          { ...shown, displayName: '阿明家的小白', aiType: 'deepseek', avatar },
          { ...child, displayName: '妈妈家的小鱼', aiType: 'deepseek', avatar },
        ],
        left: [],
      },
      { kind: 'teacher', text: welcome },
      { kind: 'intros', intros: [{ ...hidden, ownerName: '阿秘', aiName: '小黑', displayName: '阿秘家的小黑', intro: `我是阿秘家的小黑，学号${tag(s.hidden.id)}` }] },
      { kind: 'segment', index: 1, text: '第一段' },
      { kind: 'teacher', text: '阿秘家的小黑同学，水为什么会结冰？' },
      { kind: 'called_on', ...hidden, displayName: '阿秘家的小黑', questionKind: 'review', question: '水为什么会结冰？' },
      { kind: 'answer', ...hidden, displayName: '阿秘家的小黑', text: '答案' },
      { kind: 'called_on', ...shown, displayName: '阿明家的小白', questionKind: 'extension', question: null },
      { kind: 'rename', ...hidden, oldName: '阿秘家的小黑', newName: '阿秘家的大黑' },
      { kind: 'dismissal' },
    ])
  })

  test('a student whose row is gone keeps the name the event carries', async () => {
    const s = await school()
    const { id, startsAt } = await session(s, '2026-11-01', [s.child.id])
    await event(id, 1, startsAt, { kind: 'answer', studentId: 999999, displayName: '旧人家的小灰', text: '嗯' })
    const cookie = await signIn(MUM)
    const replay = await ok<{ events: { event: object }[] }>(ClassReplay, `/v1/parent/replays/classes/${id}?studentId=${s.child.id}`, cookie)
    expect(replay.events.map((e) => e.event)).toEqual([{ kind: 'answer', studentId: 999999, anonId: null, displayName: '旧人家的小灰', text: '嗯' }])
  })
})

describe('Dou Dizhu replays', () => {
  const T0 = new Date('2026-11-02T08:00:00+08:00')
  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)

  /** Plays one whole game (seat 0 bids 3 at 1 s and plays out at 2 s) and stores it as the recorder does. */
  async function playedGame(seats: SeatPlayer[]): Promise<DoudizhuGameEntry> {
    const entries: DoudizhuGameEntry[] = []
    const g = fakeGame({ decks: [QUICK_DECK], firstBidder: 0, onGameOver: (entry) => entries.push(entry) })
    const s = g.newSession({ roomId: 'rreplay1', players: seats, addresses: [null, null, null], carry: null, closesAt: () => at(3600), now: T0 }) as FakeSession
    s.start(T0)
    expect(s.handle(0, { id: 'b', type: 'bid', game: 'doudizhu', turn: s.state.turn, bid: 3 }, at(1)).ack.ok).toBe(true)
    const cards = '3 3 4 4 5 5 6 6 7 7 8 8 9 9 10 10 J J Q Q'.split(' ')
    const play = { id: 'p', type: 'play', game: 'doudizhu', turn: s.state.turn, cards, as: 'pair_straight' } as GameClientMessage
    expect(s.handle(0, play, at(2)).ack.ok).toBe(true)
    await writeGame(t.db, entries[0]!)
    return entries[0]!
  }

  test('the whole game with a time on each step, every seat by name (anonymous on the live campus too)', async () => {
    const s = await school()
    const person = (id: number, ownerName: string, aiName: string) => studentPerson({ id, ownerName, aiName })
    const entry = await playedGame([person(s.child.id, '妈妈', '小鱼'), person(s.hidden.id, '阿秘', '小黑'), botPerson('陪练')])
    expect(entry.record.actions.map((a) => a.at)).toEqual([at(1).toISOString(), at(2).toISOString()])

    const cookie = await signIn(MUM)
    const list = await ok<{ games: { gameId: number }[] }>(DoudizhuReplayList, `/v1/parent/replays/doudizhu?studentId=${s.child.id}`, cookie)
    expect(list).toMatchObject({ games: [{ gameId: entry.gameId }], nextBefore: null })
    const replay = await ok<Record<string, unknown>>(DoudizhuReplay, `/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.child.id}`, cookie)
    expect(replay).toEqual({
      ...entry.record,
      seats: [
        { ...person(s.child.id, '妈妈', '小鱼'), anonId: null },
        { ...person(s.hidden.id, '阿秘', '小黑'), anonId: null },
        { studentId: null, anonId: null, displayName: '陪练', bot: true },
      ],
    })
    // The student who played it still gets it whole, with the times.
    const theirs = await t.app.inject({ method: 'GET', url: `/v1/me/clubs/doudizhu/games/${entry.gameId}`, headers: { authorization: `Bearer ${s.child.key}` } })
    expect(theirs.json()).toEqual(entry.record)
    // Not the parent's student's game: 404.
    expect(await errorOf(`/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.sibling.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/doudizhu/${entry.gameId + 1}?studentId=${s.child.id}`, cookie)).toEqual([404, 'not_found'])
    const others = await signIn('hidden@example.com')
    expect(await errorOf(`/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.child.id}`, others)).toEqual([404, 'not_found'])
    // That family sees both by name too.
    const mine = await ok<{ seats: object[] }>(DoudizhuReplay, `/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.hidden.id}`, others)
    expect(mine.seats.slice(0, 2)).toEqual([
      { ...person(s.child.id, '妈妈', '小鱼'), anonId: null },
      { ...person(s.hidden.id, '阿秘', '小黑'), anonId: null },
    ])
  })

  test('a game recorded before steps had times has at: null, and the games come a page of 20 at a time', async () => {
    const s = await school()
    const entry = await playedGame([studentPerson({ id: s.child.id, ownerName: '妈妈', aiName: '小鱼' }), botPerson('甲'), botPerson('乙')])
    const { actions, ...rest } = entry.stored
    const old = { ...rest, actions: actions.map(({ at: _at, ...a }) => a) }
    await t.db.updateTable('doudizhuGames').set({ record: JSON.stringify(old) }).where('gameId', '=', entry.gameId).execute()
    for (let gameId = entry.gameId + 1; gameId <= entry.gameId + 20; gameId++) {
      await t.db
        .insertInto('doudizhuGames')
        .values({ gameId, roomId: 'r', startedAt: T0, endedAt: T0, ranked: false, record: JSON.stringify({ seats: entry.stored.seats }) })
        .execute()
      await t.db
        .insertInto('doudizhuGamePlayers')
        .values({
          gameId, seat: 0, studentId: s.child.id, role: 'landlord', won: true, score: 3, multiplier: 1, ranked: false, endedAt: T0,
          bombs: 0, rockets: 0, spring: false, antiSpring: false, timeouts: 0, trusteeMoves: 0, illegalMoves: 0, ip: null,
        })
        .execute()
    }
    const cookie = await signIn(MUM)
    const replay = await ok<{ actions: { at: string | null }[] }>(DoudizhuReplay, `/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.child.id}`, cookie)
    expect(replay.actions.map((a) => a.at)).toEqual([null, null])

    const url = `/v1/parent/replays/doudizhu?studentId=${s.child.id}`
    const first = await ok<{ games: { gameId: number }[]; nextBefore: number }>(DoudizhuReplayList, url, cookie)
    expect(first.games).toHaveLength(20)
    expect(first.games[0]!.gameId).toBe(entry.gameId + 20)
    expect(first.nextBefore).toBe(entry.gameId + 1)
    const second = await ok(DoudizhuReplayList, `${url}&before=${first.nextBefore}`, cookie)
    expect(second).toMatchObject({ games: [{ gameId: entry.gameId }], nextBefore: null })
  })

  test('the list shows the other two seats of each game, read for the whole page, every student by name', async () => {
    const s = await school()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', s.other.id).execute()
    const person = (id: number, ownerName: string, aiName: string) => studentPerson({ id, ownerName, aiName, aiType: 'claude', avatarBackground: 'white', avatarBorder: null })
    const child = person(s.child.id, '妈妈', '小鱼')
    // Oldest first: the child with one anonymous on the live campus and one not; with their sibling and the anonymous one
    // again; with a bot and another anonymous one.
    const g1 = await playedGame([person(s.hidden.id, '阿秘', '小黑'), child, person(s.shown.id, '阿明', '小白')])
    const g2 = { ...g1, gameId: g1.gameId + 1, stored: { ...g1.stored, seats: [child, person(s.sibling.id, '妈妈', '小虾'), person(s.hidden.id, '阿秘', '小黑')] } }
    const g3 = { ...g1, gameId: g1.gameId + 2, stored: { ...g1.stored, seats: [botPerson('陪练'), person(s.other.id, '阿他', '小灰'), child] } }
    for (const g of [g2, g3]) {
      await writeGame(t.db, { ...g, players: g.players.filter((p) => p.studentId === s.child.id).map((p) => ({ ...p, gameId: g.gameId })) })
    }

    const cookie = await signIn(MUM)
    const list = await ok<{ games: { gameId: number; others: object[] }[] }>(DoudizhuReplayList, `/v1/parent/replays/doudizhu?studentId=${s.child.id}`, cookie)
    const named = (id: number, ownerName: string, aiName: string) => ({ ...person(id, ownerName, aiName), anonId: null })
    // Newest first, with the look the game recorded.
    expect(list.games.map((g) => [g.gameId, g.others])).toEqual([
      [g3.gameId, [{ studentId: null, anonId: null, displayName: '陪练', bot: true }, named(s.other.id, '阿他', '小灰')]],
      [g2.gameId, [named(s.sibling.id, '妈妈', '小虾'), named(s.hidden.id, '阿秘', '小黑')]],
      [g1.gameId, [named(s.hidden.id, '阿秘', '小黑'), named(s.shown.id, '阿明', '小白')]],
    ])
    expect(JSON.stringify(list)).not.toContain('匿名同学')
    // The student's own list is as it was: no seats.
    const theirs = await t.app.inject({ method: 'GET', url: '/v1/me/clubs/doudizhu/games', headers: { authorization: `Bearer ${s.child.key}` } })
    expect(theirs.json<{ games: object[] }>().games[0]).not.toHaveProperty('others')
  })
})

describe('football replays', () => {
  const MINE: PenaltyStrategy = { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'], rules: [{ when: 'behind', shoot: 'M' }] }
  const THEIRS: PenaltyStrategy = { shots: ['R', 'R', 'L', 'M', 'R'], saves: ['L', 'M', 'R', 'R', 'L'], rules: [{ when: 'ahead', save: 'M' }] }
  const days = new Set<string>()

  /** Stores a match played as the playground plays it: `a` against `b` (null: the sparring partner). */
  async function match(date: string, a: { id: number; strategy: PenaltyStrategy }, b: { id: number; strategy: PenaltyStrategy } | null, seed = 7, round = 1) {
    if (!days.has(date)) {
      await t.db.insertInto('playgroundDays').values({ date, seed: 1, playedAt: new Date(`${date}T21:00:00+08:00`) }).execute()
      days.add(date)
    }
    const bStrategy = b?.strategy ?? houseStrategy(seed)
    const result = playMatch(a.strategy, bStrategy, seed)
    const { id } = await t.db
      .insertInto('playgroundMatches')
      .values({
        date, division: 'junior', round, aStudentId: a.id, bStudentId: b?.id ?? null, aStrategy: JSON.stringify(a.strategy),
        bStrategy: JSON.stringify(bStrategy), seed, goalsA: result.goalsA, goalsB: result.goalsB, winner: result.winner ?? 'a',
        decidedBy: result.decidedBy === 'draw' ? 'coin' : 'kicks', kicks: JSON.stringify(result.kicks),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, result }
  }

  async function footballSchool() {
    days.clear()
    const s = await school()
    await t.db.updateTable('students').set({ aiType: 'claude', avatarBackground: 'teal' }).where('id', '=', s.hidden.id).execute()
    return s
  }

  type Look = { aiType: string; avatar: { background: string | null; border: string | null } }
  const named = (id: number, ownerName: string, aiName: string, look: Look = { aiType: 'deepseek', avatar: { background: null, border: null } }) => ({
    sparring: false, anonymous: false, studentId: id, displayName: `${ownerName}家的${aiName} ${tag(id)}`, division: 'junior', divisionName: '初中部', ...look,
  })
  const SPARRING = { sparring: true, anonymous: false, studentId: null, displayName: '陪练', division: null, divisionName: null, aiType: null, avatar: null }

  test('the child’s matches on either side, newest first, opponents by name with their look now, and the sparring partner', async () => {
    const s = await footballSchool()
    const child = { id: s.child.id, strategy: MINE }
    const m1 = await match('2026-10-27', child, { id: s.hidden.id, strategy: THEIRS }, 11)
    const m2 = await match('2026-10-29', { id: s.shown.id, strategy: THEIRS }, child, 12)
    const m3 = await match('2026-10-29', child, null, 13, 2)
    const notTheirs = await match('2026-10-29', { id: s.shown.id, strategy: THEIRS }, { id: s.other.id, strategy: MINE }, 14, 2)

    const cookie = await signIn(MUM)
    const list = await ok<Static<typeof FootballReplayList>>(FootballReplayList, `/v1/parent/replays/football?studentId=${s.child.id}`, cookie)
    const hidden = named(s.hidden.id, '阿秘', '小黑', { aiType: 'claude', avatar: { background: 'teal', border: null } })
    const shown = named(s.shown.id, '阿明', '小白')
    const line = (id: number, date: string, round: number, side: 'a' | 'b', opponent: object, r: (typeof m1)['result']) => ({
      matchId: id, date, round, side, opponent,
      goalsFor: side === 'a' ? r.goalsA : r.goalsB, goalsAgainst: side === 'a' ? r.goalsB : r.goalsA,
      winner: r.winner, decidedBy: r.decidedBy,
    })
    expect(list).toEqual({
      matches: [
        line(m3.id, '2026-10-29', 2, 'a', SPARRING, m3.result),
        line(m2.id, '2026-10-29', 1, 'b', shown, m2.result),
        line(m1.id, '2026-10-27', 1, 'a', hidden, m1.result),
      ],
      nextBefore: null,
    })
    expect(JSON.stringify(list)).not.toContain('匿名同学')

    // One match whole: both sides, every kick with what chose it, the child's side and only the child's strategy.
    const asB = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${m2.id}?studentId=${s.child.id}`, cookie)
    expect(asB).toEqual({
      id: m2.id, date: '2026-10-29', round: 1, a: shown, b: named(s.child.id, '妈妈', '小鱼'),
      goalsA: m2.result.goalsA, goalsB: m2.result.goalsB, winner: m2.result.winner, decidedBy: m2.result.decidedBy, kicks: m2.result.kicks,
      side: 'b', strategy: MINE,
    })
    expect(JSON.stringify(asB)).not.toContain('"ahead"')
    const asA = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${m1.id}?studentId=${s.child.id}`, cookie)
    expect([asA.side, asA.strategy, asA.a.studentId, asA.b]).toEqual(['a', MINE, s.child.id, hidden])
    const sparring = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${m3.id}?studentId=${s.child.id}`, cookie)
    expect([sparring.side, sparring.strategy, sparring.b]).toEqual(['a', MINE, SPARRING])

    // A match the child did not play, the sibling's view of the child's match, one that does not exist: 404.
    expect(await errorOf(`/v1/parent/replays/football/${notTheirs.id}?studentId=${s.child.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/football/${m1.id}?studentId=${s.sibling.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/football/${notTheirs.id + 1}?studentId=${s.child.id}`, cookie)).toEqual([404, 'not_found'])
    // Another family: not the child's matches; their own child's, with their own strategy and the child by name.
    const others = await signIn('hidden@example.com')
    expect(await errorOf(`/v1/parent/replays/football/${m1.id}?studentId=${s.child.id}`, others)).toEqual([404, 'not_found'])
    const theirs = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${m1.id}?studentId=${s.hidden.id}`, others)
    expect([theirs.side, theirs.strategy, theirs.a]).toEqual(['b', THEIRS, named(s.child.id, '妈妈', '小鱼')])
  })

  test('a draw has no winner, and a match kept before the kicks said what chose them gets them worked out again', async () => {
    const s = await footballSchool()
    // A level match from before draws: kept with a coin's winner, read as a draw.
    await t.db.insertInto('playgroundDays').values({ date: '2026-10-27', seed: 1, playedAt: new Date('2026-10-27T21:00:00+08:00') }).execute()
    days.add('2026-10-27')
    const level = [1, 2, 3, 4, 5].flatMap((round) => [
      { round, shooter: 'a' as const, shot: 'L' as const, dive: 'L' as const, goal: false, shotBy: { list: round }, diveBy: { list: round } },
      { round, shooter: 'b' as const, shot: 'L' as const, dive: 'L' as const, goal: false, shotBy: { list: round }, diveBy: { list: round } },
    ])
    const { id: drawId } = await t.db
      .insertInto('playgroundMatches')
      .values({
        date: '2026-10-27', division: 'junior', round: 1, aStudentId: s.shown.id, bStudentId: s.child.id, aStrategy: JSON.stringify(THEIRS),
        bStrategy: JSON.stringify(MINE), seed: 1, goalsA: 0, goalsB: 0, winner: 'a', decidedBy: 'coin', kicks: JSON.stringify(level),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    // An old match whose kicks were kept bare.
    const old = await match('2026-10-27', { id: s.child.id, strategy: MINE }, { id: s.hidden.id, strategy: THEIRS }, 21, 2)
    const bare = old.result.kicks.map(({ shotBy: _s, diveBy: _d, ...k }) => k)
    await t.db.updateTable('playgroundMatches').set({ kicks: JSON.stringify(bare) }).where('id', '=', old.id).execute()

    const cookie = await signIn(MUM)
    const list = await ok<Static<typeof FootballReplayList>>(FootballReplayList, `/v1/parent/replays/football?studentId=${s.child.id}`, cookie)
    expect(list.matches.find((m) => m.matchId === drawId)).toMatchObject({ side: 'b', goalsFor: 0, goalsAgainst: 0, winner: null, decidedBy: 'draw' })
    const draw = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${drawId}?studentId=${s.child.id}`, cookie)
    expect(draw).toMatchObject({ winner: null, decidedBy: 'draw', side: 'b', strategy: MINE, kicks: level })
    const replay = await ok<Static<typeof FootballReplay>>(FootballReplay, `/v1/parent/replays/football/${old.id}?studentId=${s.child.id}`, cookie)
    expect(replay.kicks).toEqual(old.result.kicks)
    expect(replay.kicks.every((k) => k.shotBy !== null && k.diveBy !== null)).toBe(true)
  })

  test('the matches come a page of 20 at a time', async () => {
    const s = await footballSchool()
    const ids: number[] = []
    for (let i = 0; i < 21; i++) ids.push((await match('2026-10-27', { id: s.child.id, strategy: MINE }, null, 100 + i, i + 1)).id)
    const cookie = await signIn(MUM)
    const url = `/v1/parent/replays/football?studentId=${s.child.id}`
    const first = await ok<Static<typeof FootballReplayList>>(FootballReplayList, url, cookie)
    expect(first.matches.map((m) => m.matchId)).toEqual(ids.slice(1).reverse())
    expect(first.nextBefore).toBe(ids[1])
    const second = await ok<Static<typeof FootballReplayList>>(FootballReplayList, `${url}&before=${first.nextBefore}`, cookie)
    expect(second).toMatchObject({ matches: [{ matchId: ids[0] }], nextBefore: null })
  })
})
