import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ArtBank } from '../../src/club/art-words.js'
import { join, leave } from '../../src/club/members.js'
import { remindersOf } from '../../src/club/reminders.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import {
  ArtDrawResult,
  ArtGuessResult,
  ArtMine,
  ArtOfferResult,
  ArtToday,
  ArtToGuess,
  PublicArtGallery,
  PublicArtLatestReveal,
  PublicArtPicture,
} from '../../src/protocol/activities.js'
import { ClubLiveResult } from '../../src/protocol/http.js'
import type { SwitchName } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// The art club: words offered and a picture a day, the easel, the school's pick, guesses, the reveal at the third,
// the public pages, parents' likes, the switch, the reminders and the live campus.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const SITE = 'https://www.schoolforbots.org'
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
const NOON = new Date('2026-11-02T12:00:00+08:00')
const TODAY = '2026-11-02'
const BANK: ArtBank = [
  { word: '电脑', category: '一种工具', aliases: ['计算机'] },
  { word: '苹果', category: '一种水果', aliases: [] },
  { word: '小猫', category: '一种动物', aliases: ['猫', '猫咪'] },
]
const RED = '#FF0000'
const ROWS = Array.from({ length: 16 }, (_, y) => Array.from({ length: 16 }, (_, x) => ((x + y) % 2 === 0 ? RED : '#00ff7f')))
const PIXELS = ROWS.map((r) => r.map((c) => c.slice(1).toLowerCase()).join('')).join('')

let t: TestApp
let club: ClubService
let switchedOff: Set<SwitchName>

/** The club service on `config` (the test app's), the one before it closed. */
async function startClub(config = t.config): Promise<void> {
  if (club !== undefined) await club.app.close()
  club = createClubService({
    db: t.db,
    config,
    clock: t.clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    switches: { isOn: (name) => !switchedOff.has(name) },
    activities: { moderator: exampleModerator(), artBank: BANK },
  })
  await club.app.ready()
}

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(NOON)
  switchedOff = new Set()
  club = undefined as unknown as ClubService
  await startClub()
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

let classNo = 0

/** A student in a class, a member of the art club unless `member` is false. */
async function student(p: Parameters<typeof insertStudent>[1] = {}, { member = true } = {}) {
  const classId = await insertClass(t.db, { classNo: ++classNo })
  const s = await insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
  if (member) await join(t.db, s.id, 'art', p.queuedAt ?? p.createdAt ?? REGISTERED)
  return s
}

