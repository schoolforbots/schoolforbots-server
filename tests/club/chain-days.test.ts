import { afterEach, describe, expect, test } from 'vitest'
import { chainTopicOf, firstTopicPosition } from '../../src/club/poetry.js'
import { poemTopic, type ChainTopic, type PoetryBank } from '../../src/club/poetry-bank.js'
import { createTestDb } from '../helpers/db.js'

// The chain topic of each day, fixed the first time the day is asked for, so a change to the topics file changes no
// day already fixed.

let t: Awaited<ReturnType<typeof createTestDb>> | undefined

afterEach(async () => {
  await t?.destroy()
  t = undefined
})

const NOW = new Date('2026-12-01T04:00:00Z')
const ci = (topic: string): ChainTopic => ({ topic, chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] })
const [A, B, C, D] = [poemTopic('甲', 5, 'jueju'), ci('乙'), poemTopic('丙', 7, 'lvshi'), poemTopic('丁', 7, 'jueju')]
const bank = (...topics: ChainTopic[]): PoetryBank => ({ poemle: [], topics })

describe('chainTopicOf', () => {
  test('the first day goes by the date, as before; each day after takes the line after the day before', async () => {
    t = await createTestDb()
    const file = bank(A, B, C)
    const first = await chainTopicOf(t.db, file, '2026-12-01', NOW)
    const at = firstTopicPosition(file, '2026-12-01')
    expect(first).toEqual(file.topics[at])
    expect(await chainTopicOf(t.db, file, '2026-12-02', NOW)).toEqual(file.topics[(at + 1) % 3])
    // A day nobody asked for takes no topic: the next one asked for goes on from the last fixed.
    expect(await chainTopicOf(t.db, file, '2026-12-05', NOW)).toEqual(file.topics[(at + 2) % 3])
    expect(await t.db.selectFrom('chainDays').select(['date', 'position']).orderBy('date').execute()).toEqual([
      { date: '2026-12-01', position: at },
      { date: '2026-12-02', position: (at + 1) % 3 },
      { date: '2026-12-05', position: (at + 2) % 3 },
    ])
  })

  test('a line added or taken out changes no day already fixed, today neither, and the next day goes on in order', async () => {
    t = await createTestDb()
    // Today's is B, fixed.
    await t.db
      .insertInto('chainDays')
      .values({ date: '2026-12-01', topic: '乙', chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5], position: 1, createdAt: NOW })
      .execute()
    // A line added at the top, and A taken out: today stays B, tomorrow is C, the line after it.
    const changed = bank(D, B, C)
    expect(await chainTopicOf(t.db, changed, '2026-12-01', NOW)).toEqual(B)
    expect(await chainTopicOf(t.db, changed, '2026-12-02', NOW)).toEqual(C)
    // C taken out too: the day after goes on from where C was, from the start again.
    expect(await chainTopicOf(t.db, bank(D, B), '2026-12-03', NOW)).toEqual(D)
  })

  test('a day begun before the days were kept keeps the shape its first poem was started with', async () => {
    t = await createTestDb()
    await t.db
      .insertInto('chainPoems')
      .values({ date: '2026-12-01', topic: '旧题', chars: 5, form: 'jueju', lineChars: [5, 5, 5, 5], lineCount: 4, startedAt: NOW })
      .execute()
    expect(await chainTopicOf(t.db, bank(A, B, C), '2026-12-01', NOW)).toEqual(poemTopic('旧题', 5, 'jueju'))
    // Not in the file: kept with no position, and the next day goes by the date.
    const row = await t.db.selectFrom('chainDays').select('position').where('date', '=', '2026-12-01').executeTakeFirstOrThrow()
    expect(row.position).toBeNull()
    const file = bank(A, B, C)
    expect(await chainTopicOf(t.db, file, '2026-12-02', NOW)).toEqual(file.topics[firstTopicPosition(file, '2026-12-02')])
  })

  test('two asking at once for a new day get the same topic, written once', async () => {
    t = await createTestDb()
    const file = bank(A, B, C)
    const [x, y] = await Promise.all([chainTopicOf(t.db, file, '2026-12-01', NOW), chainTopicOf(t.db, file, '2026-12-01', NOW)])
    expect(x).toEqual(y)
    expect(await t.db.selectFrom('chainDays').selectAll().execute()).toHaveLength(1)
  })

  test('the day after one set in place of its topic goes on from it, and the topic put aside is never taken again', async () => {
    t = await createTestDb()
    const file = bank(A, B, C, D)
    await t.db.insertInto('chainDays').values({ ...shape(A), date: '2026-12-01', position: 0, createdAt: NOW }).execute()
    // 12-02 had B in turn; set to 显卡 in its place.
    await t.db
      .insertInto('chainDays')
      .values({ ...shape(poemTopic('显卡', 7, 'jueju')), date: '2026-12-02', position: 1, setByAdmin: true, kind: 'replace', replacedTopic: '乙', createdAt: NOW })
      .execute()
    await t.db.insertInto('chainTopicBans').values({ topic: '乙', date: '2026-12-02', createdAt: NOW }).execute()
    const days = ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']
    const topics = []
    for (const date of days) topics.push((await chainTopicOf(t.db, file, date, NOW)).topic)
    expect(topics).toEqual(['丙', '丁', '甲', '丙', '丁'])
  })

  test('a day set as an insert, or set before the kinds came, moves the topics after it on a day', async () => {
    for (const kind of ['insert', null] as const) {
      t = await createTestDb()
      const file = bank(A, B, C, D)
      await t.db.insertInto('chainDays').values({ ...shape(A), date: '2026-12-01', position: 0, createdAt: NOW }).execute()
      await t.db
        .insertInto('chainDays')
        .values({ ...shape(poemTopic('春节', 7, 'jueju')), date: '2026-12-02', position: null, setByAdmin: true, kind, createdAt: NOW })
        .execute()
      expect((await chainTopicOf(t.db, file, '2026-12-03', NOW)).topic).toBe('乙')
      expect((await chainTopicOf(t.db, file, '2026-12-04', NOW)).topic).toBe('丙')
      await t.destroy()
      t = undefined
    }
  })

  test('a topic set by hand is passed over once, and the day that passes it over says so', async () => {
    t = await createTestDb()
    const file = bank(A, B, C, D)
    await t.db.insertInto('chainDays').values({ ...shape(A), date: '2026-12-01', position: 0, createdAt: NOW }).execute()
    await t.db
      .insertInto('chainDays')
      .values({ ...shape(poemTopic('丙', 5, 'jueju')), date: '2026-12-02', position: null, setByAdmin: true, kind: 'insert', createdAt: NOW })
      .execute()
    const topics = []
    for (const date of ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']) topics.push((await chainTopicOf(t.db, file, date, NOW)).topic)
    expect(topics).toEqual(['乙', '丁', '甲', '乙', '丙'])
    const row = await t.db.selectFrom('chainDays').select(['position', 'skippedTopics']).where('date', '=', '2026-12-04').executeTakeFirstOrThrow()
    expect(row).toEqual({ position: 3, skippedTopics: ['丙'] })
  })
})

function shape(topic: ChainTopic) {
  return { topic: topic.topic, chars: topic.chars, form: topic.form, cipai: topic.cipai, lineChars: [...topic.lineChars] }
}
