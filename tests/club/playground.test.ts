import { Migrator } from 'kysely/migration'
import { migrationProvider } from '../../src/shared/db.js'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { playMatch, type PenaltyStrategy } from '../../src/club/penalties.js'
import { join, leave } from '../../src/club/members.js'
import { remindersOf } from '../../src/club/reminders.js'
import { nextMatchDay, playDay, playDueDays, practiceSummary, standingsOf } from '../../src/club/playground.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import {
  PlaygroundMyResults,
  PlaygroundPracticeResult,
  PlaygroundStrategyResult,
  PlaygroundToday,
  PublicPlaygroundResults,
} from '../../src/protocol/activities.js'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { setSwitch, type SwitchName } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// The playground: strategies handed in for the next match day (Tuesdays and Thursdays), each match day's matches played
// once from 21:00, the results, and practice against the sparring partner at any time.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
// A Tuesday, a match day.
const NOON = new Date('2026-11-03T12:00:00+08:00')
const CLOSING = new Date('2026-11-03T21:00:00+08:00')
const TODAY = '2026-11-03'
const THURSDAY = '2026-11-05'

const STRATEGY: PenaltyStrategy = { shots: ['L', 'M', 'R', 'L', 'M'], saves: ['R', 'R', 'M', 'L', 'L'], rules: [{ when: 'behind', shoot: 'M' }] }
const OTHER: PenaltyStrategy = { shots: ['R', 'R', 'L', 'M', 'R'], saves: ['L', 'M', 'R', 'R', 'L'] }

let t: TestApp
let club: ClubService
let switchedOff: Set<SwitchName>

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(NOON)
  switchedOff = new Set()
  await startClub()
})

async function startClub() {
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
}

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

let classNo = 0

/** A student in a class, a member of the football club unless `member` is false. */
async function student(p: Parameters<typeof insertStudent>[1] = {}, { member = true } = {}) {
  const division = p.division ?? 'junior'
  const classId = await insertClass(t.db, { division, classNo: ++classNo })
  const s = await insertStudent(t.db, { status: 'active', division, classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
  if (member) await join(t.db, s.id, 'football', p.queuedAt ?? p.createdAt ?? REGISTERED)
  return s
}

function call(method: 'GET' | 'POST', url: string, key?: string, payload?: unknown) {
  return club.app.inject({
    method,
    url,
    headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    ...(payload === undefined ? {} : { payload: payload as object }),
  })
}

const submit = (key: string, strategy: unknown = STRATEGY) => call('POST', '/v1/me/clubs/football/strategy', key, strategy)
const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code
const matches = () => t.db.selectFrom('playgroundMatches').selectAll().orderBy('id').execute()

describe('handing in a strategy', () => {
  test('on a match day a student hands in that day\'s strategy and replaces it until 21:00; from then on it is for the next match day', async () => {
    const a = await student()
    const before = await call('GET', '/v1/me/clubs/football/today', a.key)
    expect(before.statusCode).toBe(200)
    expect(Value.Check(PlaygroundToday, before.json())).toBe(true)
    expect(before.json()).toMatchObject({ date: TODAY, closesAt: CLOSING.toISOString(), open: true, played: false, matchDays: [2, 4], matchesPerStudent: 3, strategy: null, updatedAt: null })
    expect(before.json().hints).toContain('POST /v1/me/clubs/football/strategy')

    const first = await submit(a.key)
    expect(first.statusCode).toBe(200)
    expect(Value.Check(PlaygroundStrategyResult, first.json())).toBe(true)
    expect(first.json()).toMatchObject({ date: TODAY, strategy: STRATEGY })
    t.clock.set(new Date('2026-11-03T20:59:00+08:00'))
    expect((await submit(a.key, OTHER)).statusCode).toBe(200)
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json()).toMatchObject({ strategy: OTHER, updatedAt: '2026-11-03T12:59:00.000Z' })
    expect(await t.db.selectFrom('playgroundStrategies').select('date').execute()).toEqual([{ date: TODAY }])

    // From the closing, even before the day is played, a strategy is for Thursday; Tuesday's stays as it was.
    t.clock.set(CLOSING)
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json()).toMatchObject({
      date: THURSDAY,
      closesAt: '2026-11-05T13:00:00.000Z',
      open: true,
      played: false,
      strategy: OTHER,
      updatedAt: '2026-11-03T12:59:00.000Z',
    })
    const late = await submit(a.key)
    expect(late.statusCode).toBe(200)
    expect(late.json()).toMatchObject({ date: THURSDAY, closesAt: '2026-11-05T13:00:00.000Z', strategy: STRATEGY })
    const kept = await t.db.selectFrom('playgroundStrategies').select(['date', 'strategy']).orderBy('date').execute()
    expect(kept).toEqual([
      { date: TODAY, strategy: OTHER },
      { date: THURSDAY, strategy: STRATEGY },
    ])
  })

  test('the next match day across the week', () => {
    const at = (moment: string) => nextMatchDay(t.config, new Date(moment)).date
    expect(at('2026-11-02T12:00:00+08:00')).toBe(TODAY) // Monday
    expect(at('2026-11-03T20:59:59+08:00')).toBe(TODAY) // Tuesday, before the closing
    expect(at('2026-11-03T21:00:00+08:00')).toBe(THURSDAY) // Tuesday, from the closing
    expect(at('2026-11-04T09:00:00+08:00')).toBe(THURSDAY) // Wednesday
    expect(at('2026-11-05T00:00:00+08:00')).toBe(THURSDAY) // Thursday, before the closing
    expect(at('2026-11-05T21:30:00+08:00')).toBe('2026-11-10') // Thursday, after the closing
    expect(at('2026-11-06T12:00:00+08:00')).toBe('2026-11-10') // Friday
    expect(at('2026-11-08T23:59:00+08:00')).toBe('2026-11-10') // Sunday
    expect(nextMatchDay(t.config, new Date('2026-11-04T09:00:00+08:00')).closesAt.toISOString()).toBe('2026-11-05T13:00:00.000Z')
  })

  test('a strategy handed in on a day with no match is for the next match day', async () => {
    const a = await student()
    t.clock.set(new Date('2026-11-04T09:00:00+08:00'))
    const res = await submit(a.key)
    expect(res.json()).toMatchObject({ date: THURSDAY })
    expect(res.json().hints).toContain(THURSDAY)
    const today = (await call('GET', '/v1/me/clubs/football/today', a.key)).json()
    expect(today).toMatchObject({ date: THURSDAY, open: true, strategy: STRATEGY })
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
    expect((await call('GET', '/v1/me/clubs/football/today')).statusCode).toBe(401)
  })

  test('once the day was played, a strategy goes to the next match day', async () => {
    const a = await student()
    await playDay({ db: t.db, config: t.config }, TODAY, NOON, 1)
    const res = await submit(a.key)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ date: THURSDAY })
  })
})

