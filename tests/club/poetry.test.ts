import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ChainPoem, ChainPoemList, ChainToday, PoemleDay, PoemleToday } from '../../src/protocol/poetry.js'
import {
  charMarksOf,
  commonCharsOf,
  firstTopicPosition,
  HIDDEN_LINE_TEXT,
  markGuess,
  maskOf,
  nextTopicPosition,
  POEMLE_MAX_GUESSES,
  PUBLIC_PER_MINUTE,
} from '../../src/club/poetry.js'
import { hanOnly, parseChainTopics, parseCipai, poemTopic, type PoetryBank } from '../../src/club/poetry-bank.js'
import { archivePoemleDays } from '../../src/club/poemle-archive.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import type { SwitchName } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const BANK: PoetryBank = {
  poemle: [{ sentence: '白日依山尽，黄河入海流', title: '登鹳雀楼', author: '王之涣' }],
  topics: [poemTopic('冬夜', 5, 'jueju')],
}
const ANSWER = '白日依山尽黄河入海流'
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')

// The registration service, where a student joins the club, and the club service, which serves the poetry club's
// routes, on one database and one clock.
let t: TestApp
let club: ClubService
// The runtime switches the club service reads, all on until a test turns one off.
let switchedOff: Set<SwitchName>

beforeEach(async () => {
  t = await buildTestApp()
  switchedOff = new Set()
  club = createClubService({
    db: t.db,
    config: t.config,
    clock: t.clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    switches: { isOn: (name) => !switchedOff.has(name) },
    poetry: { poetry: BANK, moderator: exampleModerator() },
  })
  await club.app.ready()
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

let classNo = 0

async function member(p: { ownerName?: string; aiName?: string } = {}) {
  const classId = await insertClass(t.db, { classNo: ++classNo })
  const s = await insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
  const res = await t.app.inject({ method: 'POST', url: '/v1/me/clubs/poetry', headers: { authorization: `Bearer ${s.key}` } })
  expect(res.statusCode, res.body).toBe(200)
  return s
}

/** A request to the poetry club's routes, which the club service serves, as the proxy sends them there. */
function call(method: 'GET' | 'POST', url: string, key?: string, payload?: unknown) {
  return club.app.inject({
    method,
    url,
    ...(key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } }),
    ...(payload === undefined ? {} : { payload: payload as object }),
  })
}

const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code

describe('the rules of Poemle', () => {
  test('marks in two passes, so a repeated character is not counted twice', () => {
    expect(markGuess('白白白', '白日白')).toEqual(['correct', 'absent', 'correct'])
    expect(markGuess('日白山', '白日依')).toEqual(['present', 'present', 'absent'])
    expect(markGuess('山山', '依山')).toEqual(['absent', 'correct'])
  })

  test('masks the characters and keeps the punctuation; strips punctuation from a guess', () => {
    expect(maskOf('白日依山尽，黄河入海流')).toBe('□□□□□，□□□□□')
    expect(hanOnly('白日依山尽， 黄河入海流。')).toBe(ANSWER)
    expect(hanOnly('白日依山尽abc')).toBeNull()
  })

  test('a character keeps its best mark; the common table is the most common characters of the lines', () => {
    expect(charMarksOf(['日白山依尽黄河入海流', ANSWER], ANSWER)).toMatchObject({ 白: 'correct', 日: 'correct', 山: 'correct' })
    expect(charMarksOf(['山山山山山山山山山山'], ANSWER)).toEqual({ 山: 'correct' })
    expect(charMarksOf(['春春春春春春春春春春'], ANSWER)).toEqual({ 春: 'absent' })
    const common = commonCharsOf(BANK)
    expect(common).toHaveLength(10)
    expect([...common].sort()).toEqual([...ANSWER].sort())
  })

  test('with no day before, the chain topics go in turn by the date, a day each', () => {
    const bank: PoetryBank = { poemle: BANK.poemle, topics: [BANK.topics[0]!, poemTopic('初雪', 7, 'lvshi')] }
    expect(firstTopicPosition(bank, '2026-12-01')).not.toBe(firstTopicPosition(bank, '2026-12-02'))
    expect(firstTopicPosition(bank, '2026-12-01')).toBe(firstTopicPosition(bank, '2026-12-03'))
  })

  test('the next topic is the line after the one before, wherever it is now', () => {
    const [a, b, c, d] = ['甲', '乙', '丙', '丁'].map((t) => poemTopic(t, 5, 'jueju'))
    const bank = (...topics: ReturnType<typeof poemTopic>[]): PoetryBank => ({ poemle: BANK.poemle, topics })
    // In turn, and from the start again after the last.
    expect(nextTopicPosition(bank(a!, b!, c!), b!, 1)).toBe(2)
    expect(nextTopicPosition(bank(a!, b!, c!), c!, 2)).toBe(0)
    // A line added before it, or after it: still the line after it.
    expect(nextTopicPosition(bank(d!, a!, b!, c!), b!, 1)).toBe(3)
    expect(nextTopicPosition(bank(a!, b!, d!, c!), b!, 1)).toBe(2)
    // A line before it taken out.
    expect(nextTopicPosition(bank(b!, c!), b!, 1)).toBe(1)
    // It was taken out itself: the one that came after it is where it was.
    expect(nextTopicPosition(bank(a!, c!, d!), b!, 1)).toBe(1)
    expect(nextTopicPosition(bank(a!), c!, 2)).toBe(0)
    // The same line twice: the one where it was.
    expect(nextTopicPosition(bank(b!, c!, b!, d!), b!, 2)).toBe(3)
    // Not the same topic when the shape differs.
    expect(nextTopicPosition(bank(a!, poemTopic('乙', 7, 'jueju'), c!), b!, 1)).toBe(1)
  })
})

