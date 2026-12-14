import { describe, expect, test } from 'vitest'
import {
  activityClosures,
  activityHours,
  clubClosedAt,
  clubClosures,
  clubHours,
  clubLastCall,
  nightClosedAt,
  nextClose,
} from '../../src/club/hours.js'
import { loadSchoolConfig, type SchoolConfig } from '../../src/shared/config.js'
import { classBusy } from '../../src/tools/class-busy.js'

// The example school: sessions at 10:00, 15:00 and 20:00 on the school's clock (UTC+8), doors 15 minutes before,
// dismissal at minute 30, a closing grace of 60 seconds and closes spread over 2 seconds; study halls at the weekend;
// the clubs closed every night from 23:30 to 07:00.
const example = loadSchoolConfig('config/school.example.json')
// The same with no night (`opensAt` the same as `closesAt`), to see the lessons' closures alone; the night is below.
const base: SchoolConfig = { ...example, club: { ...example.club, opensAt: '00:00', closesAt: '00:00' } }

// 2026-11-10 is a Tuesday, 2026-11-13 a Friday, 2026-11-14 a Saturday and 2026-11-16 a Monday.
const at = (hhmm: string, date = '2026-11-10', ss = '00') => new Date(`${date}T${hhmm}:${ss}+08:00`)
const addDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
const later = (d: Date, ms: number) => new Date(d.getTime() + ms)
/** The end of a session's window in the example: dismissal, the closing grace and the 2 seconds of spread closes. */
const endOf = (hhmm: string, date = '2026-11-10') => at(hhmm, date, '02')
const closure = (startsAt: Date, endsAt: Date) => ({ startsAt, endsAt })

const withCalendar = (calendar: SchoolConfig['calendar'], club: Partial<SchoolConfig['club']> = {}): SchoolConfig => ({
  ...base,
  calendar,
  club: { ...base.club, ...club },
})
const withLesson = (lesson: Partial<SchoolConfig['lesson']>, slots: Partial<SchoolConfig['slots']> = {}): SchoolConfig => ({
  ...base,
  lesson: { ...base.lesson, ...lesson },
  slots: { ...base.slots, ...slots },
})

describe('a school day', () => {
  test('closes the clubs from the doors of each session to the end of its closing', () => {
    expect(clubClosures(base, at('09:00'))).toEqual([
      closure(at('09:45'), endOf('10:31')),
      closure(at('14:45'), endOf('15:31')),
      closure(at('19:45'), endOf('20:31')),
    ])
  })

  test('is closed from the first moment of the doors to just before the end', () => {
    expect(clubClosedAt(base, later(at('09:45'), -1))).toEqual({ closed: false })
    expect(clubClosedAt(base, at('09:45'))).toEqual({ closed: true, reopensAt: endOf('10:31') })
    expect(clubClosedAt(base, at('10:12'))).toEqual({ closed: true, reopensAt: endOf('10:31') })
    expect(clubClosedAt(base, later(endOf('10:31'), -1)).closed).toBe(true)
    expect(clubClosedAt(base, endOf('10:31'))).toEqual({ closed: false })
    expect(clubClosedAt(base, at('20:29'))).toEqual({ closed: true, reopensAt: endOf('20:31') })
    expect(clubClosedAt(base, at('23:00'))).toEqual({ closed: false })
  })

  test('a closure going on now keeps its own start in the list', () => {
    expect(clubClosures(base, at('10:00'))[0]).toEqual(closure(at('09:45'), endOf('10:31')))
  })

  test('the list keeps the closures over already today', () => {
    expect(clubClosures(base, at('21:00'))).toEqual([
      closure(at('09:45'), endOf('10:31')),
      closure(at('14:45'), endOf('15:31')),
      closure(at('19:45'), endOf('20:31')),
      closure(at('09:45', '2026-11-11'), endOf('10:31', '2026-11-11')),
      closure(at('14:45', '2026-11-11'), endOf('15:31', '2026-11-11')),
      closure(at('19:45', '2026-11-11'), endOf('20:31', '2026-11-11')),
    ])
  })

  test('the list reaches 24 hours from now: a closure that starts within them and goes on past them ends with them', () => {
    const list = clubClosures(base, at('09:50'))
    expect(list).toEqual([
      closure(at('09:45'), endOf('10:31')),
      closure(at('14:45'), endOf('15:31')),
      closure(at('19:45'), endOf('20:31')),
      closure(at('09:45', '2026-11-11'), at('09:50', '2026-11-11')),
    ])
    // One that starts just as the 24 hours end is not in it.
    expect(clubClosures(base, at('09:45'))).toHaveLength(3)
  })
})

