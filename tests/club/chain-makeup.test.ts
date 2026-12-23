import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ChainMakeupResult, ChainPoemDetail, ChainUnfinishedList } from '../../src/protocol/poetry.js'
import type { ChainTopic } from '../../src/club/poetry-bank.js'
import { exampleConfig } from '../helpers/app.js'
import { atOnce, codeOf, FIVE, poemOn, poetryClub, type PoetryClub, type Pupil } from './helpers/poetry-club.js'

// Lines made up in the unfinished chain poems of earlier days. Today is Wednesday 23 December 2026.

const LINES = '/v1/me/clubs/poetry/chain/lines'
const CHAIN = '/v1/me/clubs/poetry/chain'
const UNFINISHED = '/v1/me/clubs/poetry/chain/unfinished'
const TODAY = '2026-12-23'
const CI: ChainTopic = { topic: '江南', chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] }
/** Lines none of the poems below has. */
const [NEW, OTHER, THIRD] = ['疏钟度晚云', '小舟横野渡', '归鸟入寒林'] as const

let c: PoetryClub
/** Who wrote the poems of the past. */
let old: Pupil[]
/** Who took no part in any. */
let a: Pupil
let b: Pupil

async function begin(config: Parameters<typeof poetryClub>[0] = {}) {
  c = await poetryClub({ start: `${TODAY}T12:00:00`, ...config })
  old = [await c.member(), await c.member(), await c.member(), await c.member(), await c.member()]
  a = await c.member()
  b = await c.member()
}
beforeEach(() => begin())
afterEach(() => c.close())

type Line = { index: number; text: string; madeUpOn: string | null; writtenAt: string; student: { studentId: number | null; displayName: string } }
type Detail = { id: number; date: string; status: string; completedAt: string | null; likeUntil: string; lines: Line[]; nextIndex?: number; remaining?: number }
type Made = { makeup: { already: boolean; index: number; madeUpOn: string | null; poem: Detail; nextAt: string | null } }

const makeUp = (s: Pupil, poemId: number | null, date: string, index: number, text: string, more: object = { makeup: true }) =>
  c.call('POST', LINES, s.key, { poemId, date, index, text, ...more })
const answer = (res: { statusCode: number; json<T>(): T }) => [res.statusCode, res.statusCode === 200 ? res.json<Made>().makeup.already : codeOf(res)]
const unfinished = async (s: Pupil, cursor?: string) => {
  const res = await c.call('GET', cursor === undefined ? UNFINISHED : `${UNFINISHED}?cursor=${cursor}`, s.key)
  expect(res.statusCode, res.body).toBe(200)
  return res.json<{ poems: Detail[]; nextCursor: string | null; makeup: { canWrite: boolean; nextAt: string | null } }>()
}
/** Every line there is, as `poem:index`. */
const allLines = async () =>
  (await c.db.selectFrom('chainLines').select(['poemId', 'index']).orderBy('poemId').orderBy('index').execute()).map((l) => `${l.poemId}:${l.index}`)

