import { Value } from 'typebox/value'
import { afterEach, describe, expect, test } from 'vitest'
import { join } from '../../src/club/members.js'
import { ACTIVITY_PRESENCE_MS as POETRY_PRESENCE_MS, ActivityPresence, poetrySpotOf } from '../../src/club/presence.js'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { poemTopic, type PoetryBank } from '../../src/club/poetry-bank.js'
import { exampleModerator } from '../helpers/app.js'
import { buildTestClubApp, type TestClub } from './helpers/club-app.js'

// Where students are in the poetry club's room on the live campus: noted on each request with a key, kept 5 minutes.

const BANK: PoetryBank = {
  poemle: [{ sentence: '白日依山尽，黄河入海流', title: '登鹳雀楼', author: '王之涣' }],
  topics: [poemTopic('冬夜', 5, 'jueju')],
}
/** Past the live snapshot's 5 seconds, so the next read takes a new one. */
const NEXT_SNAPSHOT_MS = 6_000

test('observer reads respect visit expiry without pruning the activity service registry', () => {
  const presence = new ActivityPresence(100)
  presence.note(1, { place: 'art' }, 0)
  expect(presence.here(100, false)).toEqual([])
  expect(presence.here(99)).toEqual([{ studentId: 1, where: { place: 'art' }, expiresAt: 100 }])
  expect(presence.here(100)).toEqual([])
  expect(presence.here(99)).toEqual([])
})

let s: TestClub | undefined

afterEach(async () => {
  await s?.destroy()
  s = undefined
})

async function club() {
  s = await buildTestClubApp({ poetry: { poetry: BANK, moderator: exampleModerator() } })
  return s
}

/** A student of the poetry club only (not of doudizhu, and not connected). */
async function poet(service: TestClub, p: { status?: 'active' | 'suspended'; member?: boolean } = {}) {
  const student = await service.addStudent({ member: false, ...(p.status === undefined ? {} : { status: p.status }) })
  if (p.member !== false) await join(service.db, student.id, 'poetry', new Date(service.clock.now().getTime() - 60_000))
  return student
}

function call(service: TestClub, url: string, key?: string) {
  return service.app.inject({ method: 'GET', url, ...(key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } }) })
}

async function room(service: TestClub) {
  service.clock.advance(NEXT_SNAPSHOT_MS)
  const res = await call(service, '/v1/club/live')
  expect(res.statusCode).toBe(200)
  const body = res.json()
  expect(Value.Check(ClubLiveResult, body)).toBe(true)
  const ids = (list: { studentId: number | null; anonId: string | null }[]) => list.map((p) => p.studentId ?? p.anonId)
  return { jielong: ids(body.poetry.jielong), poemle: ids(body.poetry.poemle), body }
}