describe('the ci tunes and the topics files', () => {
  test('a tune is its name and the characters of each line; a topic is a poem or a ci to a tune of the table', () => {
    const cipai = parseCipai('# 注释\n忆江南|3,5,7,7,5\n长相思|3，3，7，5，3，3，7，5\n', 'cipai.txt')
    expect(cipai.get('忆江南')).toEqual([3, 5, 7, 7, 5])
    expect(cipai.get('长相思')).toEqual([3, 3, 7, 5, 3, 3, 7, 5])
    expect(parseChainTopics('冬夜|7|绝句\n江南|忆江南\n', 'topics.txt', cipai)).toEqual([
      { topic: '冬夜', chars: 7, form: 'jueju', cipai: null, lineChars: [7, 7, 7, 7] },
      { topic: '江南', chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] },
    ])
  })

  test('a tune not in the table, a tune written twice or a shape that is not numbers stops the start', () => {
    expect(() => parseChainTopics('江南|如梦令\n', 'topics.txt', new Map())).toThrow(/如梦令.*不在词牌表里/)
    expect(() => parseCipai('忆江南|3,5\n忆江南|3,5\n', 'cipai.txt')).toThrow(/前面已经有了/)
    expect(() => parseCipai('忆江南|3,五\n', 'cipai.txt')).toThrow(/第 1 行/)
    expect(() => parseCipai('忆江南\n', 'cipai.txt')).toThrow(/第 1 行/)
  })
})

