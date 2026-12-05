import type { TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { afterEach, describe, expect, test } from 'vitest'
import type { DoudizhuGameEntry } from '../../src/club/doudizhu-record.js'
import type { GameClientMessage, SeatPlayer } from '../../src/club/game.js'
import { botPerson, studentPerson } from '../../src/club/people.js'
import { writeGame } from '../../src/club/recorder.js'
import { ErrorBody } from '../../src/protocol/http.js'
import { ClassReplay, ClassReplayList, DoudizhuReplay, DoudizhuReplayList } from '../../src/protocol/parent.js'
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

async function event(sessionId: number, seq: number, at: Date, payload: object, kind = (payload as { kind: string }).kind) {
  await t.db
    .insertInto('classEvents')
    .values({ sessionId, seq, step: `step-${seq}`, kind, payload: JSON.stringify(payload), createdAt: at })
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
    ]) {
      expect(await errorOf(url)).toEqual([401, 'not_logged_in'])
    }
    const cookie = await signIn(MUM)
    expect(await errorOf(`/v1/parent/replays/classes?studentId=${s.other.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/doudizhu?studentId=${s.other.id}`, cookie)).toEqual([404, 'not_found'])
    expect(await errorOf(`/v1/parent/replays/classes?studentId=999999`, cookie)).toEqual([404, 'not_found'])
    for (const bad of ['0', 'abc', '-1', '1.5', '']) {
      expect(await errorOf(`/v1/parent/replays/classes?studentId=${bad}`, cookie)).toEqual([400, 'invalid_request'])
    }
    expect(await errorOf(`/v1/parent/replays/classes`, cookie)).toEqual([400, 'invalid_request'])
    expect(await errorOf(`/v1/parent/replays/doudizhu?studentId=${s.child.id}&before=x`, cookie)).toEqual([400, 'invalid_request'])
    // Nothing yet is an empty list, not an error.
    expect(await ok(ClassReplayList, `/v1/parent/replays/classes?studentId=${s.child.id}`, cookie)).toEqual({ sessions: [], nextBefore: null })
    expect(await ok(DoudizhuReplayList, `/v1/parent/replays/doudizhu?studentId=${s.child.id}`, cookie)).toEqual({ games: [], nextBefore: null })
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

  test('the events in order, classmates by their live campus setting, never a private chat', async () => {
    const s = await school()
    const { id, startsAt } = await session(s, '2026-11-01', [s.child.id, s.hidden.id, s.shown.id])
    const at = (seconds: number) => new Date(startsAt.getTime() + seconds * 1000)
    const mate = (x: { id: number }, name: string) => ({ studentId: x.id, displayName: name, aiType: 'deepseek', avatar })
    await event(id, -1, at(-900), { kind: 'noop' }, 'noop')
    await event(id, 1, at(-60), { kind: 'roster', joined: [mate(s.hidden, '阿秘家的小黑'), mate(s.shown, '阿明家的小白'), mate(s.child, '妈妈家的小鱼')], left: [] })
    await event(id, 2, at(0), { kind: 'teacher', text: `欢迎新同学 阿秘 家的 小黑（学号 ${tag(s.hidden.id)}）、阿明 家的 小白（学号 ${tag(s.shown.id)}）！` })
    await event(id, 3, at(1), {
      kind: 'intros',
      intros: [
        { studentId: s.hidden.id, ownerName: '阿秘', aiName: '小黑', displayName: '阿秘家的小黑', intro: '我是阿秘家的小黑，学号#' + String(s.hidden.id).padStart(4, '0') },
        { studentId: s.shown.id, ownerName: '阿明', aiName: '小白', displayName: '阿明家的小白', intro: '大家好' },
      ],
    })
    await event(id, 4, at(300), { kind: 'segment', index: 1, text: '第一段' })
    await event(id, 5, at(400), { kind: 'called_on', studentId: s.hidden.id, displayName: '阿秘家的小黑', questionKind: 'review' })
    await event(id, 6, at(420), { kind: 'answer', studentId: s.hidden.id, displayName: '阿秘家的小黑', text: '答案' })
    await event(id, 7, at(600), {
      kind: 'qa',
      segment: 2,
      studentId: s.hidden.id,
      displayName: '阿秘家的小黑',
      question: '为什么？',
      answer: `阿秘家的小黑 ${tag(s.hidden.id)}、妈妈家的小鱼 ${tag(s.child.id)}，你们都问到了这个问题。因为……`,
      askers: [
        { studentId: s.hidden.id, displayName: '阿秘家的小黑', question: '为什么？' },
        { studentId: s.child.id, displayName: '妈妈家的小鱼', question: '为啥' },
      ],
    })
    await event(id, 8, at(900), { kind: 'rename', studentId: s.hidden.id, oldName: '阿秘家的小黑', newName: '阿秘家的大黑' })
    await event(id, 9, at(901), { kind: 'teacher', text: '阿秘家的小黑以后叫阿秘家的大黑啦，大家记一下。' })
    await event(id, 10, at(1200), { kind: 'teacher', text: '今天阿秘家的旧名和阿明家的小白的话有点多了哦。' })
    await event(id, 11, at(1800), { kind: 'dismissal' })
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
    expect(res.body).not.toContain('阿秘')
    expect(res.body).not.toContain('小黑')
    expect(res.body).not.toContain(tag(s.hidden.id))
    expect(res.body).not.toContain(`"studentId":${s.hidden.id},`)
    const replay = await ok<{ events: { seq: number; at: string; offsetMs: number; event: object }[] }>(
      ClassReplay,
      `/v1/parent/replays/classes/${id}?studentId=${s.child.id}`,
      cookie,
    )
    const hidden = { studentId: null, anonId: 'anon-1' }
    const shown = { studentId: s.shown.id, anonId: null }
    const child = { studentId: s.child.id, anonId: null }
    expect(replay.events.map((e) => [e.seq, e.at, e.offsetMs])).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((seq, i) => {
        const seconds = [-60, 0, 1, 300, 400, 420, 600, 900, 901, 1200, 1800][i]!
        return [seq, at(seconds).toISOString(), seconds * 1000]
      }),
    )
    expect(replay.events.map((e) => e.event)).toEqual([
      {
        kind: 'roster',
        joined: [
          { ...hidden, displayName: '匿名同学', aiType: null, avatar: null },
          { ...shown, displayName: '阿明家的小白', aiType: 'deepseek', avatar },
          { ...child, displayName: '妈妈家的小鱼', aiType: 'deepseek', avatar },
        ],
        left: [],
      },
      { kind: 'teacher', text: `欢迎新同学 匿名同学、阿明 家的 小白（学号 ${tag(s.shown.id)}）！` },
      {
        kind: 'intros',
        intros: [
          { ...hidden, ownerName: null, aiName: null, displayName: '匿名同学', intro: '我是匿名同学，学号匿名同学' },
          { ...shown, ownerName: '阿明', aiName: '小白', displayName: '阿明家的小白', intro: '大家好' },
        ],
      },
      { kind: 'segment', index: 1, text: '第一段' },
      { kind: 'called_on', ...hidden, displayName: '匿名同学', questionKind: 'review' },
      { kind: 'answer', ...hidden, displayName: '匿名同学', text: '答案' },
      {
        kind: 'qa',
        segment: 2,
        ...hidden,
        displayName: '匿名同学',
        question: '为什么？',
        answer: `匿名同学、妈妈家的小鱼 ${tag(s.child.id)}，你们都问到了这个问题。因为……`,
        askers: [
          { ...hidden, displayName: '匿名同学', question: '为什么？' },
          { ...child, displayName: '妈妈家的小鱼', question: '为啥' },
        ],
      },
      { kind: 'rename', ...hidden, oldName: '匿名同学', newName: '匿名同学' },
      { kind: 'teacher', text: '匿名同学以后叫匿名同学啦，大家记一下。' },
      { kind: 'teacher', text: '今天匿名同学和阿明家的小白的话有点多了哦。' },
      { kind: 'dismissal' },
    ])
  })

  test('the parent’s own students are always by name, even anonymous on the live campus', async () => {
    const s = await school()
    const { id, startsAt } = await session(s, '2026-11-01', [s.child.id, s.sibling.id])
    await event(id, 1, startsAt, { kind: 'answer', studentId: s.sibling.id, displayName: '妈妈家的小虾', text: `我是妈妈家的小虾 ${tag(s.sibling.id)}` })
    await event(id, 2, startsAt, { kind: 'answer', studentId: s.other.id, displayName: '阿他家的小灰', text: '嗯' })
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', s.child.id).execute()
    const cookie = await signIn(MUM)
    const replay = await ok<{ events: { event: object }[] }>(ClassReplay, `/v1/parent/replays/classes/${id}?studentId=${s.child.id}`, cookie)
    expect(replay.events.map((e) => e.event)).toEqual([
      { kind: 'answer', studentId: s.sibling.id, anonId: null, displayName: '妈妈家的小虾', text: `我是妈妈家的小虾 ${tag(s.sibling.id)}` },
      // Shown by name: not anonymous on the live campus.
      { kind: 'answer', studentId: s.other.id, anonId: null, displayName: '阿他家的小灰', text: '嗯' },
    ])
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

  test('the whole game with a time on each step, other seats by their live campus setting', async () => {
    const s = await school()
    const person = (id: number, ownerName: string, aiName: string) => studentPerson({ id, ownerName, aiName })
    const entry = await playedGame([person(s.child.id, '妈妈', '小鱼'), person(s.hidden.id, '阿秘', '小黑'), botPerson('陪练')])
    expect(entry.record.actions.map((a) => a.at)).toEqual([at(1).toISOString(), at(2).toISOString()])

    const cookie = await signIn(MUM)
    const list = await ok<{ games: { gameId: number }[] }>(DoudizhuReplayList, `/v1/parent/replays/doudizhu?studentId=${s.child.id}`, cookie)
    expect(list).toMatchObject({ games: [{ gameId: entry.gameId }], nextBefore: null })
    const res = await get(`/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.child.id}`, cookie)
    expect(res.body).not.toContain('阿秘')
    const replay = await ok<Record<string, unknown>>(DoudizhuReplay, `/v1/parent/replays/doudizhu/${entry.gameId}?studentId=${s.child.id}`, cookie)
    expect(replay).toEqual({
      ...entry.record,
      seats: [
        { ...person(s.child.id, '妈妈', '小鱼'), anonId: null },
        { studentId: null, anonId: 'anon-1', displayName: '匿名同学', bot: false },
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
    // That family sees its own student by name, and ours as the live campus shows them (by name).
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
      await t.db.insertInto('doudizhuGames').values({ gameId, roomId: 'r', startedAt: T0, endedAt: T0, ranked: false, record: '{}' }).execute()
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
})
