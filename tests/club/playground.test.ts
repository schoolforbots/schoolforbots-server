import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { playMatch, type PenaltyStrategy } from '../../src/club/penalties.js'
import { playDay, playDueDays } from '../../src/club/playground.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import {
  PlaygroundMyResults,
  PlaygroundStrategyResult,
  PlaygroundToday,
  PublicPlaygroundResults,
} from '../../src/protocol/activities.js'
import { ClubLiveResult } from '../../src/protocol/http.js'
import type { SwitchName } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// The playground: strategies handed in until 21:00, the day's matches played once from then, and the results.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
const NOON = new Date('2026-11-02T12:00:00+08:00')
const CLOSING = new Date('2026-11-02T21:00:00+08:00')
const TODAY = '2026-11-02'

const STRATEGY: PenaltyStrategy = { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'], rules: [{ when: 'behind', shoot: 'M' }] }
const OTHER: PenaltyStrategy = { shots: ['R', 'R', 'L', 'M', 'R'], saves: ['L', 'M', 'R', 'R', 'L'] }

let t: TestApp
let club: ClubService
let switchedOff: Set<SwitchName>

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(NOON)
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
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

let classNo = 0

async function student(p: Parameters<typeof insertStudent>[1] = {}) {
  const division = p.division ?? 'junior'
  const classId = await insertClass(t.db, { division, classNo: ++classNo })
  return insertStudent(t.db, { status: 'active', division, classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
}

function call(method: 'GET' | 'POST', url: string, key?: string, payload?: unknown) {
  return club.app.inject({
    method,
    url,
    headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    ...(payload === undefined ? {} : { payload: payload as object }),
  })
}

const submit = (key: string, strategy: unknown = STRATEGY) => call('POST', '/v1/me/activities/playground/strategy', key, strategy)
const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code
const matches = () => t.db.selectFrom('playgroundMatches').selectAll().orderBy('id').execute()

describe('handing in a strategy', () => {
  test('a student hands in today\'s strategy and replaces it until 21:00; then it is closed until tomorrow', async () => {
    const a = await student()
    const before = await call('GET', '/v1/me/activities/playground', a.key)
    expect(before.statusCode).toBe(200)
    expect(Value.Check(PlaygroundToday, before.json())).toBe(true)
    expect(before.json()).toMatchObject({ date: TODAY, closesAt: CLOSING.toISOString(), open: true, played: false, matchesPerStudent: 3, strategy: null, updatedAt: null })
    expect(before.json().hints).toContain('POST /v1/me/activities/playground/strategy')

    const first = await submit(a.key)
    expect(first.statusCode).toBe(200)
    expect(Value.Check(PlaygroundStrategyResult, first.json())).toBe(true)
    expect(first.json()).toMatchObject({ date: TODAY, strategy: STRATEGY })
    t.clock.set(new Date('2026-11-02T20:59:00+08:00'))
    expect((await submit(a.key, OTHER)).statusCode).toBe(200)
    expect((await call('GET', '/v1/me/activities/playground', a.key)).json()).toMatchObject({ strategy: OTHER, updatedAt: '2026-11-02T12:59:00.000Z' })
    expect(await t.db.selectFrom('playgroundStrategies').select('date').execute()).toEqual([{ date: TODAY }])

    t.clock.set(CLOSING)
    const late = await submit(a.key)
    expect([late.statusCode, codeOf(late)]).toEqual([409, 'playground_closed'])
    expect(late.json().error.retryAt).toBe('2026-11-02T16:00:00.000Z')
    expect((await call('GET', '/v1/me/activities/playground', a.key)).json()).toMatchObject({ open: false, strategy: OTHER })
  })

  test('only a student in school hands one in; a strategy outside the vocabulary is refused', async () => {
    const suspended = await student({ status: 'suspended' })
    const res = await submit(suspended.key)
    expect([res.statusCode, codeOf(res)]).toEqual([409, 'wrong_status'])
    const a = await student()
    for (const bad of [{ shots: ['L'], saves: STRATEGY.saves }, { ...STRATEGY, rules: [{ when: 'always', shoot: 'L' }] }, { ...STRATEGY, extra: 1 }]) {
      const r = await submit(a.key, bad)
      expect([r.statusCode, codeOf(r)]).toEqual([400, 'invalid_request'])
    }
    expect((await call('GET', '/v1/me/activities/playground')).statusCode).toBe(401)
  })

  test('none is taken once the day was played, even before its closing', async () => {
    const a = await student()
    await playDay({ db: t.db, config: t.config }, TODAY, NOON, 1)
    const res = await submit(a.key)
    expect([res.statusCode, codeOf(res)]).toEqual([409, 'playground_closed'])
  })
})

describe('playing a day', () => {
  test('at the closing, each student with a strategy plays three matches, the whole school together, a pure function of what is stored', async () => {
    const [a, b, c] = [await student(), await student(), await student()]
    const senior = await student({ division: 'senior' })
    const without = await student()
    const gone = await student()
    for (const s of [a, b, c, senior, gone]) expect((await submit(s.key, s === b ? OTHER : STRATEGY)).statusCode).toBe(200)
    await t.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', gone.id).execute()

    // Not before the closing.
    expect(await playDueDays({ db: t.db, config: t.config }, new Date(CLOSING.getTime() - 1))).toEqual([])
    expect(await playDueDays({ db: t.db, config: t.config }, CLOSING)).toEqual([TODAY])
    const rows = await matches()
    const plays = (id: number) => rows.filter((m) => m.aStudentId === id || m.bStudentId === id).length
    for (const s of [a, b, c, senior]) expect(plays(s.id)).toBe(3)
    expect(plays(without.id)).toBe(0)
    expect(plays(gone.id)).toBe(0)
    // Four entrants across two divisions, paired together: two matches a round, none with the sparring partner, and the
    // senior student meets juniors.
    for (let round = 1; round <= 3; round++) expect(rows.filter((m) => m.round === round)).toHaveLength(2)
    expect(rows.every((m) => m.bStudentId !== null)).toBe(true)
    expect(rows.filter((m) => m.aStudentId === senior.id || m.bStudentId === senior.id)).toHaveLength(3)
    // The division column keeps side A's division.
    for (const m of rows) expect(m.division).toBe(m.aStudentId === senior.id ? 'senior' : 'junior')
    for (const m of rows) {
      const result = playMatch(m.aStrategy, m.bStrategy, Number(m.seed))
      expect({ goalsA: m.goalsA, goalsB: m.goalsB, winner: m.winner, decidedBy: m.decidedBy, kicks: m.kicks }).toEqual(result)
    }
    const day = await t.db.selectFrom('playgroundDays').selectAll().executeTakeFirstOrThrow()
    expect(day.date).toBe(TODAY)
  })

  test('a day is played once, run again or by two at the same time', async () => {
    const [a, b] = [await student(), await student()]
    for (const s of [a, b]) await submit(s.key)
    const deps = { db: t.db, config: t.config }
    const runs = await Promise.all([playDueDays(deps, CLOSING), playDueDays(deps, CLOSING), playDay(deps, TODAY, CLOSING)])
    expect(runs.flat().filter((d) => d === TODAY)).toHaveLength(1)
    expect(await matches()).toHaveLength(3)
    expect(await playDay(deps, TODAY, CLOSING)).toBeNull()
    expect(await playDueDays(deps, new Date(CLOSING.getTime() + 3_600_000))).toEqual([])
    expect(await matches()).toHaveLength(3)
  })

  test('students of one owner never meet; a day missed is played the next day', async () => {
    const a = await student({ email: 'same@example.com' })
    const b = await student({ email: 'Same@example.com' })
    for (const s of [a, b]) await submit(s.key)
    // The service was down from before the closing to the next morning.
    const nextMorning = new Date('2026-11-03T08:00:00+08:00')
    expect(await playDueDays({ db: t.db, config: t.config }, nextMorning)).toEqual([TODAY])
    const rows = await matches()
    expect(rows).toHaveLength(6)
    expect(rows.every((m) => m.bStudentId === null)).toBe(true)
  })

  test('the tick starts the run once the day has closed', async () => {
    const [a, b] = [await student(), await student()]
    for (const s of [a, b]) await submit(s.key)
    await club.tick()
    await club.playground()
    expect(await matches()).toHaveLength(0)
    t.clock.set(new Date(CLOSING.getTime() + 61_000))
    await club.tick()
    await club.playground()
    expect(await matches()).toHaveLength(3)
  })
})

describe('the results', () => {
  async function playedDay() {
    const a = await student()
    const b = await student()
    const c = await student()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', b.id).execute()
    for (const s of [a, b, c]) await submit(s.key, s === a ? STRATEGY : OTHER)
    await playDay({ db: t.db, config: t.config }, TODAY, CLOSING, 12345)
    t.clock.set(new Date(CLOSING.getTime() + 60_000))
    return { a, b, c }
  }

  test('a student sees their matches of the newest day played and their line in the standings', async () => {
    const { a } = await playedDay()
    const res = await call('GET', '/v1/me/activities/playground/results', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PlaygroundMyResults, res.json())).toBe(true)
    const body = res.json()
    expect(body.date).toBe(TODAY)
    expect(body.matches).toHaveLength(3)
    for (const m of body.matches) {
      expect([m.a.studentId, m.b.studentId]).toContain(a.id)
      expect(m.kicks.length).toBeGreaterThanOrEqual(10)
      // Named for a student, even the anonymous.
      for (const p of [m.a, m.b]) if (!p.sparring) expect(p.anonymous).toBe(false)
    }
    expect(body.standing).toMatchObject({ played: 3, player: { studentId: a.id } })
    expect(body.standing.wins + body.standing.losses).toBe(3)

    const asked = await call('GET', `/v1/me/activities/playground/results?date=${TODAY}`, a.key)
    expect(asked.json().matches).toEqual(body.matches)
    expect((await call('GET', '/v1/me/activities/playground/results?date=2026-11-01', a.key)).statusCode).toBe(404)
    expect((await call('GET', '/v1/me/activities/playground/results?date=2026-02-30', a.key)).statusCode).toBe(400)
  })

  test('the public results: the whole school, standings ranked, the anonymous shown as such, no key needed', async () => {
    const { a, b, c } = await playedDay()
    const res = await call('GET', '/v1/activities/playground/results')
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PublicPlaygroundResults, res.json())).toBe(true)
    const body = res.json()
    expect(body.date).toBe(TODAY)
    expect(Object.keys(body).sort()).toEqual(['date', 'matches', 'standings'])
    expect(body.matches).toHaveLength(6)
    expect(body.standings).toHaveLength(3)
    const ids = body.standings.map((l: { player: { studentId: number | null } }) => l.player.studentId)
    expect(ids).toContain(a.id)
    expect(ids).toContain(c.id)
    expect(ids).not.toContain(b.id)
    expect(body.standings.find((l: { player: { anonymous: boolean } }) => l.player.anonymous).player.displayName).toBe('匿名同学')
    const lines = body.standings as { rank: number; wins: number; goalDifference: number; goalsFor: number }[]
    for (let i = 1; i < lines.length; i++) {
      const [x, y] = [lines[i - 1]!, lines[i]!]
      const order = x.wins - y.wins || x.goalDifference - y.goalDifference || x.goalsFor - y.goalsFor
      expect(order).toBeGreaterThanOrEqual(0)
      expect(y.rank).toBe(order === 0 ? x.rank : i + 1)
    }
    const sparring = body.matches.filter((m: { b: { sparring: boolean } }) => m.b.sparring)
    expect(sparring).toHaveLength(3)
    expect(sparring[0].b).toEqual({ sparring: true, anonymous: false, studentId: null, displayName: '陪练', division: null, divisionName: null })
    // Each side shows its student's division; none for the anonymous.
    for (const m of body.matches) {
      for (const p of [m.a, m.b]) {
        if (p.sparring || p.anonymous) expect([p.division, p.divisionName]).toEqual([null, null])
        else expect([p.division, p.divisionName]).toEqual(['junior', '初中部'])
      }
    }
  })

  test('before any day was played, no date', async () => {
    const a = await student()
    expect((await call('GET', '/v1/activities/playground/results')).json()).toEqual({ date: null, standings: [], matches: [] })
    expect((await call('GET', '/v1/me/activities/playground/results', a.key)).json()).toMatchObject({ date: null, standing: null, matches: [] })
  })
})

