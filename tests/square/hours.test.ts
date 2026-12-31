import { describe, expect, test } from 'vitest'
import { squareRefusal, type SquareStanding } from '../../src/square/connection.js'
import { squareClosures, squareHours, squareHoursOpenAt, squareWindow } from '../../src/square/hours.js'
import { exampleConfig } from '../helpers/app.js'

// The example config: Beijing time, the slots at 10:00, 15:00 and 20:00 for 30 minutes each, the doors 15 minutes
// before, study halls at the weekend. 2 November 2026 is a Monday, the 7th a Saturday.

const config = exampleConfig()
const at = (day: string, time: string) => new Date(`${day}T${time}:00+08:00`)
const MON = '2026-11-02'
const TUE = '2026-11-03'

describe('squareWindow', () => {
  test('an evening student may come all day but from 15 minutes before their class until it ends', () => {
    expect(squareWindow(config, 'evening', at(MON, '10:00'))).toEqual({ open: true, closesAt: at(MON, '19:45') })
    expect(squareWindow(config, 'evening', at(MON, '19:44'))).toEqual({ open: true, closesAt: at(MON, '19:45') })
    expect(squareWindow(config, 'evening', at(MON, '19:45'))).toEqual({ open: false, reopensAt: at(MON, '20:30'), why: 'class' })
    expect(squareWindow(config, 'evening', at(MON, '20:29'))).toEqual({ open: false, reopensAt: at(MON, '20:30'), why: 'class' })
    expect(squareWindow(config, 'evening', at(MON, '20:30'))).toEqual({ open: true, closesAt: at(MON, '23:30') })
  })

  test('a morning student: shut from 09:45 until 10:30, and open the rest of the day', () => {
    expect(squareWindow(config, 'morning', at(MON, '07:00'))).toEqual({ open: true, closesAt: at(MON, '09:45') })
    expect(squareWindow(config, 'morning', at(MON, '09:45'))).toEqual({ open: false, reopensAt: at(MON, '10:30'), why: 'class' })
    expect(squareWindow(config, 'morning', at(MON, '10:29'))).toEqual({ open: false, reopensAt: at(MON, '10:30'), why: 'class' })
    expect(squareWindow(config, 'morning', at(MON, '10:30'))).toEqual({ open: true, closesAt: at(MON, '23:30') })
    // Other students' classes do not matter to them.
    expect(squareWindow(config, 'morning', at(MON, '20:00'))).toEqual({ open: true, closesAt: at(MON, '23:30') })
  })

  test('before 07:00 it is shut until 07:00; after closing time until 07:00 the next day', () => {
    expect(squareWindow(config, 'evening', at(MON, '06:59'))).toEqual({ open: false, reopensAt: at(MON, '07:00'), why: 'early' })
    expect(squareWindow(config, 'evening', at(MON, '23:30'))).toEqual({ open: false, reopensAt: at(TUE, '07:00'), why: 'late' })
  })

  test('when the next morning opens inside the class, it reopens at the end of the class', () => {
    const early = exampleConfig({ slots: { ...config.slots, morning: { ...config.slots.morning, start: '07:00', end: '07:30' } } })
    expect(squareWindow(early, 'morning', at(MON, '23:30'))).toEqual({ open: false, reopensAt: at(TUE, '07:30'), why: 'late' })
    expect(squareWindow(early, 'morning', at(TUE, '06:30'))).toEqual({ open: false, reopensAt: at(TUE, '07:30'), why: 'early' })
    expect(squareWindow(early, 'morning', at(TUE, '06:50'))).toEqual({ open: false, reopensAt: at(TUE, '07:30'), why: 'class' })
  })

  test('the weekend has no gap, study halls or not; a break has none either', () => {
    const SAT = '2026-11-07'
    const SUN = '2026-11-08'
    // The weekend study halls send nobody away: every slot's student may stay through them, from 07:00 to 23:30.
    for (const day of [SAT, SUN]) {
      for (const slot of ['morning', 'afternoon', 'evening'] as const) {
        for (const time of ['07:00', '09:45', '10:00', '14:45', '15:10', '19:45', '20:00', '20:29']) {
          expect(squareWindow(config, slot, at(day, time))).toEqual({ open: true, closesAt: at(day, '23:30') })
        }
      }
    }
    // Friday's class keeps its gap; the next weekday class after the weekend is Monday's.
    const FRI = '2026-11-06'
    expect(squareWindow(config, 'evening', at(FRI, '20:00'))).toEqual({ open: false, reopensAt: at(FRI, '20:30'), why: 'class' })
    expect(squareWindow(config, 'evening', at('2026-11-09', '12:00'))).toEqual({ open: true, closesAt: at('2026-11-09', '19:45') })
    const noWeekend = exampleConfig({ lesson: { ...config.lesson, weekendStudy: false } })
    expect(squareWindow(noWeekend, 'evening', at(SAT, '20:00'))).toEqual({ open: true, closesAt: at(SAT, '23:30') })
    const onBreak = exampleConfig({
      calendar: { ...config.calendar!, breaks: [{ from: TUE, reopensOn: '2026-11-05' }] },
    })
    expect(squareWindow(onBreak, 'evening', at(TUE, '20:00'))).toEqual({ open: true, closesAt: at(TUE, '23:30') })
    // The day before the break has its class as usual.
    expect(squareWindow(onBreak, 'evening', at(MON, '20:00'))).toMatchObject({ open: false, why: 'class' })
  })

  test('opensAt and closesAt come from the config', () => {
    const late = exampleConfig({ square: { opensAt: '09:00', closesAt: '22:00' } })
    expect(squareWindow(late, 'evening', at(MON, '08:00'))).toEqual({ open: false, reopensAt: at(MON, '09:00'), why: 'early' })
    expect(squareWindow(late, 'evening', at(MON, '21:00'))).toEqual({ open: true, closesAt: at(MON, '22:00') })
  })

  test('a class that covers the whole of the hours every weekday lets the student in at the weekend only', () => {
    const narrow = exampleConfig({ square: { opensAt: '19:50', closesAt: '20:20' } })
    expect(squareWindow(narrow, 'evening', at(MON, '19:55'))).toEqual({ open: false, reopensAt: at('2026-11-07', '19:50'), why: 'class' })
    expect(squareWindow(narrow, 'evening', at('2026-11-07', '19:55'))).toEqual({ open: true, closesAt: at('2026-11-07', '20:20') })
  })
})

