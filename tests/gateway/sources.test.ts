import { expect, test } from 'vitest'
import { Value } from 'typebox/value'
import { createLiveListener } from '../../src/shared/live-source.js'
import { ClassPositions, ClubPositions } from '../../src/shared/live-positions.js'
import { buildTestClassApp } from '../helpers/class-app.js'
import { buildTestClubApp } from '../club/helpers/club-app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'

const positions = 'p'.repeat(40)
const counts = 'c'.repeat(40)
const env = { CLASS_LIVE_PORT: '8091', CLUB_LIVE_PORT: '8092', LIVE_POSITIONS_TOKEN: positions, SQUARE_COUNT_TOKEN: counts }
const auth = (token: string) => ({ authorization: 'Bearer ' + token })
const path = '/internal/v1/positions'
const counter = '/internal/v1/square-count'

test('listeners are opt-in and reject shared or missing credentials and wildcard addresses', () => {
  expect(createLiveListener('class', {})).toBeUndefined()
  expect(() => createLiveListener('class', { CLASS_LIVE_PORT: '8091' })).toThrow()
  expect(() => createLiveListener('club', { ...env, SQUARE_COUNT_TOKEN: positions })).toThrow()
  expect(() => createLiveListener('club', { ...env, LIVE_INTERNAL_HOST: '0.0.0.0' })).toThrow()
})

test('the private classroom listener follows service lifetime and never returns student profiles', async () => {
  const listener = { ...createLiveListener('class', env)!, port: 0 }
  const s = await buildTestClassApp({ liveListener: listener })
  try {
    expect(listener.app.server.listening).toBe(true)
    const classId = await insertClass(s.db, { classNo: 4, teacherPersonaId: 'lin-laoshi' })
    const { id } = await insertStudent(s.db, { classId, status: 'active', aiName: '不应出现在原始位置' })
    s.clock.set(new Date('2026-11-02T19:50:00+08:00'))
    await s.runtime.tick()
    s.hub.add({ studentId: id, classId, send: () => {}, close: () => {} })
    expect((await s.app.inject({ url: path, headers: auth(positions) })).statusCode).toBe(404)
    const url = listener.app.listeningOrigin + path
    expect((await fetch(url)).status).toBe(401)
    expect((await fetch(url, { headers: auth(counts) })).status).toBe(401)
    const result = await fetch(url, { headers: auth(positions) })
    expect(result.headers.get('cache-control')).toBe('no-store')
    const snapshot = await result.json()
    expect(Value.Check(ClassPositions, snapshot)).toBe(true)
    expect(snapshot.payload.classrooms[0].students).toEqual([{ studentId: id }])
    expect(snapshot.sampledAt).toBe(s.clock.now().toISOString())
    expect((await listener.app.inject({ url: counter, headers: auth(counts) })).statusCode).toBe(404)
  } finally {
    await s.destroy()
  }
  expect(listener.app.server.listening).toBe(false)
})

test('the club keeps its public table token across both readers and separates the count credential', async () => {
  const listener = { ...createLiveListener('club', env)!, port: 0 }
  const s = await buildTestClubApp({ liveListener: listener })
  try {
    const host = await s.member()
    host.client.send({ id: 'create', type: 'room.create', visibility: 'public', bots: true })
    const ack = (await host.client.sync()).find((m) => m.id === 'create')!
    const read = (url: string, token: string) => listener.app.inject({ url, headers: auth(token) })
    const environment = '/internal/v1/environment'
    expect((await read(environment, counts)).statusCode).toBe(401)
    const before = host.client.received.length
    const projection = (await read(environment, positions)).json()
    expect(Value.Check(ClubPositions, projection)).toBe(true)
    expect(projection.payload.tables[0].tableId).toBe('1')
    expect(await host.client.sync()).toEqual([])
    expect(host.client.received).toHaveLength(before + 1)
    const snapshot = (await read(path, positions)).json()
    expect(Value.Check(ClubPositions, snapshot)).toBe(true)
    const table = snapshot.payload.tables[0]
    expect(table.seats[0].player.person).toEqual({ studentId: host.id })
    expect(table.tableId).not.toBe(ack.result.room.roomId)
    const legacy = (await s.app.inject('/v1/club/live')).json()
    expect(legacy.tables[0].tableId).toBe(table.tableId)
    expect((await s.app.inject(counter)).statusCode).toBe(404)
    expect((await read(path, counts)).statusCode).toBe(401)
    expect((await read(counter, positions)).statusCode).toBe(401)
    expect((await read(counter, counts)).json()).toEqual({ version: 1, sampledAt: s.clock.now().toISOString(), count: 0 })
  } finally {
    await s.destroy()
  }
})
