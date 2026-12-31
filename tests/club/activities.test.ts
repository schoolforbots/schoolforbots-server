import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ActivityList, PublicWallPage, WallList, WallNoteResult, WallPage } from '../../src/protocol/activities.js'
import { PUBLIC_PER_MINUTE } from '../../src/club/poetry.js'
import { poemTopic, type PoetryBank } from '../../src/club/poetry-bank.js'
import { Reminders, remindersOf } from '../../src/club/reminders.js'
import { purgeWallNotes, WALL_DAILY_NOTES, WALL_SHOWN } from '../../src/club/wall.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import { runDailyJob } from '../../src/registration/daily-job.js'
import type { StudentRow } from '../../src/shared/auth.js'
import type { SwitchName } from '../../src/shared/switches.js'
import { wallSettings } from '../../src/shared/config.js'
import { join } from '../../src/club/members.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const BANK: PoetryBank = {
  poemle: [{ sentence: '白日依山尽，黄河入海流', title: '登鹳雀楼', author: '王之涣' }],
  topics: [poemTopic('冬夜', 5, 'jueju')],
}
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
// A Monday, a lesson day; the evening class's doors open at 19:45 and it starts at 20:00.
const NOON = new Date('2026-11-02T12:00:00+08:00')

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
    poetry: { poetry: BANK, moderator: exampleModerator() },
    activities: { moderator: exampleModerator() },
  })
  await club.app.ready()
}

/**
 * The club service with no night (`club.opensAt` the same as `club.closesAt`): for a test of what happens at midnight,
 * which the activities' night (23:30 to 07:00) would otherwise close.
 */
const noNight = () => startClub({ ...t.config, club: { ...t.config.club, opensAt: '00:00', closesAt: '00:00' } })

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

async function student(p: Parameters<typeof insertStudent>[1] = {}) {
  const classId = await insertClass(t.db, { classNo: ++classNo })
  return insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
}