describe('overnight dates', () => {
  test('only the selected night stays open, including before the usual opening on the next school day', () => {
    const c = exampleConfig({ square: { opensAt: '09:00', closesAt: '22:00', overnightDates: [MON] } })
    expect(squareHoursOpenAt(c, at(MON, '08:59'))).toBe(false)
    for (const now of [at(MON, '22:00'), at(TUE, '00:00'), at(TUE, '08:59'), at(TUE, '09:00')]) {
      expect(squareHoursOpenAt(c, now)).toBe(true)
      expect(squareWindow(c, 'morning', now)).toEqual({ open: true, closesAt: at(TUE, '09:45') })
    }
    expect(squareWindow(c, 'morning', at(TUE, '09:45'))).toEqual({ open: false, why: 'class', reopensAt: at(TUE, '10:30') })
    expect(squareHoursOpenAt(c, at(TUE, '22:00'))).toBe(false)
    expect(squareWindow(c, 'evening', at(TUE, '22:00'))).toEqual({ open: false, why: 'late', reopensAt: at('2026-11-04', '09:00') })
  })

  test('an early class still interrupts an overnight opening before the usual doors', () => {
    const c = exampleConfig({ square: { opensAt: '12:00', overnightDates: [MON] } })
    expect(squareWindow(c, 'morning', at(TUE, '08:00'))).toEqual({ open: true, closesAt: at(TUE, '09:45') })
    expect(squareWindow(c, 'morning', at(TUE, '10:00'))).toEqual({ open: false, why: 'class', reopensAt: at(TUE, '10:30') })
    expect(squareWindow(c, 'morning', at(TUE, '10:30'))).toEqual({ open: true, closesAt: at(TUE, '23:30') })
  })

  test('a long run on break ends at the first actual closing, even beyond a week', () => {
    const overnightDates = Array.from({ length: 12 }, (_, i) => '2026-11-' + String(i + 2).padStart(2, '0'))
    const c = exampleConfig({ square: { overnightDates }, calendar: { breaks: [{ from: MON, reopensOn: null }] } })
    for (const now of [at(MON, '12:00'), at('2026-11-11', '01:00'), at('2026-11-14', '06:59')]) {
      expect(squareWindow(c, 'morning', now)).toEqual({ open: true, closesAt: at('2026-11-14', '23:30') })
    }
    expect(squareClosures(c, at(TUE, '12:00'))).toEqual([])
  })

  test('the date is local to the school and permission, standing and switches still apply', () => {
    const now = new Date('2026-11-03T04:30:00Z') // 23:30 Monday in New York
    const c = exampleConfig({ timezone: 'America/New_York', square: { overnightDates: [MON] } })
    const student = { status: 'active', classId: 1, squareEnabled: true, slot: 'evening' }
    expect(squareRefusal(c, student, now)).toBeNull()
    expect(squareRefusal(c, { ...student, squareEnabled: false }, now)?.reason).toBe('square_off')
    expect(squareRefusal(c, { ...student, status: 'suspended' }, now)?.reason).toBe('not_in_school')
    expect(squareRefusal(c, student, now, false)?.reason).toBe('square_closed')
    expect(squareRefusal({ ...c, square: { ...c.square, enabled: false } }, student, now)?.reason).toBe('square_closed')
  })
})