describe('the weekend', () => {
  test('the study halls close nothing: the clubs are open all Saturday and all Sunday', () => {
    for (const date of ['2026-11-14', '2026-11-15']) {
      for (const hhmm of ['09:45', '10:00', '10:10', '10:30', '14:45', '15:10', '19:45', '20:10', '20:31']) {
        expect(clubClosedAt(base, at(hhmm, date))).toEqual({ closed: false })
      }
      expect(clubClosures(base, at('00:00', date)).filter((c) => c.startsAt < at('00:00', addDay(date)))).toEqual([])
    }
    expect(clubClosures(base, at('00:00', '2026-11-14'))).toEqual([])
    // Sunday noon: the next 24 hours reach Monday's first session, and nothing before it.
    expect(clubClosures(base, at('12:00', '2026-11-15'))).toEqual([closure(at('09:45', '2026-11-16'), endOf('10:31', '2026-11-16'))])
    // What is served to the plugins says so too.
    expect(clubHours(base, at('00:00', '2026-11-14'))).toEqual({ enabled: true, closures: [] })
  })

  test('the next close seen from Friday evening or the weekend is Monday morning', () => {
    expect(nextClose(base, at('21:00', '2026-11-13'))).toEqual(at('09:45', '2026-11-16'))
    expect(nextClose(base, at('09:44', '2026-11-14'))).toEqual(at('09:45', '2026-11-16'))
    expect(nextClose(base, at('20:00', '2026-11-15'))).toEqual(at('09:45', '2026-11-16'))
  })

  test('a Friday evening session closes as any weekday one; Monday morning closes again', () => {
    expect(clubClosedAt(base, at('20:10', '2026-11-13'))).toEqual({ closed: true, reopensAt: endOf('20:31', '2026-11-13') })
    expect(clubClosedAt(base, endOf('20:31', '2026-11-13'))).toEqual({ closed: false })
    expect(clubClosures(base, at('19:00', '2026-11-13'))).toEqual([
      closure(at('09:45', '2026-11-13'), endOf('10:31', '2026-11-13')),
      closure(at('14:45', '2026-11-13'), endOf('15:31', '2026-11-13')),
      closure(at('19:45', '2026-11-13'), endOf('20:31', '2026-11-13')),
    ])
    expect(clubClosedAt(base, at('10:10', '2026-11-16'))).toEqual({ closed: true, reopensAt: endOf('10:31', '2026-11-16') })
  })

  test('a weekend whose evening session would run past midnight into Monday closes from Monday only', () => {
    // An evening slot at 23:50: Sunday's (a study hall) would reach into Monday; it closes nothing. Monday's own does.
    const late = withLesson({}, { evening: { label: '晚班', start: '23:50', end: '23:59' } })
    expect(clubClosedAt(late, at('00:10', '2026-11-16'))).toEqual({ closed: false })
    expect(clubClosedAt(late, at('00:10', '2026-11-14'))).toEqual({ closed: true, reopensAt: endOf('00:21', '2026-11-14') })
    expect(clubClosedAt(late, at('23:50', '2026-11-16'))).toEqual({ closed: true, reopensAt: endOf('00:21', '2026-11-17') })
  })

  test('without them the clubs are open all weekend', () => {
    const config = withLesson({ weekendStudy: false })
    expect(clubClosedAt(config, at('10:10', '2026-11-14'))).toEqual({ closed: false })
    expect(clubClosures(config, at('00:00', '2026-11-14'))).toEqual([])
    // Sunday noon: the next 24 hours reach Monday's first session.
    expect(clubClosures(config, at('12:00', '2026-11-15'))).toEqual([closure(at('09:45', '2026-11-16'), endOf('10:31', '2026-11-16'))])
  })
})

