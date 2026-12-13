import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { publicWeeks } from '../../src/club/doudizhu-public.js'
import { join } from '../../src/club/members.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import { PublicDoudizhuGames, PublicDoudizhuLeaderboard } from '../../src/protocol/activities.js'
import type { StudentStatus } from '../../src/shared/schema.js'
import type { SwitchName } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// The Dou Dizhu club's public weekly board and the games of the week of each student on it (src/club/doudizhu-public.ts):
// the weeks that may be asked for, who is shown how, and who gets the same 404.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

/** Saturday 2026-11-21 in Shanghai (the example school's timezone). */
const NOW = new Date('2026-11-21T20:00:00+08:00')
const THIS_WEEK = '2026-11-16'
const WEEKS = ['2026-11-16', '2026-11-09', '2026-11-02', '2026-10-26']
/** Times inside this week, the week before, and the week before the 4 shown. */
const IN_WEEK = new Date('2026-11-18T20:30:00+08:00')
const LAST_WEEK = new Date('2026-11-12T20:30:00+08:00')
const TOO_OLD = new Date('2026-10-20T20:30:00+08:00')
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')

let t: TestApp
let club: ClubService
let switchedOff: Set<SwitchName>
let classId: number

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(NOW)
  switchedOff = new Set()
  club = createClubService({
    db: t.db,
    config: t.config,
    clock: t.clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    switches: { isOn: (name) => !switchedOff.has(name) },
    activities: { moderator: exampleModerator() },
  })
  await club.app.ready()
  classId = await insertClass(t.db, { division: 'junior', classNo: 1 })
  nextGame = 1
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

/** A student in class 1 and a member of the club; `anonymous` on the live campus when asked. */
async function student(p: { anonymous?: boolean; status?: StudentStatus; member?: boolean } = {}): Promise<number> {
  const { id } = await insertStudent(t.db, { status: p.status ?? 'active', classId, createdAt: REGISTERED, aiName: '小鱼' })
  if (p.member !== false) await join(t.db, id, 'doudizhu', REGISTERED)
  if (p.anonymous === true) await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', id).execute()
  return id
}

interface Seat {
  studentId: number
  score: number
  role?: 'landlord' | 'farmer' | null
  won?: boolean
}

let nextGame = 1
/** Stores a game straight into both tables, a row for each seat given. */
async function game(endedAt: Date, seats: Seat[], ranked = true): Promise<number> {
  const gameId = nextGame++
  await t.db.insertInto('doudizhuGames').values({ gameId, roomId: 'r1', startedAt: endedAt, endedAt, ranked, record: '{}' }).execute()
  await t.db
    .insertInto('doudizhuGamePlayers')
    .values(
      seats.map((s, seat) => ({
        gameId,
        seat,
        studentId: s.studentId,
        role: s.role === undefined ? (seat === 0 ? 'landlord' : 'farmer') : s.role,
        won: s.won ?? s.score > 0,
        score: s.score,
        multiplier: 4,
        ranked,
        endedAt,
        bombs: 0,
        rockets: 0,
        spring: false,
        antiSpring: false,
        timeouts: 0,
        trusteeMoves: 0,
        illegalMoves: 0,
        ip: '10.0.0.9',
      })),
    )
    .execute()
  return gameId
}

const get = (url: string) => club.app.inject({ method: 'GET', url })
const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code

describe('publicWeeks', () => {
  test('this week and the 3 before, by their Mondays, newest first', () => {
    expect(publicWeeks(NOW, 'Asia/Shanghai')).toEqual(WEEKS)
    // Sunday 23:59 is still the week; a minute later the next.
    expect(publicWeeks(new Date('2026-11-22T23:59:00+08:00'), 'Asia/Shanghai')[0]).toBe(THIS_WEEK)
    expect(publicWeeks(new Date('2026-11-23T00:00:00+08:00'), 'Asia/Shanghai')[0]).toBe('2026-11-23')
  })
})