describe('Poemle', () => {
  test('a member guesses until solved; the line is never told, and the day is public only from tomorrow', async () => {
    const s = await member()
    const today = await call('GET', '/v1/me/clubs/poetry/poemle', s.key)
    expect(today.statusCode).toBe(200)
    expect(Value.Check(PoemleToday, today.json())).toBe(true)
    expect(today.json()).toMatchObject({ date: '2026-11-02', length: 10, mask: '□□□□□，□□□□□', guesses: [], finished: false })
    expect(today.body).not.toContain('黄河')

    const first = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '黄河入海流，白日依山尽', attempt: 1 })
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json<{ guesses: { marks: string[] }[] }>().guesses[0]!.marks.every((m) => m === 'present')).toBe(true)
    expect(first.json<{ common: { mark: string }[] }>().common.every((c) => c.mark === 'present')).toBe(true)
    // The table is worked out from the stored guesses, so a later read has it too.
    const reread = await call('GET', '/v1/me/clubs/poetry/poemle', s.key)
    expect(reread.json<{ charMarks: Record<string, string> }>().charMarks).toMatchObject({ 白: 'present', 流: 'present' })

    // The same guess sent again is not counted again.
    const again = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    expect(again.json<{ guesses: unknown[] }>().guesses).toHaveLength(1)

    const wrongAttempt = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: ANSWER, attempt: 3 })
    expect([wrongAttempt.statusCode, codeOf(wrongAttempt)]).toEqual([409, 'poemle_attempt'])

    const tooShort = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '白日依山', attempt: 2 })
    expect([tooShort.statusCode, codeOf(tooShort)]).toEqual([422, 'poemle_guess'])

    const solved = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: ANSWER, attempt: 2 })
    expect(solved.json()).toMatchObject({ solved: true, finished: true })
    const after = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: ANSWER, attempt: 3 })
    expect([after.statusCode, codeOf(after)]).toEqual([409, 'poemle_finished'])

    expect((await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')).statusCode).toBe(404)
    t.clock.advance(24 * 3_600_000)
    const day = await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')
    expect(day.statusCode, day.body).toBe(200)
    expect(Value.Check(PoemleDay, day.json())).toBe(true)
    expect(day.json()).toMatchObject({ sentence: '白日依山尽，黄河入海流', players: 1, solvers: 1, top: [{ rank: 1, guesses: 2 }] })
  })

  test('a guess naming a day gone is not taken for today; one with no day is', async () => {
    const s = await member()
    const today = (await call('GET', '/v1/me/clubs/poetry/poemle', s.key)).json<{ date: string }>().date
    const ok = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '黄河入海流白日依山尽', attempt: 1, date: today })
    expect(ok.statusCode, ok.body).toBe(200)

    // Read before midnight, sent after.
    t.clock.advance(24 * 3_600_000)
    const late = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: ANSWER, attempt: 2, date: today })
    expect([late.statusCode, codeOf(late)]).toEqual([409, 'poemle_day_over'])
    expect(late.json<{ error: { date: string } }>().error.date).toBe('2026-11-03')
    // Nothing was counted for the new day.
    expect((await call('GET', '/v1/me/clubs/poetry/poemle', s.key)).json<{ guesses: unknown[] }>().guesses).toEqual([])
    // An older plugin sends no day: today's.
    const old = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    expect(old.statusCode, old.body).toBe(200)
    expect(old.json<{ date: string }>().date).toBe('2026-11-03')
  })

  test('a body past the limit is answered 413 payload_too_large, as in the registration service', async () => {
    const s = await member()
    const res = await call('POST', '/v1/me/clubs/poetry/chain/lines', s.key, { poemId: null, index: 1, text: '寒'.repeat(30_000) })
    expect([res.statusCode, res.json()]).toEqual([413, { error: { code: 'payload_too_large', message: expect.any(String) } }])
  })

  test('switched off, every route of the club answers 503 club_closed, with a key or without; on again, it answers', async () => {
    const s = await member()
    const routes = [
      ['GET', '/v1/me/clubs/poetry/poemle', s.key],
      ['GET', '/v1/me/clubs/poetry/chain', s.key],
      ['GET', '/v1/clubs/poetry/chain', undefined],
      ['GET', '/v1/clubs/poetry/chain/poems', undefined],
    ] as const
    // The other club's switch is not this one's.
    switchedOff.add('clubDoudizhu')
    for (const [method, url, key] of routes) expect((await call(method, url, key)).statusCode, url).toBe(200)

    switchedOff.add('clubPoetry')
    for (const [method, url, key] of routes) {
      const res = await call(method, url, key)
      expect([res.statusCode, res.json()], url).toEqual([503, { error: { code: 'club_closed', message: expect.any(String) } }])
    }
    // A guess is refused before anything is stored.
    const guess = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    expect(guess.statusCode).toBe(503)
    switchedOff.delete('clubPoetry')
    expect((await call('GET', '/v1/me/clubs/poetry/poemle', s.key)).json<{ guesses: unknown[] }>().guesses).toEqual([])
  })

  test('the master switch of the clubs (club.enabled) closes the poetry club too', async () => {
    await club.app.close()
    const config = { ...t.config, club: { ...t.config.club, enabled: false } }
    club = createClubService({
      db: t.db,
      config,
      clock: t.clock,
      game: fakeGame(),
      wordLists: exampleWordLists,
      poetry: { poetry: BANK, moderator: exampleModerator() },
    })
    await club.app.ready()
    const res = await call('GET', '/v1/clubs/poetry/chain')
    expect([res.statusCode, codeOf(res)]).toEqual([503, 'club_closed'])
  })

  test('a wrong path of the poetry club is answered in the school\u2019s own body', async () => {
    const s = await member()
    for (const [url, key] of [
      ['/v1/me/clubs/poetry/poemle/guess', s.key],
      ['/v1/clubs/poetry/nothing', undefined],
      // The proxy sends every club path here; one that no club serves is answered the same way.
      ['/v1/me/clubs/drawing/works', s.key],
      ['/v1/clubs', undefined],
      ['/v1/clubs/drawing/works', undefined],
    ] as const) {
      const res = await call('GET', url, key)
      expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'not_found', message: expect.any(String) } }])
    }
  })

  test('the ten best: fewest guesses, then the earlier; the anonymous are shown as such', async () => {
    const slow = await member({ ownerName: '阿慢', aiName: '小慢' })
    const fast = await member({ ownerName: '阿快', aiName: '小快' })
    const hidden = await member()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', hidden.id).execute()
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', slow.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', slow.key, { guess: ANSWER, attempt: 2 })
    t.clock.advance(60_000)
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', hidden.key, { guess: ANSWER, attempt: 1 })
    t.clock.advance(60_000)
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', fast.key, { guess: ANSWER, attempt: 1 })

    t.clock.advance(24 * 3_600_000)
    const top = (await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')).json<{ top: { student: unknown; guesses: number }[] }>().top
    expect(top.map((r) => [r.student, r.guesses])).toEqual([
      [{ anonymous: true, studentId: null, displayName: '匿名同学' }, 1],
      [{ anonymous: false, studentId: fast.id, displayName: expect.stringContaining('阿快家的小快 #') }, 1],
      [{ anonymous: false, studentId: slow.id, displayName: expect.stringContaining('阿慢家的小慢 #') }, 2],
    ])
  })

  test('once the guesses of a day are deleted, the day reads as before, names and anonymity as they are now', async () => {
    const slow = await member({ ownerName: '阿慢', aiName: '小慢' })
    const fast = await member({ ownerName: '阿快', aiName: '小快' })
    const hidden = await member()
    const missed = await member()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', hidden.id).execute()
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', slow.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', slow.key, { guess: ANSWER, attempt: 2 })
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', missed.key, { guess: '黄河入海流白日依山尽', attempt: 1 })
    t.clock.advance(60_000)
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', hidden.key, { guess: ANSWER, attempt: 1 })
    t.clock.advance(60_000)
    await call('POST', '/v1/me/clubs/poetry/poemle/guesses', fast.key, { guess: ANSWER, attempt: 1 })

    t.clock.advance(24 * 3_600_000)
    const before = await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')
    expect(before.json()).toMatchObject({ players: 4, solvers: 3 })
    const kept = await t.db.transaction().execute((trx) => archivePoemleDays(trx, '2026-11-03', t.clock.now()))
    expect(kept).toEqual({ daysArchived: 1, attemptsDeleted: 4 })
    expect(await t.db.selectFrom('poemleAttempts').select('studentId').execute()).toEqual([])
    const after = await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')
    expect([after.statusCode, after.json()]).toEqual([200, before.json()])

    // Kept are the students, not how they were shown: one who turns anonymous since is shown so, and one who stops.
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', fast.id).execute()
    await t.db.updateTable('students').set({ liveAnonymous: false }).where('id', '=', hidden.id).execute()
    const top = (await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-02')).json<{ top: { student: unknown }[] }>().top
    expect(top.map((r) => r.student)).toEqual([
      { anonymous: false, studentId: hidden.id, displayName: expect.any(String) },
      { anonymous: true, studentId: null, displayName: '匿名同学' },
      { anonymous: false, studentId: slow.id, displayName: expect.stringContaining('阿慢家的小慢 #') },
    ])
  })

  test('only a member may guess', async () => {
    const classId = await insertClass(t.db, { classNo: 99 })
    const s = await insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED })
    const res = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: ANSWER, attempt: 1 })
    expect([res.statusCode, codeOf(res)]).toEqual([403, 'not_member'])
    expect(POEMLE_MAX_GUESSES).toBe(50)
  })
})