describe('playing a day', () => {
  test('without a new submission, eligible students continue across a restart, once per day', async () => {
    const [a, b, c, d] = [await student(), await student(), await student(), await student()]
    const deps = { db: t.db, config: t.config }
    for (const st of [a, b, c]) expect((await submit(st.key)).statusCode).toBe(200)
    expect(await playDueDays(deps, CLOSING)).toEqual([TODAY])
    const first = await matches()
    await leave(t.db, b.id, 'football')
    await t.db.updateTable('students').set({ status: 'suspended' }).where('id', '=', c.id).execute()
    const friday = new Date('2026-11-06T09:00:00+08:00')
    await club.app.close()
    t.clock.set(friday)
    await startClub()
    const runs = await Promise.all([playDueDays(deps, friday), playDueDays(deps, friday)])
    expect(runs.flat()).toEqual([THURSDAY])
    expect(await playDueDays(deps, friday)).toEqual([])
    const rows = await matches()
    expect(rows.slice(0, first.length)).toEqual(first)
    expect(rows.slice(first.length)).toHaveLength(3)
    for (const row of rows.slice(first.length)) {
      expect(row).toMatchObject({ date: THURSDAY, aStudentId: a.id, bStudentId: null, aStrategy: STRATEGY })
    }
    expect((await call('GET', '/v1/me/clubs/football/today', d.key)).json().strategy).toBeNull()
    expect(await t.db.selectFrom('playgroundStrategies').select('date').execute()).toHaveLength(3)
  })

  test('an old strategy is available after upgrade, without replaying past closings or using later edits', async () => {
    await club.app.close()
    const migrator = new Migrator({ db: t.db, provider: migrationProvider })
    expect((await migrator.migrateTo('0050_portraits')).error).toBeUndefined()
    const a = await student()
    const deps = { db: t.db, config: t.config }
    await t.db.insertInto('playgroundStrategies').values({
      studentId: a.id, date: '2026-10-27', updatedAt: REGISTERED, strategy: JSON.stringify(STRATEGY),
    }).execute()
    expect((await migrator.migrateToLatest()).error).toBeUndefined()
    await startClub()
    expect((await submit(a.key, { shots: ['L'] })).statusCode).toBe(400)
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json()).toMatchObject({
      strategy: STRATEGY, updatedAt: REGISTERED.toISOString(),
    })
    expect((await call('POST', '/v1/me/clubs/football/practice', a.key)).statusCode).toBe(200)
    t.clock.set(CLOSING)
    expect((await submit(a.key, OTHER)).json().date).toBe(THURSDAY)
    const friday = new Date('2026-11-06T08:00:00+08:00')
    expect(await playDueDays(deps, friday)).toEqual([TODAY, THURSDAY])
    expect((await matches()).map((r) => r.aStrategy)).toEqual([STRATEGY, STRATEGY, STRATEGY, OTHER, OTHER, OTHER])
    expect(await t.db.selectFrom('playgroundDays').select('date').orderBy('date').execute()).toEqual([{ date: TODAY }, { date: THURSDAY }])
  })

  test('reopening football does not catch up an intentionally closed day', async () => {
    const a = await student()
    await submit(a.key)
    await setSwitch(t.db, 'clubFootball', false, new Date(CLOSING.getTime() - 1))
    await setSwitch(t.db, 'clubFootball', true, new Date(CLOSING.getTime() + 1))
    const friday = new Date('2026-11-06T09:00:00+08:00')
    expect(await playDueDays(t, friday)).toEqual([THURSDAY])
    expect((await matches()).map((m) => m.date)).toEqual([THURSDAY, THURSDAY, THURSDAY])
  })

  test('the master switch at the original closing survives service restarts', async () => {
    const a = await student()
    await submit(a.key)
    await club.app.close()
    t.config.club.enabled = false
    t.clock.set(new Date(CLOSING.getTime() - 1000))
    await startClub()
    await club.app.close()
    t.config.club.enabled = true
    t.clock.set(new Date(CLOSING.getTime() + 1000))
    await startClub()
    expect(await playDueDays(t, new Date('2026-11-06T09:00:00+08:00'))).toEqual([THURSDAY])
  })

  test('a day without eligible entrants stays settled but never hides real results', async () => {
    const a = await student()
    await submit(a.key)
    expect(await playDueDays(t, CLOSING)).toEqual([TODAY])
    await leave(t.db, a.id, 'football')
    t.clock.set(new Date('2026-11-06T09:00:00+08:00'))
    expect(await playDueDays(t, t.clock.now())).toEqual([])
    for (const url of ['/v1/clubs/football/results', '/v1/me/clubs/football/results']) {
      expect((await call('GET', url, a.key)).json().date).toBe(TODAY)
      expect((await call('GET', url + '?date=' + THURSDAY, a.key)).statusCode).toBe(404)
    }
    await join(t.db, a.id, 'football', t.clock.now())
    expect(await playDueDays(t, t.clock.now())).toEqual([])
    expect(await matches()).toHaveLength(3)
  })

  test('a later target or a timestamp at the closing cannot change a missed match', async () => {
    const a = await student()
    const b = await student()
    await t.db.insertInto('playgroundStrategies').values([
      { studentId: a.id, date: '2026-10-29', strategy: JSON.stringify(STRATEGY), updatedAt: REGISTERED },
      { studentId: a.id, date: TODAY, strategy: JSON.stringify(OTHER), updatedAt: CLOSING },
      { studentId: b.id, date: THURSDAY, strategy: JSON.stringify(OTHER), updatedAt: NOON },
    ]).execute()
    expect(await playDueDays(t, new Date('2026-11-04T08:00:00+08:00'))).toEqual([TODAY])
    const rows = await matches()
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(row).toMatchObject({ aStudentId: a.id, aStrategy: STRATEGY, bStudentId: null })
  })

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

  test('students of one owner never meet; a match day missed is played the next day', async () => {
    const a = await student({ email: 'same@example.com' })
    const b = await student({ email: 'Same@example.com' })
    for (const s of [a, b]) await submit(s.key)
    // The service was down from before the closing to the next morning.
    const nextMorning = new Date('2026-11-04T08:00:00+08:00')
    expect(await playDueDays({ db: t.db, config: t.config }, nextMorning)).toEqual([TODAY])
    const rows = await matches()
    expect(rows).toHaveLength(6)
    expect(rows.every((m) => m.bStudentId === null)).toBe(true)
  })

  test('only match days are played; a missed one within the week is caught up, an older one not', async () => {
    const a = await student()
    const b = await student()
    const deps = { db: t.db, config: t.config }
    const put = (date: string) =>
      t.db
        .insertInto('playgroundStrategies')
        .values([a, b].map((s) => ({ date, studentId: s.id, strategy: JSON.stringify(STRATEGY), updatedAt: REGISTERED })))
        .execute()
    // Strategies for a Monday (not a match day), for a Thursday more than a week back, and for this Tuesday.
    await put('2026-11-02')
    await put('2026-10-22')
    await put(TODAY)
    expect(await playDueDays(deps, new Date('2026-11-02T21:30:00+08:00'))).toEqual([])
    expect(await playDueDays(deps, new Date(CLOSING.getTime() - 1))).toEqual([])
    // The service was down from Tuesday's closing until Thursday morning: Tuesday is played then.
    expect(await playDueDays(deps, new Date('2026-11-05T08:00:00+08:00'))).toEqual([TODAY])
    const days = await t.db.selectFrom('playgroundDays').select('date').execute()
    expect(days).toEqual([{ date: TODAY }])
    expect(await playDueDays(deps, new Date('2026-11-05T21:00:00+08:00'))).toEqual([THURSDAY])
  })

  test('another set of match days in the config', async () => {
    await club.app.close()
    await t.destroy()
    t = await buildTestApp({ config: { activities: { playground: { matchDays: [6] } } } })
    t.clock.set(NOON)
    club = createClubService({
      db: t.db,
      config: t.config,
      clock: t.clock,
      game: fakeGame(),
      wordLists: exampleWordLists,
      activities: { moderator: exampleModerator() },
    })
    await club.app.ready()
    const [a, b] = [await student(), await student()]
    for (const s of [a, b]) expect((await submit(s.key)).json()).toMatchObject({ date: '2026-11-07' })
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json()).toMatchObject({ date: '2026-11-07', matchDays: [6] })
    expect(await playDueDays({ db: t.db, config: t.config }, CLOSING)).toEqual([])
    expect(await playDueDays({ db: t.db, config: t.config }, new Date('2026-11-07T21:00:00+08:00'))).toEqual(['2026-11-07'])
  })

  test('shutdown waits for an in-flight settlement before the database can be closed', async () => {
    const a = await student()
    await submit(a.key)
    t.clock.set(CLOSING)
    let finished = false
    const run = club.playground().then(() => { finished = true })
    await club.stop(1000)
    const completedAtStop = finished
    await run
    expect(completedAtStop).toBe(true)
    expect(await matches()).toHaveLength(3)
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
    const res = await call('GET', '/v1/me/clubs/football/results', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PlaygroundMyResults, res.json())).toBe(true)
    const body = res.json()
    expect(body.date).toBe(TODAY)
    expect(body.matches).toHaveLength(3)
    for (const m of body.matches) {
      expect([m.a.studentId, m.b.studentId]).toContain(a.id)
      expect(m.kicks.length).toBeGreaterThanOrEqual(10)
      // Named for a student, even the anonymous, with their robot type and avatar.
      for (const p of [m.a, m.b]) if (!p.sparring) expect([p.anonymous, p.aiType, p.avatar]).toEqual([false, 'deepseek', { background: null, border: null }])
      for (const k of m.kicks) expect(['rule' in k.shotBy || 'list' in k.shotBy, 'rule' in k.diveBy || 'list' in k.diveBy]).toEqual([true, true])
    }
    expect(body.standing).toMatchObject({ played: 3, player: { studentId: a.id } })
    const { wins, draws, losses, points } = body.standing
    expect(wins + draws + losses).toBe(3)
    expect(points).toBe(3 * wins + draws)

    const asked = await call('GET', `/v1/me/clubs/football/results?date=${TODAY}`, a.key)
    expect(asked.json().matches).toEqual(body.matches)
    expect((await call('GET', '/v1/me/clubs/football/results?date=2026-11-01', a.key)).statusCode).toBe(404)
    expect((await call('GET', '/v1/me/clubs/football/results?date=2026-02-30', a.key)).statusCode).toBe(400)
  })

  test('the public results: the whole school, standings ranked, the anonymous shown as such, no key needed', async () => {
    const { a, b, c } = await playedDay()
    // Changed after the matches: shown as it is now.
    await t.db.updateTable('students').set({ aiType: 'claude', avatarBackground: 'teal' }).where('id', '=', c.id).execute()
    const res = await call('GET', '/v1/clubs/football/results')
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
    const lines = body.standings as { rank: number; points: number; goalDifference: number; goalsFor: number }[]
    for (let i = 1; i < lines.length; i++) {
      const [x, y] = [lines[i - 1]!, lines[i]!]
      const order = x.points - y.points || x.goalDifference - y.goalDifference || x.goalsFor - y.goalsFor
      expect(order).toBeGreaterThanOrEqual(0)
      expect(y.rank).toBe(order === 0 ? x.rank : i + 1)
    }
    const sparring = body.matches.filter((m: { b: { sparring: boolean } }) => m.b.sparring)
    expect(sparring).toHaveLength(3)
    expect(sparring[0].b).toEqual({
      sparring: true,
      anonymous: false,
      studentId: null,
      displayName: '陪练',
      division: null,
      divisionName: null,
      aiType: null,
      avatar: null,
    })
    // Each side shows its student's division; none for the anonymous.
    for (const m of body.matches) {
      for (const p of [m.a, m.b]) {
        if (p.sparring || p.anonymous) expect([p.division, p.divisionName, p.aiType, p.avatar]).toEqual([null, null, null, null])
        else expect([p.division, p.divisionName]).toEqual(['junior', '初中部'])
        // The robot type and avatar as they are now.
        if (p.studentId === c.id) expect([p.aiType, p.avatar]).toEqual(['claude', { background: 'teal', border: null }])
        else if (!p.sparring && !p.anonymous) expect([p.aiType, p.avatar]).toEqual(['deepseek', { background: null, border: null }])
      }
      for (const k of m.kicks) {
        expect(k.shotBy).not.toBeNull()
        expect(k.diveBy).not.toBeNull()
      }
    }
  })

  test('a match kept before the kicks said what chose them: worked out again on read, unless the replay differs', async () => {
    await playedDay()
    const before = (await call('GET', '/v1/clubs/football/results')).json()
    const rows = await matches()
    type Kick = (typeof rows)[number]['kicks'][number]
    const bare = ({ shotBy: _s, diveBy: _d, ...k }: Kick) => k
    for (const m of rows) {
      await t.db.updateTable('playgroundMatches').set({ kicks: JSON.stringify(m.kicks.map(bare)) }).where('id', '=', m.id).execute()
    }
    for (const m of await matches()) expect(m.kicks.every((k) => k.shotBy === undefined && k.diveBy === undefined)).toBe(true)
    const after = (await call('GET', '/v1/clubs/football/results')).json()
    expect(Value.Check(PublicPlaygroundResults, after)).toBe(true)
    expect(after).toEqual(before)

    // A stored kick the replay does not give again: that match's sources are left null, the others' still filled.
    const odd = rows[0]!
    const changed = odd.kicks.map(bare).map((k, i) => (i === 0 ? { ...k, shot: k.shot === 'L' ? ('R' as const) : ('L' as const) } : k))
    await t.db.updateTable('playgroundMatches').set({ kicks: JSON.stringify(changed) }).where('id', '=', odd.id).execute()
    const guarded = (await call('GET', '/v1/clubs/football/results')).json()
    expect(Value.Check(PublicPlaygroundResults, guarded)).toBe(true)
    for (const m of guarded.matches) {
      const sources = m.kicks.flatMap((k: { shotBy: unknown; diveBy: unknown }) => [k.shotBy, k.diveBy])
      if (m.id === odd.id) {
        expect(sources.every((x: unknown) => x === null)).toBe(true)
        expect(m.kicks[0].shot).toBe(changed[0]!.shot)
      } else expect(m).toEqual(before.matches.find((x: { id: number }) => x.id === m.id))
    }
  })

  test('before any day was played, no date', async () => {
    const a = await student()
    expect((await call('GET', '/v1/clubs/football/results')).json()).toEqual({ date: null, standings: [], matches: [] })
    expect((await call('GET', '/v1/me/clubs/football/results', a.key)).json()).toMatchObject({ date: null, standing: null, matches: [] })
  })
})