describe('GET /v1/clubs/doudizhu/leaderboard', () => {
  test('the week\'s board with no key: ranked, shown as on the public walls, no class', async () => {
    const [a, b, c] = [await student(), await student(), await student({ anonymous: true })]
    await game(IN_WEEK, [
      { studentId: a, score: 8 },
      { studentId: b, score: -4 },
      { studentId: c, score: -4 },
    ])
    // A game with bots counts for nobody's board.
    await game(IN_WEEK, [{ studentId: b, score: 50 }], false)
    const res = await get('/v1/clubs/doudizhu/leaderboard')
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(Value.Check(PublicDoudizhuLeaderboard, body)).toBe(true)
    expect(Object.keys(body).sort()).toEqual(['entries', 'moreTied', 'weekStartsOn', 'weeks'])
    expect(body.weekStartsOn).toBe(THIS_WEEK)
    expect(body.weeks).toEqual(WEEKS)
    expect(body.moreTied).toBeNull()
    expect(body.entries.map((e: { rank: number; points: number; games: number }) => [e.rank, e.points, e.games])).toEqual([
      [1, 8, 1],
      [2, -4, 1],
      [2, -4, 1],
    ])
    expect(body.entries[0].student).toMatchObject({ anonymous: false, studentId: a, aiType: 'deepseek' })
    expect(body.entries[0].student.displayName).toMatch(/家的小鱼 #\d{4}$/)
    expect(Object.keys(body.entries[0]).sort()).toEqual(['games', 'points', 'rank', 'student'])
    // b and c tie: listed by number; c, anonymous, with no number or look.
    expect(body.entries[1].student.studentId).toBe(b)
    expect(body.entries[2].student).toEqual({ anonymous: true, studentId: null, displayName: '匿名同学', aiType: null, avatar: null })
  })

  test('an earlier week by its Monday, counting only that week\'s games', async () => {
    const a = await student()
    const b = await student()
    await game(LAST_WEEK, [{ studentId: a, score: 6 }, { studentId: b, score: -6 }])
    await game(IN_WEEK, [{ studentId: b, score: 10 }, { studentId: a, score: -10 }])
    await game(TOO_OLD, [{ studentId: a, score: 100 }])
    const last = (await get('/v1/clubs/doudizhu/leaderboard?week=2026-11-09')).json()
    expect(last.weekStartsOn).toBe('2026-11-09')
    expect(last.weeks).toEqual(WEEKS)
    expect(last.entries.map((e: { student: { studentId: number }; points: number }) => [e.student.studentId, e.points])).toEqual([
      [a, 6],
      [b, -6],
    ])
    const now = (await get(`/v1/clubs/doudizhu/leaderboard?week=${THIS_WEEK}`)).json()
    expect(now.entries.map((e: { student: { studentId: number }; points: number }) => [e.student.studentId, e.points])).toEqual([
      [b, 10],
      [a, -10],
    ])
    expect((await get('/v1/clubs/doudizhu/leaderboard?week=2026-10-26')).json().entries).toEqual([])
  })

  test('only current members are listed, in past weeks too', async () => {
    const a = await student()
    const left = await student({ member: false })
    const dropped = await student({ status: 'dropped' })
    await game(LAST_WEEK, [{ studentId: a, score: 1 }, { studentId: left, score: 5 }, { studentId: dropped, score: 9 }])
    const body = (await get('/v1/clubs/doudizhu/leaderboard?week=2026-11-09')).json()
    expect(body.entries.map((e: { student: { studentId: number } }) => e.student.studentId)).toEqual([a])
  })

  test('a week that is not one of the 4 shown, or not a date, is a 400', async () => {
    for (const week of ['2026-11-17', '2026-10-19', '2026-11-23', '2026-11-30', '2026-02-30', 'last']) {
      const res = await get(`/v1/clubs/doudizhu/leaderboard?week=${week}`)
      expect(res.statusCode, week).toBe(400)
      expect(codeOf(res)).toBe('invalid_request')
    }
  })

  test('still readable while the club is switched off', async () => {
    switchedOff.add('clubDoudizhu')
    expect((await get('/v1/clubs/doudizhu/leaderboard')).statusCode).toBe(200)
  })
})

describe('GET /v1/clubs/doudizhu/leaderboard/students/{studentId}/games', () => {
  const gamesOf = (id: number | string, query = '') => get(`/v1/clubs/doudizhu/leaderboard/students/${id}/games${query}`)

  test('the ranked games of the week with a landlord, newest first, with the two opponents and no cards', async () => {
    const a = await student()
    const b = await student()
    const hidden = await student({ anonymous: true })
    const gone = await student({ member: false })
    const first = await game(IN_WEEK, [{ studentId: a, score: 8 }, { studentId: b, score: -4 }, { studentId: hidden, score: -4 }])
    // The opponent who left school afterwards.
    const second = await game(new Date('2026-11-19T21:00:00+08:00'), [
      { studentId: b, score: 4 },
      { studentId: a, score: -2, won: false },
      { studentId: gone, score: -2 },
    ])
    await t.db.updateTable('students').set({ status: 'expelled', classId: null }).where('id', '=', gone).execute()
    // Not listed: a game with bots, one with no landlord, one from last week.
    await game(IN_WEEK, [{ studentId: a, score: 6 }], false)
    await game(IN_WEEK, [{ studentId: a, score: 0, role: null }, { studentId: b, score: 0, role: null }, { studentId: hidden, score: 0, role: null }])
    await game(LAST_WEEK, [{ studentId: a, score: 3 }, { studentId: b, score: -3 }])

    const res = await gamesOf(a)
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(Value.Check(PublicDoudizhuGames, body)).toBe(true)
    expect(body.weekStartsOn).toBe(THIS_WEEK)
    expect(body.entry).toMatchObject({ rank: 1, points: 6, games: 3, student: { studentId: a } })
    expect(body.nextBefore).toBeNull()
    expect(body.games.map((g: { gameId: number }) => g.gameId)).toEqual([second, first])
    const [newest, older] = body.games
    expect(Object.keys(newest).sort()).toEqual(['endedAt', 'gameId', 'opponents', 'role', 'score', 'won'])
    expect(newest).toMatchObject({ role: 'farmer', won: false, score: -2, endedAt: '2026-11-19T13:00:00.000Z' })
    expect(newest.opponents[0]).toMatchObject({ anonymous: false, studentId: b })
    expect(newest.opponents[1]).toEqual({ anonymous: true, studentId: null, displayName: '已离校的同学', aiType: null, avatar: null })
    expect(older).toMatchObject({ role: 'landlord', won: true, score: 8 })
    expect(older.opponents[1]).toEqual({ anonymous: true, studentId: null, displayName: '匿名同学', aiType: null, avatar: null })

    // Last week's games, for last week's board.
    const last = (await gamesOf(a, '?week=2026-11-09')).json()
    expect(last.weekStartsOn).toBe('2026-11-09')
    expect(last.games.map((g: { score: number }) => g.score)).toEqual([3])
  })

  test('20 a page, newest first, by game number', async () => {
    const a = await student()
    const b = await student()
    for (let i = 0; i < 25; i++) await game(IN_WEEK, [{ studentId: a, score: 1 }, { studentId: b, score: -1 }])
    const first = (await gamesOf(a)).json()
    expect(first.games).toHaveLength(20)
    expect(first.games[0].gameId).toBe(25)
    expect(first.nextBefore).toBe(6)
    const second = (await gamesOf(a, `?before=${first.nextBefore}`)).json()
    expect(second.games.map((g: { gameId: number }) => g.gameId)).toEqual([5, 4, 3, 2, 1])
    expect(second.nextBefore).toBeNull()
    expect((await gamesOf(a, '?before=-1')).statusCode).toBe(400)
  })

  test('anyone not listed, anonymous, or not a student at all gets the same 404', async () => {
    const listed = await student()
    const hidden = await student({ anonymous: true })
    const below = await student()
    // Ranks 1 to 10, and an 11th below them.
    const others = [listed, hidden]
    for (let i = 0; i < 8; i++) others.push(await student())
    for (const [i, id] of others.entries()) await game(IN_WEEK, [{ studentId: id, score: 100 - i }])
    await game(IN_WEEK, [{ studentId: below, score: 1 }])
    expect((await gamesOf(listed)).statusCode).toBe(200)
    const bodies = []
    for (const id of [hidden, below, 999_999]) {
      const res = await gamesOf(id)
      expect(res.statusCode, String(id)).toBe(404)
      bodies.push(res.body)
    }
    expect(new Set(bodies).size).toBe(1)
    // Listed this week, but not the week asked for.
    expect((await gamesOf(listed, '?week=2026-11-09')).statusCode).toBe(404)
    expect((await gamesOf('abc')).statusCode).toBe(400)
    expect((await gamesOf(listed, '?week=2026-11-17')).statusCode).toBe(400)
  })
})
