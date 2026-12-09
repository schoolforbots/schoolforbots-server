import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { loadAdminPoetry, PLAN_DAYS, type PoetryPlan } from '../../src/admin/poetry.js'
import { chainTopicOf, firstTopicPosition } from '../../src/club/poetry.js'
import { poemTopic } from '../../src/club/poetry-bank.js'
import { addDaysToDate } from '../../src/shared/local-time.js'
import { buildAdminTestApp, CSRF, examplePoetry } from '../helpers/admin.js'
import { insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'

// The poetry club's days ahead, set in the admin: a day's chain topic and Poemle line, until the day is begun.

const NOW = new Date('2026-12-01T12:00:00+08:00')
const TODAY = '2026-12-01'
const TOMORROW = '2026-12-02'

let t: Awaited<ReturnType<typeof buildAdminTestApp>>
let cookie: string
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
  logs = captureLogs()
  t = await buildAdminTestApp({ now: NOW, logger: { level: 'info', stream: logs.stream } })
  cookie = await t.session()
})
afterEach(async () => {
  await t.destroy()
})

const send = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, payload?: object) =>
  t.app.inject({ method, url: t.url(path), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })
const plan = async () => (await send('GET', 'api/clubs/poetry/plan')).json<PoetryPlan>()
const day = (p: PoetryPlan, date: string) => p.days.find((d) => d.date === date)!