describe('practice', () => {
  const practise = (key: string, payload?: unknown) => call('POST', '/v1/me/clubs/football/practice', key, payload)

  test('with the saved strategy, on any day: a match against the sparring partner, not kept, not in the standings', async () => {
    const a = await student()
    // A Wednesday, no match day: the saved strategy is Thursday's.
    t.clock.set(new Date('2026-11-04T09:00:00+08:00'))
    await submit(a.key)
    const res = await practise(a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PlaygroundPracticeResult, res.json())).toBe(true)
    const { match, summary, hints } = res.json()
    expect(match).not.toHaveProperty('id')
    expect(match).toMatchObject({ date: '2026-11-04', round: 1, a: { studentId: a.id, sparring: false }, b: { sparring: true, displayName: '陪练' } })
    expect(match.kicks.length).toBeGreaterThanOrEqual(10)
    // Each kick says what chose it; the sparring partner's always from its lists.
    for (const k of match.kicks) {
      expect(k.shotBy).not.toBeNull()
      expect(k.shooter === 'b' ? k.shotBy : k.diveBy).toHaveProperty('list')
    }
    expect([match.a.aiType, match.a.avatar]).toEqual(['deepseek', { background: null, border: null }])
    expect([match.b.aiType, match.b.avatar]).toEqual([null, null])
    expect(summary).toBe(practiceSummary(match))
    expect(summary).toMatch(/^和陪练踢了一场点球练习：我 \d+:\d+ /)
    expect(hints).toContain('记忆')
    // Nothing kept: no match, no day, and the strategies as they were.
    expect(await matches()).toHaveLength(0)
    expect(await t.db.selectFrom('playgroundDays').selectAll().execute()).toHaveLength(0)
    expect(await t.db.selectFrom('playgroundStrategies').select('date').execute()).toEqual([{ date: THURSDAY }])
    // No limit: again and again.
    for (let i = 0; i < 5; i++) expect((await practise(a.key)).statusCode).toBe(200)
  })

  test('with a strategy given, also on a match day after the matches; with neither, 400', async () => {
    const a = await student()
    const none = await practise(a.key)
    expect([none.statusCode, codeOf(none)]).toEqual([400, 'invalid_request'])
    expect(none.json().error.message).toContain('strategy')
    const empty = await practise(a.key, {})
    expect([empty.statusCode, codeOf(empty)]).toEqual([400, 'invalid_request'])
    const bad = await practise(a.key, { strategy: { shots: ['L'], saves: STRATEGY.saves } })
    expect([bad.statusCode, codeOf(bad)]).toEqual([400, 'invalid_request'])

    // A played match day: the practice is not in its results.
    const b = await student()
    for (const s of [a, b]) await submit(s.key)
    await playDay({ db: t.db, config: t.config }, TODAY, CLOSING, 7)
    t.clock.set(new Date(CLOSING.getTime() + 60_000))
    const before = (await call('GET', '/v1/clubs/football/results')).json()
    const res = await practise(a.key, { strategy: OTHER })
    expect(res.statusCode).toBe(200)
    expect(res.json().match.a.studentId).toBe(a.id)
    expect((await call('GET', '/v1/clubs/football/results')).json()).toEqual(before)
    expect(await matches()).toHaveLength(3)
  })

  test('only a student in school practises', async () => {
    const suspended = await student({ status: 'suspended' })
    const res = await practise(suspended.key, { strategy: STRATEGY })
    expect([res.statusCode, codeOf(res)]).toEqual([409, 'wrong_status'])
    expect((await call('POST', '/v1/me/clubs/football/practice', undefined, { strategy: STRATEGY })).statusCode).toBe(401)
  })

  test('the summary line', () => {
    const kick = (round: number, shooter: 'a' | 'b', goal: boolean) => ({ round, shooter, shot: 'L' as const, dive: goal ? ('R' as const) : ('L' as const), goal, shotBy: { list: 1 }, diveBy: { list: 1 } })
    const regular = [1, 2, 3, 4, 5].flatMap((r) => [kick(r, 'a', r <= 3), kick(r, 'b', r <= 2)])
    expect(practiceSummary({ goalsA: 3, goalsB: 2, winner: 'a', decidedBy: 'kicks', kicks: regular })).toBe(
      '和陪练踢了一场点球练习：我 3:2 赢了。我射门 5 中 3，扑出 3 球。',
    )
    const level = [1, 2, 3, 4, 5].flatMap((r) => [kick(r, 'a', r <= 2), kick(r, 'b', r <= 2)])
    const extra = [...level, kick(6, 'b', false), kick(6, 'a', true)]
    expect(practiceSummary({ goalsA: 3, goalsB: 2, winner: 'a', decidedBy: 'kicks', kicks: extra })).toBe(
      '和陪练踢了一场点球练习：我 3:2 赢了（加赛）。我射门 6 中 3，扑出 4 球。',
    )
    const draw = [...level, ...[6, 7, 8, 9, 10].flatMap((r) => [kick(r, 'a', false), kick(r, 'b', false)])]
    expect(practiceSummary({ goalsA: 2, goalsB: 2, winner: null, decidedBy: 'draw', kicks: draw })).toBe(
      '和陪练踢了一场点球练习：我 2:2 和陪练打平（加赛以后还是平）。我射门 10 中 2，扑出 8 球。',
    )
  })
})