describe('the switch and the live campus', () => {
  test('switched off, every playground route answers 503 activity_closed', async () => {
    const a = await student()
    switchedOff.add('activityPlayground')
    for (const res of [
      await call('GET', '/v1/me/activities/playground', a.key),
      await submit(a.key),
      await call('GET', '/v1/me/activities/playground/results', a.key),
      await call('GET', '/v1/activities/playground/results'),
    ]) {
      expect([res.statusCode, codeOf(res)]).toEqual([503, 'activity_closed'])
    }
    const list = await call('GET', '/v1/me/activities', a.key)
    expect(list.json<{ activities: { id: string; open: boolean }[] }>().activities.find((x) => x.id === 'playground')?.open).toBe(false)
  })

  test('a student using the playground with their key is on it on the live campus; the public route does not count', async () => {
    const a = await student()
    const suspended = await student({ status: 'suspended' })
    await call('GET', '/v1/me/activities/playground', a.key)
    await call('GET', '/v1/me/activities/playground', suspended.key)
    await call('GET', '/v1/activities/playground/results')
    t.clock.advance(6_000)
    const res = await call('GET', '/v1/club/live')
    expect(Value.Check(ClubLiveResult, res.json())).toBe(true)
    expect(res.json().playground.students).toMatchObject([{ studentId: a.id }])
  })
})