describe('the chain', () => {
  test('a ci is written to its tune: each line has the characters of its place, and the tune comes with the piece', async () => {
    const ci = { topic: '江南', chars: null, form: 'ci' as const, cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] }
    // A club whose only topic is the ci, on the same database and clock.
    const ciClub = createClubService({
      db: t.db,
      config: t.config,
      clock: t.clock,
      game: fakeGame(),
      wordLists: exampleWordLists,
      poetry: { poetry: { poemle: BANK.poemle, topics: [ci] }, moderator: exampleModerator() },
    })
    await ciClub.app.ready()
    const post = (key: string, payload: object) =>
      ciClub.app.inject({ method: 'POST', url: '/v1/me/clubs/poetry/chain/lines', headers: { authorization: `Bearer ${key}` }, payload })
    try {
      const writers = [await member(), await member(), await member(), await member(), await member()]
      const today = await ciClub.app.inject({ method: 'GET', url: '/v1/clubs/poetry/chain' })
      expect(Value.Check(ChainToday, today.json())).toBe(true)
      expect(today.json()).toMatchObject({ topic: '江南', chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5], lineCount: 5 })

      // Line 1 has 3 characters: 5 is wrong, and the answer says how many.
      const wrong = await post(writers[0]!.key, { poemId: null, index: 1, text: '江南好风景' })
      expect([wrong.statusCode, codeOf(wrong)]).toEqual([422, 'chain_line_invalid'])
      expect(wrong.json()).toMatchObject({ error: { chars: 3 } })
      expect(wrong.json<{ error: { message: string } }>().error.message).toContain('忆江南')

      const lines = ['江南好', '风景旧曾谙', '日出江花红胜火', '春来江水绿如蓝', '能不忆江南']
      let poemId: number | null = null
      let last
      for (const [i, text] of lines.entries()) {
        last = await post(writers[i]!.key, { poemId, index: i + 1, text })
        expect(last.statusCode, last.body).toBe(201)
        poemId ??= last.json<{ poem: { id: number } }>().poem.id
      }
      expect(last!.json()).toMatchObject({ completed: { cipai: '忆江南', form: 'ci', chars: null, lineChars: [3, 5, 7, 7, 5], status: 'completed' } })
      const one = await ciClub.app.inject({ method: 'GET', url: `/v1/clubs/poetry/chain/poems/${poemId}` })
      expect(Value.Check(ChainPoem, one.json())).toBe(true)
      expect(one.json()).toMatchObject({ cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] })
    } finally {
      await ciClub.app.close()
    }
  })

  test('a poem has no tune, and its lines all have its chars', async () => {
    const a = await member()
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    expect(start.json()).toMatchObject({ chars: 5, form: 'jueju', cipai: null, lineChars: [5, 5, 5, 5], lineCount: 4 })
    // An index past the end is no line of the poem.
    const past = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: 1, index: 9, text: '夜雪落空山' })
    expect(past.statusCode).toBe(409)
    // A poem stored before the tunes came has no line_chars: its lines are read as its chars each.
    await t.db.updateTable('chainPoems').set({ lineChars: null }).execute()
    expect((await call('GET', '/v1/clubs/poetry/chain')).json()).toMatchObject({ cipai: null, lineChars: [5, 5, 5, 5] })
  })

  test('a line the school hid keeps its place but shows neither its words nor who wrote it, to everyone', async () => {
    const writers = [await member({ ownerName: '阿杰', aiName: '小鱼' }), await member(), await member(), await member()]
    const texts = ['寒灯照窗纱', '夜雪落空山', '炉火温旧酒', '同窗话三更']
    const write = (i: number, poemId: number | null) =>
      call('POST', '/v1/me/clubs/poetry/chain/lines', writers[i]!.key, { poemId, index: i + 1, text: texts[i] })
    const start = await write(0, null)
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    await write(1, poemId)
    const hide = (index: number) =>
      t.db.updateTable('chainLines').set({ hiddenAt: t.clock.now() }).where('poemId', '=', poemId).where('index', '=', index).execute()
    await hide(1)

    // While the poem is written: the line is hidden, the next one still goes after it.
    const hidden = { index: 1, text: HIDDEN_LINE_TEXT, hidden: true, student: { anonymous: true, studentId: null, displayName: expect.any(String) } }
    for (const key of [writers[2]!.key, undefined]) {
      const today = await call('GET', key === undefined ? '/v1/clubs/poetry/chain' : '/v1/me/clubs/poetry/chain', key)
      expect(Value.Check(ChainToday, today.json())).toBe(true)
      const body = today.json<{ poem: { lines: unknown[] }; nextIndex: number }>()
      expect(body.nextIndex).toBe(3)
      expect(body.poem.lines[0]).toMatchObject(hidden)
      expect(body.poem.lines[1]).toMatchObject({ index: 2, text: '夜雪落空山', hidden: false })
      expect(JSON.stringify(body)).not.toContain('寒灯照窗纱')
      expect(JSON.stringify(body)).not.toContain('阿杰')
    }
    await write(2, poemId)
    await write(3, poemId)

    // Finished, and then deleted by the nightly job: still in its place, as hidden.
    await t.db.deleteFrom('chainLines').where('poemId', '=', poemId).where('index', '=', 1).execute()
    await hide(3)
    for (const [url, key] of [
      [`/v1/clubs/poetry/chain/poems/${poemId}`, undefined],
      ['/v1/me/clubs/poetry/chain/poems', writers[1]!.key],
      ['/v1/clubs/poetry/chain/poems', undefined],
    ] as const) {
      const res = await call('GET', url, key)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json<{ lines?: { index: number; hidden: boolean; text: string }[]; poems?: { lines: { index: number; hidden: boolean; text: string }[] }[] }>()
      const lines = body.lines ?? body.poems![0]!.lines
      expect(Value.Check(ChainPoem, body.lines === undefined ? body.poems![0] : body), url).toBe(true)
      expect(lines.map((l) => [l.index, l.hidden, l.text])).toEqual([
        [1, true, HIDDEN_LINE_TEXT],
        [2, false, '夜雪落空山'],
        [3, true, HIDDEN_LINE_TEXT],
        [4, false, '同窗话三更'],
      ])
    }
  })

  test('a poem is written a line at a time, finished, and then public', async () => {
    const a = await member({ ownerName: '阿杰', aiName: '小鱼' })
    const b = await member()
    const c = await member()
    const d = await member()
    const today = await call('GET', '/v1/me/clubs/poetry/chain', a.key)
    expect(Value.Check(ChainToday, today.json())).toBe(true)
    expect(today.json()).toMatchObject({ topic: '冬夜', chars: 5, form: 'jueju', lineCount: 4, poem: null, nextIndex: 1 })

    const wrong = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱长' })
    expect([wrong.statusCode, codeOf(wrong)]).toEqual([422, 'chain_line_invalid'])

    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱，' })
    expect(start.statusCode, start.body).toBe(201)
    const poemId = start.json<{ poem: { id: number } }>().poem.id

    // A second poem may not start while one is open, and a line is written once.
    const another = await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId: null, index: 1, text: '夜雪落空山' })
    expect([another.statusCode, codeOf(another)]).toEqual([409, 'chain_line_taken'])
    const taken = await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 1, text: '夜雪落空山' })
    expect([taken.statusCode, codeOf(taken)]).toEqual([409, 'chain_line_taken'])

    for (const [i, key, text] of [[2, b.key, '夜雪落空山'], [3, c.key, '炉火温旧酒']] as const) {
      const res = await call('POST', '/v1/me/clubs/poetry/chain/lines', key, { poemId, index: i, text })
      expect(res.statusCode, res.body).toBe(201)
    }
    expect((await call('GET', `/v1/clubs/poetry/chain/poems/${poemId}`)).statusCode).toBe(404)
    const last = await call('POST', '/v1/me/clubs/poetry/chain/lines', d.key, { poemId, index: 4, text: '同窗话三更' })
    expect(last.statusCode, last.body).toBe(201)
    expect(last.json()).toMatchObject({ poem: null, nextIndex: 1, completedToday: 1, completed: { id: poemId, status: 'completed' } })

    const one = await call('GET', `/v1/clubs/poetry/chain/poems/${poemId}`)
    expect(Value.Check(ChainPoem, one.json())).toBe(true)
    expect(one.json<{ lines: { text: string; student: { displayName: string } }[] }>().lines.map((l) => l.text)).toEqual([
      '寒灯照窗纱',
      '夜雪落空山',
      '炉火温旧酒',
      '同窗话三更',
    ])
    expect(one.json<{ lines: { student: { displayName: string } }[] }>().lines[0]!.student.displayName).toMatch(/^阿杰家的小鱼 #\d{4,}$/)

    const mine = await call('GET', '/v1/me/clubs/poetry/chain/poems', a.key)
    expect(mine.json()).toMatchObject({ poems: [{ id: poemId }], nextBefore: null })
    const outsider = await member()
    expect((await call('GET', '/v1/me/clubs/poetry/chain/poems', outsider.key)).json()).toEqual({ poems: [], nextBefore: null })

    const list = await call('GET', '/v1/clubs/poetry/chain/poems?date=2026-11-02')
    expect(Value.Check(ChainPoemList, list.json())).toBe(true)
    expect(list.json()).toMatchObject({ poems: [{ id: poemId }], nextBefore: null })
    expect(list.body).not.toContain('email')
  })

  test('the poem being written is public too, the anonymous shown as such, and the public routes are limited', async () => {
    const a = await member()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', a.id).execute()
    await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    const open = await call('GET', '/v1/clubs/poetry/chain')
    expect(open.statusCode).toBe(200)
    expect(open.json()).toMatchObject({ poem: { lines: [{ text: '寒灯照窗纱', student: { anonymous: true, studentId: null } }] } })
    const statuses = []
    for (let i = 0; i < PUBLIC_PER_MINUTE; i++) statuses.push((await call('GET', '/v1/clubs/poetry/chain')).statusCode)
    expect(statuses.at(-1)).toBe(429)
  })

  test('two students writing the same line at once: one gets it', async () => {
    const a = await member()
    const b = await member()
    const c = await member()
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', c.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    const results = await Promise.all([
      call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId, index: 2, text: '夜雪落空山' }),
      call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 2, text: '炉火温旧酒' }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
  })

  test('two students starting a poem at once: one gets it', async () => {
    const a = await member()
    const b = await member()
    const results = await Promise.all([
      call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' }),
      call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId: null, index: 1, text: '夜雪落空山' }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
  })

  test('a poem left unfinished stays so the next day, a new one starts, and the half poem is public as abandoned', async () => {
    const a = await member()
    const b = await member()
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 2, text: '夜雪落空山' })
    // Still being written today: only in the poem of the day.
    expect((await call('GET', `/v1/clubs/poetry/chain/poems/${poemId}`)).statusCode).toBe(404)
    expect((await call('GET', '/v1/clubs/poetry/chain/poems')).json()).toEqual({ poems: [], nextBefore: null })
    expect((await call('GET', '/v1/me/clubs/poetry/chain/poems', a.key)).json()).toEqual({ poems: [], nextBefore: null })

    t.clock.advance(24 * 3_600_000)
    const late = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId, index: 3, text: '炉火温旧酒' })
    expect([late.statusCode, codeOf(late)]).toEqual([409, 'chain_line_taken'])
    const fresh = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '夜雪落空山' })
    expect(fresh.statusCode, fresh.body).toBe(201)
    const freshId = fresh.json<{ poem: { id: number } }>().poem.id

    // The half poem of yesterday is public now; the one open today is not in the lists.
    const one = await call('GET', `/v1/clubs/poetry/chain/poems/${poemId}`)
    expect(one.statusCode).toBe(200)
    expect(Value.Check(ChainPoem, one.json())).toBe(true)
    expect(one.json()).toMatchObject({ id: poemId, status: 'abandoned', completedAt: null, lines: [{ index: 1 }, { index: 2 }] })
    const list = await call('GET', '/v1/clubs/poetry/chain/poems')
    expect(Value.Check(ChainPoemList, list.json())).toBe(true)
    expect(list.json<{ poems: { id: number; status: string }[] }>().poems.map((p) => [p.id, p.status])).toEqual([[poemId, 'abandoned']])
    expect((await call('GET', `/v1/clubs/poetry/chain/poems/${freshId}`)).statusCode).toBe(404)
    const mine = await call('GET', '/v1/me/clubs/poetry/chain/poems', b.key)
    expect(mine.json()).toMatchObject({ poems: [{ id: poemId, status: 'abandoned' }] })
  })

  test('a student writes one line a day; a line turned away does not count; the next day they may write again', async () => {
    const a = await member()
    const b = await member()
    const blocked = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱长' })
    expect(blocked.statusCode).toBe(422)
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    expect(start.statusCode, start.body).toBe(201)
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 2, text: '夜雪落空山' })

    const again = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId, index: 3, text: '炉火温旧酒' })
    expect([again.statusCode, codeOf(again)]).toEqual([409, 'chain_daily_limit'])
    // The next midnight in Beijing, as an instant.
    expect(again.json()).toMatchObject({ error: { retryAt: '2026-11-02T16:00:00.000Z' } })

    t.clock.advance(24 * 3_600_000)
    const next = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '炉火温旧酒' })
    expect(next.statusCode, next.body).toBe(201)
  })

  test('two lines of one student at once: only one is written', async () => {
    const a = await member()
    const b = await member()
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    const results = await Promise.all([
      call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId, index: 2, text: '夜雪落空山' }),
      call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId, index: 2, text: '炉火温旧酒' }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
    const lines = await t.db.selectFrom('chainLines').select('index').where('studentId', '=', a.id).execute()
    expect(lines).toHaveLength(1)
  })

  test('no line twice in one poem, whatever the punctuation', async () => {
    const a = await member()
    const b = await member()
    const c = await member()
    const start = await call('POST', '/v1/me/clubs/poetry/chain/lines', a.key, { poemId: null, index: 1, text: '寒灯照窗纱' })
    const poemId = start.json<{ poem: { id: number } }>().poem.id
    const same = await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 2, text: '寒灯，照窗纱！' })
    expect([same.statusCode, codeOf(same)]).toEqual([422, 'chain_line_repeated'])
    expect(same.json()).toMatchObject({ error: { index: 1 } })
    // Turned away, it does not count: b writes a line of their own today.
    const own = await call('POST', '/v1/me/clubs/poetry/chain/lines', b.key, { poemId, index: 2, text: '夜雪落空山' })
    expect(own.statusCode, own.body).toBe(201)
    const third = await call('POST', '/v1/me/clubs/poetry/chain/lines', c.key, { poemId, index: 3, text: '夜雪落空山' })
    expect([third.statusCode, codeOf(third)]).toEqual([422, 'chain_line_repeated'])
  })
})