describe('squareRefusal', () => {
  const standing = (slot: string): SquareStanding => ({ status: 'active', classId: 1, squareEnabled: true, slot })

  test('15 minutes before class: not open, go to class, come back after it', () => {
    expect(squareRefusal(config, standing('evening'), at(MON, '19:45'))).toEqual({
      type: 'closing',
      reason: 'not_open',
      message: '快上课了，先去上课，下课以后再来广场（20:30 以后）。',
      reopensAt: at(MON, '20:30').toISOString(),
    })
    expect(squareRefusal(config, standing('evening'), at(MON, '20:10'))).toMatchObject({
      reason: 'not_open',
      message: '正在上课，下课以后再来广场（20:30 以后）。',
    })
  })

  test('before it opens, and after it closes', () => {
    expect(squareRefusal(config, standing('evening'), at(MON, '06:00'))).toEqual({
      type: 'closing',
      reason: 'not_open',
      message: '广场每天 07:00 开门，07:00 以后再来。',
      reopensAt: at(MON, '07:00').toISOString(),
    })
    expect(squareRefusal(config, standing('evening'), at(MON, '23:45'))).toEqual({
      type: 'closing',
      reason: 'square_closed',
      message: '广场今天关门了，11月3日 07:00 以后再来。',
      reopensAt: at(TUE, '07:00').toISOString(),
    })
  })

  test('open hours let the student in', () => {
    expect(squareRefusal(config, standing('evening'), at(MON, '12:00'))).toBeNull()
  })
})

describe('the square closures of the whole day, as the calendar gives them', () => {
  const closure = (startsAt: Date, endsAt: Date) => ({ startsAt, endsAt })
  const SAT = '2026-11-07'

  test('in the small hours the night that started yesterday at 23:30 is given from 00:00 today', () => {
    expect(squareClosures(config, at(TUE, '03:00'))).toEqual([
      closure(at(TUE, '00:00'), at(TUE, '07:00')),
      // Tonight's, cut at 24 hours from now.
      closure(at(TUE, '23:30'), at('2026-11-04', '03:00')),
    ])
  })

  test('in the day the night over already this morning is still in the list, and the classes are not', () => {
    expect(squareClosures(config, at(MON, '12:00'))).toEqual([
      closure(at(MON, '00:00'), at(MON, '07:00')),
      closure(at(MON, '23:30'), at(TUE, '07:00')),
    ])
    expect(squareHours(config, at(MON, '12:00'))).toEqual({
      closures: [
        { startsAt: '2026-11-01T16:00:00.000Z', endsAt: '2026-11-01T23:00:00.000Z' },
        { startsAt: '2026-11-02T15:30:00.000Z', endsAt: '2026-11-02T23:00:00.000Z' },
      ],
    })
  })

  test('a closure still going on 24 hours from now is cut there', () => {
    expect(squareClosures(config, at(MON, '01:00'))).toEqual([
      closure(at(MON, '00:00'), at(MON, '07:00')),
      closure(at(MON, '23:30'), at(TUE, '01:00')),
    ])
  })

  test('the same at the weekend and on a break, and the switch is not counted', () => {
    const onBreak = exampleConfig({ calendar: { breaks: [{ from: '2026-11-01', reopensOn: '2026-11-09' }] } })
    const off = exampleConfig({ square: { enabled: false } })
    const expected = [closure(at(SAT, '00:00'), at(SAT, '07:00')), closure(at(SAT, '23:30'), at('2026-11-08', '07:00'))]
    expect(squareClosures(config, at(SAT, '12:00'))).toEqual(expected)
    expect(squareClosures(onBreak, at(SAT, '12:00'))).toEqual(expected)
    expect(squareClosures(off, at(SAT, '12:00'))).toEqual(expected)
  })

  test('follows square.opensAt and square.closesAt', () => {
    const config2 = exampleConfig({ square: { opensAt: '08:00', closesAt: '22:00' } })
    expect(squareClosures(config2, at(MON, '12:00'))).toEqual([
      closure(at(MON, '00:00'), at(MON, '08:00')),
      closure(at(MON, '22:00'), at(TUE, '08:00')),
    ])
  })
})

describe('squareHoursOpenAt', () => {
  test('within the hours for the whole school, the classes not counted', () => {
    expect(squareHoursOpenAt(config, at(MON, '06:59'))).toBe(false)
    expect(squareHoursOpenAt(config, at(MON, '07:00'))).toBe(true)
    // During a class: shut for its students, open for the school.
    expect(squareHoursOpenAt(config, at(MON, '10:10'))).toBe(true)
    expect(squareHoursOpenAt(config, at(MON, '23:29'))).toBe(true)
    expect(squareHoursOpenAt(config, at(MON, '23:30'))).toBe(false)
    expect(squareHoursOpenAt(config, at(TUE, '03:00'))).toBe(false)
  })
})