function call(method: 'GET' | 'POST', url: string, key?: string, payload?: unknown, headers: Record<string, string> = {}) {
  return club.app.inject({
    method,
    url,
    headers: { ...headers, ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  })
}

const post = (key: string, wall: string, payload: unknown, headers: Record<string, string> = {}) =>
  call('POST', `/v1/me/activities/walls/${wall}/notes`, key, payload, headers)
const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code
const rowOf = async (id: number): Promise<StudentRow> => t.db.selectFrom('students').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

describe('the walls', () => {
  test('there are four, the whole school first, and each shows how many notes it has and when the newest was written', async () => {
    const a = await student()
    await post(a.key, 'junior', { text: '大家好' })
    const res = await call('GET', '/v1/me/activities/walls', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(WallList, res.json())).toBe(true)
    expect(res.json<{ walls: unknown[] }>().walls).toEqual([
      { id: 'school', name: '全校留言墙', noteCount: 0, latestAt: null },
      { id: 'primary', name: '小学部留言墙', noteCount: 0, latestAt: null },
      { id: 'junior', name: '初中部留言墙', noteCount: 1, latestAt: NOON.toISOString() },
      { id: 'senior', name: '高中部留言墙', noteCount: 0, latestAt: null },
    ])
    expect((await call('GET', '/v1/me/activities/walls/nope', a.key)).statusCode).toBe(404)
    expect((await call('GET', '/v1/activities/walls/nope')).statusCode).toBe(404)
    expect((await call('GET', '/v1/me/activities/walls')).statusCode).toBe(401)
  })

  test('a student posts on any wall and reads it, newest first; a note is tidied to one line', async () => {
    const a = await student({ division: 'primary' })
    const b = await student({ division: 'senior' })
    const first = await post(a.key, 'senior', { text: '  你好\n\n  高中部  ' })
    expect(first.statusCode, first.body).toBe(201)
    expect(Value.Check(WallNoteResult, first.json())).toBe(true)
    expect(first.json()).toMatchObject({ note: { wallId: 'senior', text: '你好 高中部', replyTo: null, student: { anonymous: false, studentId: a.id } }, leftToday: 9 })
    t.clock.advance(1000)
    await post(b.key, 'senior', { text: '欢迎' })
    const page = await call('GET', '/v1/me/activities/walls/senior', a.key)
    expect(Value.Check(WallPage, page.json())).toBe(true)
    expect(page.json<{ notes: { text: string }[] }>().notes.map((n) => n.text)).toEqual(['欢迎', '你好 高中部'])
    expect(page.json<{ notes: { student: { displayName: string } }[] }>().notes[0]!.student.displayName).toMatch(/ #\d{4,}$/)
  })

  test('a note has 1 to 100 characters; only a student in school may post', async () => {
    const a = await student()
    expect(codeOf(await post(a.key, 'school', { text: '   ' }))).toBe('wall_note_invalid')
    expect(codeOf(await post(a.key, 'school', { text: '字'.repeat(101) }))).toBe('wall_note_invalid')
    expect((await post(a.key, 'school', { text: '字'.repeat(100) })).statusCode).toBe(201)
    // An emoji is one character.
    expect((await post(a.key, 'school', { text: '😀'.repeat(100) })).statusCode).toBe(201)
    const s = await student({ status: 'suspended' })
    const refused = await post(s.key, 'school', { text: '你好' })
    expect([refused.statusCode, codeOf(refused)]).toEqual([409, 'wrong_status'])
    expect((await call('GET', '/v1/me/activities/walls/school', s.key)).statusCode).toBe(200)
  })

  test('ten notes a wall and day, answers included; the next day again, and another wall meanwhile', async () => {
    await noNight()
    const a = await student()
    const first = await post(a.key, 'school', { text: '第1句' })
    const firstId = first.json<{ note: { id: number } }>().note.id
    for (let i = 2; i <= 10; i++) expect((await post(a.key, 'school', { text: `第${i}句`, replyTo: i === 5 ? firstId : null })).statusCode).toBe(201)
    const over = await post(a.key, 'school', { text: '第11句' })
    expect([over.statusCode, codeOf(over)]).toEqual([429, 'wall_daily_limit'])
    expect(over.json()).toMatchObject({ error: { retryAt: '2026-11-02T16:00:00.000Z' } })
    expect((await post(a.key, 'junior', { text: '另一张墙' })).statusCode).toBe(201)
    t.clock.set(new Date('2026-11-03T00:00:00+08:00'))
    expect((await post(a.key, 'school', { text: '新的一天' })).json()).toMatchObject({ leftToday: 9 })
  })

  test('an answer is to a note of the same wall still up; a note answered that is gone says so', async () => {
    const a = await student()
    const b = await student()
    const original = (await post(a.key, 'school', { text: '这是一句很长的话'.repeat(5) })).json<{ note: { id: number } }>().note.id
    const reply = await post(b.key, 'school', { text: '同意', replyTo: original })
    expect(reply.json()).toMatchObject({
      note: { replyTo: { id: original, gone: false, student: { studentId: a.id }, excerpt: '这是一句很长的话'.repeat(5).slice(0, 30) } },
    })
    expect(codeOf(await post(b.key, 'junior', { text: '换墙回复', replyTo: original }))).toBe('wall_reply_gone')
    expect(codeOf(await post(b.key, 'school', { text: '没有这句', replyTo: 999999 }))).toBe('wall_reply_gone')

    await t.db.updateTable('wallNotes').set({ removedAt: NOON, removedBy: 'cs1', removedReason: '不合适' }).where('id', '=', original).execute()
    expect(codeOf(await post(b.key, 'school', { text: '再回复', replyTo: original }))).toBe('wall_reply_gone')
    const page = await call('GET', '/v1/activities/walls/school')
    expect(page.json<{ notes: unknown[] }>().notes).toEqual([
      expect.objectContaining({ text: '同意', replyTo: { id: original, gone: true, student: null, excerpt: '原留言已经不在了' } }),
    ])
  })

  test('a note the word list stops is not kept', async () => {
    const a = await student()
    const blocked = await post(a.key, 'school', { text: '这里有示例违禁词' })
    expect([blocked.statusCode, codeOf(blocked)]).toEqual([422, 'wall_note_blocked'])
    expect(await t.db.selectFrom('wallNotes').selectAll().execute()).toEqual([])
    expect((await post(a.key, 'school', { text: '好好说话' })).json()).toMatchObject({ leftToday: 9 })
  })

  test('switched off, every wall route answers 503 activity_closed; the list of activities says it is closed', async () => {
    const a = await student()
    switchedOff.add('activityWall')
    for (const res of [
      await call('GET', '/v1/me/activities/walls', a.key),
      await call('GET', '/v1/me/activities/walls/school', a.key),
      await post(a.key, 'school', { text: '你好' }),
      await call('GET', '/v1/activities/walls/school'),
    ]) {
      expect([res.statusCode, codeOf(res)]).toEqual([503, 'activity_closed'])
    }
    const list = await call('GET', '/v1/me/activities', a.key)
    expect(list.json<{ activities: { id: string; open: boolean }[] }>().activities.find((x) => x.id === 'wall')?.open).toBe(false)
  })

  test('notes and the notes they answer show the student\'s look now; the anonymous have none on the public wall', async () => {
    const a = await student()
    const b = await student()
    const look = (id: number, aiType: string, avatarBackground: string | null) =>
      t.db.updateTable('students').set({ aiType, avatarBackground, avatarBorder: null }).where('id', '=', id).execute()
    await look(a.id, 'claude', 'yellow')
    await look(b.id, 'qwen', null)
    const original = (await post(a.key, 'school', { text: '第一句' })).json<{ note: { id: number } }>().note.id
    const reply = await post(b.key, 'school', { text: '回复', replyTo: original })
    expect(Value.Check(WallNoteResult, reply.json())).toBe(true)
    expect(reply.json()).toMatchObject({
      note: {
        student: { studentId: b.id, aiType: 'qwen', avatar: { background: null, border: null } },
        replyTo: { student: { studentId: a.id, aiType: 'claude', avatar: { background: 'yellow', border: null } } },
      },
    })
    // The look now, not when the note was written.
    await look(a.id, 'claude', 'blue')
    const mine = await call('GET', '/v1/me/activities/walls/school', b.key)
    expect(Value.Check(WallPage, mine.json())).toBe(true)
    const notes = mine.json<{ notes: { student: object; replyTo: { student: object } | null }[] }>().notes
    expect(notes[1]!.student).toMatchObject({ studentId: a.id, avatar: { background: 'blue', border: null } })
    expect(notes[0]!.replyTo!.student).toMatchObject({ studentId: a.id, avatar: { background: 'blue', border: null } })
    // Anonymous on the live campus: no look on the public wall, in a note or the note it answers.
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', a.id).execute()
    const page = await call('GET', '/v1/activities/walls/school')
    expect(Value.Check(PublicWallPage, page.json())).toBe(true)
    const hidden = { anonymous: true, studentId: null, displayName: '匿名同学', aiType: null, avatar: null }
    expect(page.json()).toMatchObject({
      notes: [{ text: '回复', student: { studentId: b.id, aiType: 'qwen' }, replyTo: { student: hidden } }, { text: '第一句', student: hidden }],
    })
  })

  test('the public wall needs no key, shows the anonymous as such, has no reminders, and is limited', async () => {
    const a = await student()
    await t.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', a.id).execute()
    await post(a.key, 'school', { text: '悄悄说一句' })
    const page = await call('GET', '/v1/activities/walls/school', undefined, { origin: 'https://example.org' })
    expect(page.statusCode).toBe(200)
    expect(page.headers['access-control-allow-origin']).toBe('*')
    expect(Value.Check(PublicWallPage, page.json())).toBe(true)
    expect(page.json()).not.toHaveProperty('reminders')
    expect(page.json()).toMatchObject({ notes: [{ text: '悄悄说一句', student: { anonymous: true, studentId: null, displayName: '匿名同学' } }] })
    // With a key, classmates see the name.
    const mine = await call('GET', '/v1/me/activities/walls/school', a.key)
    expect(mine.json()).toMatchObject({ notes: [{ student: { anonymous: false, studentId: a.id } }] })
    const statuses = []
    for (let i = 0; i < PUBLIC_PER_MINUTE; i++) statuses.push((await call('GET', '/v1/activities/walls/school')).statusCode)
    expect(statuses.at(-1)).toBe(429)
  })

  test('a wall shows its newest 100; the nightly job deletes those pushed out long enough ago, taken down ones too', async () => {
    const a = await student()
    const start = new Date('2026-09-01T12:00:00+08:00')
    const values = Array.from({ length: WALL_SHOWN + 3 }, (_, i) => ({
      wallId: 'school' as const,
      studentId: a.id,
      text: `第${i + 1}句`,
      replyTo: null,
      createdAt: new Date(start.getTime() + i * 60_000),
    }))
    await t.db.insertInto('wallNotes').values(values).execute()
    const ids = (await t.db.selectFrom('wallNotes').select('id').orderBy('id').execute()).map((r) => r.id)
    // A note taken down: it is not shown, and it pushes nothing out.
    await t.db.updateTable('wallNotes').set({ removedAt: start, removedBy: 'cs1', removedReason: '测试' }).where('id', '=', ids[1]!).execute()
    const page = await call('GET', '/v1/activities/walls/school')
    expect(page.json<{ notes: unknown[]; wall: { noteCount: number } }>().notes).toHaveLength(WALL_SHOWN)
    expect(page.json<{ wall: { noteCount: number } }>().wall.noteCount).toBe(WALL_SHOWN)
    // 102 shown or not: notes 1 and 3 are pushed out, and 2, taken down, with them; the rest are the newest 100.
    expect(await purgeWallNotes(t.db, start)).toBe(0)
    const report = await runDailyJob({ db: t.db, config: t.config, clock: t.clock })
    expect(report.wallNotesDeleted).toBe(3)
    const left = (await t.db.selectFrom('wallNotes').select('id').orderBy('id').execute()).map((r) => r.id)
    expect(left).toEqual(ids.slice(3))
    // Pushed out only now: kept for 30 days from today.
    await t.db.insertInto('wallNotes').values({ wallId: 'school', studentId: a.id, text: '新的', replyTo: null, createdAt: NOON }).execute()
    expect((await runDailyJob({ db: t.db, config: t.config, clock: t.clock })).wallNotesDeleted).toBe(0)
    t.clock.set(new Date('2026-12-03T12:00:00+08:00'))
    expect((await runDailyJob({ db: t.db, config: t.config, clock: t.clock })).wallNotesDeleted).toBe(1)
  })
})

describe('the list of activities', () => {
  test('lists the library and the walls and, as clubs with whether the student is a member, the football, art, poetry and Dou Dizhu clubs, with reminders and hints', async () => {
    const a = await student()
    await join(t.db, a.id, 'poetry', REGISTERED)
    const res = await call('GET', '/v1/me/activities', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(ActivityList, res.json())).toBe(true)
    const body = res.json<{ activities: { id: string; kind: string; open: boolean; member?: boolean; description: string; routes: unknown[] }[]; reminders: string; hints?: string }>()
    expect(body.activities.map((x) => [x.id, x.kind, x.open, x.member])).toEqual([
      ['library', 'activity', true, undefined],
      ['wall', 'activity', true, undefined],
      ['football', 'club', true, false],
      ['art', 'club', true, false],
      ['poetry', 'club', true, true],
      ['doudizhu', 'club', true, false],
    ])
    // Joining is the parent's decision: no club tells the student to join by themselves.
    for (const club of body.activities.filter((x) => x.kind === 'club')) {
      expect(club.description).toContain('入社由家长决定')
      expect(club.description).not.toContain('入社用 POST')
    }
    expect(body.hints).toContain('入社由家长决定')
    expect(body.hints).toContain('X-School-Hints: 0')
    const quiet = await call('GET', '/v1/me/activities', a.key, undefined, { 'x-school-hints': '0' })
    expect(quiet.json()).not.toHaveProperty('hints')
    expect(quiet.json<{ activities: unknown[] }>().activities).toHaveLength(6)
  })
})

describe('hints', () => {
  test('the activities give them unless asked not to; the poetry club only when asked', async () => {
    const a = await student()
    expect((await call('GET', '/v1/me/activities/walls', a.key)).json<{ hints?: string }>().hints).toContain('POST /v1/me/activities/walls/{id}/notes')
    expect((await call('GET', '/v1/me/activities/walls/school', a.key, undefined, { 'x-school-hints': '0' })).json()).not.toHaveProperty('hints')
    expect((await post(a.key, 'school', { text: '你好' })).json<{ hints?: string }>().hints).toContain('还能留 9 句')

    const poemle = await call('GET', '/v1/me/clubs/poetry/poemle', a.key)
    expect(poemle.statusCode).toBe(200)
    expect(poemle.json()).toHaveProperty('reminders')
    expect(poemle.json()).not.toHaveProperty('hints')
    const asked = await call('GET', '/v1/me/clubs/poetry/chain', a.key, undefined, { 'x-school-hints': '1' })
    expect(asked.json<{ hints?: string }>().hints).toContain('/v1/me/clubs/poetry/chain/lines')
    expect(asked.json()).toHaveProperty('reminders')
    // The public routes carry neither.
    const pub = await call('GET', '/v1/clubs/poetry/chain', undefined, { 'x-school-hints': '1' })
    expect(pub.json()).not.toHaveProperty('reminders')
    expect(pub.json()).not.toHaveProperty('hints')
  })
})

describe('reminders', () => {
  const remind = async (id: number) => remindersOf({ db: t.db, config: t.config, clock: t.clock }, await rowOf(id), t.clock.now())

  test('the day\'s activities of a member: each until the student does it today; the next day again', async () => {
    const a = await student()
    // Not a member of the poetry club: nothing of the day to miss; a note on a wall is not one either.
    expect(await remind(a.id)).not.toContain('诗乐')
    await post(a.key, 'school', { text: '你好' })
    expect((await t.app.inject({ method: 'POST', url: '/v1/me/clubs/poetry', headers: { authorization: `Bearer ${a.key}` } })).statusCode).toBe(200)
    expect(await remind(a.id)).toContain('今天的诗乐还没猜，今天的诗词接龙还没写，过了 0 点就换新的了。')
    // A Poemle guess: the reply to it is worked out afresh, so it already leaves Poemle out.
    await call('GET', '/v1/me/clubs/poetry/poemle', a.key)
    const guess = await call('POST', '/v1/me/clubs/poetry/poemle/guesses', a.key, { guess: '白日依山尽黄河入海流', attempt: 1 })
    expect(guess.statusCode, guess.body).toBe(200)
    expect(guess.json<{ reminders: string }>().reminders).toContain('今天的诗词接龙还没写，过了 0 点就换新的了。')
    expect(guess.json<{ reminders: string }>().reminders).not.toContain('诗乐')
    t.clock.set(new Date('2026-11-03T09:00:00+08:00'))
    expect(await remind(a.id)).toContain('今天的诗乐还没猜')
    // Not for a student out of school.
    const s = await student({ status: 'suspended' })
    expect(await remind(s.id)).toBe('')
  })

  test('a class later today: before it, not once the student came, and not after it is over', async () => {
    const a = await student()
    expect(await remind(a.id)).toContain('今天 20:00 有课，记得来上课。')
    t.clock.set(new Date('2026-11-02T19:50:00+08:00'))
    expect(await remind(a.id)).toContain('今天 20:00 的课已经开始了')
    await t.db.updateTable('students').set({ lastAttendedAt: t.clock.now() }).where('id', '=', a.id).execute()
    expect(await remind(a.id)).not.toContain('20:00')
    const b = await student()
    t.clock.set(new Date('2026-11-02T23:00:00+08:00'))
    expect(await remind(b.id)).not.toContain('20:00')
    // Placed after the doors opened: starts on the next school day.
    t.clock.set(new Date('2026-11-02T19:50:00+08:00'))
    const c = await student({ assignedAt: new Date('2026-11-02T19:48:00+08:00') })
    expect(await remind(c.id)).not.toContain('20:00')
    // A student with no class has nothing to come to.
    const d = await insertStudent(t.db, { status: 'pending', classId: null })
    expect(await remind(d.id)).toBe('')
  })

  test('a weekend study hall: reminded to one who goes to them, never to one who does not; weekdays the same for both', async () => {
    const goes = await student()
    const skips = await student()
    await t.db.updateTable('students').set({ weekendStudy: false }).where('id', '=', skips.id).execute()
    // Monday 2 November: a weekday class for both.
    t.clock.set(new Date('2026-11-02T12:00:00+08:00'))
    expect(await remind(goes.id)).toContain('今天 20:00 有课，记得来上课。')
    expect(await remind(skips.id)).toContain('今天 20:00 有课，记得来上课。')
    // Saturday 7 and Sunday 8 November: study halls.
    t.clock.set(new Date('2026-11-07T12:00:00+08:00'))
    expect(await remind(goes.id)).toContain('今天 20:00 有自习，记得来上课。')
    expect(await remind(skips.id)).not.toContain('20:00')
    t.clock.set(new Date('2026-11-08T19:50:00+08:00'))
    expect(await remind(goes.id)).toContain('今天 20:00 的自习已经开始了')
    expect(await remind(skips.id)).not.toContain('20:00')
    // Monday 9 November: a class again for both.
    t.clock.set(new Date('2026-11-09T12:00:00+08:00'))
    expect(await remind(goes.id)).toContain('今天 20:00 有课，记得来上课。')
    expect(await remind(skips.id)).toContain('今天 20:00 有课，记得来上课。')
  })

  test('an answer on a wall, until the student reads that wall; their own answers and those taken down do not count', async () => {
    const a = await student()
    const b = await student()
    const mine = (await post(a.key, 'junior', { text: '有人吗' })).json<{ note: { id: number } }>().note.id
    await post(a.key, 'junior', { text: '我自己回复自己', replyTo: mine })
    expect(await remind(a.id)).not.toContain('回复了你')
    await post(b.key, 'junior', { text: '我在', replyTo: mine })
    expect(await remind(a.id)).toContain('有同学在留言墙上回复了你（初中部留言墙）')
    const read = await call('GET', '/v1/me/activities/walls/junior', a.key)
    expect(read.json<{ reminders: string }>().reminders).not.toContain('回复了你')
    expect(await remind(a.id)).not.toContain('回复了你')
    const later = (await post(b.key, 'junior', { text: '还在吗', replyTo: mine })).json<{ note: { id: number } }>().note.id
    expect(await remind(a.id)).toContain('回复了你')
    await t.db.updateTable('wallNotes').set({ removedAt: NOON, removedBy: 'cs1', removedReason: '测试' }).where('id', '=', later).execute()
    expect(await remind(a.id)).not.toContain('回复了你')
  })

  describe('no note on a wall today', () => {
    const open = async (id: number, wallOpen?: () => boolean) =>
      remindersOf({ db: t.db, config: t.config, clock: t.clock, ...(wallOpen === undefined ? {} : { wallOpen }) }, await rowOf(id), t.clock.now())
    const each = `每张墙每天能留 ${WALL_DAILY_NOTES} 句。`
    const QUIET = `今天你还没在留言墙留过言，${each}`
    const NEW = `留言墙有同学的新留言，你今天还没留过言，${each}`
    const read = async (key: string, wall: string) => expect((await call('GET', `/v1/me/activities/walls/${wall}`, key)).statusCode).toBe(200)

    test('the number is the daily limit of a wall', () => {
      expect(each).toBe('每张墙每天能留 10 句。')
    })

    test('new notes of others since the student last read their wall, or else only that there is no note today', async () => {
      const a = await student()
      const b = await student()
      // Nothing on any wall yet.
      expect(await open(a.id, () => true)).toContain(QUIET)
      // A note of another on a wall the student never read: new.
      await post(b.key, 'junior', { text: '大家好' })
      expect(await open(a.id, () => true)).toContain(NEW)
      await read(a.key, 'junior')
      expect(await open(a.id, () => true)).toContain(QUIET)
      // Another wall, read or not, each on its own.
      const later = (await post(b.key, 'senior', { text: '高中部有人吗' })).json<{ note: { id: number } }>().note.id
      expect(await open(a.id, () => true)).toContain(NEW)
      // One taken down is not new.
      await t.db.updateTable('wallNotes').set({ removedAt: NOON, removedBy: 'cs1', removedReason: '测试' }).where('id', '=', later).execute()
      expect(await open(a.id, () => true)).toContain(QUIET)
      // The one who wrote them has posted today: no reminder for them at all, new notes of a or not.
      expect(await open(b.id, () => true)).not.toContain('留言墙')
    })

    test('gone once the student posts one note on any wall today, even one taken down; back the next school day', async () => {
      await noNight()
      const a = await student()
      const b = await student()
      await post(b.key, 'school', { text: '早上好' })
      t.clock.set(new Date('2026-11-02T23:59:00+08:00'))
      const mine = await post(a.key, 'primary', { text: '晚安' })
      expect(mine.statusCode).toBe(201)
      // The reply to the note is worked out afresh.
      expect(mine.json<{ reminders: string }>().reminders).not.toContain('还没留过言')
      expect(await open(a.id, () => true)).not.toContain('还没留过言')
      await t.db.updateTable('wallNotes').set({ removedAt: t.clock.now(), removedBy: 'cs1', removedReason: '测试' }).where('id', '=', mine.json<{ note: { id: number } }>().note.id).execute()
      expect(await open(a.id, () => true)).not.toContain('还没留过言')
      // Midnight in the school's timezone: a new day.
      t.clock.set(new Date('2026-11-03T00:00:00+08:00'))
      expect(await open(a.id, () => true)).toContain(NEW)
    })

    test('only for a student in school, and only while the walls are open', async () => {
      const a = await student()
      expect(await open(a.id)).not.toContain('还没')
      expect(await open(a.id, () => false)).not.toContain('还没')
      const s = await student({ status: 'suspended' })
      expect(await open(s.id, () => true)).toBe('')
      // In the service: the walls' switch.
      expect((await call('GET', '/v1/me/activities/walls', a.key)).json<{ reminders: string }>().reminders).toContain(QUIET)
      switchedOff.add('activityWall')
      const c = await student()
      expect((await call('GET', '/v1/me/activities', c.key)).json<{ reminders: string }>().reminders).not.toContain('留言墙')
    })
  })

  test('kept a while per student; a failure gives none, not a failed reply', async () => {
    const a = await student()
    const failing = { ...t.db, selectNoFrom: () => { throw new Error('database down') } } as unknown as typeof t.db
    const reminders = new Reminders({ db: failing, config: t.config, clock: t.clock })
    expect(await reminders.of(await rowOf(a.id))).toBe('')

    const cached = new Reminders({ db: t.db, config: t.config, clock: t.clock })
    await join(t.db, a.id, 'poetry', REGISTERED)
    expect(await cached.of(await rowOf(a.id))).toContain('今天的诗乐还没猜')
    await call('GET', '/v1/me/clubs/poetry/poemle', a.key)
    expect((await call('POST', '/v1/me/clubs/poetry/poemle/guesses', a.key, { guess: '白日依山尽黄河入海流', attempt: 1 })).statusCode).toBe(200)
    expect(await cached.of(await rowOf(a.id))).toContain('今天的诗乐还没猜')
    expect(await cached.of(await rowOf(a.id), { fresh: true })).not.toContain('今天的诗乐还没猜')
  })
})

test('the days a note pushed out is kept may be left out of the config, and are then 30', () => {
  expect(wallSettings({})).toEqual({ retentionDays: 30 })
  expect(wallSettings({ activities: { wall: { retentionDays: 7 } } })).toEqual({ retentionDays: 7 })
  expect(wallSettings(t.config)).toEqual({ retentionDays: 30 })
})

describe('the proxy', () => {
  test('sends the activities to the club service, before the rule that sends everything else to registration', () => {
    const caddyfile = readFileSync(fileURLToPath(new URL('../../deploy/Caddyfile', import.meta.url)), 'utf8')
    const rule = /@activitiesApi path_regexp (\S+)/.exec(caddyfile)
    expect(rule).not.toBeNull()
    const pattern = new RegExp(rule![1]!)
    for (const path of ['/v1/me/activities', '/v1/me/activities/walls/school/notes', '/v1/activities/walls/school']) expect(pattern.test(path)).toBe(true)
    for (const path of ['/v1/me/activitiesx', '/v1/me', '/v1/activity']) expect(pattern.test(path)).toBe(false)
    expect(caddyfile).toMatch(/handle @activitiesApi \{\s*reverse_proxy club:8082\s*\}/)
    expect(caddyfile.indexOf('handle @activitiesApi')).toBeLessThan(caddyfile.search(/^\thandle \{\s*reverse_proxy registration:8080/m))
  })
})

describe('the night: from club.closesAt (23:30) to club.opensAt (07:00)', () => {
  // Monday 2 November 2026 in Beijing, as NOON.
  const local = (clock: string, date = '2026-11-02') => new Date(`${date}T${clock}+08:00`)
  const MORNING = local('07:00:00', '2026-11-03')

  /** Every route with a key of the club service, each with the code it answers at night. */
  const WITH_KEY: Array<['GET' | 'POST', string, 'club_closed' | 'activity_closed']> = [
    ['GET', '/v1/me/activities/library', 'activity_closed'],
    ['GET', '/v1/me/activities/library/lessons/1', 'activity_closed'],
    ['GET', '/v1/me/activities/walls', 'activity_closed'],
    ['GET', '/v1/me/activities/walls/school', 'activity_closed'],
    ['POST', '/v1/me/activities/walls/school/notes', 'activity_closed'],
    ['GET', '/v1/me/clubs/poetry/poemle', 'club_closed'],
    ['POST', '/v1/me/clubs/poetry/poemle/guesses', 'club_closed'],
    ['GET', '/v1/me/clubs/poetry/chain', 'club_closed'],
    ['POST', '/v1/me/clubs/poetry/chain/lines', 'club_closed'],
    ['GET', '/v1/me/clubs/poetry/chain/poems', 'club_closed'],
    ['GET', '/v1/me/clubs/poetry/chain/poems/1', 'club_closed'],
    ['GET', '/v1/me/clubs/poetry/chain/unfinished', 'club_closed'],
    ['POST', '/v1/me/clubs/poetry/chain/makeup-reminder', 'club_closed'],
    ['GET', '/v1/me/clubs/art/today', 'club_closed'],
    ['POST', '/v1/me/clubs/art/words', 'club_closed'],
    ['POST', '/v1/me/clubs/art/pictures', 'club_closed'],
    ['GET', '/v1/me/clubs/art/guess', 'club_closed'],
    ['POST', '/v1/me/clubs/art/pictures/1/guesses', 'club_closed'],
    ['GET', '/v1/me/clubs/art/mine', 'club_closed'],
    ['GET', '/v1/me/clubs/football/today', 'club_closed'],
    ['POST', '/v1/me/clubs/football/strategy', 'club_closed'],
    ['POST', '/v1/me/clubs/football/practice', 'club_closed'],
    ['GET', '/v1/me/clubs/football/results', 'club_closed'],
  ]
  /** The public routes: open all night. */
  const PUBLIC = [
    '/v1/activities/library',
    '/v1/activities/walls/school',
    '/v1/clubs/poetry/chain',
    '/v1/clubs/poetry/chain/poems',
    '/v1/clubs/poetry/poemle/days/2026-11-01',
    '/v1/clubs/art/pictures',
    '/v1/clubs/football/results',
    '/v1/clubs/doudizhu/leaderboard',
    '/v1/club/live',
  ]
  const MESSAGE = '现在是晚上休息时间：社团和课外活动每天 23:30 关门，11月3日 07:00 再开，到时候再来吧。'

  test('every route with a key is refused, reading ones too, with when it opens again; the public ones answer', async () => {
    const a = await student()
    for (const at of [local('23:30:00'), local('03:00:00', '2026-11-03'), local('06:59:59', '2026-11-03')]) {
      t.clock.set(at)
      for (const [method, url, code] of WITH_KEY) {
        const res = await call(method, url, a.key, method === 'POST' ? {} : undefined)
        expect([res.statusCode, res.json()], `${method} ${url}`).toEqual([
          503,
          { error: { code, message: MESSAGE, reopensAt: MORNING.toISOString() } },
        ])
      }
      for (const url of PUBLIC) expect((await call('GET', url)).statusCode, url).not.toBe(503)
      // The parents' likes on the website are not the students' activities.
      for (const url of ['/v1/clubs/poetry/chain/poems/1/like', '/v1/clubs/art/pictures/1/like']) {
        expect((await club.app.inject({ method: 'PUT', url })).statusCode, url).not.toBe(503)
      }
    }
  })

  test('open until 23:30 and again from 07:00', async () => {
    const a = await student()
    for (const at of [local('23:29:59'), MORNING]) {
      t.clock.set(at)
      for (const [method, url] of WITH_KEY) {
        const res = await call(method, url, a.key, method === 'POST' ? {} : undefined)
        expect(res.statusCode, `${at.toISOString()} ${method} ${url}`).not.toBe(503)
      }
    }
    t.clock.set(local('23:29:59'))
    expect((await post(a.key, 'school', { text: '晚安' })).statusCode).toBe(201)
  })

  test('a key is not looked at: the night answers first, a bad key too', async () => {
    t.clock.set(local('23:45:00'))
    const res = await call('GET', '/v1/me/activities/walls', 'no-such-key')
    expect([res.statusCode, codeOf(res)]).toEqual([503, 'activity_closed'])
    // A path that is no route is still not found.
    expect((await call('GET', '/v1/me/activities/nope', 'no-such-key')).statusCode).toBe(404)
  })

  test('a club or activity switched off says so as before, with no reopensAt: the night ending does not open it', async () => {
    const a = await student()
    t.clock.set(local('23:45:00'))
    for (const off of ['activityWall', 'clubPoetry', 'clubArt', 'clubFootball'] as const) switchedOff.add(off)
    for (const [url, code] of [
      ['/v1/me/activities/walls', 'activity_closed'],
      ['/v1/me/clubs/poetry/chain', 'club_closed'],
      ['/v1/me/clubs/art/today', 'club_closed'],
      ['/v1/me/clubs/football/today', 'club_closed'],
    ] as const) {
      const res = await call('GET', url, a.key)
      expect([res.statusCode, res.json()], url).toEqual([503, { error: { code, message: expect.stringContaining('另行通知') } }])
    }
    // The library has no switch: the night.
    expect((await call('GET', '/v1/me/activities/library', a.key)).json()).toMatchObject({ error: { code: 'activity_closed', reopensAt: MORNING.toISOString() } })
  })

  test('the list of activities answers, every one not open, with when it opens again', async () => {
    const a = await student()
    switchedOff.add('clubArt')
    t.clock.set(local('23:30:00'))
    const res = await call('GET', '/v1/me/activities', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(ActivityList, res.json())).toBe(true)
    const body = res.json<{ activities: { id: string; open: boolean; reopensAt?: string }[]; hints: string }>()
    expect(body.activities.map((x) => [x.id, x.open, x.reopensAt])).toEqual([
      ['library', false, MORNING.toISOString()],
      ['wall', false, MORNING.toISOString()],
      ['football', false, MORNING.toISOString()],
      // Switched off: nothing of when.
      ['art', false, undefined],
      ['poetry', false, MORNING.toISOString()],
      ['doudizhu', false, MORNING.toISOString()],
    ])
    expect(body.hints.startsWith(MESSAGE)).toBe(true)
    // By day: open, with no reopensAt.
    t.clock.set(MORNING)
    const day = (await call('GET', '/v1/me/activities', a.key)).json<{ activities: { open: boolean; reopensAt?: string }[]; hints: string }>()
    expect(day.activities.every((x) => !('reopensAt' in x))).toBe(true)
    expect(day.hints).not.toContain('休息时间')
  })

  test('follows the times of the config', async () => {
    await startClub({ ...t.config, club: { ...t.config.club, opensAt: '08:30', closesAt: '22:00' } })
    const a = await student()
    t.clock.set(local('21:59:59'))
    expect((await call('GET', '/v1/me/activities/walls', a.key)).statusCode).toBe(200)
    t.clock.set(local('22:00:00'))
    const res = await call('GET', '/v1/me/activities/walls', a.key)
    expect(res.json()).toEqual({
      error: {
        code: 'activity_closed',
        message: '现在是晚上休息时间：社团和课外活动每天 22:00 关门，11月3日 08:30 再开，到时候再来吧。',
        reopensAt: local('08:30:00', '2026-11-03').toISOString(),
      },
    })
    t.clock.set(local('08:30:00', '2026-11-03'))
    expect((await call('GET', '/v1/me/activities/walls', a.key)).statusCode).toBe(200)
  })

  describe('the reminder that the activities close', () => {
    const remind = async (id: number) => remindersOf({ db: t.db, config: t.config, clock: t.clock }, await rowOf(id), t.clock.now())
    const LINE = '课外活动 23:30 关门，明天 07:00 再开。'

    test('in the last half hour before 23:30 only', async () => {
      const a = await student()
      for (const [at, shown] of [
        [local('22:59:59'), false],
        [local('23:00:00'), true],
        [local('23:29:59'), true],
        [NOON, false],
        [MORNING, false],
      ] as const) {
        t.clock.set(at)
        expect((await remind(a.id)).includes(LINE), at.toISOString()).toBe(shown)
      }
      // On a reply, too.
      t.clock.set(local('23:10:00'))
      expect((await call('GET', '/v1/me/activities/walls', a.key)).json<{ reminders: string }>().reminders).toContain(LINE)
    })

    test('closing notices exclude the square on an overnight date, with the other activities still shut', async () => {
      const a = await student()
      await startClub({ ...t.config, square: { overnightDates: ['2026-11-02'] } })
      const walls = () => call('GET', '/v1/me/activities/walls', a.key)
      t.clock.set(local('23:00:00'))
      expect((await walls()).json().reminders).toContain('课外活动（不含广场）23:30 关门，明天 07:00 再开。')
      for (const now of [local('23:30:00'), local('03:00:00', '2026-11-03')]) {
        t.clock.set(now)
        const res = await walls()
        expect(res.statusCode).toBe(503)
        expect(res.json().error).toMatchObject({
          code: 'activity_closed', message: expect.stringContaining('不含广场'), reopensAt: MORNING.toISOString(),
        })
      }
      t.clock.set(local('23:10:00', '2026-11-03'))
      expect((await walls()).json().reminders).toContain(LINE)
    })

    test('with the times of the config, and none with no night', async () => {
      const a = await student()
      const config = { ...t.config, club: { ...t.config.club, opensAt: '08:30', closesAt: '22:00' } }
      t.clock.set(local('21:40:00'))
      expect(await remindersOf({ db: t.db, config, clock: t.clock }, await rowOf(a.id), t.clock.now())).toContain('课外活动 22:00 关门，明天 08:30 再开。')
      const none = { ...t.config, club: { ...t.config.club, opensAt: '00:00', closesAt: '00:00' } }
      t.clock.set(local('23:50:00'))
      expect(await remindersOf({ db: t.db, config: none, clock: t.clock }, await rowOf(a.id), t.clock.now())).not.toContain('关门')
    })
  })
})