describe('the poetry plan', () => {
  test('lists the days ahead with the topics in turn and the tunes of the table', async () => {
    const p = await plan()
    expect(p.today).toBe(TODAY)
    expect(p.days).toHaveLength(PLAN_DAYS)
    const { bank } = examplePoetry()
    const at = firstTopicPosition(bank, TODAY)
    expect(day(p, TODAY).chain).toMatchObject({ ...bank.topics[at], setByAdmin: false, fixed: false, started: false })
    expect(day(p, TOMORROW).chain).toMatchObject({ topic: bank.topics[(at + 1) % bank.topics.length]!.topic })
    expect(day(p, TODAY).poemle).toEqual({ setByAdmin: false, line: null, picked: false, started: false })
    expect(p.cipai).toContainEqual({ name: '忆江南', lineChars: [3, 5, 7, 7, 5] })
  })

  test('sets a poem or a ci for a day as an insert, which moves the days after it on a day', async () => {
    const before = await plan()
    const poem = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: ' 雪夜 ', form: 'lvshi', chars: 7, kind: 'insert' })
    expect(poem.statusCode, poem.body).toBe(200)
    const after = poem.json<PoetryPlan>()
    expect(day(after, TOMORROW).chain).toEqual({ topic: '雪夜', form: 'lvshi', chars: 7, cipai: null, lineChars: [7, 7, 7, 7, 7, 7, 7, 7], setByAdmin: true, kind: 'insert', replaced: null, fixed: true, started: false })
    // The day after takes what tomorrow would have had.
    expect(day(after, '2026-12-03').chain.topic).toBe(day(before, TOMORROW).chain.topic)

    const ci = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: '江南', form: 'ci', cipai: '长相思', kind: 'insert' })
    expect(day(ci.json<PoetryPlan>(), TOMORROW).chain).toMatchObject({ form: 'ci', chars: null, cipai: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5] })

    const cleared = await send('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`)
    expect(day(cleared.json<PoetryPlan>(), TOMORROW).chain).toMatchObject({ topic: day(before, TOMORROW).chain.topic, setByAdmin: false, fixed: false })
  })

  test('turns away a tune not in the table, a wrong shape, a bad topic and a day out of range', async () => {
    const cases: [string, object][] = [
      [TOMORROW, { topic: '江南', form: 'ci', cipai: '如梦令', kind: 'insert' }],
      [TOMORROW, { topic: '江南', form: 'jueju', chars: 5, kind: 'swap' }],
      [TOMORROW, { topic: '江南', form: 'jueju', chars: 5, kind: null }],
      [TOMORROW, { topic: '江南', form: 'jueju', chars: 6, kind: 'insert' }],
      [TOMORROW, { topic: '江南', form: 'gushi', chars: 5, kind: 'insert' }],
      [TOMORROW, { topic: '', form: 'jueju', chars: 5, kind: 'insert' }],
      [TOMORROW, { topic: '甲|乙', form: 'jueju', chars: 5, kind: 'insert' }],
      [TOMORROW, { topic: '一二三四五六七八九十一二三四五六七八九十一', form: 'jueju', chars: 5, kind: 'insert' }],
      ['2026-11-30', { topic: '江南', form: 'jueju', chars: 5, kind: 'insert' }],
      ['2026-12-31', { topic: '江南', form: 'jueju', chars: 5, kind: 'insert' }],
    ]
    for (const [date, body] of cases) {
      const res = await send('PUT', `api/clubs/poetry/plan/${date}/chain`, body)
      expect([res.statusCode, res.json().error.code], JSON.stringify(body)).toEqual([422, 'invalid_request'])
    }
    expect((await send('PUT', `api/clubs/poetry/plan/2026-12-30/chain`, { topic: '江南', form: 'jueju', chars: 5, kind: 'insert' })).statusCode).toBe(200)
    expect((await send('PUT', 'api/clubs/poetry/plan/tomorrow/chain', { topic: '江南', form: 'jueju', chars: 5, kind: 'insert' })).statusCode).toBe(404)
  })

  test('changes today until a poem is started, then locks it', async () => {
    // The club fixed today when a student first looked.
    const { bank } = examplePoetry()
    const at = firstTopicPosition(bank, TODAY)
    const t0 = bank.topics[at]!
    await t.db
      .insertInto('chainDays')
      .values({ date: TODAY, topic: t0.topic, chars: t0.chars, form: t0.form, cipai: t0.cipai, lineChars: [...t0.lineChars], position: at, createdAt: NOW })
      .execute()
    const set = await send('PUT', `api/clubs/poetry/plan/${TODAY}/chain`, { topic: '初冬', form: 'jueju', chars: 5, kind: 'insert' })
    expect(day(set.json<PoetryPlan>(), TODAY).chain).toMatchObject({ topic: '初冬', setByAdmin: true })
    // Out of the turn now: tomorrow goes on from the day before today.
    expect((await t.db.selectFrom('chainDays').select('position').where('date', '=', TODAY).executeTakeFirstOrThrow()).position).toBeNull()

    await t.db
      .insertInto('chainPoems')
      .values({ date: TODAY, topic: '初冬', chars: 5, form: 'jueju', lineChars: [5, 5, 5, 5], lineCount: 4, startedAt: NOW })
      .execute()
    for (const res of [
      await send('PUT', `api/clubs/poetry/plan/${TODAY}/chain`, { topic: '另一个', form: 'jueju', chars: 5, kind: 'insert' }),
      await send('DELETE', `api/clubs/poetry/plan/${TODAY}/chain`),
    ]) {
      expect([res.statusCode, res.json().error.code]).toEqual([409, 'poetry_day_started'])
    }
    expect(day(await plan(), TODAY).chain).toMatchObject({ topic: '初冬', started: true })
  })

  test('sets a Poemle line, outside the bank too, shows it only when set here, and locks the day once guessed', async () => {
    // Today's line was picked at random already: the plan says so without telling it.
    await t.db
      .insertInto('poemleDays')
      .values({ date: TODAY, sentence: '白日依山尽，黄河入海流', answer: '白日依山尽黄河入海流', title: '登鹳雀楼', author: '王之涣', createdAt: NOW })
      .execute()
    const p = await send('GET', 'api/clubs/poetry/plan')
    expect(day(p.json<PoetryPlan>(), TODAY).poemle).toEqual({ setByAdmin: false, line: null, picked: true, started: false })
    expect(p.body).not.toContain('黄河')

    const line = { sentence: ' 山中无甲子，寒尽不知年 ', title: '答人', author: '太上隐者' }
    const set = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/poemle`, line)
    expect(set.statusCode, set.body).toBe(200)
    expect(day(set.json<PoetryPlan>(), TOMORROW).poemle).toEqual({
      setByAdmin: true,
      line: { sentence: '山中无甲子，寒尽不知年', title: '答人', author: '太上隐者' },
      picked: false,
      started: false,
    })
    const row = await t.db.selectFrom('poemleDays').selectAll().where('date', '=', TOMORROW).executeTakeFirstOrThrow()
    expect(row).toMatchObject({ answer: '山中无甲子寒尽不知年', setByAdmin: true })

    // Today's random line can be replaced while no one has guessed; then the day is locked.
    expect((await send('PUT', `api/clubs/poetry/plan/${TODAY}/poemle`, line)).statusCode).toBe(200)
    const s = await insertStudent(t.db)
    await t.db.insertInto('poemleAttempts').values({ date: TODAY, studentId: s.id, updatedAt: NOW }).execute()
    for (const res of [await send('PUT', `api/clubs/poetry/plan/${TODAY}/poemle`, line), await send('DELETE', `api/clubs/poetry/plan/${TODAY}/poemle`)]) {
      expect([res.statusCode, res.json().error.code]).toEqual([409, 'poetry_day_started'])
    }

    // Cleared, tomorrow is the school's again, to be picked when first asked for.
    const cleared = await send('DELETE', `api/clubs/poetry/plan/${TOMORROW}/poemle`)
    expect(day(cleared.json<PoetryPlan>(), TOMORROW).poemle).toEqual({ setByAdmin: false, line: null, picked: false, started: false })
    // The answer is never logged.
    expect(JSON.stringify(logs.entries())).not.toContain('甲子')
  })

  test('turns away a line with other characters, too short or too long, or without where it is from', async () => {
    for (const body of [
      { sentence: 'hello world', title: '题', author: '人' },
      { sentence: '山中', title: '题', author: '人' },
      { sentence: '山'.repeat(31), title: '题', author: '人' },
      { sentence: '山中无甲子', title: '', author: '人' },
      { sentence: '山中无甲子', title: '题', author: ' ' },
    ]) {
      const res = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/poemle`, body)
      expect([res.statusCode, res.json().error.code], JSON.stringify(body)).toEqual([422, 'invalid_request'])
    }
  })
})

