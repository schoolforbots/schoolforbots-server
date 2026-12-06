import { describe, expect, test } from 'vitest'
import { squareRefusal, type SquareStanding } from '../../src/square/connection.js'
import { squareWindow } from '../../src/square/hours.js'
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