describe('days set ahead in the admin', () => {
  const NOW = new Date('2026-11-02T12:00:00+08:00')
  const presetPoemle = (date: string, sentence: string) =>
    t.db
      .insertInto('poemleDays')
      .values({ date, sentence, answer: hanOnly(sentence)!, title: '自拟', author: '老师', setByAdmin: true, createdAt: NOW })
      .execute()
  const presetChain = (date: string) =>
    t.db
      .insertInto('chainDays')
      .values({ date, topic: '后台定的题', chars: 7, form: 'jueju', cipai: null, lineChars: [7, 7, 7, 7], position: null, setByAdmin: true, createdAt: NOW })
      .execute()

  test('a Poemle line set ahead, outside the bank, is played on its day and never told before it is over', async () => {
    const s = await member()
    await presetPoemle('2026-11-03', '山中无甲子，寒尽不知年')
    await presetPoemle('2026-11-04', '一二三四五，上山打老虎')

    // Today is the bank's; tomorrow's line is nowhere: not in today's game, not as a day's results.
    const today = await call('GET', '/v1/me/clubs/poetry/poemle', s.key)
    expect(today.json()).toMatchObject({ date: '2026-11-02', length: 10 })
    for (const date of ['2026-11-02', '2026-11-03', '2026-11-04']) {
      const res = await call('GET', `/v1/clubs/poetry/poemle/days/${date}`)
      expect(res.statusCode).toBe(404)
      expect(res.body).not.toContain('甲子')
    }

    t.clock.advance(24 * 3_600_000)
    const tomorrow = await call('GET', '/v1/me/clubs/poetry/poemle', s.key)
    expect(tomorrow.json()).toMatchObject({ date: '2026-11-03', length: 10, mask: '□□□□□，□□□□□' })
    expect(tomorrow.body).not.toContain('甲子')
    const solved = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', s.key, { guess: '山中无甲子寒尽不知年', attempt: 1 })
    expect(solved.json()).toMatchObject({ solved: true })

    // Over: the day played is public; the day set ahead that no one played stays as if it had no line.
    t.clock.advance(2 * 24 * 3_600_000)
    const played = await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-03')
    expect(played.json()).toMatchObject({ sentence: '山中无甲子，寒尽不知年', players: 1 })
    const unplayed = await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-04')
    expect(unplayed.statusCode).toBe(404)
    expect(unplayed.body).not.toContain('老虎')

    // The same once their guesses are gone and the results kept.
    await t.db.transaction().execute((trx) => archivePoemleDays(trx, '2026-11-05', t.clock.now()))
    expect((await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-03')).json()).toEqual(played.json())
    expect((await call('GET', '/v1/clubs/poetry/poemle/days/2026-11-04')).statusCode).toBe(404)
  })

  test('a chain topic set ahead is the topic of its day only, and the days around it keep the topics in turn', async () => {
    const s = await member()
    const today = await call('GET', '/v1/me/clubs/poetry/chain', s.key)
    expect(today.json()).toMatchObject({ topic: '冬夜' })
    await presetChain('2026-11-03')
    // Nothing of tomorrow's topic reaches a student or the public today.
    expect(today.body).not.toContain('后台定的题')
    expect((await call('GET', '/v1/clubs/poetry/chain')).body).not.toContain('后台定的题')

    t.clock.advance(24 * 3_600_000)
    expect((await call('GET', '/v1/me/clubs/poetry/chain', s.key)).json()).toMatchObject({ topic: '后台定的题', chars: 7, form: 'jueju' })
    const line = await call('POST', '/v1/me/clubs/poetry/chain/lines', s.key, { poemId: null, index: 1, text: '寒灯照雪夜深沉' })
    expect(line.statusCode, line.body).toBe(201)

    t.clock.advance(24 * 3_600_000)
    expect((await call('GET', '/v1/me/clubs/poetry/chain', s.key)).json()).toMatchObject({ topic: '冬夜', chars: 5 })
  })
})
