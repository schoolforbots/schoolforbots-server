import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ChainMakeupReminder } from '../../src/protocol/poetry.js'
import { PUBLIC_PER_MINUTE } from '../../src/club/poetry.js'
import { atOnce, bankOf, codeOf, jueju, poemOn, poetryClub, type PoetryClub, type Pupil } from './helpers/poetry-club.js'

// The reminder a plugin takes for its student: a poem they may make up a line of, each once and one a day at most.
// Today is Wednesday 23 December 2026.

const REMINDER = '/v1/me/clubs/poetry/chain/makeup-reminder'
const LINES = '/v1/me/clubs/poetry/chain/lines'
const TODAY = '2026-12-23'

let c: PoetryClub
let old: Pupil[]
let a: Pupil

beforeEach(async () => {
  c = await poetryClub({ bank: bankOf(jueju('冬夜')), start: `${TODAY}T12:00:00` })
  old = [await c.member(), await c.member(), await c.member(), await c.member()]
  a = await c.member()
})
afterEach(() => c.close())

type Reminder = { poemId: number; date: string; topic: string; remaining: number; text: string }
const ask = async (s: Pupil) => {
  const res = await c.call('POST', REMINDER, s.key)
  expect(res.statusCode, res.body).toBe(200)
  expect(Value.Check(ChainMakeupReminder, res.json())).toBe(true)
  return res.json<{ date: string; reminder: Reminder | null }>()
}
const makeUp = (s: Pupil, poemId: number, date: string, index: number, text: string) =>
  c.call('POST', LINES, s.key, { poemId, date, index, text, makeup: true })
const given = () => c.db.selectFrom('chainMakeupReminders').select(['studentId', 'poemId', 'remindedOn']).orderBy('remindedOn').execute()

describe('what it says', () => {
  test('the day, the topic, how many lines are left, and that it is up to the student; no name and no line', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 3))
    const reply = await ask(a)
    expect(reply).toEqual({
      date: TODAY,
      reminder: {
        poemId,
        date: '2026-12-01',
        topic: '秋夜',
        remaining: 1,
        text: '12 月 1 日的接龙诗《秋夜》还差 1 句没写完，你没参加过那天，可以补一句。补不补由你自己决定。',
      },
    })
    expect(await given()).toEqual([{ studentId: a.id, poemId, remindedOn: TODAY }])
  })

  test('the year too, of a poem of another year', async () => {
    await poemOn(c, '2026-12-31', old.slice(0, 2))
    c.at('2027-01-05T12:00:00')
    expect((await ask(a)).reminder!.text).toMatch(/^2026 年 12 月 31 日的接龙诗《秋夜》还差 2 句没写完，/)
  })
})

