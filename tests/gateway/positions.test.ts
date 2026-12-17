import { expect, test } from 'vitest'
import { Value } from 'typebox/value'
import { UnifiedLiveResult } from '../../src/protocol/live.js'
import { resolvePositions } from '../../src/gateway/positions.js'
import { campus, classSource, clubSource, person, room, table, time, visit } from './samples.js'

test('a stale table cannot take a current pupil, even temporarily', () => {
  const result = resolvePositions(campus, classSource(), clubSource({ tables: [table] }, -31000))
  expect(result?.classrooms?.[0]?.students).toEqual([person])
  expect(result?.sources.club).toEqual({ state: 'stale', sampledAt: time(-31000) })
  expect(result?.club).toBeNull()
  expect(result?.activeCount).toBeNull()
})

test('age, clock skew and future limits are inclusive, and apply before assigning any place', () => {
  const get = (a: number, b: number) => resolvePositions(campus, classSource(a), clubSource({}, b))
  expect(get(-5000, -3000)?.activeCount).toBe(1)
  expect(get(-5001, -3001)?.classrooms).toBeNull()
  expect(get(0, -2001)?.sources.club.state).toBe('stale')
  expect(get(-2001, 0)?.sources.class.state).toBe('stale')
  expect(get(1000, 0)?.activeCount).toBe(1)
  expect(get(1001, 0)?.sources.class.state).toBe('unavailable')
  expect(get(-5001, -5001)).toBeNull()
})

test('a reserved seat beats the square, lobby, recent visit and class, retaining the seat and the remaining group', () => {
  const other = { studentId: 2 }
  const input = clubSource({
    tables: [table], lobby: [person, other], art: { students: [visit(5)] },
    square: { open: true, students: [person, other], conversations: [{ conversationId: 'group', members: [person, other] }] },
  })
  const before = structuredClone(input)
  const result = resolvePositions(campus, classSource(), input)!
  expect(result.activeCount).toBe(2)
  expect(result.classrooms![0]!.students).toEqual([])
  expect(result.club!.tables).toEqual([table])
  expect(result.club!.square).toEqual({ open: true, students: [other], conversations: [{ conversationId: 'group', members: [other] }] })
  expect(result.club!.lobby).toEqual([])
  expect(result.club!.art.students).toEqual([])
  expect(input).toEqual(before)
})

test('waiting and watching count once, bots and vacant seats do not count', () => {
  const roles = { ...table, waiting: [{ studentId: 2 }], spectators: [{ studentId: 3 }] }
  const result = resolvePositions(campus, classSource(), clubSource({ tables: [roles] }))!
  expect(result.activeCount).toBe(3)
  expect([...result.activeIds].sort()).toEqual([1, 2, 3])
})

test('recent visits cannot displace a lobby connection, and an empty conversation disappears', () => {
  const other = { studentId: 2 }
  const activity = clubSource({
    lobby: [person], poetry: { jielong: [visit(50)], poemle: [] },
    tables: [{ ...table, seats: [], spectators: [other] }],
    square: { open: true, students: [other], conversations: [{ conversationId: 'group', members: [other] }] },
  })
  const result = resolvePositions(campus, classSource(), activity)!
  expect(result.activeCount).toBe(2)
  expect(result.club!.lobby).toEqual([person])
  expect(result.club!.poetry.jielong).toEqual([])
  expect(result.club!.square.conversations).toEqual([])
})

test('a recent visit wins until the exact expiry time, then the classroom wins', () => {
  const resolve = (ms: number) => resolvePositions(campus, classSource(), clubSource({
    library: { reading: [{ ...visit(ms), lesson: null }], wall: [] },
  }))!
  expect(resolve(1).classrooms![0]!.students).toEqual([])
  expect(resolve(0).club!.library.reading).toEqual([])
  expect(resolve(0).classrooms![0]!.students).toEqual([person])
})