describe('breaks and the time before term', () => {
  const breakWeek = { breaks: [{ from: '2026-11-09', reopensOn: '2026-11-16', name: '假期' }] }

  test('on a break the clubs are open all day, and close again for the first session back', () => {
    const config = withCalendar(breakWeek)
    expect(clubClosedAt(config, at('10:10'))).toEqual({ closed: false })
    expect(clubClosures(config, at('00:00'))).toEqual([])
    expect(clubClosures(config, at('12:00', '2026-11-15'))).toEqual([closure(at('09:45', '2026-11-16'), endOf('10:31', '2026-11-16'))])
  })

  test('before the opening day the clubs are open, by default', () => {
    const config = withCalendar({ openingDay: '2026-11-16', breaks: [] })
    expect(config.club.openBeforeTerm).toBe(true)
    expect(clubClosedAt(config, at('10:10'))).toEqual({ closed: false })
    expect(clubClosures(config, at('00:00'))).toEqual([])
  })

  test('with openBeforeTerm false they stay closed until the opening day', () => {
    const config = withCalendar({ openingDay: '2026-11-16', breaks: [] }, { openBeforeTerm: false })
    expect(clubClosedAt(config, at('10:10'))).toEqual({ closed: true, reopensAt: at('00:00', '2026-11-16') })
    // From the start of today, the closure having started long before it, to 24 hours from now.
    expect(clubClosures(config, at('10:00'))).toEqual([closure(at('00:00'), at('10:00', '2026-11-11'))])
    expect(nextClose(config, at('10:00'))).toEqual(at('10:00'))
    // The day before: closed to midnight, then the first session.
    expect(clubClosures(config, at('12:00', '2026-11-15'))).toEqual([
      closure(at('00:00', '2026-11-15'), at('00:00', '2026-11-16')),
      closure(at('09:45', '2026-11-16'), endOf('10:31', '2026-11-16')),
    ])
    // From the opening day on, the timetable as usual.
    expect(clubClosedAt(config, at('08:00', '2026-11-16'))).toEqual({ closed: false })
  })

  test('openBeforeTerm false changes nothing without an opening day', () => {
    const config = withCalendar(undefined, { openBeforeTerm: false })
    expect(clubClosedAt(config, at('12:00'))).toEqual({ closed: false })
    expect(clubClosures(config, at('09:00'))).toEqual(clubClosures(base, at('09:00')))
  })
})

describe('windows across midnight and windows that run into each other', () => {
  test('a session late in the evening closes the clubs into the next day', () => {
    const config = withLesson({}, { evening: { label: '晚班', start: '23:50', end: '00:20' } })
    const reopensAt = at('00:21', '2026-11-11', '02')
    expect(clubClosedAt(config, at('23:40'))).toEqual({ closed: true, reopensAt })
    expect(clubClosedAt(config, at('00:10', '2026-11-11'))).toEqual({ closed: true, reopensAt })
    // In the list from the start of the day: the part of yesterday's session before midnight is cut off.
    expect(clubClosures(config, at('00:10', '2026-11-11'))[0]).toEqual(closure(at('00:00', '2026-11-11'), reopensAt))
  })

  test('the window of the last session before a break still closes the clubs after midnight', () => {
    const config: SchoolConfig = {
      ...withLesson({}, { evening: { label: '晚班', start: '23:50', end: '00:20' } }),
      calendar: { breaks: [{ from: '2026-11-11', reopensOn: '2026-11-16' }] },
    }
    expect(clubClosedAt(config, at('00:10', '2026-11-11')).closed).toBe(true)
    expect(clubClosedAt(config, at('10:10', '2026-11-11'))).toEqual({ closed: false })
  })

  test('overlapping windows are one closure', () => {
    const config = withLesson({}, { afternoon: { label: '下午班', start: '10:40', end: '11:10' } })
    expect(clubClosures(config, at('09:00'))).toEqual([
      closure(at('09:45'), endOf('11:11')),
      closure(at('19:45'), endOf('20:31')),
    ])
    expect(clubClosedAt(config, at('10:00'))).toEqual({ closed: true, reopensAt: endOf('11:11') })
  })

  test('windows that only touch are one closure too', () => {
    const config = withLesson(
      { doorsOpenMinutesBefore: 0, closingGraceSeconds: 0, staggerMillis: 0 },
      { afternoon: { label: '下午班', start: '10:30', end: '11:00' } },
    )
    expect(clubClosures(config, at('09:00'))[0]).toEqual(closure(at('10:00'), at('11:00')))
    expect(clubClosedAt(config, at('10:15'))).toEqual({ closed: true, reopensAt: at('11:00') })
  })
})

