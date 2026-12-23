import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { exampleConfig } from '../helpers/app.js'
import { bankOf, codeOf, FIVE, jueju, poetryClub, type PoetryClub, type Pupil } from './helpers/poetry-club.js'

// A line written for yesterday's topic never starts today's poem, whatever the client: the ones that say the day of
// the poem, those that say nothing, and the students who write the request themselves (`X-School-Hints: 1`).

const LINES = '/v1/me/clubs/poetry/chain/lines'
const CHAIN = '/v1/me/clubs/poetry/chain'
const HINTS = { 'x-school-hints': '1' }

/** Never closed at night. */
const allNight = { ...exampleConfig().club, opensAt: '07:00', closesAt: '07:00' }

let c: PoetryClub
let a: Pupil

// Open all night, so a line may cross midnight on its way.
beforeEach(async () => {
  c = await poetryClub({ bank: bankOf(jueju('春江'), jueju('冬夜')), config: { club: allNight }, start: '2026-12-22T23:59:00' })
  a = await c.member()
})
afterEach(() => c.close())

const START = { poemId: null, index: 1, text: FIVE[0] }
const written = () => c.db.selectFrom('chainPoems').select(['date', 'topic']).execute()

describe('a client that says nothing of the day', () => {
  test('is refused a new poem until the student has read the chain today; a refusal is no reading', async () => {
    expect((await c.call('GET', CHAIN, a.key)).json()).toMatchObject({ date: '2026-12-22', topic: '冬夜', poem: null })
    c.at('2026-12-23T00:00:00')
    for (let i = 0; i < 2; i++) {
      const res = await c.call('POST', LINES, a.key, START)
      expect([res.statusCode, codeOf(res)]).toEqual([409, 'chain_line_taken'])
      expect(res.json()).toMatchObject({ error: { poem: null } })
    }
    expect(await written()).toEqual([])

    expect((await c.call('GET', CHAIN, a.key)).json()).toMatchObject({ date: '2026-12-23', topic: '春江' })
    expect((await c.call('POST', LINES, a.key, START)).statusCode).toBe(201)
    expect(await written()).toEqual([{ date: '2026-12-23', topic: '春江' }])
  })

  test('another student\'s reading, and the public page, do not count; after a restart the chain is read again', async () => {
    const b = await c.member()
    c.at('2026-12-23T12:00:00')
    await c.call('GET', CHAIN, b.key)
    await c.call('GET', '/v1/clubs/poetry/chain')
    expect((await c.call('POST', LINES, a.key, START)).statusCode).toBe(409)
    await c.call('GET', CHAIN, a.key)
    await c.restart()
    expect((await c.call('POST', LINES, a.key, START)).statusCode).toBe(409)
    await c.call('GET', CHAIN, a.key)
    expect((await c.call('POST', LINES, a.key, START)).statusCode).toBe(201)
  })

  test('a line for the half poem of yesterday is refused and written nowhere', async () => {
    await c.call('GET', CHAIN, a.key)
    const poemId = (await c.call('POST', LINES, a.key, START)).json<{ poem: { id: number } }>().poem.id
    const b = await c.member()
    c.at('2026-12-23T00:00:01')
    const late = await c.call('POST', LINES, b.key, { poemId, index: 2, text: FIVE[1] })
    expect([late.statusCode, codeOf(late)]).toEqual([409, 'chain_line_taken'])
    expect(await c.db.selectFrom('chainLines').select('poemId').execute()).toHaveLength(1)
  })
})

describe('a student who writes the request by the hints', () => {
  const today = { date: '2026-12-23', topic: '春江' }

  test('starts a poem only with today\'s date and topic, and is told both when they are not', async () => {
    await c.call('GET', CHAIN, a.key, undefined, HINTS)
    c.at('2026-12-23T00:00:00')
    // Nothing said; the date alone, which the student knows without reading; yesterday's topic; the topic alone.
    for (const more of [{}, { date: today.date }, { ...today, topic: '冬夜' }, { topic: today.topic }, { makeup: true }]) {
      const res = await c.call('POST', LINES, a.key, { ...START, ...more }, HINTS)
      expect(res.statusCode, JSON.stringify(more)).toBe(409)
      expect(res.json()).toEqual({
        error: {
          code: 'chain_date_required',
          message: '没有写入，不占次数。先看今天的题目，再照抄回复里的 date 和 topic 重新交。',
          ...today,
          form: 'jueju',
          chars: 5,
          cipai: null,
          lineChars: [5, 5, 5, 5],
        },
      })
    }
    // Yesterday's date: that day is over.
    const over = await c.call('POST', LINES, a.key, { ...START, date: '2026-12-22', topic: '冬夜' }, HINTS)
    expect([over.statusCode, codeOf(over)]).toEqual([409, 'chain_day_over'])
    expect(over.json()).toMatchObject({ error: { date: '2026-12-23' } })
    expect(await written()).toEqual([])

    expect((await c.call('POST', LINES, a.key, { ...START, ...today }, HINTS)).statusCode).toBe(201)
    expect(await written()).toEqual([today])
  })

  test('goes on with a poem being written as before, with nothing more to say', async () => {
    c.at('2026-12-23T12:00:00')
    const poemId = (await c.call('POST', LINES, a.key, { ...START, ...today }, HINTS)).json<{ poem: { id: number } }>().poem.id
    const b = await c.member()
    expect((await c.call('POST', LINES, b.key, { poemId, index: 2, text: FIVE[1] }, HINTS)).statusCode).toBe(201)
  })
})

describe('a client that says the day', () => {
  test('starts today\'s poem with today\'s date, read or not, and none with yesterday\'s', async () => {
    c.at('2026-12-23T00:00:00')
    const over = await c.call('POST', LINES, a.key, { ...START, date: '2026-12-22', makeup: true })
    expect([over.statusCode, codeOf(over)]).toEqual([409, 'chain_day_over'])
    expect(await written()).toEqual([])
    expect((await c.call('POST', LINES, a.key, { ...START, date: '2026-12-23', makeup: true })).statusCode).toBe(201)
  })

  test('of a day to come, or of no day at all, is a bad request', async () => {
    for (const date of ['2026-12-23', '2027-01-01', '2026-02-30', '昨天']) {
      const res = await c.call('POST', LINES, a.key, { ...START, date, makeup: true })
      expect([res.statusCode, codeOf(res)], date).toEqual([400, 'invalid_request'])
    }
    expect(await written()).toEqual([])
  })
})