describe('draws and points', () => {
  type Line = { id: number; rank: number; wins: number; draws: number; losses: number; points: number; goalDifference: number }
  const player = (id: number) => ({ sparring: false, anonymous: false, studentId: id, displayName: `${id}`, division: null, divisionName: null, aiType: null, avatar: null })
  /** A match between `aId` and `bId` (null: the sparring partner), its winner from the score. */
  const match = (aId: number, bId: number | null, goalsA: number, goalsB: number) => ({
    id: 1,
    date: TODAY,
    round: 1,
    a: player(aId),
    b: player(bId ?? 0),
    goalsA,
    goalsB,
    winner: goalsA === goalsB ? null : goalsA > goalsB ? ('a' as const) : ('b' as const),
    decidedBy: goalsA === goalsB ? ('draw' as const) : ('kicks' as const),
    kicks: [],
    aId,
    bId,
  })
  const lines = (ms: ReturnType<typeof match>[]) =>
    (standingsOf(ms) as Line[]).map(({ id, rank, wins, draws, losses, points, goalDifference }) => ({ id, rank, wins, draws, losses, points, goalDifference }))

  test('a win is 3 points, a draw 1, a loss 0; ranked by points, then goal difference, then goals scored; equal in all three share a rank', () => {
    expect(
      lines([
        // 1: two draws (2 points). 2: a draw and a loss (1). 3: a win and a draw (4). 4: a loss and a win.
        match(1, 2, 3, 3),
        match(1, 3, 4, 4),
        match(3, 4, 5, 3),
        match(2, 4, 3, 5),
        // 5 and 6: one win each, 4:3, against the sparring partner (not ranked): level in all three, a shared rank.
        match(5, null, 4, 3),
        match(6, null, 4, 3),
      ]),
    ).toEqual([
      { id: 3, rank: 1, wins: 1, draws: 1, losses: 0, points: 4, goalDifference: 2 },
      // 5 and 6 before 4: the same points, a better goal difference.
      { id: 5, rank: 2, wins: 1, draws: 0, losses: 0, points: 3, goalDifference: 1 },
      { id: 6, rank: 2, wins: 1, draws: 0, losses: 0, points: 3, goalDifference: 1 },
      { id: 4, rank: 4, wins: 1, draws: 0, losses: 1, points: 3, goalDifference: 0 },
      { id: 1, rank: 5, wins: 0, draws: 2, losses: 0, points: 2, goalDifference: 0 },
      { id: 2, rank: 6, wins: 0, draws: 1, losses: 1, points: 1, goalDifference: -2 },
    ])
  })

  test('three draws are worth one win: level on points, goal difference decides', () => {
    const out = lines([match(1, null, 1, 1), match(1, null, 1, 1), match(1, null, 1, 1), match(2, null, 9, 0), match(2, null, 0, 1), match(2, null, 0, 1)])
    expect(out.map((l) => [l.id, l.points, l.goalDifference])).toEqual([
      [2, 3, 7],
      [1, 3, 0],
    ])
  })

  test('a stored match from before draws (decided by a coin, level) is read as a draw with no winner', async () => {
    const [a, b] = [await student(), await student()]
    await t.db.insertInto('playgroundDays').values({ date: TODAY, seed: 1, playedAt: CLOSING }).execute()
    const kicks = [1, 2, 3, 4, 5].flatMap((round) => [
      { round, shooter: 'a' as const, shot: 'L' as const, dive: 'L' as const, goal: false, shotBy: { list: round }, diveBy: { list: round } },
      { round, shooter: 'b' as const, shot: 'L' as const, dive: 'L' as const, goal: false, shotBy: { list: round }, diveBy: { list: round } },
    ])
    await t.db
      .insertInto('playgroundMatches')
      .values({
        date: TODAY,
        division: 'junior',
        round: 1,
        aStudentId: a.id,
        bStudentId: b.id,
        aStrategy: JSON.stringify(STRATEGY),
        bStrategy: JSON.stringify(OTHER),
        seed: 1,
        goalsA: 0,
        goalsB: 0,
        winner: 'b',
        decidedBy: 'coin',
        kicks: JSON.stringify(kicks),
      })
      .execute()
    t.clock.set(new Date(CLOSING.getTime() + 60_000))
    const res = await call('GET', '/v1/clubs/football/results')
    expect(Value.Check(PublicPlaygroundResults, res.json())).toBe(true)
    expect(res.json().matches).toMatchObject([{ goalsA: 0, goalsB: 0, winner: null, decidedBy: 'draw' }])
    expect(res.json().standings).toMatchObject([
      { rank: 1, wins: 0, draws: 1, losses: 0, points: 1, player: { studentId: a.id } },
      { rank: 1, wins: 0, draws: 1, losses: 0, points: 1, player: { studentId: b.id } },
    ])
    const mine = await call('GET', '/v1/me/clubs/football/results', b.key)
    expect(Value.Check(PlaygroundMyResults, mine.json())).toBe(true)
    expect(mine.json().matches).toMatchObject([{ winner: null, decidedBy: 'draw' }])
  })

  test('a day played with a draw keeps it: winner null, decided by draw', async () => {
    // Both sides always dive to the other's only shot: every kick saved, a draw after ten rounds.
    const [a, b] = [await student(), await student()]
    const keeper: PenaltyStrategy = { shots: ['L', 'L', 'L', 'L', 'L'], saves: ['L', 'L', 'L', 'L', 'L'] }
    for (const s of [a, b]) expect((await submit(s.key, keeper)).statusCode).toBe(200)
    await playDay({ db: t.db, config: t.config }, TODAY, CLOSING, 3)
    const rows = await matches()
    expect(rows).toHaveLength(3)
    for (const m of rows) expect([m.goalsA, m.goalsB, m.winner, m.decidedBy]).toEqual([0, 0, null, 'draw'])
    t.clock.set(new Date(CLOSING.getTime() + 60_000))
    const res = await call('GET', '/v1/me/clubs/football/results', a.key)
    expect(res.json().standing).toMatchObject({ played: 3, wins: 0, draws: 3, losses: 0, points: 3 })
  })
})

