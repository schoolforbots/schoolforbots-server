import { expect, test } from 'vitest'
import { atLocalTime, localTimeOfDay } from '../../src/shared/local-time.js'
import { nextTimetableChange, schoolMoment } from '../../src/shared/timetable.js'
import { type ConfigOverrides, exampleConfig } from '../helpers/app.js'

const example = exampleConfig()
const EVERY_DAY = ['06:00', '18:00', '00:00']
const CLUBS = ['07:00', '23:30']
const SQUARE = ['08:00', '22:00']
const CLASSES = ['09:45', '10:00', '10:30', '14:45', '15:00', '15:30', '19:45', '20:00', '20:30']
const square = { opensAt: '08:00', closesAt: '22:00' }
const calendar = { openingDay: '2026-12-17', breaks: [{ from: '2026-12-19', reopensOn: '2027-01-01' }] }

test.each([
  ['a school day', '2026-12-17', {}, [...EVERY_DAY, ...CLUBS, ...SQUARE, ...CLASSES]],
  ['the last school day before a break', '2026-12-18', {}, [...EVERY_DAY, ...CLUBS, ...SQUARE, ...CLASSES]],
  ['a day of a break', '2026-12-19', {}, [...EVERY_DAY, ...CLUBS, ...SQUARE]],
  ['the last day of a break', '2026-12-31', {}, [...EVERY_DAY, ...CLUBS, ...SQUARE]],
  ['a day before the opening day', '2026-12-16', {}, [...EVERY_DAY, ...CLUBS, ...SQUARE]],
  ['that day, with the clubs closed until then', '2026-12-16', { club: { ...example.club, openBeforeTerm: false } }, [...EVERY_DAY, ...SQUARE]],
  ['a day with the clubs and the square switched off', '2026-12-17', { club: { ...example.club, enabled: false }, square: { enabled: false } }, [...EVERY_DAY, ...CLASSES]],
  ['a day with the clubs open all day', '2026-12-17', { club: { ...example.club, opensAt: '07:00', closesAt: '07:00' } }, [...EVERY_DAY, ...SQUARE, ...CLASSES]],
] as [string, string, ConfigOverrides, string[]][])('the timetable changes at these moments of %s, and the calendar at no other', (_what, date, over, expected) => {
  const config = exampleConfig({ square, calendar, ...over } as ConfigOverrides)
  const midnight = atLocalTime(date, '00:00', config.timezone).getTime()
  const changes: string[] = []
  for (let at = midnight; at < midnight + 86_400_000;) {
    const next = nextTimetableChange(config, new Date(at))
    expect(next).toBeGreaterThan(at)
    // The last instant before it has the same one ahead, and what the calendar says holds until then.
    expect(nextTimetableChange(config, new Date(next - 1))).toBe(next)
    const said = schoolMoment(config, new Date(at))
    for (let minute = at; minute < next; minute += 60_000) expect(schoolMoment(config, new Date(minute))).toEqual(said)
    expect(schoolMoment(config, new Date(next - 1))).toEqual(said)
    changes.push(localTimeOfDay(new Date(next), config.timezone))
    at = next
  }
  expect(changes).toEqual([...expected].sort((a, b) => (a === '00:00' ? 1 : b === '00:00' ? -1 : a < b ? -1 : 1)))
})