describe('the poems a student may make up a line of', () => {
  test('each with its lines and what it needs next; not those of today, finished, or of a day the student wrote on', async () => {
    const half = await poemOn(c, '2026-12-01', old.slice(0, 3))
    await poemOn(c, '2026-12-02', old.slice(0, 4))
    // A day with a finished poem of the student's, and an unfinished one without them.
    await poemOn(c, '2026-12-03', [a, ...old.slice(0, 3)])
    const mine = await poemOn(c, '2026-12-03', old.slice(0, 2))
    const ci = await poemOn(c, '2026-12-04', old.slice(0, 2), { topic: CI, texts: ['江南好', '风景旧曾谙'] })
    await poemOn(c, TODAY, old.slice(0, 1))

    const res = await c.call('GET', UNFINISHED, a.key)
    expect(Value.Check(ChainUnfinishedList, res.json())).toBe(true)
    const list = await unfinished(a)
    expect(list).toMatchObject({ nextCursor: null, makeup: { canWrite: true, nextAt: null }, reminders: expect.any(String) })
    expect(list.poems.map((p) => p.id)).toEqual([half, ci])
    expect(list.poems[0]).toMatchObject({ date: '2026-12-01', topic: '秋夜', form: 'jueju', chars: 5, cipai: null, lineChars: [5, 5, 5, 5], nextIndex: 4, nextChars: 5, remaining: 1 })
    expect(list.poems[0]!.lines.map((l) => [l.index, l.text, l.madeUpOn, l.student.studentId])).toEqual([
      [1, FIVE[0], null, old[0]!.id],
      [2, FIVE[1], null, old[1]!.id],
      [3, FIVE[2], null, old[2]!.id],
    ])
    expect(list.poems[1]).toMatchObject({ form: 'ci', chars: null, cipai: '忆江南', nextIndex: 3, nextChars: 7, remaining: 3 })
    // One who wrote on neither day has both of them.
    expect((await unfinished(b)).poems.map((p) => p.id)).toEqual([half, mine, ci])
  })

  test('a student who came to school, or joined, later has the poems from before too', async () => {
    const half = await poemOn(c, '2026-10-08', old.slice(0, 1))
    const late = await c.member({ createdAt: new Date('2026-12-20T12:00:00+08:00') })
    expect((await unfinished(late)).poems.map((p) => p.id)).toEqual([half])
    expect(answer(await makeUp(late, half, '2026-10-08', 2, NEW))).toEqual([200, false])
  })

  test('the fewest lines left first, then the earliest; 20 a page, none twice and none missed while others write', async () => {
    // 45 days: written 1, 2 or 3 lines of 4 in turn.
    const poems: { id: number; date: string; left: number }[] = []
    for (let i = 0; i < 45; i++) {
      const date = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10)
      const n = (i % 3) + 1
      poems.push({ id: await poemOn(c, date, old.slice(0, n)), date, left: 4 - n })
    }
    const order = [...poems].sort((x, y) => x.left - y.left || (x.date < y.date ? -1 : 1)).map((p) => p.id)
    const first = await unfinished(a)
    expect(first.poems.map((p) => p.id)).toEqual(order.slice(0, 20))

    // Meanwhile b writes in a poem not given yet, which moves up in the order; another given already is finished.
    const moved = poems.find((p) => p.id === order[40])!
    expect(answer(await makeUp(b, moved.id, moved.date, 5 - moved.left, NEW))).toEqual([200, false])
    const given = poems.find((p) => p.id === order[0])!
    expect(answer(await makeUp(await c.member(), given.id, given.date, 4, NEW))).toEqual([200, false])

    const second = await unfinished(a, first.nextCursor!)
    expect(second.poems).toHaveLength(20)
    const third = await unfinished(a, second.nextCursor!)
    expect(third).toMatchObject({ nextCursor: null })
    const all = [...first.poems, ...second.poems, ...third.poems].map((p) => p.id)
    expect(new Set(all).size).toBe(45)
    expect([...all].sort((x, y) => x - y)).toEqual(poems.map((p) => p.id))
  })

  test('a cursor that is none is a bad request', async () => {
    for (const cursor of ['', 'x y', '1..2', '0', 'zzzzzzz', '%27', '-1']) {
      const res = await c.call('GET', `${UNFINISHED}?cursor=${cursor}`, a.key)
      expect([res.statusCode, codeOf(res)], cursor).toEqual([400, 'invalid_request'])
    }
  })

  test('none on a day whose poems are all finished, or without any; and none can be started there', async () => {
    await poemOn(c, '2026-12-01', old.slice(0, 4))
    expect((await unfinished(a)).poems).toEqual([])
    for (const date of ['2026-12-01', '2026-12-02']) {
      const res = await makeUp(a, null, date, 1, NEW)
      expect(answer(res)).toEqual([409, 'chain_day_over'])
      expect(res.json()).toMatchObject({ error: { date: TODAY } })
    }
    expect(await c.db.selectFrom('chainPoems').select('date').execute()).toEqual([{ date: '2026-12-01' }])
  })
})

describe('one poem, with a key', () => {
  test('an unfinished one with the line it needs, a finished one without; not the one of today; no member needed', async () => {
    const half = await poemOn(c, '2026-12-01', old.slice(0, 3))
    const done = await poemOn(c, '2026-12-02', old.slice(0, 4))
    const today = await poemOn(c, TODAY, old.slice(0, 1))
    const visitor = await c.pupil()
    const get = (id: number | string) => c.call('GET', `${CHAIN}/poems/${id}`, visitor.key)
    const one = await get(half)
    expect(Value.Check(ChainPoemDetail, one.json())).toBe(true)
    expect(one.json()).toMatchObject({ id: half, status: 'abandoned', completedAt: null, nextIndex: 4, nextChars: 5, remaining: 1, reminders: expect.any(String) })
    const finished = (await get(done)).json<Detail>()
    expect(finished).toMatchObject({ id: done, status: 'completed' })
    for (const field of ['nextIndex', 'nextChars', 'remaining']) expect(finished).not.toHaveProperty(field)
    for (const id of [today, 999, 'x', '99999999999']) expect((await get(id)).statusCode, String(id)).toBe(404)
    expect((await c.call('GET', `${CHAIN}/poems/${half}`)).statusCode).toBe(401)
  })
})