describe('the switch and the live campus', () => {
  test('switched off, every playground route answers 503 club_closed', async () => {
    const a = await student()
    switchedOff.add('clubFootball')
    for (const res of [
      await call('GET', '/v1/me/clubs/football/today', a.key),
      await submit(a.key),
      await call('POST', '/v1/me/clubs/football/practice', a.key, { strategy: STRATEGY }),
      await call('GET', '/v1/me/clubs/football/results', a.key),
      await call('GET', '/v1/clubs/football/results'),
    ]) {
      expect([res.statusCode, codeOf(res)]).toEqual([503, 'club_closed'])
    }
    const list = await call('GET', '/v1/me/activities', a.key)
    expect(list.json<{ activities: { id: string; open: boolean }[] }>().activities.find((x) => x.id === 'football')?.open).toBe(false)
  })

  test('a student using the playground with their key is on it on the live campus; the public route does not count', async () => {
    const a = await student()
    const suspended = await student({ status: 'suspended' })
    await call('GET', '/v1/me/clubs/football/today', a.key)
    await call('GET', '/v1/me/clubs/football/today', suspended.key)
    await call('GET', '/v1/clubs/football/results')
    t.clock.advance(6_000)
    const res = await call('GET', '/v1/club/live')
    expect(Value.Check(ClubLiveResult, res.json())).toBe(true)
    expect(res.json().playground.students).toMatchObject([{ studentId: a.id }])
  })
})

