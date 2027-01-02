import { afterEach, beforeEach, expect, test } from 'vitest'
import { FIVE, poemOn, poetryClub, type PoetryClub, type Pupil } from './helpers/poetry-club.js'

const CHAIN = '/v1/me/clubs/poetry/chain'
const CHECK = { 'X-School-Chain-Check': '1' }
let c: PoetryClub
let me: Pupil
let detail: string

beforeEach(async () => {
  c = await poetryClub({ start: '2026-12-23T12:00:00' })
  me = await c.member()
  const id = await poemOn(c, '2026-12-22', [await c.member()])
  detail = `${CHAIN}/poems/${id}`
})
afterEach(() => c.close())

async function here() {
  c.clock.advance(6000) // Beyond the shared snapshot interval.
  const live = await c.call('GET', '/v1/club/live')
  expect(live.statusCode).toBe(200)
  const { poetry, library } = live.json()
  const present = (list: { studentId: number }[]) => list.some((s) => s.studentId === me.id)
  return { chain: present(poetry.jielong), reading: present(library.reading) }
}

const check = (path: string) => c.call('GET', path, me.key, undefined, CHECK)

test('confirmation reads keep their normal replies and never place a student in the room', async () => {
  for (const path of [CHAIN, CHAIN + '/poems?date=2026-12-22', detail, detail + '0']) {
    const result = await check(path)
    expect(result.statusCode).toBe(path === detail + '0' ? 404 : 200)
    expect(await here()).toEqual({ chain: false, reading: false })
    const manual = await c.call('GET', path, me.key)
    expect(manual.statusCode).toBe(result.statusCode)
    expect(manual.json()).toEqual(result.json())
    expect(await here()).toEqual({ chain: true, reading: false })
    c.clock.advance(300_000)
  }
})

test('repeated checks neither replace a different activity nor renew a real visit', async () => {
  for (const path of ['/v1/me/activities/library', detail]) {
    const reading = path !== detail
    expect((await c.call('GET', path, me.key)).statusCode).toBe(200)
    for (let i = 0; i < 4; i++) {
      c.clock.advance(60_000)
      expect((await check(detail)).statusCode).toBe(200)
      expect(await here()).toEqual({ chain: !reading, reading })
    }
    c.clock.advance(40_000)
    expect((await check(detail + '0')).statusCode).toBe(404)
    expect(await here()).toEqual({ chain: false, reading: false })
  }
})

test('the marker does not bypass authentication or change the reading prerequisite or a write', async () => {
  expect((await c.call('GET', CHAIN, undefined, undefined, CHECK)).statusCode).toBe(401)
  const line = { poemId: null, index: 1, text: FIVE[0] }
  expect((await c.call('POST', CHAIN + '/lines', me.key, line, CHECK)).statusCode).toBe(409)
  expect(await here()).toEqual({ chain: true, reading: false })
  c.clock.advance(300_000)
  expect((await check(CHAIN)).statusCode).toBe(200)
  expect(await here()).toEqual({ chain: false, reading: false })
  expect((await c.call('POST', CHAIN + '/lines', me.key, line, CHECK)).statusCode).toBe(201)
  expect(await here()).toEqual({ chain: true, reading: false })
})

test('other header values and other poetry routes are ordinary visits', async () => {
  expect((await c.call('GET', detail, me.key, undefined, { 'x-school-chain-check': '0' })).statusCode).toBe(200)
  expect(await here()).toEqual({ chain: true, reading: false })
  c.clock.advance(300_000)
  expect((await check(CHAIN + '/unfinished')).statusCode).toBe(200)
  expect(await here()).toEqual({ chain: true, reading: false })
})