describe('making up a line', () => {
  test('goes at the end of its poem, dated; others go on with it, and the last line finishes it', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const other = await poemOn(c, '2026-12-02', old.slice(0, 2))
    const res = await makeUp(a, poemId, '2026-12-01', 3, `${NEW}，`)
    expect(res.statusCode, res.body).toBe(200)
    expect(Value.Check(ChainMakeupResult, res.json())).toBe(true)
    expect(res.json()).toMatchObject({
      // The next midnight falls in the night: from when the club opens.
      makeup: { already: false, index: 3, madeUpOn: TODAY, nextAt: '2026-12-23T23:00:00.000Z', poem: { id: poemId, status: 'abandoned', completedAt: null, nextIndex: 4, remaining: 1 } },
      reminders: expect.any(String),
    })
    expect(res.json<Made>().makeup.poem.lines.map((l) => [l.text, l.madeUpOn, l.student.studentId])).toEqual([
      [FIVE[0], null, old[0]!.id],
      [FIVE[1], null, old[1]!.id],
      [NEW, TODAY, a.id],
    ])

    const last = (await makeUp(b, poemId, '2026-12-01', 4, OTHER)).json<Made>().makeup
    expect(last.poem).toMatchObject({ status: 'completed', completedAt: '2026-12-23T04:00:00.000Z' })
    expect(last.poem).not.toHaveProperty('nextIndex')
    expect(await allLines()).toEqual([1, 2, 3, 4].map((i) => `${poemId}:${i}`).concat(`${other}:1`, `${other}:2`))
  })

  test('is not for one who wrote on that day, in whichever poem of it, or made up a line there', async () => {
    await poemOn(c, '2026-12-01', [a, ...old.slice(0, 3)])
    const half = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const res = await makeUp(a, half, '2026-12-01', 3, NEW)
    expect(answer(res)).toEqual([409, 'chain_took_part'])
    const { error } = res.json<{ error: { date: string; message: string } }>()
    expect(error).not.toHaveProperty('retryAt')
    expect(error).toMatchObject({ date: '2026-12-01', message: expect.stringContaining('参加过那天') })

    // b makes one up today; tomorrow that day is one b took part in.
    expect(answer(await makeUp(b, half, '2026-12-01', 3, NEW))).toEqual([200, false])
    c.at('2026-12-24T12:00:00')
    expect(answer(await makeUp(b, half, '2026-12-01', 4, OTHER))).toEqual([409, 'chain_took_part'])
    expect(await allLines()).toHaveLength(7)
  })

  test('is once a day: refused after that with the time the club opens; the list stays, and says so', async () => {
    const one = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const two = await poemOn(c, '2026-12-02', old.slice(0, 2))
    expect(answer(await makeUp(a, one, '2026-12-01', 3, NEW))).toEqual([200, false])
    const res = await makeUp(a, two, '2026-12-02', 3, NEW)
    expect(answer(res)).toEqual([409, 'chain_makeup_limit'])
    expect(res.json()).toMatchObject({ error: { retryAt: '2026-12-23T23:00:00.000Z', message: expect.stringContaining('12月24日 07:00') } })
    // The same day's poem again: took part, and the time as well.
    const same = await makeUp(a, one, '2026-12-01', 4, OTHER)
    expect(answer(same)).toEqual([409, 'chain_took_part'])
    expect(same.json()).toMatchObject({ error: { date: '2026-12-01', retryAt: '2026-12-23T23:00:00.000Z', message: expect.stringContaining('12月24日 07:00') } })
    expect(await unfinished(a)).toMatchObject({ poems: [{ id: two }], makeup: { canWrite: false, nextAt: '2026-12-23T23:00:00.000Z' } })

    c.at('2026-12-24T07:00:00')
    expect(await unfinished(a)).toMatchObject({ makeup: { canWrite: true, nextAt: null } })
    expect(answer(await makeUp(a, two, '2026-12-02', 3, NEW))).toEqual([200, false])
  })

  test('counts apart from the line of the day, whichever comes first; the day\'s own is still reminded of', async () => {
    const one = await poemOn(c, '2026-12-01', old.slice(0, 1))
    await c.call('GET', CHAIN, a.key)
    const start = await c.call('POST', LINES, a.key, { poemId: null, index: 1, text: NEW })
    expect(start.statusCode, start.body).toBe(201)
    expect(answer(await makeUp(a, one, '2026-12-01', 2, OTHER))).toEqual([200, false])

    const today = start.json<{ poem: { id: number } }>().poem.id
    const made = await makeUp(b, one, '2026-12-01', 3, THIRD)
    expect(answer(made)).toEqual([200, false])
    expect(made.json<{ reminders: string }>().reminders).toContain('今天的诗词接龙还没写')
    const own = await c.call('POST', LINES, b.key, { poemId: today, index: 2, text: OTHER })
    expect(own.statusCode, own.body).toBe(201)
    expect(own.json<{ reminders: string }>().reminders).not.toContain('接龙还没写')
  })

  test('a line turned away says why, by the shape of its poem, and does not count', async () => {
    const five = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const ci = await poemOn(c, '2026-12-02', old.slice(0, 2), { topic: CI, texts: ['江南好', '风景旧曾谙'] })
    const cases = [
      [five, '2026-12-01', '一夜北风吹雪急', 'chain_line_invalid', { chars: 5 }, '这首诗是5言，这一句要 5 个字'],
      [five, '2026-12-01', 'abcde', 'chain_line_invalid', { chars: 5 }, '只能有汉字和标点'],
      [ci, '2026-12-02', NEW, 'chain_line_invalid', { chars: 7 }, '《忆江南》，第 3 句，这一句要 7 个字'],
      [five, '2026-12-01', '示例违禁词', 'chain_line_blocked', {}, '审核'],
      [five, '2026-12-01', `${FIVE[0]!.slice(0, 2)}，${FIVE[0]!.slice(2)}。`, 'chain_line_repeated', { index: 1 }, '一模一样'],
    ] as const
    for (const [poemId, date, text, code, extra, says] of cases) {
      const res = await makeUp(a, poemId, date, 3, text)
      expect(answer(res), text).toEqual([422, code])
      expect(res.json()).toMatchObject({ error: extra })
      const { message } = res.json<{ error: { message: string } }>().error
      if (code !== 'chain_line_blocked') expect(message).toContain(says)
      expect(message).not.toContain('今天')
    }
    expect(await unfinished(a)).toMatchObject({ makeup: { canWrite: true } })
    expect(answer(await makeUp(a, ci, '2026-12-02', 3, '日出江花红胜火'))).toEqual([200, false])
  })

  test('when the poem moved on, or is finished, it is given as it is now', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    expect(answer(await makeUp(b, poemId, '2026-12-01', 3, NEW))).toEqual([200, false])
    const moved = await makeUp(a, poemId, '2026-12-01', 3, OTHER)
    expect(answer(moved)).toEqual([409, 'chain_line_taken'])
    const { poem } = moved.json<{ error: { poem: Detail } }>().error
    expect(Value.Check(ChainPoemDetail, poem)).toBe(true)
    expect(poem).toMatchObject({ id: poemId, nextIndex: 4, remaining: 1 })
    expect(poem.lines.map((l) => l.text)).toEqual([FIVE[0], FIVE[1], NEW])
    // A line past the next is none; nor is one after the last.
    expect(answer(await makeUp(a, poemId, '2026-12-01', 5, OTHER))).toEqual([409, 'chain_line_taken'])
    expect(answer(await makeUp(a, poemId, '2026-12-01', 4, OTHER))).toEqual([200, false])
    const finished = await makeUp(await c.member(), poemId, '2026-12-01', 4, THIRD)
    expect(answer(finished)).toEqual([409, 'chain_line_taken'])
    expect(finished.json()).toMatchObject({ error: { poem: { status: 'completed' } } })
  })

  test('no such poem, or not of that day; and a client that does not say it makes up lines cannot', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    expect(answer(await makeUp(a, 999, '2026-12-01', 3, NEW))).toEqual([404, 'not_found'])
    expect(answer(await makeUp(a, poemId, '2026-12-02', 3, NEW))).toEqual([400, 'invalid_request'])
    for (const more of [{}, { makeup: false }, { topic: '秋夜' }]) {
      const res = await makeUp(a, poemId, '2026-12-01', 3, NEW, more)
      expect(answer(res)).toEqual([409, 'chain_day_over'])
      // An older plugin may show this to its student: nothing in it of what it cannot do.
      expect(res.body).not.toMatch(/makeup|unfinished|补/)
    }
    // With today's date the poem of the past is no poem of today.
    expect(answer(await makeUp(a, poemId, TODAY, 3, NEW))).toEqual([409, 'chain_line_taken'])
    expect(await allLines()).toHaveLength(2)
  })

  test('not for one who is no member, or has left, nor while the club is closed', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const visitor = await c.pupil()
    await c.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', b.id).execute()
    const chain = async (s: Pupil) => c.call('POST', LINES, s.key, { poemId: null, index: 1, text: NEW })
    for (const s of [visitor, b]) {
      const day = await chain(s)
      // As a line of the day is refused, word for word; and so is the list.
      const [made, list] = [await makeUp(s, poemId, '2026-12-01', 3, NEW), await c.call('GET', UNFINISHED, s.key)]
      expect(day.statusCode).toBeGreaterThanOrEqual(401)
      expect([made.statusCode, made.json()]).toEqual([day.statusCode, day.json()])
      expect([list.statusCode, list.json()]).toEqual([day.statusCode, day.json()])
    }
    c.at('2026-12-23T23:30:00')
    const night = await makeUp(a, poemId, '2026-12-01', 3, NEW)
    expect([night.statusCode, night.json()]).toEqual([503, (await chain(a)).json()])
    expect(night.json()).toMatchObject({ error: { code: 'club_closed', reopensAt: '2026-12-23T23:00:00.000Z' } })
    c.at('2026-12-24T12:00:00')
    c.switchedOff.add('clubPoetry')
    const off = await makeUp(a, poemId, '2026-12-01', 3, NEW)
    expect([off.statusCode, off.json()]).toEqual([503, (await chain(a)).json()])
    expect(await allLines()).toHaveLength(2)
  })
})