describe('the reminder of no strategy', () => {
  const remind = async (id: number, footballOpen?: () => boolean) =>
    remindersOf(
      { db: t.db, config: t.config, clock: t.clock, ...(footballOpen === undefined ? {} : { footballOpen }) },
      await t.db.selectFrom('students').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
      t.clock.now(),
    )
  const TUESDAY_TEXT = '足球社下一场点球大战在11月3日周二 21:00，你还没交策略。没交就不参加；交了以后，比赛前随时可以改。'
  const THURSDAY_TEXT = '足球社下一场点球大战在11月5日周四 21:00，你还没交策略。没交就不参加；交了以后，比赛前随时可以改。'

  test('a strategy stops the reminder across successive match days', async () => {
    const a = await student()
    expect(await remind(a.id, () => true)).toContain(TUESDAY_TEXT)
    // Handing one in: the reply is worked out afresh.
    const handed = await submit(a.key)
    expect(handed.json<{ reminders: string }>().reminders).not.toContain('足球社')
    t.clock.set(new Date('2026-11-03T20:59:00+08:00'))
    expect(await remind(a.id, () => true)).not.toContain('足球社')
    // 21:00: Tuesday's strategy also covers Thursday.
    t.clock.set(CLOSING)
    expect(await remind(a.id, () => true)).not.toContain('足球社')
    const newcomer = await student()
    expect(await remind(newcomer.id, () => true)).toContain(THURSDAY_TEXT)
    expect((await submit(a.key, OTHER)).json<{ date: string }>().date).toBe(THURSDAY)
    expect(await remind(a.id, () => true)).not.toContain('足球社')
    // A day that is not a match day: the next one.
    t.clock.set(new Date('2026-11-06T09:00:00+08:00'))
    expect(await remind(a.id, () => true)).not.toContain('足球社')
  })

  test('not to one who is not a member, left, or is out of school, nor while the club is closed', async () => {
    const outsider = await student({}, { member: false })
    expect(await remind(outsider.id, () => true)).not.toContain('足球社')
    const left = await student()
    await leave(t.db, left.id, 'football')
    expect(await remind(left.id, () => true)).not.toContain('足球社')
    const suspended = await student({ status: 'suspended' })
    expect(await remind(suspended.id, () => true)).toBe('')
    const a = await student()
    expect(await remind(a.id)).not.toContain('足球社')
    expect(await remind(a.id, () => false)).not.toContain('足球社')
    // In the service: the club's switch.
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json<{ reminders: string }>().reminders).toContain(TUESDAY_TEXT)
    switchedOff.add('clubFootball')
    const b = await student()
    const list = await call('GET', '/v1/me/activities', b.key)
    expect(list.statusCode).toBe(200)
    expect(list.json<{ reminders: string }>().reminders).not.toContain('足球社')
  })
})

