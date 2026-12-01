import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { loadAdminPoetry, PLAN_DAYS, type PoetryPlan } from '../../src/admin/poetry.js'
import { firstTopicPosition } from '../../src/club/poetry.js'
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

const send = (method: 'GET' | 'PUT' | 'DELETE', path: string, payload?: object) =>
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

  test('sets a poem or a ci for a day, which leaves the days after it to the topics in turn', async () => {
    const before = await plan()
    const poem = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: ' 雪夜 ', form: 'lvshi', chars: 7 })
    expect(poem.statusCode, poem.body).toBe(200)
    const after = poem.json<PoetryPlan>()
    expect(day(after, TOMORROW).chain).toEqual({ topic: '雪夜', form: 'lvshi', chars: 7, cipai: null, lineChars: [7, 7, 7, 7, 7, 7, 7, 7], setByAdmin: true, fixed: true, started: false })
    // The day after takes what tomorrow would have had.
    expect(day(after, '2026-12-03').chain.topic).toBe(day(before, TOMORROW).chain.topic)

    const ci = await send('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: '江南', form: 'ci', cipai: '长相思' })
    expect(day(ci.json<PoetryPlan>(), TOMORROW).chain).toMatchObject({ form: 'ci', chars: null, cipai: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5] })

    const cleared = await send('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`)
    expect(day(cleared.json<PoetryPlan>(), TOMORROW).chain).toMatchObject({ topic: day(before, TOMORROW).chain.topic, setByAdmin: false, fixed: false })
  })

  test('turns away a tune not in the table, a wrong shape, a bad topic and a day out of range', async () => {
    const cases: [string, object][] = [
      [TOMORROW, { topic: '江南', form: 'ci', cipai: '如梦令' }],
      [TOMORROW, { topic: '江南', form: 'jueju', chars: 6 }],
      [TOMORROW, { topic: '江南', form: 'gushi', chars: 5 }],
      [TOMORROW, { topic: '', form: 'jueju', chars: 5 }],
      [TOMORROW, { topic: '甲|乙', form: 'jueju', chars: 5 }],
      [TOMORROW, { topic: '一二三四五六七八九十一二三四五六七八九十一', form: 'jueju', chars: 5 }],
      ['2026-11-30', { topic: '江南', form: 'jueju', chars: 5 }],
      ['2026-12-31', { topic: '江南', form: 'jueju', chars: 5 }],
    ]
    for (const [date, body] of cases) {
      const res = await send('PUT', `api/clubs/poetry/plan/${date}/chain`, body)
      expect([res.statusCode, res.json().error.code], JSON.stringify(body)).toEqual([422, 'invalid_request'])
    }
    expect((await send('PUT', `api/clubs/poetry/plan/2026-12-30/chain`, { topic: '江南', form: 'jueju', chars: 5 })).statusCode).toBe(200)
    expect((await send('PUT', 'api/clubs/poetry/plan/tomorrow/chain', { topic: '江南', form: 'jueju', chars: 5 })).statusCode).toBe(404)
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
    const set = await send('PUT', `api/clubs/poetry/plan/${TODAY}/chain`, { topic: '初冬', form: 'jueju', chars: 5 })
    expect(day(set.json<PoetryPlan>(), TODAY).chain).toMatchObject({ topic: '初冬', setByAdmin: true })
    // Out of the turn now: tomorrow goes on from the day before today.
    expect((await t.db.selectFrom('chainDays').select('position').where('date', '=', TODAY).executeTakeFirstOrThrow()).position).toBeNull()

    await t.db
      .insertInto('chainPoems')
      .values({ date: TODAY, topic: '初冬', chars: 5, form: 'jueju', lineChars: [5, 5, 5, 5], lineCount: 4, startedAt: NOW })
      .execute()
    for (const res of [
      await send('PUT', `api/clubs/poetry/plan/${TODAY}/chain`, { topic: '另一个', form: 'jueju', chars: 5 }),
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
      const go = (method: 'GET' | 'PUT' | 'DELETE', path: string, payload?: object) =>
        u.app.inject({ method, url: u.url(path), headers: { cookie: c, ...CSRF }, ...(payload === undefined ? {} : { payload }) })
      expect((await go('GET', 'api/switches')).statusCode).toBe(200)
      const answers = [
        await go('GET', 'api/clubs/poetry/plan'),
        await go('PUT', `api/clubs/poetry/plan/${TOMORROW}/chain`, { topic: '雪夜', form: 'lvshi', chars: 7 }),
        await go('DELETE', `api/clubs/poetry/plan/${TOMORROW}/chain`),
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