describe('the poetry club on the live campus', () => {
  test('which place a route puts a student in; the public routes put nobody anywhere', () => {
    expect(poetrySpotOf('/v1/me/clubs/poetry/poemle')).toBe('poemle')
    expect(poetrySpotOf('/v1/me/clubs/poetry/poemle/guesses')).toBe('poemle')
    expect(poetrySpotOf('/v1/me/clubs/poetry/chain')).toBe('jielong')
    expect(poetrySpotOf('/v1/me/clubs/poetry/chain/lines')).toBe('jielong')
    expect(poetrySpotOf('/v1/me/clubs/poetry/chain/poems')).toBe('jielong')
    expect(poetrySpotOf('/v1/me/clubs/poetry/chain/unfinished')).toBe('jielong')
    // Asked by the plugin after the student did something elsewhere: the student stays there.
    expect(poetrySpotOf('/v1/me/clubs/poetry/chain/makeup-reminder')).toBeNull()
    expect(poetrySpotOf('/v1/clubs/poetry/chain')).toBeNull()
    expect(poetrySpotOf('/v1/clubs/poetry/poemle/days/:date')).toBeNull()
    expect(poetrySpotOf(undefined)).toBeNull()
  })

  test('the latest request decides the place; gone 5 minutes after the last one', () => {
    const p = new ActivityPresence()
    const at = (now: number) => p.here(now).map(({ studentId, where }) => [studentId, 'spot' in where ? where.spot : where.place])
    p.note(1, { place: 'poetry', spot: 'poemle' }, 0)
    p.note(2, { place: 'poetry', spot: 'jielong' }, 0)
    p.note(1, { place: 'library', spot: 'wall' }, 1000)
    expect(p.here(1000).map((v) => v.expiresAt)).toEqual([POETRY_PRESENCE_MS + 1000, POETRY_PRESENCE_MS])
    expect(at(1000)).toEqual([[1, 'wall'], [2, 'jielong']])
    expect(at(POETRY_PRESENCE_MS - 1)).toEqual([[1, 'wall'], [2, 'jielong']])
    expect(at(POETRY_PRESENCE_MS)).toEqual([[1, 'wall']])
    expect(at(POETRY_PRESENCE_MS + 1000)).toEqual([])
  })

  test('at the blackboard after Poemle, at the desk after the chain, and gone after 5 minutes without a request', async () => {
    const service = await club()
    const a = await poet(service)
    expect((await room(service)).poemle).toEqual([])

    expect((await call(service, '/v1/me/clubs/poetry/poemle', a.key)).statusCode).toBe(200)
    expect(await room(service)).toMatchObject({ poemle: [a.id], jielong: [] })

    expect((await call(service, '/v1/me/clubs/poetry/chain', a.key)).statusCode).toBe(200)
    expect(await room(service)).toMatchObject({ poemle: [], jielong: [a.id] })

    // A new request within the 5 minutes keeps them there for 5 more.
    service.clock.advance(4 * 60_000)
    expect((await call(service, '/v1/me/clubs/poetry/chain', a.key)).statusCode).toBe(200)
    service.clock.advance(4 * 60_000)
    expect((await room(service)).jielong).toEqual([a.id])

    service.clock.advance(POETRY_PRESENCE_MS)
    expect(await room(service)).toMatchObject({ poemle: [], jielong: [] })
  })

  test('a refused request counts too, but the public routes, a non-member and a suspended student do not', async () => {
    const service = await club()
    const a = await poet(service)
    const outsider = await poet(service, { member: false })
    const suspended = await poet(service, { status: 'suspended' })

    // A guess of the wrong length is refused, but they were at the blackboard.
    const bad = await service.app.inject({
      method: 'POST',
      url: '/v1/me/clubs/poetry/poemle/guesses',
      headers: { authorization: `Bearer ${a.key}` },
      payload: { guess: '白日', attempt: 1 },
    })
    expect(bad.statusCode).toBe(422)
    expect((await call(service, '/v1/clubs/poetry/chain')).statusCode).toBe(200)
    expect((await call(service, '/v1/me/clubs/poetry/chain', outsider.key)).statusCode).toBe(200)
    await call(service, '/v1/me/clubs/poetry/chain', suspended.key)

    expect(await room(service)).toMatchObject({ poemle: [a.id], jielong: [] })
  })

  test('one connected to doudizhu is shown there only; the anonymous by their anonId', async () => {
    const service = await club()
    const player = await service.member()
    await join(service.db, player.id, 'poetry', new Date(service.clock.now().getTime() - 60_000))
    const shy = await poet(service)
    await service.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', shy.id).execute()

    expect((await call(service, '/v1/me/clubs/poetry/poemle', player.key)).statusCode).toBe(200)
    expect((await call(service, '/v1/me/clubs/poetry/poemle', shy.key)).statusCode).toBe(200)

    const { body, poemle } = await room(service)
    expect(body.lobby.map((p: { studentId: number }) => p.studentId)).toEqual([player.id])
    expect(poemle).toHaveLength(1)
    expect(body.poetry.poemle[0]).toMatchObject({ anonymous: true, studentId: null, aiName: null, aiType: null, avatar: null })
    expect(body.poetry.poemle[0].anonId).toEqual(expect.any(String))
  })
})