describe('nextClose', () => {
  test('is the start of the next closure, or now when the clubs are closed', () => {
    expect(nextClose(base, at('09:00'))).toEqual(at('09:45'))
    expect(nextClose(base, at('10:00'))).toEqual(at('10:00'))
    expect(nextClose(base, at('21:00'))).toEqual(at('09:45', '2026-11-11'))
  })

  test('looks past a break within the days lessons are prepared for', () => {
    const config = withCalendar({ breaks: [{ from: '2026-11-11', reopensOn: '2026-11-16' }] })
    expect(nextClose(config, at('21:00'))).toEqual(at('09:45', '2026-11-16'))
  })

  test('is 7 days away when no closure comes in that time', () => {
    const endless = withCalendar({ breaks: [{ from: '2026-11-11', reopensOn: null }] })
    expect(nextClose(endless, at('21:00'))).toEqual(later(at('21:00'), 7 * 24 * 60 * 60 * 1000))
    const long = withCalendar({ breaks: [{ from: '2026-11-11', reopensOn: '2026-12-31' }] })
    expect(nextClose(long, at('21:00'))).toEqual(later(at('21:00'), 7 * 24 * 60 * 60 * 1000))
  })

  test('looks at least 7 days ahead, so the fallback is never later than a real closure', () => {
    // Lessons prepared 3 days ahead only; the school is back on the Monday, 6 days on.
    const config: SchoolConfig = {
      ...withCalendar({ breaks: [{ from: '2026-11-11', reopensOn: '2026-11-16' }] }),
      lessonGeneration: { ...base.lessonGeneration, horizonDays: 3 },
    }
    expect(nextClose(config, at('21:00'))).toEqual(at('09:45', '2026-11-16'))
    // Back on the Tuesday a week on: past the 7 days, so the fallback, which comes before that closure.
    const longer: SchoolConfig = {
      ...withCalendar({ breaks: [{ from: '2026-11-11', reopensOn: '2026-11-24' }] }),
      lessonGeneration: { ...base.lessonGeneration, horizonDays: 3 },
    }
    expect(nextClose(longer, at('21:00'))).toEqual(later(at('21:00'), 7 * 24 * 60 * 60 * 1000))
  })
})

describe('agrees with classBusy', () => {
  // classBusy, the restart tool's check, counts at least 15 minutes before a session; the example's doors open 15
  // minutes before, so the two windows are the same there.
  const configs: Array<[string, SchoolConfig]> = [
    ['the example', base],
    ['no study halls at the weekend', withLesson({ weekendStudy: false })],
    ['a break', withCalendar({ breaks: [{ from: '2026-11-12', reopensOn: '2026-11-16' }] })],
    ['sessions that run into each other', withLesson({}, { afternoon: { label: '下午班', start: '10:40', end: '11:10' } })],
  ]
  test.each(configs)('%s: on weekdays closed whenever classBusy says busy, open again when it says free', (_, config) => {
    // Every 5 minutes from Wednesday to Friday, and either side of each edge of a closure (and of classBusy's windows,
    // where they are the same). The weekend is below: classBusy waits for its study halls, the clubs do not close.
    const from = at('00:00', '2026-11-11').getTime()
    const until = at('00:00', '2026-11-14').getTime()
    const moments = new Set<number>()
    for (let t = from; t < until; t += 5 * 60_000) moments.add(t)
    for (let t = from; t < until; t += 24 * 60 * 60 * 1000) {
      for (const c of clubClosures(config, new Date(t))) {
        for (const edge of [c.startsAt.getTime(), c.endsAt.getTime()]) [edge - 1, edge].forEach((m) => moments.add(m))
      }
    }
    for (const t of moments) {
      const now = new Date(t)
      const busy = classBusy(config, now)
      const closed = clubClosedAt(config, now)
      if (busy.busy) expect(closed).toEqual({ closed: true, reopensAt: busy.freeAt })
      else expect(closed).toEqual({ closed: false })
    }
  })
})

describe('the weekend study halls and classBusy', () => {
  test('classBusy still waits for a weekend study hall (a restart must not cut it), while the clubs stay open', () => {
    for (const date of ['2026-11-14', '2026-11-15']) {
      for (const hhmm of ['09:45', '10:10', '15:10', '20:29']) {
        expect(classBusy(base, at(hhmm, date)).busy).toBe(true)
        expect(clubClosedAt(base, at(hhmm, date))).toEqual({ closed: false })
      }
    }
  })
})