describe('a line sent again', () => {
  test('is answered as written, with the poem as it is now, the day it was first written, and nothing more counted', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const next = await poemOn(c, '2026-12-02', old.slice(0, 2))
    expect(answer(await makeUp(a, poemId, '2026-12-01', 3, NEW))).toEqual([200, false])
    const again = await makeUp(a, poemId, '2026-12-01', 3, `${NEW}。`)
    expect(again.json()).toMatchObject({ makeup: { already: true, index: 3, madeUpOn: TODAY, nextAt: '2026-12-23T23:00:00.000Z' } })

    // Another finishes the poem; a day later it is sent once more, also by a client that says nothing of `makeup`.
    expect(answer(await makeUp(b, poemId, '2026-12-01', 4, OTHER))).toEqual([200, false])
    c.at('2026-12-24T12:00:00')
    for (const more of [{ makeup: true }, {}]) {
      const late = await makeUp(a, poemId, '2026-12-01', 3, NEW, more)
      expect(late.json()).toMatchObject({ makeup: { already: true, madeUpOn: TODAY, nextAt: null, poem: { status: 'completed' } } })
      expect(late.json<Made>().makeup.poem.lines).toHaveLength(4)
    }
    expect(await allLines()).toHaveLength(6)
    // It took none of the new day's: a line may still be made up.
    expect(answer(await makeUp(a, next, '2026-12-02', 3, NEW))).toEqual([200, false])
  })

  test('the next day, of a line of the chain of the day, the first one of a poem too', async () => {
    await c.call('GET', CHAIN, a.key)
    const start = await c.call('POST', LINES, a.key, { poemId: null, index: 1, text: NEW, date: TODAY, makeup: true })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    expect((await c.call('POST', LINES, b.key, { poemId, index: 2, text: OTHER, date: TODAY, makeup: true })).statusCode).toBe(201)
    // On the day itself, as before.
    expect(answer(await makeUp(b, poemId, TODAY, 2, OTHER))).toEqual([409, 'chain_daily_limit'])

    c.at('2026-12-24T07:00:00')
    for (const id of [null, poemId]) {
      const res = await makeUp(a, id, TODAY, 1, NEW)
      expect(res.json()).toMatchObject({ makeup: { already: true, index: 1, madeUpOn: null, nextAt: null, poem: { id: poemId, nextIndex: 3 } } })
    }
    expect(answer(await makeUp(b, poemId, TODAY, 2, OTHER))).toEqual([200, true])
    // Another text, another's line, and a first line never written are not lines sent again.
    expect(answer(await makeUp(a, null, TODAY, 1, THIRD))).toEqual([409, 'chain_day_over'])
    expect(answer(await makeUp(a, poemId, TODAY, 1, THIRD))).toEqual([409, 'chain_took_part'])
    expect(answer(await makeUp(await c.member(), poemId, TODAY, 1, NEW))).toEqual([409, 'chain_line_taken'])
    expect(await allLines()).toEqual([`${poemId}:1`, `${poemId}:2`])
  })

  test('while the club is closed is refused, and answered once it opens', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    c.at('2026-12-23T23:29:59')
    expect(answer(await makeUp(a, poemId, '2026-12-01', 3, NEW))).toEqual([200, false])
    c.at('2026-12-23T23:30:00')
    expect(answer(await makeUp(a, poemId, '2026-12-01', 3, NEW))).toEqual([503, 'club_closed'])
    c.at('2026-12-24T07:00:00')
    expect((await makeUp(a, poemId, '2026-12-01', 3, NEW)).json()).toMatchObject({ makeup: { already: true, madeUpOn: TODAY } })
  })
})

