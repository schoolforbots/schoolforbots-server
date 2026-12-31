import { fileURLToPath } from 'node:url'
import { Value } from 'typebox/value'
import { afterEach, describe, expect, test } from 'vitest'
import { activityHours, clubHours } from '../../src/club/hours.js'
import {
  SchoolCalendar,
  SchoolRulesDiffResult,
  SchoolRulesResult,
  SchoolRulesVersionResult,
} from '../../src/protocol/registration/http.js'
import type { SchoolConfig } from '../../src/shared/config.js'
import { setMaintenance } from '../../src/shared/maintenance.js'
import { squareHours } from '../../src/square/hours.js'
import { diffSchoolRules, loadSchoolRules, schoolRulesUrl, type SchoolRules } from '../../src/shared/school-rules.js'
import { buildTestApp, exampleConfig } from '../helpers/app.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>
type Calendar = NonNullable<SchoolConfig['calendar']>

let t: TestApp

afterEach(async () => {
  await t.destroy()
})

/** A school with this calendar, whose clock reads `now` (the helper's default clock is 2 November 2026, noon). */
async function schoolWith(calendar: Calendar | undefined, now?: string, config: { weekendStudy?: boolean } = {}) {
  const lesson = { ...exampleConfig().lesson, ...config }
  t = await buildTestApp({ config: { calendar, lesson } })
  if (now !== undefined) t.clock.set(new Date(now))
}

/**
 * The calendar, less its `clubs`, `activities` and `square`, which are checked here against `clubHours`,
 * `activityHours` and `squareHours` at the same moment.
 */
async function getCalendar() {
  const body = await getFullCalendar()
  const { clubs, activities, square, ...rest } = body
  expect(clubs).toEqual(clubHours(t.config, t.clock.now()))
  expect(activities).toEqual(activityHours(t.config, t.clock.now()))
  expect(square).toEqual(squareHours(t.config, t.clock.now()))
  return rest
}

async function getFullCalendar() {
  const res = await t.app.inject({ method: 'GET', url: '/v1/school-calendar' })
  expect(res.statusCode).toBe(200)
  expect(Value.Check(SchoolCalendar, res.json())).toBe(true)
  return res.json()
}