describe('replacing a day or inserting one', () => {
  // A bank of 40 topics, so that a topic comes once in the 30 days planned.
  const WORDS = Array.from({ length: 40 }, (_, i) => `题${String(i).padStart(2, '0')}`)
  const forty = () => ({ ...examplePoetry(), bank: { poemle: [], topics: WORDS.map((w) => poemTopic(w, 7, 'jueju')) } })
  let u: Awaited<ReturnType<typeof buildAdminTestApp>>
  let c: string
  beforeEach(async () => {
    u = await buildAdminTestApp({ now: NOW, poetry: forty() })
    c = await u.session()
  })
  afterEach(async () => {
    await u.destroy()
  })
  const go = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, payload?: object) =>
    u.app.inject({ method, url: u.url(path), headers: { cookie: c, ...CSRF }, ...(payload === undefined ? {} : { payload }) })
  const topics = (p: PoetryPlan) => p.days.map((d) => d.chain.topic)
  const current = async () => (await go('GET', 'api/clubs/poetry/plan')).json<PoetryPlan>()
  const set = async (date: string, topic: string, kind: 'replace' | 'insert') => {
    const res = await go('PUT', `api/clubs/poetry/plan/${date}/chain`, { topic, form: 'jueju', chars: 5, kind })
    expect(res.statusCode, res.body).toBe(200)
    return res.json<PoetryPlan>()
  }
  /** What the club sets each day of the plan, asked for day by day as the days come. */
  const clubTopics = async (p: PoetryPlan) => {
    const { bank } = forty()
    const said: string[] = []
    for (const d of p.days) said.push((await chainTopicOf(u.db, bank, d.date, NOW)).topic)
    return said
  }

  test('a replace keeps the days after it, and puts its topic aside for good; the club sets the same days', async () => {
    const before = topics(await current())
    const after = await set(TOMORROW, '显卡', 'replace')
    expect(day(after, TOMORROW).chain).toMatchObject({ topic: '显卡', setByAdmin: true, kind: 'replace', replaced: before[1], fixed: true })
    expect(topics(after)).toEqual([before[0], '显卡', ...before.slice(2)])
    expect(after.bans).toEqual([{ topic: before[1], date: TOMORROW }])
    expect(await clubTopics(after)).toEqual(topics(after))
    // Fixed day by day, the plan is the same.
    expect(topics(await current())).toEqual(topics(after))
  })

  test('the topic put aside is not taken when the turn next comes to it, nor on any day after', async () => {
    const before = topics(await current())
    await set(TOMORROW, '显卡', 'replace')
    // Two turns and more of days, asked for one by one by the club.
    const { bank } = forty()
    const said: string[] = []
    for (let date = TODAY; date <= '2027-02-20'; date = addDaysToDate(date, 1)) said.push((await chainTopicOf(u.db, bank, date, NOW)).topic)
    expect(said.filter((w) => w === before[1])).toEqual([])
    // Every other topic still comes.
    expect(new Set(said).size).toBe(40)
  })

  test('an insert moves the topic of the day and all after it on a day', async () => {
    const before = topics(await current())
    const after = await set(TOMORROW, '春节', 'insert')
    expect(day(after, TOMORROW).chain).toMatchObject({ topic: '春节', kind: 'insert', replaced: null })
    expect(topics(after)).toEqual([before[0], '春节', ...before.slice(1, -1)])
    expect(after.bans).toEqual([])
    expect(await clubTopics(after)).toEqual(topics(after))
  })

  test('a topic set by hand is passed over the next time the turn comes to it, once', async () => {
    const before = topics(await current())
    const after = await set(TOMORROW, before[5]!, 'replace')
    expect(topics(after)).toEqual([before[0], before[5], before[2], before[3], before[4], before[6], ...before.slice(7), WORDS[(WORDS.indexOf(before[29]!) + 1) % 40]])
    expect(await clubTopics(after)).toEqual(topics(after))
  })

  test('cleared, a replace gives its topic back, and the days not fixed go back to the turn', async () => {
    const before = await current()
    await set(TOMORROW, '显卡', 'replace')
    const cleared = (await go('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`)).json<PoetryPlan>()
    expect(cleared.bans).toEqual([])
    expect(topics(cleared)).toEqual(topics(before))
    expect(day(cleared, TOMORROW).chain).toMatchObject({ setByAdmin: false, kind: null, fixed: false })
  })

  test('a replace set again as an insert gives its topic back; set again as a replace, keeps the one it put aside', async () => {
    const before = topics(await current())
    await set(TOMORROW, '显卡', 'replace')
    const again = await set(TOMORROW, '网卡', 'replace')
    expect(day(again, TOMORROW).chain).toMatchObject({ topic: '网卡', replaced: before[1] })
    expect(again.bans).toEqual([{ topic: before[1], date: TOMORROW }])
    const insert = await set(TOMORROW, '网卡', 'insert')
    expect(insert.bans).toEqual([])
    expect(topics(insert)).toEqual([before[0], '网卡', ...before.slice(1, -1)])
    const back = await set(TOMORROW, '网卡', 'replace')
    expect(back.bans).toEqual([{ topic: before[1], date: TOMORROW }])
    expect(topics(back)).toEqual([before[0], '网卡', ...before.slice(2)])
  })

  test('a topic put aside before is kept when a later replace of it is cleared', async () => {
    const before = topics(await current())
    // Tomorrow fixed by the club already, and its topic put aside since (by a replace on another day).
    const { bank } = forty()
    await chainTopicOf(u.db, bank, TODAY, NOW)
    await chainTopicOf(u.db, bank, TOMORROW, NOW)
    await u.db.insertInto('chainTopicBans').values({ topic: before[1]!, date: '2026-11-01', createdAt: NOW }).execute()
    const replaced = await set(TOMORROW, '显卡', 'replace')
    expect(day(replaced, TOMORROW).chain.replaced).toBe(before[1])
    expect(replaced.bans).toEqual([{ topic: before[1], date: '2026-11-01' }])
    await go('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`)
    expect((await current()).bans).toEqual([{ topic: before[1], date: '2026-11-01' }])
  })

  test('a replace of a day the club fixed already keeps its place and puts aside its topic', async () => {
    const { bank } = forty()
    const fixed = await chainTopicOf(u.db, bank, TODAY, NOW)
    const position = (await u.db.selectFrom('chainDays').select('position').where('date', '=', TODAY).executeTakeFirstOrThrow()).position
    const after = await set(TODAY, '初冬', 'replace')
    expect(day(after, TODAY).chain).toMatchObject({ topic: '初冬', kind: 'replace', replaced: fixed.topic })
    const row = await u.db.selectFrom('chainDays').selectAll().where('date', '=', TODAY).executeTakeFirstOrThrow()
    expect(row).toMatchObject({ position, replacedTopic: fixed.topic, kind: 'replace', setByAdmin: true })
  })

  test('a preview gives the plan as the change would make it, and keeps nothing', async () => {
    const before = await current()
    const res = await go('POST', `api/clubs/poetry/plan/${TOMORROW}/chain/preview`, { topic: '显卡', form: 'jueju', chars: 5, kind: 'insert' })
    expect(res.statusCode, res.body).toBe(200)
    expect(topics(res.json<PoetryPlan>())).toEqual([before.days[0]!.chain.topic, '显卡', ...topics(before).slice(1, -1)])
    expect(await current()).toEqual(before)
    const replace = await go('POST', `api/clubs/poetry/plan/${TOMORROW}/chain/preview`, { topic: '显卡', form: 'jueju', chars: 5, kind: 'replace' })
    expect(replace.json<PoetryPlan>().bans).toHaveLength(1)
    expect(await current()).toEqual(before)
    expect(await u.db.selectFrom('chainTopicBans').selectAll().execute()).toEqual([])
    // A day begun cannot be previewed either.
    await u.db.insertInto('chainPoems').values({ date: TODAY, topic: '初冬', chars: 5, form: 'jueju', lineChars: [5, 5, 5, 5], lineCount: 4, startedAt: NOW }).execute()
    const started = await go('POST', `api/clubs/poetry/plan/${TODAY}/chain/preview`, { topic: '显卡', form: 'jueju', chars: 5, kind: 'replace' })
    expect([started.statusCode, started.json().error.code]).toEqual([409, 'poetry_day_started'])
  })

  test('a topic put aside is given back one by one, and the turn takes it again', async () => {
    const before = topics(await current())
    await set(TOMORROW, '显卡', 'replace')
    await set('2026-12-04', '网卡', 'replace')
    expect((await current()).bans.map((b) => b.topic).sort()).toEqual([before[1], before[3]].sort())
    const given = await go('DELETE', `api/clubs/poetry/topic-bans/${encodeURIComponent(before[1]!)}`)
    expect(given.statusCode, given.body).toBe(200)
    expect(given.json<PoetryPlan>().bans).toEqual([{ topic: before[3], date: '2026-12-04' }])
    const missing = await go('DELETE', `api/clubs/poetry/topic-bans/${encodeURIComponent('没有这个')}`)
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, 'not_found'])
  })
})