describe('at the same time', () => {
  test('two students at one line: one writes it, the other gets the poem and may write elsewhere', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const other = await poemOn(c, '2026-12-02', old.slice(0, 2))
    const results = await atOnce(c, { poem: poemId }, [() => makeUp(a, poemId, '2026-12-01', 3, NEW), () => makeUp(b, poemId, '2026-12-01', 3, OTHER)])
    expect(results.map(answer).sort()).toEqual([[200, false], [409, 'chain_line_taken']])
    const late = results.findIndex((r) => r.statusCode === 409)
    expect(results[late]!.json<{ error: { poem: Detail } }>().error.poem.lines).toHaveLength(3)
    expect(answer(await makeUp([a, b][late]!, other, '2026-12-02', 3, THIRD))).toEqual([200, false])
  })

  test('two students at the last line: the poem is finished once', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 3))
    const results = await atOnce(c, { poem: poemId }, [() => makeUp(a, poemId, '2026-12-01', 4, NEW), () => makeUp(b, poemId, '2026-12-01', 4, OTHER)])
    expect(results.map(answer).sort()).toEqual([[200, false], [409, 'chain_line_taken']])
    expect(await allLines()).toHaveLength(4)
  })

  test('one student in two poems, or with two lines for one: only one is written', async () => {
    const one = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const two = await poemOn(c, '2026-12-02', old.slice(0, 2))
    const poems = await atOnce(c, { student: a.id }, [() => makeUp(a, one, '2026-12-01', 3, NEW), () => makeUp(a, two, '2026-12-02', 3, NEW)])
    expect(poems.map(answer).sort()).toEqual([[200, false], [409, 'chain_makeup_limit']])
    const lines = await atOnce(c, { student: b.id }, [() => makeUp(b, two, '2026-12-02', 3, OTHER), () => makeUp(b, two, '2026-12-02', 3, THIRD)])
    expect(lines.filter((r) => r.statusCode === 200)).toHaveLength(poems[1]!.statusCode === 200 ? 0 : 1)
    const mine = await c.db.selectFrom('chainLines').select('poemId').where('studentId', '=', a.id).execute()
    expect(mine).toHaveLength(1)
  })

  test('one line sent twice at once is written once; sent again beside a new one, each gets its own answer', async () => {
    const one = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const two = await poemOn(c, '2026-12-02', old.slice(0, 2))
    const send = () => makeUp(a, one, '2026-12-01', 3, NEW)
    expect((await atOnce(c, { student: a.id }, [send, send])).map(answer).sort()).toEqual([[200, false], [200, true]])
    c.at('2026-12-24T12:00:00')
    const both = await atOnce(c, { student: a.id }, [send, () => makeUp(a, two, '2026-12-02', 3, NEW)])
    expect(both.map(answer)).toEqual([[200, true], [200, false]])
    expect(await allLines()).toHaveLength(6)
  })

  test('32 students at the first line of the day: one writes it, the others get the poem, and nothing fails', async () => {
    const all = [a, b, ...old]
    while (all.length < 32) all.push(await c.member())
    // Read from another address, for the limit of requests a minute from one.
    const read = (s: Pupil) => c.club.app.inject({ method: 'GET', url: CHAIN, headers: { authorization: `Bearer ${s.key}` }, remoteAddress: '10.0.0.2' })
    for (const res of await Promise.all(all.map(read))) expect(res.statusCode).toBe(200)
    const results = await Promise.all(all.map((s) => c.call('POST', LINES, s.key, { poemId: null, index: 1, text: NEW })))
    const statuses = results.map((r) => r.statusCode).sort()
    expect(statuses).toEqual([201, ...Array<number>(31).fill(409)])
    for (const r of results) if (r.statusCode === 409) expect(r.json()).toMatchObject({ error: { code: 'chain_line_taken', poem: { lines: [{ text: NEW }] } } })
  })

  test('32 students at one line of a past day: one writes it, and nothing fails', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const all = [a, b]
    while (all.length < 32) all.push(await c.member())
    const results = await Promise.all(all.map((s) => makeUp(s, poemId, '2026-12-01', 3, NEW)))
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, ...Array<number>(31).fill(409)])
  })
})