test('an invalid source is discarded before it can suppress its peer', () => {
  for (const bad of [
    null, { ...clubSource(), version: 2 }, classSource(), { ...clubSource(), sampledAt: 'yesterday' },
    clubSource({ tables: [table, { ...table, tableId: 'another', table: 2 }] }),
    clubSource({ lobby: [{ studentId: -1 }] }),
    clubSource({ poetry: { jielong: [visit(1)], poemle: [visit(1)] } }),
    clubSource({ tables: [{ ...table, waiting: [person] }] }),
    clubSource({ lobby: [{ ...person, aiName: 'extra' }] }),
    clubSource({ square: { open: true, students: [], conversations: [{ conversationId: 'missing', members: [person] }] } }),
  ]) {
    const result = resolvePositions(campus, classSource(-3000), bad)!
    expect(result.sources.club.state).toBe('unavailable')
    expect(result.classrooms![0]!.students).toEqual([person])
    expect(result.activeCount).toBeNull()
  }
  const twoRooms = classSource(0, [room, { ...room, classNo: 2 }])
  expect(resolvePositions(campus, twoRooms, clubSource())?.classrooms).toBeNull()
  expect(resolvePositions(campus, twoRooms, undefined)).toBeNull()
})

test('a valid empty school differs from an incomplete reading', () => {
  expect(resolvePositions(campus, classSource(0, []), clubSource())?.activeCount).toBe(0)
  expect(resolvePositions(campus, undefined, clubSource())?.activeCount).toBeNull()
})

test('the public contract cannot mistake missing sources for empty rooms or raw positions for public identities', () => {
  const ok = { state: 'ok', sampledAt: time() }
  const lost = { state: 'unavailable', sampledAt: null }
  const full = {
    schemaVersion: 1, generatedAt: time(), sources: { class: ok, club: ok },
    classrooms: [], club: clubSource().payload, dorm: [], activeCount: 0,
  }
  const partial = { ...full, sources: { class: ok, club: lost }, club: null, activeCount: null, dorm: null }
  expect(Value.Check(UnifiedLiveResult, full)).toBe(true)
  expect(Value.Check(UnifiedLiveResult, partial)).toBe(true)
  expect(Value.Check(UnifiedLiveResult, { ...partial, sources: { class: lost, club: ok }, club: full.club, classrooms: null })).toBe(true)
  for (const invalid of [
    { ...partial, activeCount: 0 }, { ...partial, dorm: [] }, { ...full, club: null },
    { ...full, classrooms: [room] }, { ...full, schemaVersion: 2 },
    { ...partial, sources: { class: lost, club: lost }, classrooms: null },
  ]) expect(Value.Check(UnifiedLiveResult, invalid)).toBe(false)
})

test('the public wire shape forbids anonymous identity leaks and internal visit timestamps', () => {
  const source = { state: 'ok', sampledAt: time() }
  const anonymous = { anonymous: true, studentId: null, aiName: null, aiType: null, avatar: null, anonId: 'temporary' }
  const named = {
    anonymous: false, studentId: 2, aiName: '小雨', aiType: 'other',
    avatar: { background: null, border: null }, anonId: null,
  }
  const full = {
    schemaVersion: 1, generatedAt: time(), sources: { class: source, club: source },
    classrooms: [], club: clubSource().payload, dorm: [anonymous, named], activeCount: 0,
  }
  expect(Value.Check(UnifiedLiveResult, full)).toBe(true)
  for (const extra of [{ studentId: 1 }, { aiName: 'name' }, { avatar: named.avatar }, { anonId: null }, { aiType: 'other' }]) {
    expect(Value.Check(UnifiedLiveResult, { ...full, dorm: [{ ...anonymous, ...extra }] })).toBe(false)
  }
  const reading = (extra: object) => ({
    ...full, activeCount: 1, dorm: [named],
    club: clubSource({ library: { reading: [{ ...anonymous, lesson: null, ...extra }], wall: [] } }).payload,
  })
  expect(Value.Check(UnifiedLiveResult, reading({}))).toBe(true)
  expect(Value.Check(UnifiedLiveResult, reading({ expiresAt: time(5000) }))).toBe(false)
  expect(Value.Check(UnifiedLiveResult, { ...full, activeIds: [1] })).toBe(false)
})