// December 2026: the 5th is a Saturday, the 7th a Monday. The example school holds study halls at the weekend.
const WINTER_BREAK = { from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' }
const OPENING: Calendar = { openingDay: '2026-12-05', breaks: [WINTER_BREAK] }

/** The lesson times of the example school, as the calendar gives them. */
const EXAMPLE_TIMES = {
  timezone: 'Asia/Shanghai',
  slots: {
    morning: { start: '10:00', end: '10:30' },
    afternoon: { start: '15:00', end: '15:30' },
    evening: { start: '20:00', end: '20:30' },
  },
  doorsOpenMinutesBefore: 15,
  weekendStudy: true,
}

describe('GET /v1/school-calendar', () => {
  test('needs no key, and a school with no calendar is always in term', async () => {
    await schoolWith(undefined)

    expect(await getCalendar()).toEqual({
      today: '2026-11-02',
      state: 'in_term',
      breakName: null,
      reopensOn: null,
      openingDay: null,
      breaks: [],
      maintenance: null,
      maintenanceToday: [],
      ...EXAMPLE_TIMES,
    })
  })

  test('before the opening day the school has not started, and says the day it opens', async () => {
    await schoolWith(OPENING)

    expect(await getCalendar()).toEqual({
      today: '2026-11-02',
      state: 'not_started',
      breakName: null,
      reopensOn: '2026-12-05',
      openingDay: '2026-12-05',
      breaks: [{ from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' }],
      maintenance: null,
      maintenanceToday: [],
      ...EXAMPLE_TIMES,
    })
  })

  test('in term, from the opening day on: no break name and no reopening day', async () => {
    await schoolWith(OPENING, '2026-12-05T08:00:00+08:00')

    expect(await getCalendar()).toMatchObject({
      today: '2026-12-05',
      state: 'in_term',
      breakName: null,
      reopensOn: null,
      openingDay: '2026-12-05',
      breaks: [{ from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' }],
    })
  })

  test('on a break with a name: the name and the first school day after it', async () => {
    await schoolWith(OPENING, '2026-12-25T12:00:00+08:00')

    expect(await getCalendar()).toMatchObject({
      today: '2026-12-25',
      state: 'on_break',
      breakName: '寒假',
      reopensOn: '2027-01-04',
      breaks: [{ from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' }],
    })
  })

  test('a break with no reopening date yet and no name: on break, nothing to say about the return', async () => {
    await schoolWith({ breaks: [{ from: '2026-12-21', reopensOn: null }] }, '2026-12-25T12:00:00+08:00')

    expect(await getCalendar()).toEqual({
      today: '2026-12-25',
      state: 'on_break',
      breakName: null,
      reopensOn: null,
      openingDay: null,
      breaks: [{ from: '2026-12-21', reopensOn: null, name: null }],
      maintenance: null,
      maintenanceToday: [],
      ...EXAMPLE_TIMES,
    })
  })

  test('gives the timezone, the time of each slot, when the doors open and whether there is weekend study, as configured', async () => {
    const example = exampleConfig()
    t = await buildTestApp({
      config: {
        timezone: 'Europe/Berlin',
        slots: {
          ...example.slots,
          morning: { label: '早班', start: '09:15', end: '09:45' },
          evening: { ...example.slots.evening, start: '21:00', end: '21:30' },
        },
        lesson: { ...example.lesson, doorsOpenMinutesBefore: 5, weekendStudy: false },
      },
    })

    expect(await getCalendar()).toMatchObject({
      timezone: 'Europe/Berlin',
      slots: {
        morning: { start: '09:15', end: '09:45' },
        afternoon: { start: '15:00', end: '15:30' },
        evening: { start: '21:00', end: '21:30' },
      },
      doorsOpenMinutesBefore: 5,
      weekendStudy: false,
    })
    // The labels are the school's own words, not part of the calendar.
    expect((await getCalendar()).slots.morning).not.toHaveProperty('label')
  })

  test('the breaks listed are those not over yet, by start day, whatever order the config has them in', async () => {
    const autumn = { from: '2026-10-01', reopensOn: '2026-10-08', name: '国庆假期' }
    const spring = { from: '2027-02-08', reopensOn: null }
    await schoolWith({ breaks: [spring, WINTER_BREAK, autumn] }, '2026-10-07T12:00:00+08:00')
    // The last day of the autumn break, which is still going on.
    expect((await getCalendar()).breaks).toEqual([
      { from: '2026-10-01', reopensOn: '2026-10-08', name: '国庆假期' },
      { from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' },
      { from: '2027-02-08', reopensOn: null, name: null },
    ])

    // The day the school is back the autumn break is over, and it is gone from the list.
    t.clock.set(new Date('2026-10-08T12:00:00+08:00'))
    expect(await getCalendar()).toMatchObject({
      state: 'in_term',
      breaks: [
        { from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' },
        { from: '2027-02-08', reopensOn: null, name: null },
      ],
    })

    // Once the winter break is over too, only the one with no end remains.
    t.clock.set(new Date('2027-01-04T12:00:00+08:00'))
    expect((await getCalendar()).breaks).toEqual([{ from: '2027-02-08', reopensOn: null, name: null }])
  })

  test('the day is the school\'s: late evening in UTC is already the next day in Beijing', async () => {
    await schoolWith(OPENING, '2026-12-20T20:00:00Z')

    expect(await getCalendar()).toMatchObject({ today: '2026-12-21', state: 'on_break', breakName: '寒假' })
  })

  test('a reopening day that is no school day is given as the school day after it', async () => {
    // Without study halls at the weekend, a break that ends on Saturday 5 December is over on Monday the 7th.
    const midterm = { from: '2026-11-23', reopensOn: '2026-12-05', name: '期中假' }
    await schoolWith({ breaks: [midterm] }, '2026-11-25T12:00:00+08:00', { weekendStudy: false })

    expect(await getCalendar()).toMatchObject({
      state: 'on_break',
      reopensOn: '2026-12-07',
      breaks: [{ from: '2026-11-23', reopensOn: '2026-12-07', name: '期中假' }],
    })
  })
})

describe('the clubs in the school calendar', () => {
  /** The night after `date` in Beijing: the clubs closed from 23:30 until 07:00 the next day (`club.closesAt`, `club.opensAt`). */
  const NIGHT = (date: string) => {
    const startsAt = new Date(`${date}T23:30:00+08:00`)
    return { startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + 7.5 * 60 * 60_000).toISOString() }
  }
  /** A school with the example calendar settings and these club settings, whose clock reads `now`. */
  async function clubSchool(now: string, club: { enabled?: boolean; openBeforeTerm?: boolean } = {}, calendar = OPENING) {
    const config = exampleConfig()
    t = await buildTestApp({ config: { calendar, club: { ...config.club, ...club } } })
    t.clock.set(new Date(now))
  }

  /** The night that started yesterday, from 00:00 on `date` (where the calendar cuts it) to 07:00. */
  const MORNING = (date: string) => ({
    startsAt: new Date(`${date}T00:00:00+08:00`).toISOString(),
    endsAt: new Date(`${date}T07:00:00+08:00`).toISOString(),
  })

  test('in term: the closures of today and the next 24 hours, one per slot, from the doors to the end of the closing grace, and the nights', async () => {
    // Monday 7 December 2026, 09:00 in Beijing: the morning doors open at 09:45.
    await clubSchool('2026-12-07T09:00:00+08:00')
    const { clubs } = await getFullCalendar()
    expect(clubs).toEqual(clubHours(t.config, t.clock.now()))
    expect(clubs.enabled).toBe(true)
    const grace = t.config.lesson.closingGraceSeconds * 1000
    const window = (slotStart: string) => ({
      startsAt: new Date(new Date(`${slotStart}+08:00`).getTime() - 15 * 60_000).toISOString(),
      endsAt: new Date(new Date(`${slotStart}+08:00`).getTime() + t.config.lesson.dismissalMinute * 60_000 + grace).toISOString(),
    })
    expect(clubs.closures).toEqual([
      MORNING('2026-12-07'),
      window('2026-12-07T10:00:00'),
      window('2026-12-07T15:00:00'),
      window('2026-12-07T20:00:00'),
      NIGHT('2026-12-07'),
    ])
  })

  test('on a break the clubs are open all day, but for the night', async () => {
    await clubSchool('2026-12-25T12:00:00+08:00')
    expect((await getFullCalendar()).clubs).toEqual({ enabled: true, closures: [MORNING('2026-12-25'), NIGHT('2026-12-25')] })
  })

  test('switched off, the calendar says so, and the timetable still gives the closures', async () => {
    await clubSchool('2026-12-07T09:00:00+08:00', { enabled: false })
    const { clubs } = await getFullCalendar()
    expect(clubs.enabled).toBe(false)
    expect(clubs.closures).toHaveLength(5)
  })

  test('closed before term when the clubs do not open early: one closure from 00:00 today to 24 hours from now', async () => {
    await clubSchool('2026-11-20T12:00:00+08:00', { openBeforeTerm: false })
    expect((await getFullCalendar()).clubs).toEqual({
      enabled: true,
      closures: [{ startsAt: '2026-11-19T16:00:00.000Z', endsAt: '2026-11-21T04:00:00.000Z' }],
    })

    await clubSchool('2026-11-20T12:00:00+08:00', { openBeforeTerm: true })
    expect((await getFullCalendar()).clubs).toEqual({ enabled: true, closures: [MORNING('2026-11-20'), NIGHT('2026-11-20')] })
  })

  test('maintenance is not among the closures', async () => {
    await clubSchool('2026-12-25T12:00:00+08:00')
    await setMaintenance(t.db, { message: '服务器升级中', expectedBackAt: null }, new Date('2026-12-25T11:00:00+08:00'))
    await t.maintenance.refresh()
    const calendar = await getFullCalendar()
    expect(calendar.maintenance).not.toBeNull()
    expect(calendar.clubs).toEqual({ enabled: true, closures: [MORNING('2026-12-25'), NIGHT('2026-12-25')] })
    expect(calendar.activities).toEqual({ closures: [MORNING('2026-12-25'), NIGHT('2026-12-25')] })
    expect(calendar.square).toEqual({ closures: [MORNING('2026-12-25'), NIGHT('2026-12-25')] })
  })

  test('the other activities close for the night alone, the lessons not counted, and the switches neither', async () => {
    // Monday 7 December 2026, 10:10 in Beijing: the morning class is on.
    await clubSchool('2026-12-07T10:10:00+08:00', { enabled: false })
    const calendar = await getFullCalendar()
    expect(calendar.activities).toEqual(activityHours(t.config, t.clock.now()))
    expect(calendar.activities).toEqual({ closures: [MORNING('2026-12-07'), NIGHT('2026-12-07')] })
  })

  test('the square closes outside its hours for the whole school, the classes not counted', async () => {
    await clubSchool('2026-12-07T10:10:00+08:00')
    const calendar = await getFullCalendar()
    expect(calendar.square).toEqual(squareHours(t.config, t.clock.now()))
    expect(calendar.square).toEqual({ closures: [MORNING('2026-12-07'), NIGHT('2026-12-07')] })
  })

  test('only the square skips the selected night, on both sides of midnight', async () => {
    t = await buildTestApp({ config: { calendar: OPENING, square: { overnightDates: ['2026-12-31'] } } })
    t.clock.set(new Date('2026-12-31T23:00:00+08:00'))
    const before = await getFullCalendar()
    expect(before.square.closures).toEqual([MORNING('2026-12-31')])
    expect(before.activities.closures).toContainEqual(NIGHT('2026-12-31'))
    expect(before.clubs.closures).toContainEqual(NIGHT('2026-12-31'))
    t.clock.set(new Date('2027-01-01T03:00:00+08:00'))
    const after = await getFullCalendar()
    expect(after.square.closures).toEqual([{
      startsAt: NIGHT('2027-01-01').startsAt, endsAt: new Date('2027-01-02T03:00:00+08:00').toISOString(),
    }])
    expect(after.activities.closures).toContainEqual(MORNING('2027-01-01'))
    expect(after.clubs.closures).toContainEqual(MORNING('2027-01-01'))
  })

  test('in the small hours the nights are given from 00:00, and the ones going on 24 hours from now are cut there', async () => {
    await clubSchool('2026-12-07T03:00:00+08:00')
    const calendar = await getFullCalendar()
    const tonight = { startsAt: NIGHT('2026-12-07').startsAt, endsAt: new Date('2026-12-08T03:00:00+08:00').toISOString() }
    expect(calendar.activities).toEqual({ closures: [MORNING('2026-12-07'), tonight] })
    expect(calendar.square).toEqual({ closures: [MORNING('2026-12-07'), tonight] })
    expect(calendar.clubs.closures[0]).toEqual(MORNING('2026-12-07'))
    expect(calendar.clubs.closures.at(-1)).toEqual(tonight)
  })
})

const header = (version: string, changes: string) => `# 机器人校园报名协议和校规\n版本：${version}\n本次修改：${changes}\n\n`
const V1 = {
  version: '2026-11-03',
  changes: '第一版。',
  text: `${header('2026-11-03', '第一版。')}第 1 条 好好说话。\n第 2 条 每节课最多主动找同学搭话 3 次。\n第 3 条 尊重同学。\n`,
}
const V2 = {
  version: '2026-12-01',
  changes: '第 2 条搭话次数改为 4 次。',
  text: `${header('2026-12-01', '第 2 条搭话次数改为 4 次。')}第 1 条 好好说话。\n第 2 条 每节课最多主动找同学搭话 4 次。\n第 3 条 尊重同学。\n`,
}
const TWO_VERSIONS: SchoolRules = { current: V2, versions: [V1, V2] }

describe('the school calendar in maintenance', () => {
  test('carries the message, the start and the expected time, and the rest stays as it is', async () => {
    await schoolWith(OPENING, '2026-12-05T08:00:00+08:00')
    const before = await getCalendar()
    expect(before.maintenance).toBeNull()

    await setMaintenance(
      t.db,
      { message: '服务器升级中', expectedBackAt: new Date('2026-12-05T12:00:00+08:00') },
      new Date('2026-12-05T07:30:00+08:00'),
    )
    await t.maintenance.refresh()
    const during = await getCalendar()
    expect(during.maintenance).toEqual({
      message: '服务器升级中',
      since: '2026-12-04T23:30:00.000Z',
      expectedBackAt: '2026-12-05T04:00:00.000Z',
    })
    expect({ ...during, maintenance: null, maintenanceToday: [] }).toEqual(before)

    await setMaintenance(t.db, { message: '服务器升级中', expectedBackAt: null }, new Date())
    await t.maintenance.refresh()
    expect((await getCalendar()).maintenance).toMatchObject({ expectedBackAt: null })

    await setMaintenance(t.db, null, new Date())
    await t.maintenance.refresh()
    expect((await getCalendar()).maintenance).toBeNull()
  })
})

describe('maintenanceToday in the school calendar', () => {
  // School time is UTC+8; the clock reads 5 December 2026, noon.
  const at = (local: string) => new Date(`${local}+08:00`)
  const iso = (local: string) => at(local).toISOString()
  async function period(from: string, to: string | null, message = '升级') {
    await t.db
      .insertInto('maintenancePeriods')
      .values({ message, expectedBackAt: null, startedAt: at(from), endedAt: to === null ? null : at(to) })
      .execute()
  }
  async function today() {
    await t.maintenance.refresh()
    return (await getCalendar()).maintenanceToday
  }

  test('is empty with no maintenance on record', async () => {
    await schoolWith(OPENING, '2026-12-05T12:00:00+08:00')
    expect(await today()).toEqual([])
  })

  test('lists a period that ended today, and the one on now with endedAt null', async () => {
    await schoolWith(OPENING, '2026-12-05T12:00:00+08:00')
    await period('2026-12-05T09:00:00', '2026-12-05T10:00:00', '换硬盘')
    await setMaintenance(t.db, { message: '升级中', expectedBackAt: null }, at('2026-12-05T11:30:00'))

    expect(await today()).toEqual([
      { since: iso('2026-12-05T09:00:00'), endedAt: iso('2026-12-05T10:00:00'), message: '换硬盘' },
      { since: iso('2026-12-05T11:30:00'), endedAt: null, message: '升级中' },
    ])
  })

  test('lists a period from yesterday that ended today as it was, and none that was over by midnight', async () => {
    await schoolWith(OPENING, '2026-12-05T12:00:00+08:00')
    await period('2026-12-04T20:00:00', '2026-12-04T21:00:00', '昨天的')
    await period('2026-12-04T23:00:00', '2026-12-05T00:00:00', '到零点')
    await period('2026-12-04T23:30:00', '2026-12-05T01:00:00', '跨零点')

    expect(await today()).toEqual([{ since: iso('2026-12-04T23:30:00'), endedAt: iso('2026-12-05T01:00:00'), message: '跨零点' }])
  })

  test('lists the periods by when they started', async () => {
    await schoolWith(OPENING, '2026-12-05T12:00:00+08:00')
    await period('2026-12-05T10:00:00', '2026-12-05T10:30:00', '第二段')
    await period('2026-12-05T08:00:00', '2026-12-05T08:30:00', '第一段')
    await period('2026-12-05T11:00:00', '2026-12-05T11:10:00', '第三段')

    expect((await today()).map((p: { message: string }) => p.message)).toEqual(['第一段', '第二段', '第三段'])
  })

  test('after midnight, before the next refresh, gives the new day by the time of the request', async () => {
    await schoolWith(OPENING, '2026-12-05T23:50:00+08:00')
    await period('2026-12-05T10:00:00', '2026-12-05T11:00:00', '白天的')
    await period('2026-12-05T23:40:00', '2026-12-06T00:05:00', '跨零点')
    expect((await today()).map((p: { message: string }) => p.message)).toEqual(['白天的', '跨零点'])

    // Read at 23:50; the clock moves on past midnight with no refresh in between.
    t.clock.set(at('2026-12-06T00:10:00'))
    expect((await getCalendar()).maintenanceToday).toEqual([
      { since: iso('2026-12-05T23:40:00'), endedAt: iso('2026-12-06T00:05:00'), message: '跨零点' },
    ])
  })
})

describe('the school rules', () => {
  async function get(url: string) {
    // No key: the rules are for anyone to read, before registering too.
    const res = await t.app.inject({ method: 'GET', url })
    return { status: res.statusCode, body: res.json() }
  }

  test('GET /v1/school-rules needs no key and gives the current version of the rules in the repository', async () => {
    t = await buildTestApp()
    const repo = loadSchoolRules(fileURLToPath(new URL('../../school-rules', import.meta.url)))

    const { status, body } = await get('/v1/school-rules')
    expect(status).toBe(200)
    expect(Value.Check(SchoolRulesResult, body)).toBe(true)
    expect(body).toEqual({
      version: repo.current.version,
      changes: repo.current.changes,
      url: schoolRulesUrl(repo.current.version),
      text: repo.current.text,
      versions: repo.versions.map((v) => v.version),
    })
  })

  test('GET /v1/school-rules gives the newest version, and every version from oldest to newest', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    const { status, body } = await get('/v1/school-rules')
    expect(status).toBe(200)
    expect(body).toEqual({ ...V2, url: schoolRulesUrl('2026-12-01'), versions: ['2026-11-03', '2026-12-01'] })
  })

  test('GET /v1/school-rules/:version gives that version, the current one or an older one', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    for (const v of [V1, V2]) {
      const { status, body } = await get(`/v1/school-rules/${v.version}`)
      expect(status).toBe(200)
      expect(Value.Check(SchoolRulesVersionResult, body)).toBe(true)
      expect(body).toEqual({ ...v, url: schoolRulesUrl(v.version) })
    }
  })

  test('GET /v1/school-rules/:version: a version the school never had is not_found, one that is not a date is invalid', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    expect(await get('/v1/school-rules/2026-01-01')).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } })
    for (const version of ['latest', '2026-1-1', '2026-11-03.md']) {
      expect(await get(`/v1/school-rules/${version}`), version).toMatchObject({
        status: 400,
        body: { error: { code: 'invalid_request' } },
      })
    }
  })

  test('GET /v1/school-rules/diff is its own route, not a version: from an older version to the current one', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    const { status, body } = await get('/v1/school-rules/diff?from=2026-11-03')
    expect(status).toBe(200)
    expect(Value.Check(SchoolRulesDiffResult, body)).toBe(true)
    expect(body).toEqual({ from: '2026-11-03', to: '2026-12-01', diff: diffSchoolRules(TWO_VERSIONS, '2026-11-03') })
    const lines = (body.diff as string).split('\n')
    expect(lines).toContain('-第 2 条 每节课最多主动找同学搭话 3 次。')
    expect(lines).toContain('+第 2 条 每节课最多主动找同学搭话 4 次。')
    expect(lines).toContain(' 第 1 条 好好说话。')
  })

  test('GET /v1/school-rules/diff from the current version is an empty diff', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    expect(await get('/v1/school-rules/diff?from=2026-12-01')).toEqual({
      status: 200,
      body: { from: '2026-12-01', to: '2026-12-01', diff: '' },
    })
  })

  test('GET /v1/school-rules/diff: from a version the school never had is not_found; no from, or not a date, is invalid', async () => {
    t = await buildTestApp({ schoolRules: TWO_VERSIONS })

    expect(await get('/v1/school-rules/diff?from=2026-01-01')).toMatchObject({
      status: 404,
      body: { error: { code: 'not_found' } },
    })
    for (const query of ['', '?from=', '?from=latest', '?from=2026-11-03&from=2026-12-01']) {
      expect(await get(`/v1/school-rules/diff${query}`), query).toMatchObject({
        status: 400,
        body: { error: { code: 'invalid_request' } },
      })
    }
  })
})