describe('around midnight and the closing', () => {
  /** With the club closed from 23:30 to 07:00, or open all night. */
  const night = (closed: boolean) => (closed ? {} : { config: { club: { ...exampleConfig().club, opensAt: '07:00', closesAt: '07:00' } } })
  const again = async (closed: boolean) => {
    await c.close()
    await begin(night(closed))
  }

  test.each([
    { closed: false, before: '23:59:00', after: '2026-12-24T00:00:00', nextAt: '2026-12-24T16:00:00.000Z' },
    { closed: true, before: '23:29:59', after: '2026-12-24T07:00:00', nextAt: '2026-12-24T23:00:00.000Z' },
  ])('a poem of the day read before midnight, a line sent after it: made up, on the new day (closed at night: $closed)', async ({ closed, before, after, nextAt }) => {
    await again(closed)
    await c.call('GET', CHAIN, old[0]!.key)
    const start = await c.call('POST', LINES, old[0]!.key, { poemId: null, index: 1, text: NEW, date: TODAY, makeup: true })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    const past = await poemOn(c, '2026-12-01', old.slice(0, 2))
    c.at(`${TODAY}T${before}`)
    for (const s of [a, b]) await c.call('GET', CHAIN, s.key)

    if (closed) {
      for (const at of [`${TODAY}T23:30:00`, '2026-12-24T00:00:00', '2026-12-24T06:59:59']) {
        c.at(at)
        const res = await makeUp(a, poemId, TODAY, 2, OTHER)
        expect(answer(res), at).toEqual([503, 'club_closed'])
        expect(res.json()).toMatchObject({ error: { reopensAt: '2026-12-23T23:00:00.000Z' } })
      }
    }
    c.at(after)
    const made = await makeUp(a, poemId, TODAY, 2, OTHER)
    expect(made.json()).toMatchObject({ makeup: { already: false, madeUpOn: '2026-12-24', nextAt } })
    // Who may not is refused; a poem of long ago, read before midnight, counts for the new day as well.
    expect(answer(await makeUp(old[0]!, poemId, TODAY, 3, THIRD))).toEqual([409, 'chain_took_part'])
    expect((await makeUp(b, past, '2026-12-01', 3, THIRD)).json()).toMatchObject({ makeup: { madeUpOn: '2026-12-24', nextAt } })
    // Nothing of it went into the new day.
    expect(await c.db.selectFrom('chainPoems').select('id').where('date', '=', '2026-12-24').execute()).toEqual([])
  })

  test('a request belongs to the moment it came, however long it waits: before midnight, the day before', async () => {
    await again(false)
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    c.at(`${TODAY}T23:59:59`)
    const [made] = await atOnce(c, 'members', [() => makeUp(a, poemId, '2026-12-01', 3, NEW)], () => c.at('2026-12-24T00:00:05'))
    expect(made!.json()).toMatchObject({ makeup: { madeUpOn: TODAY, nextAt: '2026-12-23T16:00:00.000Z' } })
    // So the new day's is still there.
    expect((await unfinished(a)).makeup).toEqual({ canWrite: true, nextAt: null })

    // And a line of the day, from a client that says nothing: the poem it starts is of the day it came on.
    c.at('2026-12-24T23:59:59')
    await c.call('GET', CHAIN, b.key)
    const [line] = await atOnce(c, 'members', [() => c.call('POST', LINES, b.key, { poemId: null, index: 1, text: THIRD })], () => c.at('2026-12-25T00:00:05'))
    expect([line!.statusCode, line!.json()]).toMatchObject([201, { date: '2026-12-24', poem: { lines: [{ text: THIRD }] } }])
    expect(await c.db.selectFrom('chainPoems').select('date').where('date', '>=', TODAY).execute()).toEqual([{ date: '2026-12-24' }])
  })

  test('one that came before the closing is written, though it is dealt with after', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    c.at(`${TODAY}T23:29:59`)
    const [made] = await atOnce(c, 'members', [() => makeUp(a, poemId, '2026-12-01', 3, NEW)], () => c.at(`${TODAY}T23:30:05`))
    expect(answer(made!)).toEqual([200, false])
  })
})