describe('when the poetry files could not be read', () => {
  test('reading a wrong file gives null and says why; reading good ones gives the bank and the tunes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poetry-'))
    try {
      writeFileSync(join(dir, 'chain-topics.txt'), '春夜|6|绝句\n')
      const said: string[] = []
      expect(loadAdminPoetry(dir, (m) => said.push(m))).toBeNull()
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('第 1 行')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const said: string[] = []
    const read = loadAdminPoetry('data/poetry', (m) => said.push(m))
    expect(said).toEqual([])
    expect(read?.bank.topics.length).toBeGreaterThan(0)
    expect(read?.cipai.size).toBeGreaterThan(0)
  })

  test('the rest of the admin works, and every route of the plan answers 503 poetry_files_unreadable', async () => {
    const u = await buildAdminTestApp({ now: NOW, poetry: null })
    try {
      const c = await u.session()
      const go = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, payload?: object) =>
        u.app.inject({ method, url: u.url(path), headers: { cookie: c, ...CSRF }, ...(payload === undefined ? {} : { payload }) })
      expect((await go('GET', 'api/switches')).statusCode).toBe(200)
      const answers = [
        await go('GET', 'api/clubs/poetry/plan'),
        await go('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: '雪夜', form: 'lvshi', chars: 7, kind: 'insert' }),
        await go('POST', `api/clubs/poetry/plan/${TOMORROW}/chain/preview`, { topic: '雪夜', form: 'lvshi', chars: 7, kind: 'insert' }),
        await go('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`),
        await go('DELETE', `api/clubs/poetry/topic-bans/${encodeURIComponent('冬夜')}`),
        await go('PUT', `api/clubs/poetry/plan/${TOMORROW}/poemle`, { sentence: '床前明月光', title: '静夜思', author: '李白' }),
        await go('DELETE', `api/clubs/poetry/plan/${TOMORROW}/poemle`),
      ]
      for (const res of answers) expect([res.statusCode, res.json().error.code], res.body).toEqual([503, 'poetry_files_unreadable'])
      // Nothing was written ahead.
      expect(await u.db.selectFrom('chainDays').select('date').execute()).toEqual([])
      expect(await u.db.selectFrom('poemleDays').select('date').execute()).toEqual([])
    } finally {
      await u.destroy()
    }
  })
})