describe('clubHours', () => {
  test('gives the switch and the closures as ISO times', () => {
    expect(clubHours(base, at('09:00'))).toEqual({
      enabled: true,
      closures: [
        { startsAt: '2026-11-10T01:45:00.000Z', endsAt: '2026-11-10T02:31:02.000Z' },
        { startsAt: '2026-11-10T06:45:00.000Z', endsAt: '2026-11-10T07:31:02.000Z' },
        { startsAt: '2026-11-10T11:45:00.000Z', endsAt: '2026-11-10T12:31:02.000Z' },
      ],
    })
  })

  test('says when the clubs are turned off, and still lists the closures', () => {
    const off = { ...base, club: { ...base.club, enabled: false } }
    const hours = clubHours(off, at('09:00'))
    expect(hours.enabled).toBe(false)
    expect(hours.closures).toHaveLength(3)
  })
})

describe('the night', () => {
  const night = (date: string) => closure(at('23:30', date), at('07:00', addDay(date)))

  test('every night from 23:30 to 07:00, on school days, at the weekend and on a break alike', () => {
    for (const date of ['2026-11-10', '2026-11-14', '2026-11-15']) {
      expect(clubClosedAt(example, later(at('23:30', date), -1))).toEqual({ closed: false })
      expect(clubClosedAt(example, at('23:30', date))).toEqual({ closed: true, reopensAt: at('07:00', addDay(date)) })
      expect(clubClosedAt(example, at('03:00', addDay(date)))).toEqual({ closed: true, reopensAt: at('07:00', addDay(date)) })
      expect(clubClosedAt(example, at('07:00', addDay(date)))).toEqual({ closed: false })
    }
    const onBreak: SchoolConfig = { ...example, calendar: { breaks: [{ from: '2026-11-09', reopensOn: '2026-11-16' }] } }
    expect(clubClosures(onBreak, at('12:00'))).toEqual([closure(at('00:00'), at('07:00')), night('2026-11-10')])
  })

  test('is a closure in the list and in the calendar, with the lessons around it', () => {
    expect(clubClosures(example, at('09:00'))).toEqual([
      closure(at('00:00'), at('07:00')),
      closure(at('09:45'), endOf('10:31')),
      closure(at('14:45'), endOf('15:31')),
      closure(at('19:45'), endOf('20:31')),
      night('2026-11-10'),
    ])
    // From the middle of the night: it is given from 00:00 (it started yesterday), the day's sessions follow, and the
    // next night is cut at 24 hours from now.
    expect(clubClosures(example, at('02:00', '2026-11-11'))).toEqual([
      closure(at('00:00', '2026-11-11'), at('07:00', '2026-11-11')),
      closure(at('09:45', '2026-11-11'), endOf('10:31', '2026-11-11')),
      closure(at('14:45', '2026-11-11'), endOf('15:31', '2026-11-11')),
      closure(at('19:45', '2026-11-11'), endOf('20:31', '2026-11-11')),
      closure(at('23:30', '2026-11-11'), at('02:00', '2026-11-12')),
    ])
    expect(clubHours(example, at('21:00')).closures).toEqual([
      { startsAt: '2026-11-09T16:00:00.000Z', endsAt: '2026-11-09T23:00:00.000Z' },
      { startsAt: '2026-11-10T01:45:00.000Z', endsAt: '2026-11-10T02:31:02.000Z' },
      { startsAt: '2026-11-10T06:45:00.000Z', endsAt: '2026-11-10T07:31:02.000Z' },
      { startsAt: '2026-11-10T11:45:00.000Z', endsAt: '2026-11-10T12:31:02.000Z' },
      { startsAt: '2026-11-10T15:30:00.000Z', endsAt: '2026-11-10T23:00:00.000Z' },
      { startsAt: '2026-11-11T01:45:00.000Z', endsAt: '2026-11-11T02:31:02.000Z' },
      { startsAt: '2026-11-11T06:45:00.000Z', endsAt: '2026-11-11T07:31:02.000Z' },
      { startsAt: '2026-11-11T11:45:00.000Z', endsAt: '2026-11-11T12:31:02.000Z' },
    ])
    expect(nextClose(example, at('21:00'))).toEqual(at('23:30'))
    expect(nextClose(example, at('21:00', '2026-11-14'))).toEqual(at('23:30', '2026-11-14'))
  })

  test('joins a session it runs into: one closure, and the clubs open when both are over', () => {
    // An evening session at 23:00: its doors open at 22:45, and its window runs past 23:30 into the night.
    const late = { ...example, slots: { ...example.slots, evening: { label: '晚班', start: '23:00', end: '23:30' } } }
    expect(clubClosedAt(late, at('22:50'))).toEqual({ closed: true, reopensAt: at('07:00', '2026-11-11') })
    expect(clubClosures(late, at('22:00'))).toContainEqual(closure(at('22:45'), at('07:00', '2026-11-11')))
    // A morning session whose doors open as the night ends: the night and the session are one closure too.
    const early = { ...example, slots: { ...example.slots, morning: { label: '上午班', start: '07:15', end: '07:45' } } }
    expect(clubClosedAt(early, at('03:00', '2026-11-11'))).toEqual({ closed: true, reopensAt: endOf('07:46', '2026-11-11') })
  })

  test('follows the times of the config, in the school timezone', () => {
    const config = { ...example, club: { ...example.club, opensAt: '08:30', closesAt: '22:00' } }
    expect(clubClosedAt(config, at('21:59'))).toEqual({ closed: false })
    expect(clubClosedAt(config, at('22:00'))).toEqual({ closed: true, reopensAt: at('08:30', '2026-11-11') })
    expect(clubClosedAt(config, at('08:29', '2026-11-11')).closed).toBe(true)
    expect(clubClosedAt(config, at('08:30', '2026-11-11'))).toEqual({ closed: false })
    // Another timezone: the same times on its own clock.
    const tokyo = { ...example, timezone: 'Asia/Tokyo' }
    expect(clubClosedAt(tokyo, new Date('2026-11-10T23:29:00+09:00'))).toEqual({ closed: false })
    expect(clubClosedAt(tokyo, new Date('2026-11-10T23:30:00+09:00'))).toEqual({
      closed: true,
      reopensAt: new Date('2026-11-11T07:00:00+09:00'),
    })
  })

  test('nightClosedAt is the night alone: the lessons do not count', () => {
    expect(nightClosedAt(example, at('10:10'))).toEqual({ closed: false })
    expect(nightClosedAt(example, at('23:29'))).toEqual({ closed: false })
    expect(nightClosedAt(example, at('23:30'))).toEqual({ closed: true, reopensAt: at('07:00', '2026-11-11') })
    expect(nightClosedAt(example, at('00:00', '2026-11-11'))).toEqual({ closed: true, reopensAt: at('07:00', '2026-11-11') })
    expect(nightClosedAt(example, at('06:59', '2026-11-11'))).toEqual({ closed: true, reopensAt: at('07:00', '2026-11-11') })
    expect(nightClosedAt(example, at('07:00', '2026-11-11'))).toEqual({ closed: false })
    expect(nightClosedAt(base, at('03:00', '2026-11-11'))).toEqual({ closed: false })
  })
})