describe('what is shown', () => {
  test('one student number after each name, a student\'s own too; one who has left as in the chain of the day', async () => {
    const fish = await c.member({ ownerName: '阿杰', aiName: '小鱼' })
    await c.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', fish.id).execute()
    const poemId = await poemOn(c, '2026-12-01', [fish, old[1]!])
    await poemOn(c, TODAY, [fish, old[1]!])
    await c.db.updateTable('students').set({ status: 'dropped' }).where('id', '=', old[1]!.id).execute()

    const shown = (await c.call('GET', CHAIN, a.key)).json<{ poem: { lines: Line[] } }>().poem.lines.map((l) => l.student)
    expect(shown[0]!.displayName).toMatch(/^阿杰家的小鱼 #\d{4,}$/)
    const replies = [
      await c.call('GET', UNFINISHED, a.key, undefined, { 'x-school-hints': '1' }),
      await c.call('GET', `${CHAIN}/poems/${poemId}`, fish.key, undefined, { 'x-school-hints': '1' }),
      await makeUp(a, poemId, '2026-12-01', 1, NEW),
      await makeUp(a, poemId, '2026-12-01', 3, NEW),
    ]
    for (const res of replies) {
      const body = res.json<{ poems?: Detail[]; lines?: Line[]; error?: { poem: Detail }; makeup?: Made['makeup'] }>()
      const lines = body.poems?.[0]!.lines ?? body.lines ?? body.error?.poem.lines ?? body.makeup!.poem.lines
      expect(lines.slice(0, 2).map((l) => l.student)).toEqual(shown)
      const names = [...res.body.matchAll(/"displayName":"([^"]*)"/g)].map((m) => m[1]!)
      expect(names.length).toBeGreaterThanOrEqual(2)
      for (const name of names) expect(name).toMatch(/^[^#]+ #\d{4,}$/)
      // And no name anywhere else, in the hints, the reminders or an error.
      expect(res.body.split('小鱼')).toHaveLength(names.filter((n) => n.includes('小鱼')).length + 1)
    }
  })

  test('the hints of an unfinished poem say how to write its next line, and that it is up to the student', async () => {
    const half = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const done = await poemOn(c, '2026-12-02', old.slice(0, 4))
    const hints = async (url: string, on = true) => (await c.call('GET', url, a.key, undefined, on ? { 'x-school-hints': '1' } : {})).json<{ hints?: string }>().hints
    for (const url of [UNFINISHED, `${CHAIN}/poems/${half}`]) {
      expect(await hints(url, false)).toBeUndefined()
      const text = await hints(url)
      expect(text).toContain('都由你自己决定')
      expect(text).toContain('"date": 这首诗的 date')
      expect(text).not.toContain('makeup')
    }
    expect(await hints(`${CHAIN}/poems/${done}`)).toContain('已经写完了')
  })

  test('on the public pages: when a line was made up, when the poem was finished, and likes for three days from then', async () => {
    const poemId = await poemOn(c, '2026-12-01', old.slice(0, 2))
    const get = async (url: string, key?: string) => (await c.call('GET', url, key)).json<Detail & { poems: Detail[] }>()
    const one = `/v1/clubs/poetry/chain/poems/${poemId}`
    expect(await get(one)).toMatchObject({ status: 'abandoned', completedAt: null, likeUntil: '2026-12-03T16:00:00.000Z' })
    await makeUp(a, poemId, '2026-12-01', 3, NEW)
    // Partly made up: still unfinished, and its likes as they were.
    expect(await get(one)).toMatchObject({ status: 'abandoned', completedAt: null, likeUntil: '2026-12-03T16:00:00.000Z', lines: [{}, {}, { madeUpOn: TODAY }] })
    await makeUp(b, poemId, '2026-12-01', 4, OTHER)

    const finished = await get(one)
    expect(finished).toMatchObject({ date: '2026-12-01', status: 'completed', completedAt: '2026-12-23T04:00:00.000Z', likeUntil: '2026-12-25T16:00:00.000Z' })
    expect(finished.lines.map((l) => l.madeUpOn)).toEqual([null, null, TODAY, TODAY])
    // It stays on the page of its day, and is none of today's.
    expect((await get('/v1/clubs/poetry/chain/poems?date=2026-12-01')).poems).toEqual([finished])
    expect((await get(`/v1/clubs/poetry/chain/poems?date=${TODAY}`)).poems).toEqual([])
    expect(await get('/v1/clubs/poetry/chain')).toMatchObject({ completedToday: 0 })
    // Among the student's own from now on, for as long as they like.
    c.at('2027-02-01T12:00:00')
    expect((await get('/v1/me/clubs/poetry/chain/poems', a.key)).poems).toMatchObject([{ id: poemId, lines: [{}, {}, { madeUpOn: TODAY, text: NEW }, {}] }])
  })
})