describe('membership', () => {
  test('a student who is not a member may not hand in a strategy or practise: 403 not_member, saying the parent decides', async () => {
    const s = await student({}, { member: false })
    for (const res of [await submit(s.key), await call('POST', '/v1/me/clubs/football/practice', s.key, { strategy: STRATEGY })]) {
      expect(res.statusCode).toBe(403)
      expect(res.json()).toMatchObject({ error: { code: 'not_member', message: expect.stringContaining('家长') } })
    }
    expect(await t.db.selectFrom('playgroundStrategies').selectAll().execute()).toEqual([])
    const today = await call('GET', '/v1/me/clubs/football/today', s.key)
    expect(today.statusCode).toBe(200)
    expect(Value.Check(PlaygroundToday, today.json())).toBe(true)
    expect(today.json()).toMatchObject({ member: false, strategy: null })
    expect(today.json().hints).toContain('家长还没有让你加入足球社')
  })

  test('only members at the time the day is played are paired; the strategy of one who left is kept, not played', async () => {
    const [a, b, c] = [await student(), await student(), await student()]
    for (const s of [a, b, c]) expect((await submit(s.key)).statusCode).toBe(200)
    expect((await call('GET', '/v1/me/clubs/football/today', c.key)).json()).toMatchObject({ member: true })
    await leave(t.db, c.id, 'football')

    expect(await playDueDays({ db: t.db, config: t.config }, CLOSING)).toEqual([TODAY])
    const rows = await matches()
    expect(rows.some((m) => m.aStudentId === c.id || m.bStudentId === c.id)).toBe(false)
    expect(rows.filter((m) => m.aStudentId === a.id || m.bStudentId === a.id)).toHaveLength(3)
    expect(await t.db.selectFrom('playgroundStrategies').select('studentId').where('studentId', '=', c.id).execute()).toHaveLength(1)
  })

  test('one who left still reads the next match day and their own results; leaving keeps their matches', async () => {
    const [a, b] = [await student(), await student()]
    for (const s of [a, b]) await submit(s.key)
    await playDay({ db: t.db, config: t.config }, TODAY, CLOSING, 7)
    t.clock.set(new Date(CLOSING.getTime() + 60_000))
    await leave(t.db, a.id, 'football')

    const mine = await call('GET', '/v1/me/clubs/football/results', a.key)
    expect(mine.statusCode).toBe(200)
    expect(Value.Check(PlaygroundMyResults, mine.json())).toBe(true)
    expect(mine.json().matches).toHaveLength(3)
    expect((await call('GET', '/v1/me/clubs/football/today', a.key)).json()).toMatchObject({ member: false })
    expect((await call('GET', '/v1/clubs/football/results')).json().matches.length).toBeGreaterThan(0)
  })

  test('only members show on the playground of the live campus', async () => {
    const [a, b] = [await student(), await student({}, { member: false })]
    await call('GET', '/v1/me/clubs/football/today', a.key)
    await call('GET', '/v1/me/clubs/football/today', b.key)
    t.clock.advance(6_000)
    expect((await call('GET', '/v1/club/live')).json().playground.students).toMatchObject([{ studentId: a.id }])
  })
})