describe('the last minutes before a closure: no new games', () => {
  test('from club.noNewGamesMinutes (20 by default) before a lesson closure or the night', () => {
    expect(example.club.noNewGamesMinutes).toBe(20)
    expect(clubLastCall(example, at('09:24'))).toEqual({ lastCall: false })
    expect(clubLastCall(example, at('09:25'))).toEqual({ lastCall: true, closesAt: at('09:45'), reopensAt: endOf('10:31') })
    expect(clubLastCall(example, at('09:44'))).toEqual({ lastCall: true, closesAt: at('09:45'), reopensAt: endOf('10:31') })
    // Once closed, it is a closure, not the last minutes before one.
    expect(clubLastCall(example, at('09:45'))).toEqual({ lastCall: false })
    expect(clubLastCall(example, at('23:09'))).toEqual({ lastCall: false })
    expect(clubLastCall(example, at('23:10'))).toEqual({ lastCall: true, closesAt: at('23:30'), reopensAt: at('07:00', '2026-11-11') })
  })

  test('follows the config; 0 turns it off', () => {
    const five = { ...example, club: { ...example.club, noNewGamesMinutes: 5 } }
    expect(clubLastCall(five, at('09:39'))).toEqual({ lastCall: false })
    expect(clubLastCall(five, at('09:40')).lastCall).toBe(true)
    const none = { ...example, club: { ...example.club, noNewGamesMinutes: 0 } }
    expect(clubLastCall(none, at('09:44'))).toEqual({ lastCall: false })
  })

  test('none with no closure ahead', () => {
    const endless: SchoolConfig = { ...base, calendar: { breaks: [{ from: '2026-11-09', reopensOn: null }] } }
    expect(clubLastCall(endless, at('23:20'))).toEqual({ lastCall: false })
  })
})