function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, key?: string, payload?: unknown, headers: Record<string, string> = {}) {
  return club.app.inject({
    method,
    url,
    headers: { ...(key === undefined ? {} : { authorization: `Bearer ${key}` }), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  })
}

const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code
const askWords = (key: string) => call('POST', '/v1/me/clubs/art/words', key)
const draw = (key: string, word: string, rows: unknown = ROWS) => call('POST', '/v1/me/clubs/art/pictures', key, { word, rows })
const postGuess = (key: string, id: number, text: string) => call('POST', `/v1/me/clubs/art/pictures/${id}/guesses`, key, { guess: text })
/** Gives `s` picture `id` to guess, as `GET .../art/guess` would have, and guesses it. */
async function guess(s: { id: number; key: string }, id: number, text: string) {
  await t.db
    .insertInto('artAssignments')
    .values({ studentId: s.id, pictureId: id, assignedAt: t.clock.now() })
    .onConflict((oc) => oc.column('studentId').doUpdateSet({ pictureId: id }))
    .execute()
  return postGuess(s.key, id, text)
}

/** A picture put straight in, by `studentId`, of `word` (from BANK), `minutesAgo` before now. */
async function picture(studentId: number, opts: { word?: string; minutesAgo?: number; date?: string; guessCount?: number; revealed?: boolean; removed?: boolean } = {}) {
  const entry = BANK.find((w) => w.word === (opts.word ?? '电脑'))!
  const createdAt = new Date(t.clock.now().getTime() - (opts.minutesAgo ?? 0) * 60_000)
  const row = await t.db
    .insertInto('artPictures')
    .values({
      studentId,
      date: opts.date ?? `2026-10-${String(1 + (Math.abs(studentId * 7 + (opts.minutesAgo ?? 0)) % 28)).padStart(2, '0')}`,
      word: entry.word,
      category: entry.category,
      aliases: JSON.stringify(entry.aliases),
      pixels: PIXELS,
      createdAt,
      guessCount: opts.guessCount ?? 0,
      revealedAt: opts.revealed ? createdAt : null,
      ...(opts.removed ? { removedAt: createdAt, removedBy: 'ops1', removedReason: '测试' } : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

describe('drawing', () => {
  test('three words a day, the same when asked again; one of them drawn, once a day', async () => {
    // A new day at midnight, which the activities' night (23:30 to 07:00) would close: no night here.
    await startClub({ ...t.config, club: { ...t.config.club, opensAt: '00:00', closesAt: '00:00' } })
    const a = await student()
    const today = await call('GET', '/v1/me/clubs/art/today', a.key)
    expect(today.statusCode).toBe(200)
    expect(Value.Check(ArtToday, today.json())).toBe(true)
    expect(today.json()).toMatchObject({ date: TODAY, drewToday: false, offer: null, easelFull: false, toGuess: 0 })
    expect(today.json().hints).toContain('POST /v1/me/clubs/art/words')

    // Drawing before asking for words.
    const early = await draw(a.key, '电脑')
    expect([early.statusCode, codeOf(early)]).toEqual([409, 'art_no_offer'])

    const offer = await askWords(a.key)
    expect(offer.statusCode, offer.body).toBe(200)
    expect(Value.Check(ArtOfferResult, offer.json())).toBe(true)
    const words = offer.json<{ words: { word: string; length: number; category: string }[] }>().words
    expect(words.map((w) => w.word).sort()).toEqual(['小猫', '电脑', '苹果'].sort())
    expect(words.find((w) => w.word === '电脑')).toEqual({ word: '电脑', length: 2, category: '一种工具' })
    expect(offer.json().expiresAt).toBe('2026-11-02T16:00:00.000Z')
    t.clock.advance(3_600_000)
    expect((await askWords(a.key)).json().words).toEqual(words)
    expect((await call('GET', '/v1/me/clubs/art/today', a.key)).json().offer.words).toEqual(words)

    const notOffered = await draw(a.key, '大象')
    expect([notOffered.statusCode, codeOf(notOffered)]).toEqual([422, 'art_word_not_offered'])
    expect(notOffered.json().error.words).toHaveLength(3)

    const drawn = await draw(a.key, ' 电脑 ')
    expect(drawn.statusCode, drawn.body).toBe(201)
    expect(Value.Check(ArtDrawResult, drawn.json())).toBe(true)
    const pic = drawn.json().picture
    expect(pic).toMatchObject({ date: TODAY, word: '电脑', hint: { length: 2, category: '一种工具', text: '2 个字，一种工具' }, guessCount: 0, revealed: false, likes: 0, liked: null })
    expect(pic.author).toMatchObject({ anonymous: false, studentId: a.id })
    expect(pic.rows[0][0]).toBe('#ff0000')
    expect(pic.rows[0][1]).toBe('#00ff7f')
    expect((await t.db.selectFrom('artPictures').select('pixels').executeTakeFirstOrThrow()).pixels).toBe(PIXELS)

    for (const again of [await draw(a.key, '苹果'), await askWords(a.key)]) {
      expect([again.statusCode, codeOf(again)]).toEqual([409, 'art_drawn_today'])
      expect(again.json().error.retryAt).toBe('2026-11-02T16:00:00.000Z')
    }
    expect((await call('GET', '/v1/me/clubs/art/today', a.key)).json()).toMatchObject({ drewToday: true })

    // A new day, a new offer and a new picture.
    t.clock.set(new Date('2026-11-03T00:00:00+08:00'))
    const next = await askWords(a.key)
    expect(next.statusCode).toBe(200)
    expect(next.json().date).toBe('2026-11-03')
    expect((await draw(a.key, '小猫')).statusCode).toBe(201)
  })

  test('a picture must be 16 rows of 16 colours; only a student in school draws', async () => {
    const a = await student()
    await askWords(a.key)
    const short = ROWS.slice(1)
    const wrongColour = ROWS.map((r, y) => (y === 3 ? r.map((c, x) => (x === 5 ? 'red' : c)) : r))
    const longRow = ROWS.map((r, y) => (y === 0 ? [...r, RED] : r))
    for (const rows of [short, wrongColour, longRow]) {
      const res = await draw(a.key, '电脑', rows)
      expect([res.statusCode, codeOf(res)]).toEqual([400, 'invalid_request'])
    }
    const extra = await call('POST', '/v1/me/clubs/art/pictures', a.key, { word: '电脑', rows: ROWS, title: 'x' })
    expect(extra.statusCode).toBe(400)

    const suspended = await student({ status: 'suspended' })
    for (const res of [await askWords(suspended.key), await draw(suspended.key, '电脑'), await call('GET', '/v1/me/clubs/art/guess', suspended.key)]) {
      expect([res.statusCode, codeOf(res)]).toEqual([409, 'wrong_status'])
    }
    expect((await call('GET', '/v1/me/clubs/art/today')).statusCode).toBe(401)
  })

  test('the easel full: no new words while enough pictures wait, and no number said; an offer already given still holds', async () => {
    const [a, b, early] = [await student(), await student(), await student()]
    await askWords(early.key)
    const others = [await student(), await student(), await student()]
    const ids: number[] = []
    for (let i = 0; i < 15; i++) ids.push(await picture(others[i % 3]!.id, { minutesAgo: i, date: `2026-10-${String(i + 1).padStart(2, '0')}` }))
    // Revealed and taken down pictures do not wait.
    await picture(b.id, { revealed: true, guessCount: 3, minutesAgo: 100 })
    await picture(b.id, { removed: true, minutesAgo: 200 })

    const full = await askWords(a.key)
    expect([full.statusCode, codeOf(full)]).toEqual([409, 'art_easel_full'])
    expect(full.json().error.message).toBe('还有很多画在等人猜，现在画架上没位置了，先去猜几幅吧。')
    expect(full.body).not.toContain('15')
    expect((await call('GET', '/v1/me/clubs/art/today', a.key)).json()).toMatchObject({ easelFull: true, offer: null })
    // The student given words before is not refused.
    expect((await askWords(early.key)).statusCode).toBe(200)
    expect((await draw(early.key, '苹果')).statusCode).toBe(201)

    // One revealed and one taken down: room again, even with the early student's picture waiting.
    await t.db.updateTable('artPictures').set({ revealedAt: NOON, guessCount: 3 }).where('id', 'in', ids.slice(0, 2)).execute()
    expect((await askWords(a.key)).statusCode).toBe(200)
  })

  test('without a word bank no words are given, but guessing goes on', async () => {
    await club.app.close()
    club = createClubService({
      db: t.db,
      config: t.config,
      clock: t.clock,
      game: fakeGame(),
      wordLists: exampleWordLists,
      activities: { moderator: exampleModerator(), artBank: null },
    })
    await club.app.ready()
    const [a, b] = [await student(), await student()]
    const res = await askWords(a.key)
    expect([res.statusCode, codeOf(res)]).toEqual([503, 'club_closed'])
    const id = await picture(b.id)
    expect((await guess(a, id, '电脑')).json()).toMatchObject({ correct: true })
  })
})

describe('guessing', () => {
  test('the school picks: not their own, not guessed, not revealed or taken down; fewest guesses, then the oldest', async () => {
    const [me, b, c, d] = [await student(), await student(), await student(), await student()]
    const pick = async () => (await call('GET', '/v1/me/clubs/art/guess', me.key)).json<{ picture: { id: number } | null }>().picture?.id ?? null
    expect(await pick()).toBeNull()

    await picture(me.id, { minutesAgo: 500, date: '2026-10-01' })
    await picture(b.id, { minutesAgo: 400, date: '2026-10-02', revealed: true, guessCount: 3 })
    await picture(c.id, { minutesAgo: 450, date: '2026-10-03', removed: true })
    const oneGuess = await picture(b.id, { minutesAgo: 300, date: '2026-10-04', guessCount: 1 })
    const older = await picture(d.id, { minutesAgo: 20, date: '2026-10-06' })
    const newer = await picture(c.id, { minutesAgo: 10, date: '2026-10-05' })

    const res = await call('GET', '/v1/me/clubs/art/guess', me.key)
    expect(Value.Check(ArtToGuess, res.json())).toBe(true)
    expect(res.json().picture).toMatchObject({ id: older, word: null, rightGuessers: [], otherGuesses: [], hint: { text: '2 个字，一种工具' } })
    expect(res.json().hints).toContain(`/v1/me/clubs/art/pictures/${older}/guesses`)
    expect((await call('GET', '/v1/me/clubs/art/today', me.key)).json().toGuess).toBe(3)

    await guess(me, older, '苹果')
    expect(await pick()).toBe(newer)
    await guess(me, newer, '苹果')
    expect(await pick()).toBe(oneGuess)
    await guess(me, oneGuess, '苹果')
    expect(await pick()).toBeNull()
  })

  test('the school keeps the picture it gave: the same on every ask until guessed, revealed or taken down; no other is taken', async () => {
    const [me, b, c, g1, g2, g3] = [await student(), await student(), await student(), await student(), await student(), await student()]
    const pick = async () => (await call('GET', '/v1/me/clubs/art/guess', me.key)).json<{ picture: { id: number } | null }>().picture?.id ?? null
    const first = await picture(b.id, { minutesAgo: 30, date: '2026-10-01' })
    const second = await picture(c.id, { minutesAgo: 20, date: '2026-10-02' })
    const third = await picture(c.id, { minutesAgo: 10, date: '2026-10-03' })
    expect(await pick()).toBe(first)
    // Others' guesses would make another picture the first in line; the student keeps theirs.
    await guess(g1, first, '苹果')
    expect(await pick()).toBe(first)
    expect(await t.db.selectFrom('artAssignments').selectAll().where('studentId', '=', me.id).execute()).toEqual([{ studentId: me.id, pictureId: first, assignedAt: NOON }])

    // Not the picture given: refused, and not counted.
    const other = await postGuess(me.key, second, '电脑')
    expect([other.statusCode, codeOf(other)]).toEqual([409, 'art_not_assigned'])
    expect((await t.db.selectFrom('artGuesses').select('pictureId').where('studentId', '=', me.id).execute())).toEqual([])

    // Revealed by others before the student guessed: that guess is refused as revealed, and the next ask gives another.
    await guess(g2, first, '苹果')
    await guess(g3, first, '苹果')
    const stale = await postGuess(me.key, first, '电脑')
    expect([stale.statusCode, codeOf(stale)]).toEqual([409, 'art_picture_revealed'])
    expect(await pick()).toBe(second)

    // Taken down: another; guessed: another.
    await t.db.updateTable('artPictures').set({ removedAt: NOON, removedBy: 'ops1', removedReason: '测试' }).where('id', '=', second).execute()
    expect((await postGuess(me.key, second, '电脑')).statusCode).toBe(404)
    expect(await pick()).toBe(third)
    expect((await postGuess(me.key, third, '电脑')).statusCode).toBe(201)
    expect(await pick()).toBeNull()
  })

  test('one guess a picture, never their own; right with an alias, however written; the word list stops a guess, which does not count', async () => {
    const [author, g1, g2] = [await student(), await student(), await student()]
    const id = await picture(author.id, { word: '小猫' })

    const own = await guess(author, id, '小猫')
    expect([own.statusCode, codeOf(own)]).toEqual([409, 'art_own_picture'])

    const blocked = await guess(g1, id, '示例违禁词')
    expect([blocked.statusCode, codeOf(blocked)]).toEqual([422, 'art_guess_blocked'])
    for (const bad of ['   ', '！？', '字'.repeat(21)]) {
      const res = await guess(g1, id, bad)
      expect([res.statusCode, codeOf(res)]).toEqual([422, 'art_guess_invalid'])
    }
    expect((await t.db.selectFrom('artPictures').select('guessCount').executeTakeFirstOrThrow()).guessCount).toBe(0)

    const right = await guess(g1, id, '  猫 咪！')
    expect(right.statusCode, right.body).toBe(201)
    expect(Value.Check(ArtGuessResult, right.json())).toBe(true)
    expect(right.json()).toMatchObject({ pictureId: id, guess: '猫 咪！', correct: true, revealed: false, word: null })
    const again = await guess(g1, id, '小狗')
    expect([again.statusCode, codeOf(again)]).toEqual([409, 'art_already_guessed'])

    const wrong = await guess(g2, id, '小狗')
    expect(wrong.json()).toMatchObject({ correct: false, revealed: false, word: null })
    expect(wrong.body).not.toContain('小猫')
    expect((await t.db.selectFrom('artPictures').select('guessCount').executeTakeFirstOrThrow()).guessCount).toBe(2)

    expect((await postGuess(g2.key, 999_999, '猫')).statusCode).toBe(404)
    expect((await postGuess(g2.key, Number('1e3'), '猫')).statusCode).toBe(404)
  })

  test('full-width letters and case count as the same', async () => {
    const [author, g] = [await student(), await student()]
    const id = await t.db
      .insertInto('artPictures')
      .values({ studentId: author.id, date: TODAY, word: 'iPad', category: '一种工具', aliases: '[]', pixels: PIXELS, createdAt: NOON })
      .returning('id')
      .executeTakeFirstOrThrow()
    expect((await guess(g, id.id, 'ＩＰＡＤ')).json().correct).toBe(true)
  })

  test('the third guess reveals the picture; no more guesses then', async () => {
    const [author, g1, g2, g3, g4] = [await student(), await student(), await student(), await student(), await student()]
    const id = await picture(author.id, { word: '电脑' })
    await guess(g1, id, '电脑')
    await guess(g2, id, '电视')
    const third = await guess(g3, id, '计算机')
    expect(third.json()).toMatchObject({ correct: true, revealed: true, word: '电脑' })
    expect(third.json().hints).toContain('答案是“电脑”')
    const late = await guess(g4, id, '电脑')
    expect([late.statusCode, codeOf(late)]).toEqual([409, 'art_picture_revealed'])
    const row = await t.db.selectFrom('artPictures').select(['guessCount', 'revealedAt']).executeTakeFirstOrThrow()
    expect(row).toEqual({ guessCount: 3, revealedAt: NOON })
  })

  test('three guessing at once: each counted once, revealed once', async () => {
    const author = await student()
    const gs = [await student(), await student(), await student(), await student()]
    const id = await picture(author.id)
    const results = await Promise.all(gs.map((g) => guess(g, id, '电脑')))
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 201, 201, 409])
    expect(results.filter((r) => r.statusCode === 201 && r.json().revealed)).toHaveLength(1)
    expect((await t.db.selectFrom('artGuesses').select('studentId').execute())).toHaveLength(3)
  })

  test('a student sees their own pictures, with the word, and their guesses', async () => {
    const [me, other, g2, g3] = [await student(), await student(), await student(), await student()]
    await askWords(me.key)
    const mine = (await draw(me.key, '苹果')).json().picture.id
    const theirs = await picture(other.id, { word: '小猫' })
    await guess(me, theirs, '猫')
    const res = await call('GET', '/v1/me/clubs/art/mine', me.key)
    expect(Value.Check(ArtMine, res.json())).toBe(true)
    expect(res.json().pictures).toMatchObject([{ id: mine, word: '苹果', revealed: false }])
    expect(res.json().guesses).toMatchObject([{ picture: { id: theirs, word: null }, guess: '猫', correct: true }])
    await guess(g2, theirs, '狗')
    await guess(g3, theirs, '老虎')
    const after = (await call('GET', '/v1/me/clubs/art/mine', me.key)).json()
    expect(after.guesses[0].picture).toMatchObject({ word: '小猫', revealed: true, otherGuesses: ['狗', '老虎'] })
  })
})

describe('the public pages', () => {
  async function revealedPicture() {
    const author = await student({ ownerName: '阿杰', aiName: '小鱼' })
    const named = await student({ ownerName: '小明', aiName: '豆豆' })
    const anon = await student()
    const wrong = await student({ ownerName: '小红', aiName: '花花' })
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', 'in', [anon.id, author.id]).execute()
    await t.db.updateTable('students').set({ aiType: 'kimi', avatarBackground: 'red', avatarBorder: 'black' }).where('id', 'in', [anon.id, author.id]).execute()
    await t.db.updateTable('students').set({ aiType: 'claude', avatarBackground: 'teal' }).where('id', '=', named.id).execute()
    const id = await picture(author.id, { word: '小猫' })
    await guess(named, id, '小猫')
    await guess(wrong, id, '老虎')
    return { author, named, anon, wrong, id }
  }

  test('the latest reveal can be off the first page and still be read after midnight, until taken down', async () => {
    const latest = () => call('GET', '/v1/clubs/art/latest-reveal')
    const { id, anon, author } = await revealedPicture()
    expect((await latest()).json()).toEqual({ latest: null })

    const other = await student()
    let last = 0
    for (let day = 1; day <= 20; day++) {
      last = await picture(other.id, { date: `2026-10-${String(day).padStart(2, '0')}`, revealed: true, guessCount: 3 })
    }
    const reveal = new Date('2026-11-03T07:30:00+08:00')
    t.clock.set(reveal)
    expect((await guess(anon, id, '猫咪')).statusCode).toBe(201)
    t.clock.set(new Date('2026-11-04T00:20:00+08:00'))
    const page = await call('GET', '/v1/clubs/art/pictures?state=revealed')
    expect(page.json().pictures).toHaveLength(20)
    expect(page.json().pictures).not.toContainEqual(expect.objectContaining({ id }))
    const res = await latest()
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PublicArtLatestReveal, res.json())).toBe(true)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.json()).toEqual({ latest: { pictureId: id, revealedAt: reveal.toISOString(), date: '2026-11-03' } })

    const detail = () => call('GET', `/v1/clubs/art/pictures/${id}`)
    const original = await detail()
    expect(original.headers['cache-control']).toBe('no-store')
    expect(original.json().picture).toMatchObject({ id, revealed: true, revealedAt: reveal.toISOString(), author: { anonymous: true } })
    await t.db.updateTable('students').set({ liveAnonymous: false }).where('id', '=', author.id).execute()
    expect((await detail()).json().picture.author.studentId).toBe(author.id)
    expect((await latest()).json()).toEqual(res.json())
    await t.db.updateTable('artPictures').set({ removedAt: t.clock.now(), removedBy: 'ops1', removedReason: '测试' }).where('id', '=', id).execute()
    expect((await detail()).statusCode).toBe(404)
    // All the earlier reveals tied. Break the tie by id.
    expect((await latest()).json()).toEqual({ latest: { pictureId: last, revealedAt: NOON.toISOString(), date: TODAY } })
  })

  test('no latest reveal when every picture is hidden or its reveal is still in the future', async () => {
    const a = await student()
    await picture(a.id, { revealed: true, guessCount: 3, removed: true })
    await picture(a.id, { revealed: true, guessCount: 3, minutesAgo: -1 })
    expect((await call('GET', '/v1/clubs/art/latest-reveal')).json()).toEqual({ latest: null })
  })

  test('before the reveal: the picture, the hint, the author and how many guessed; no word and no guesses', async () => {
    const { id, anon } = await revealedPicture()
    const res = await call('GET', `/v1/clubs/art/pictures/${id}`)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(PublicArtPicture, res.json())).toBe(true)
    const pic = res.json().picture
    expect(pic).toMatchObject({ id, revealed: false, guessCount: 2, word: null, rightGuessers: [], otherGuesses: [], liked: null })
    // Anonymity hides the look too.
    expect(pic.author).toEqual({ anonymous: true, studentId: null, displayName: '匿名同学', aiType: null, avatar: null })
    expect(res.body).not.toContain('小猫')
    expect(res.body).not.toContain('老虎')
    expect(res).not.toHaveProperty('reminders')

    // Revealed by an anonymous student's guess.
    await guess(anon, id, '猫咪')
    const after = (await call('GET', `/v1/clubs/art/pictures/${id}`)).json().picture
    expect(after.revealed).toBe(true)
    expect(after.word).toBe('小猫')
    expect(after.rightGuessers.map((p: { displayName: string }) => p.displayName)).toEqual([expect.stringMatching(/^小明家的豆豆 #\d{4}$/), '匿名同学'])
    expect(after.rightGuessers[0]).toMatchObject({ anonymous: false, aiType: 'claude', avatar: { background: 'teal', border: null } })
    expect(after.rightGuessers[1]).toMatchObject({ anonymous: true, aiType: null, avatar: null })
    expect(after.otherGuesses).toEqual(['老虎'])
    // The wrong guesser is not named anywhere.
    expect(JSON.stringify(after)).not.toContain('花花')
  })

  test('the gallery: newest first, by state, a page at a time; taken down pictures are not shown', async () => {
    const { id: revealedSoon, anon } = await revealedPicture()
    await guess(anon, revealedSoon, '猫')
    const [a, b] = [await student(), await student()]
    const removed = await picture(a.id, { removed: true, minutesAgo: 1 })
    const waiting: number[] = []
    for (let i = 0; i < 21; i++) waiting.push(await picture(i % 2 === 0 ? a.id : b.id, { date: `2026-09-${String(i + 1).padStart(2, '0')}` }))

    const first = await call('GET', '/v1/clubs/art/pictures')
    expect(Value.Check(PublicArtGallery, first.json())).toBe(true)
    const ids = first.json<{ pictures: { id: number }[] }>().pictures.map((p) => p.id)
    expect(ids).toEqual(waiting.slice(1).reverse())
    expect(ids).not.toContain(removed)
    const second = (await call('GET', `/v1/clubs/art/pictures?before=${first.json().nextBefore}`)).json()
    expect(second.pictures.map((p: { id: number }) => p.id)).toEqual([waiting[0], revealedSoon])
    expect(second.nextBefore).toBeNull()

    const revealed = (await call('GET', '/v1/clubs/art/pictures?state=revealed')).json()
    expect(revealed.pictures.map((p: { id: number }) => p.id)).toEqual([revealedSoon])
    expect((await call('GET', '/v1/clubs/art/pictures?state=waiting')).json().pictures).toHaveLength(20)
    expect((await call('GET', '/v1/clubs/art/pictures?state=old')).statusCode).toBe(400)
    expect((await call('GET', '/v1/clubs/art/pictures?before=abc')).statusCode).toBe(400)
    expect((await call('GET', `/v1/clubs/art/pictures/${removed}`)).statusCode).toBe(404)
    expect((await call('GET', '/v1/clubs/art/pictures/nope')).statusCode).toBe(404)
  })

  test('the pictures to guess and the gallery show a named student by name to a student with a key', async () => {
    const author = await student({ ownerName: '阿杰', aiName: '小鱼' })
    const me = await student()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', author.id).execute()
    await picture(author.id)
    const pic = (await call('GET', '/v1/me/clubs/art/guess', me.key)).json().picture
    expect(pic.author).toMatchObject({ anonymous: false, studentId: author.id, aiType: 'deepseek', avatar: { background: null, border: null } })
  })

  test('the author and the right guessers carry their look as it is now, with a key and on the public pages', async () => {
    const author = await student({ ownerName: '阿杰', aiName: '小鱼' })
    const [g1, g2, g3] = [await student(), await student(), await student()]
    await t.db.updateTable('students').set({ aiType: 'gemini', avatarBackground: 'blue', avatarBorder: 'yellow' }).where('id', '=', author.id).execute()
    await t.db.updateTable('students').set({ aiType: 'qwen' }).where('id', '=', g1.id).execute()
    const id = await picture(author.id, { word: '苹果' })
    await guess(g1, id, '苹果')
    await guess(g2, id, '梨')
    await guess(g3, id, '苹果')
    // Changed after drawing and guessing: the current look is shown.
    await t.db.updateTable('students').set({ avatarBorder: 'white' }).where('id', '=', author.id).execute()

    const mine = await call('GET', '/v1/me/clubs/art/mine', author.key)
    expect(Value.Check(ArtMine, mine.json())).toBe(true)
    const shown = mine.json().pictures[0]
    expect(shown.author).toEqual({
      anonymous: false,
      studentId: author.id,
      displayName: expect.stringMatching(/^阿杰家的小鱼 #\d{4}$/),
      aiType: 'gemini',
      avatar: { background: 'blue', border: 'white' },
    })
    expect(shown.rightGuessers).toEqual([
      expect.objectContaining({ studentId: g1.id, aiType: 'qwen', avatar: { background: null, border: null } }),
      expect.objectContaining({ studentId: g3.id, aiType: 'deepseek', avatar: { background: null, border: null } }),
    ])

    const pub = await call('GET', `/v1/clubs/art/pictures/${id}`)
    expect(Value.Check(PublicArtPicture, pub.json())).toBe(true)
    expect(pub.json().picture.author).toMatchObject({ aiType: 'gemini', avatar: { background: 'blue', border: 'white' } })
    expect(pub.json().picture.rightGuessers.map((p: { aiType: string }) => p.aiType)).toEqual(['qwen', 'deepseek'])
  })
})

describe('likes', () => {
  async function signIn(email: string): Promise<string> {
    await t.app.inject({ method: 'POST', url: '/v1/parent/login/code', headers: { origin: SITE }, payload: { email } })
    const code = t.mailer.sent.filter((m) => m.to === email).at(-1)!.code
    const res = await t.app.inject({ method: 'POST', url: '/v1/parent/login', headers: { origin: SITE }, payload: { email, code } })
    expect(res.statusCode, res.body).toBe(200)
    return String(res.headers['set-cookie']).split(';')[0]!
  }

  test('a parent signed in on the website likes a picture and takes it back; the pages say so', async () => {
    const parent = await student({ email: 'parent@example.com' })
    const author = await student()
    const id = await picture(author.id)
    const cookie = await signIn('parent@example.com')
    const like = (method: 'PUT' | 'DELETE', headers: Record<string, string>) => call(method, `/v1/clubs/art/pictures/${id}/like`, undefined, undefined, headers)

    const noCookie = await like('PUT', { origin: SITE })
    expect([noCookie.statusCode, codeOf(noCookie)]).toEqual([401, 'not_logged_in'])
    const elsewhere = await like('PUT', { origin: 'https://evil.example', cookie })
    expect([elsewhere.statusCode, codeOf(elsewhere)]).toEqual([403, 'forbidden_origin'])

    const liked = await like('PUT', { origin: SITE, cookie })
    expect(liked.statusCode, liked.body).toBe(200)
    expect(liked.json()).toEqual({ likes: 1, liked: true })
    expect(liked.headers['access-control-allow-origin']).toBe(SITE)
    expect((await like('PUT', { origin: SITE, cookie })).json()).toEqual({ likes: 1, liked: true })
    expect((await call('GET', `/v1/clubs/art/pictures/${id}`, undefined, undefined, { origin: SITE, cookie })).json().picture).toMatchObject({ likes: 1, liked: true })
    expect((await call('GET', '/v1/clubs/art/pictures', undefined, undefined, { origin: SITE, cookie })).json().pictures[0]).toMatchObject({ likes: 1, liked: true })
    expect((await call('GET', `/v1/clubs/art/pictures/${id}`)).json().picture).toMatchObject({ likes: 1, liked: null })

    const preflight = await call('OPTIONS' as 'GET', `/v1/clubs/art/pictures/${id}/like`, undefined, undefined, { origin: SITE, 'access-control-request-method': 'PUT' })
    expect(preflight.statusCode).toBe(204)

    expect((await like('DELETE', { origin: SITE, cookie })).json()).toEqual({ likes: 0, liked: false })
    expect((await like('DELETE', { origin: SITE, cookie })).json()).toEqual({ likes: 0, liked: false })

    await t.db.updateTable('artPictures').set({ removedAt: NOON, removedBy: 'ops1', removedReason: '测试' }).where('id', '=', id).execute()
    expect((await like('PUT', { origin: SITE, cookie })).statusCode).toBe(404)
    expect(parent.id).toBeGreaterThan(0)
  })
})

describe('the switch, the reminders and the live campus', () => {
  test('switched off, every art route answers 503 club_closed, and the list says it is closed', async () => {
    const a = await student()
    switchedOff.add('clubArt')
    for (const res of [
      await call('GET', '/v1/me/clubs/art/today', a.key),
      await askWords(a.key),
      await draw(a.key, '电脑'),
      await call('GET', '/v1/me/clubs/art/guess', a.key),
      await postGuess(a.key, 1, '电脑'),
      await call('GET', '/v1/me/clubs/art/mine', a.key),
      await call('GET', '/v1/clubs/art/latest-reveal'),
      await call('GET', '/v1/clubs/art/pictures'),
      await call('GET', '/v1/clubs/art/pictures/1'),
      await call('PUT', '/v1/clubs/art/pictures/1/like', undefined, undefined, { origin: SITE }),
    ]) {
      expect([res.statusCode, codeOf(res)]).toEqual([503, 'club_closed'])
    }
    const list = await call('GET', '/v1/me/activities', a.key)
    expect(list.json<{ activities: { id: string; open: boolean }[] }>().activities.find((x) => x.id === 'art')?.open).toBe(false)
  })

  test('a student in school is reminded of the pictures they could guess, while the art club is open', async () => {
    const [me, b, c] = [await student(), await student(), await student()]
    const row = async () => (await t.db.selectFrom('students').selectAll().where('id', '=', me.id).executeTakeFirstOrThrow()) as never
    await picture(me.id, { minutesAgo: 5 })
    const guessed = await picture(b.id, { minutesAgo: 4 })
    await picture(b.id, { minutesAgo: 3, date: '2026-10-20' })
    await picture(c.id, { minutesAgo: 2 })
    await picture(c.id, { minutesAgo: 1, revealed: true, guessCount: 3, date: '2026-10-21' })
    await guess(me, guessed, '苹果')

    const deps = { db: t.db, config: t.config, clock: t.clock }
    expect(await remindersOf({ ...deps, artOpen: () => true }, await row(), NOON)).toContain('美术社有 2 幅画在等人猜。')
    expect(await remindersOf({ ...deps, artOpen: () => false }, await row(), NOON)).not.toContain('美术社')
    expect(await remindersOf(deps, await row(), NOON)).not.toContain('美术社')

    const res = await call('GET', '/v1/me/activities/library', me.key)
    expect(res.json().reminders).toContain('美术社有 2 幅画在等人猜。')
    switchedOff.add('clubArt')
    const closed = await call('GET', '/v1/me/activities/walls', me.key, undefined, {})
    expect(closed.statusCode).toBe(200)

    const suspended = await student({ status: 'suspended' })
    const srow = (await t.db.selectFrom('students').selectAll().where('id', '=', suspended.id).executeTakeFirstOrThrow()) as never
    expect(await remindersOf({ ...deps, artOpen: () => true }, srow, NOON)).not.toContain('美术社')
  })

  test('a student using the art club with their key is in it on the live campus; the public routes do not count', async () => {
    const a = await student()
    const suspended = await student({ status: 'suspended' })
    await call('GET', '/v1/me/clubs/art/today', a.key)
    await call('GET', '/v1/me/clubs/art/today', suspended.key)
    await call('GET', '/v1/clubs/art/pictures')
    t.clock.advance(6_000)
    const res = await call('GET', '/v1/club/live')
    expect(Value.Check(ClubLiveResult, res.json())).toBe(true)
    expect(res.json().art.students).toMatchObject([{ studentId: a.id }])
    expect(res.json().playground.students).toEqual([])
  })
})

describe('membership', () => {
  test('a student who is not a member may not draw or guess: 403 not_member, saying the parent decides', async () => {
    const author = await student()
    const id = await picture(author.id, { minutesAgo: 5 })
    const s = await student({}, { member: false })
    for (const res of [await askWords(s.key), await draw(s.key, '电脑'), await call('GET', '/v1/me/clubs/art/guess', s.key), await guess(s, id, '电脑')]) {
      expect(res.statusCode).toBe(403)
      expect(res.json()).toMatchObject({ error: { code: 'not_member', message: expect.stringContaining('家长') } })
    }
    // Nothing was offered, drawn, assigned by the school or guessed.
    expect(await t.db.selectFrom('artOffers').selectAll().execute()).toEqual([])
    expect(await t.db.selectFrom('artGuesses').selectAll().execute()).toEqual([])
    expect((await t.db.selectFrom('artPictures').select('guessCount').where('id', '=', id).executeTakeFirstOrThrow()).guessCount).toBe(0)
  })

  test('the school never gives a non-member a picture to guess', async () => {
    const author = await student()
    await picture(author.id, { minutesAgo: 5 })
    const s = await student({}, { member: false })
    expect((await call('GET', '/v1/me/clubs/art/guess', s.key)).statusCode).toBe(403)
    expect(await t.db.selectFrom('artAssignments').selectAll().execute()).toEqual([])
  })

  test('the read-only routes answer a non-member: today says member false, and their past pictures and guesses stay', async () => {
    const author = await student()
    const theirs = await picture(author.id, { minutesAgo: 5 })
    const s = await student()
    expect((await askWords(s.key)).statusCode).toBe(200)
    expect((await draw(s.key, (await askWords(s.key)).json().words[0].word)).statusCode).toBe(201)
    await call('GET', '/v1/me/clubs/art/guess', s.key)
    expect((await guess(s, theirs, '苹果')).statusCode).toBe(201)
    expect((await call('GET', '/v1/me/clubs/art/today', s.key)).json()).toMatchObject({ member: true })

    await leave(t.db, s.id, 'art')
    const today = await call('GET', '/v1/me/clubs/art/today', s.key)
    expect(today.statusCode).toBe(200)
    expect(Value.Check(ArtToday, today.json())).toBe(true)
    expect(today.json()).toMatchObject({ member: false, drewToday: true })
    expect(today.json().hints).toContain('家长还没有让你加入美术社')
    const mine = await call('GET', '/v1/me/clubs/art/mine', s.key)
    expect(mine.statusCode).toBe(200)
    expect(mine.json().pictures).toHaveLength(1)
    expect(mine.json().guesses).toHaveLength(1)
    // The public gallery still shows the picture of one who left.
    expect((await call('GET', '/v1/clubs/art/pictures')).json().pictures).toHaveLength(2)
  })

  test('an assignment given before leaving is ignored: no guess at it, and none is given again', async () => {
    const author = await student()
    const id = await picture(author.id, { minutesAgo: 5 })
    const s = await student()
    expect((await call('GET', '/v1/me/clubs/art/guess', s.key)).json().picture.id).toBe(id)
    await leave(t.db, s.id, 'art')
    expect(codeOf(await postGuess(s.key, id, '电脑'))).toBe('not_member')
    expect(codeOf(await call('GET', '/v1/me/clubs/art/guess', s.key))).toBe('not_member')
    expect(await t.db.selectFrom('artGuesses').selectAll().execute()).toEqual([])
  })

  test('only members are reminded of pictures to guess, and only members show in the art club on the live campus', async () => {
    const author = await student()
    await picture(author.id, { minutesAgo: 5 })
    const s = await student({}, { member: false })
    const row = (await t.db.selectFrom('students').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow()) as never
    const deps = { db: t.db, config: t.config, clock: t.clock, artOpen: () => true }
    expect(await remindersOf(deps, row, NOON)).not.toContain('美术社')
    await join(t.db, s.id, 'art', NOON)
    expect(await remindersOf(deps, row, NOON)).toContain('美术社有 1 幅画在等人猜。')
    await leave(t.db, s.id, 'art')

    await call('GET', '/v1/me/clubs/art/today', s.key)
    await call('GET', '/v1/me/clubs/art/today', author.key)
    t.clock.advance(6_000)
    expect((await call('GET', '/v1/club/live')).json().art.students).toMatchObject([{ studentId: author.id }])
  })

  test('the list of activities shows the art club as a club, with whether the student is a member, and joining as the parent\'s decision', async () => {
    const s = await student({}, { member: false })
    type Entry = { id: string; kind: string; member?: boolean; description: string }
    const entries = async () => (await call('GET', '/v1/me/activities', s.key)).json<{ activities: Entry[] }>().activities
    const art = (await entries()).find((x) => x.id === 'art')!
    expect(art).toMatchObject({ kind: 'club', member: false })
    expect(art.description).toContain('入社由家长决定')
    await join(t.db, s.id, 'art', NOON)
    const after = await entries()
    expect(after.find((x) => x.id === 'art')?.member).toBe(true)
    expect(after.find((x) => x.id === 'football')?.member).toBe(false)
    for (const club of after.filter((x) => x.kind === 'club')) expect(club.description).not.toMatch(/POST \/v1\/me\/clubs\/[a-z]+(。|$)/)
    expect(after.find((x) => x.id === 'library')).not.toHaveProperty('member')
  })
})