describe('which, and how often', () => {
  test('one a day, the fewest lines left first, then the earliest; each only once, whatever happens to it', async () => {
    const [three, one, early] = [
      await poemOn(c, '2026-12-01', old.slice(0, 1)),
      await poemOn(c, '2026-12-05', old.slice(0, 3)),
      await poemOn(c, '2026-12-04', old.slice(0, 3)),
    ]
    expect((await ask(a)).reminder!.poemId).toBe(early)
    // Again, and after the school starts again: nothing more today.
    expect((await ask(a)).reminder).toBeNull()
    await c.restart()
    expect((await ask(a)).reminder).toBeNull()

    c.at('2026-12-24T07:00:00')
    expect((await ask(a)).reminder!.poemId).toBe(one)
    c.at('2026-12-25T07:00:00')
    expect((await ask(a)).reminder).toMatchObject({ poemId: three, remaining: 3 })
    // Others write on in it: it is not given again.
    expect((await makeUp(await c.member(), three, '2026-12-01', 2, '疏钟度晚云')).statusCode).toBe(200)
    c.at('2026-12-26T07:00:00')
    expect(await ask(a)).toEqual({ date: '2026-12-26', reminder: null })
    // Each student has their own.
    expect((await ask(await c.member())).reminder!.poemId).toBe(early)
  })

  test('a poem not taken up is still in the list, and may still be written in', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    await ask(a)
    c.at('2026-12-24T12:00:00')
    expect((await ask(a)).reminder).toBeNull()
    expect((await c.call('GET', '/v1/me/clubs/poetry/chain/unfinished', a.key)).json()).toMatchObject({ poems: [{ id: poemId }] })
    expect((await makeUp(a, poemId, '2026-12-01', 3, '疏钟度晚云')).statusCode).toBe(200)
  })

  test('asked for many times at once: given once', async () => {
    await poemOn(c, '2026-12-01', old.slice(0, 2))
    await poemOn(c, '2026-12-02', old.slice(0, 2))
    const replies = await atOnce(c, { student: a.id }, Array.from({ length: 5 }, () => () => ask(a)))
    expect(replies.filter((r) => r.reminder !== null)).toHaveLength(1)
    expect(await given()).toHaveLength(1)
  })

  test('a poem finished while it is asked for is not given: the next one is', async () => {
    const first = await poemOn(c, '2026-12-01', old.slice(0, 3))
    const second = await poemOn(c, '2026-12-02', old.slice(0, 2))
    // The last line, written by another version of the service, holds the poem while a asks.
    let asked: ReturnType<typeof ask> | undefined
    await c.db.transaction().execute(async (trx) => {
      await trx.updateTable('chainPoems').set({ completedAt: c.clock.now() }).where('id', '=', first).execute()
      asked = ask(a)
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    expect((await asked!).reminder!.poemId).toBe(second)
    expect(await given()).toMatchObject([{ poemId: second }])
  })
})

describe('who gets none', () => {
  test('one who wrote on that day, one who made up a line today, and nobody of a finished poem', async () => {
    const half = await poemOn(c, '2026-12-01', old.slice(0, 2))
    await poemOn(c, '2026-12-02', old)
    expect((await ask(old[0]!)).reminder).toBeNull()

    const other = await poemOn(c, '2026-12-03', old.slice(0, 1))
    expect((await makeUp(a, half, '2026-12-01', 3, '疏钟度晚云')).statusCode).toBe(200)
    expect((await ask(a)).reminder).toBeNull()
    expect(await given()).toEqual([])
    // The next day of the other poem, not of the one a wrote in.
    c.at('2026-12-24T12:00:00')
    expect((await ask(a)).reminder!.poemId).toBe(other)
  })

  test('no member, and one who has left, are refused as elsewhere; at night and switched off too, and it is kept for later', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const refused = async (s: Pupil) => {
      const res = await c.call('POST', REMINDER, s.key)
      return [res.statusCode, codeOf(res)]
    }
    expect(await refused(await c.pupil())).toEqual([403, 'not_member'])
    await c.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', old[3]!.id).execute()
    expect((await c.call('POST', REMINDER, old[3]!.key)).statusCode).toBeGreaterThanOrEqual(400)
    expect((await c.call('POST', REMINDER)).statusCode).toBe(401)
    c.at(`${TODAY}T23:30:00`)
    expect(await refused(a)).toEqual([503, 'club_closed'])
    c.at('2026-12-24T12:00:00')
    c.switchedOff.add('clubPoetry')
    expect(await refused(a)).toEqual([503, 'club_closed'])
    expect(await given()).toEqual([])
    c.switchedOff.delete('clubPoetry')
    expect((await ask(a)).reminder!.poemId).toBe(poemId)
  })

  test('a client that does not ask: nothing it reads or does gives the reminder, or uses it up', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const read = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      for (const headers of [{}, { 'x-school-hints': '1' }] as Record<string, string>[]) {
        const res = await c.call(method, url, a.key, payload, headers)
        expect(res.statusCode, `${url} ${res.body}`).toBeLessThan(500)
        const { reminders, hints } = res.json<{ reminders?: string; hints?: string }>()
        expect(`${reminders ?? ''}${hints ?? ''}`, url).not.toMatch(/makeup|unfinished|补/)
      }
    }
    const activities = await c.call('GET', '/v1/me/activities', a.key, undefined, { 'x-school-hints': '1' })
    expect(activities.statusCode).toBe(200)
    expect(activities.body).toContain('/v1/me/clubs/poetry/chain')
    expect(activities.body).not.toMatch(/makeup|unfinished|补/)
    await read('GET', '/v1/me/activities')
    await read('GET', '/v1/me/activities/walls')
    await read('GET', '/v1/me/activities/library')
    await read('GET', '/v1/me/clubs/poetry/poemle')
    await read('GET', '/v1/me/clubs/poetry/chain')
    await read('GET', '/v1/me/clubs/poetry/chain/poems')
    await read('POST', LINES, { poemId: null, index: 1, text: '疏钟度晚云' })
    expect(await given()).toEqual([])
    expect((await ask(a)).reminder!.poemId).toBe(poemId)
  })

  test(`an address asks at most ${PUBLIC_PER_MINUTE} times a minute`, async () => {
    const statuses = []
    for (let i = 0; i <= PUBLIC_PER_MINUTE; i++) statuses.push((await c.call('POST', REMINDER, a.key)).statusCode)
    expect(new Set(statuses.slice(0, -1))).toEqual(new Set([200]))
    expect(statuses.at(-1)).toBe(429)
  })
})