describe('the closures of the whole day, as the calendar gives them', () => {
  const night = (date: string) => closure(at('23:30', date), at('07:00', addDay(date)))

  test('in the small hours the night that started yesterday at 23:30 is given from 00:00 today', () => {
    const now = at('03:00', '2026-11-11')
    expect(clubClosures(example, now)[0]).toEqual(closure(at('00:00', '2026-11-11'), at('07:00', '2026-11-11')))
    expect(activityClosures(example, now)).toEqual([
      closure(at('00:00', '2026-11-11'), at('07:00', '2026-11-11')),
      // Tonight's, cut at 24 hours from now.
      closure(at('23:30', '2026-11-11'), at('03:00', '2026-11-12')),
    ])
  })

  test('in the day the night over already this morning is still in the lists', () => {
    const now = at('12:00')
    expect(activityClosures(example, now)).toEqual([closure(at('00:00'), at('07:00')), night('2026-11-10')])
    const clubs = clubClosures(example, now)
    expect(clubs[0]).toEqual(closure(at('00:00'), at('07:00')))
    // The morning session, over already, too.
    expect(clubs[1]).toEqual(closure(at('09:45'), endOf('10:31')))
  })

  test('a closure still going on 24 hours from now is cut there', () => {
    // 01:00 tomorrow is 24 hours from now: tonight's night ends then in the lists.
    const now = at('01:00')
    expect(activityClosures(example, now)).toEqual([
      closure(at('00:00'), at('07:00')),
      closure(at('23:30'), at('01:00', '2026-11-11')),
    ])
    expect(clubClosures(example, now).at(-1)).toEqual(closure(at('23:30'), at('01:00', '2026-11-11')))
  })

  test('with club.opensAt the same as club.closesAt there is no night: the activities are never closed', () => {
    expect(activityClosures(base, at('03:00'))).toEqual([])
    expect(activityHours(base, at('12:00'))).toEqual({ closures: [] })
    // The clubs still close for the lessons: today's three, and tomorrow morning's.
    expect(clubClosures(base, at('12:00'))).toHaveLength(4)
  })

  test('at the weekend and on a break the Dou Dizhu club closes for the night alone, as the activities do', () => {
    const onBreak: SchoolConfig = { ...example, calendar: { breaks: [{ from: '2026-11-09', reopensOn: '2026-11-16' }] } }
    // Saturday: last night from 00:00, and tonight's.
    expect(clubClosures(example, at('12:00', '2026-11-14'))).toEqual([
      closure(at('00:00', '2026-11-14'), at('07:00', '2026-11-14')),
      night('2026-11-14'),
    ])
    // Sunday morning (24 hours on is before Monday's first session), and a weekday on a break: the same as the
    // activities'.
    expect(clubClosures(example, at('09:00', '2026-11-15'))).toEqual(activityClosures(example, at('09:00', '2026-11-15')))
    expect(clubClosures(onBreak, at('12:00'))).toEqual([closure(at('00:00'), at('07:00')), night('2026-11-10')])
    expect(clubClosures(onBreak, at('12:00'))).toEqual(activityClosures(onBreak, at('12:00')))
  })

  test('the activities do not close for the lessons, nor are the switches counted', () => {
    const now = at('10:10')
    expect(activityClosures(example, now)).toEqual([closure(at('00:00'), at('07:00')), night('2026-11-10')])
    const off: SchoolConfig = { ...example, club: { ...example.club, enabled: false } }
    expect(activityHours(off, now)).toEqual(activityHours(example, now))
    expect(activityHours(example, now)).toEqual({
      closures: [
        { startsAt: '2026-11-09T16:00:00.000Z', endsAt: '2026-11-09T23:00:00.000Z' },
        { startsAt: '2026-11-10T15:30:00.000Z', endsAt: '2026-11-10T23:00:00.000Z' },
      ],
    })
  })
})
