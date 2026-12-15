import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { libraryUpTo } from '../../src/club/library.js'
import { createClubService, type ClubService } from '../../src/club/service.js'
import { LibraryCatalog, LibraryLessonPage, PublicLibraryCatalog, PublicLibraryLessonPage } from '../../src/protocol/activities.js'
import { ClubLiveResult } from '../../src/protocol/http.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertLesson, insertStudent, teachLesson } from '../helpers/factories.js'
import { fakeGame } from './helpers/fake-game.js'
import { exampleWordLists } from './helpers/parts.js'

// The library: the lessons already taught, read by a student of their own division and by anyone on the public routes.

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const REGISTERED = new Date('2026-10-01T12:00:00+08:00')
// A Monday: today's lesson was taught in the morning, but the evening class has it still to come.
const NOON = new Date('2026-11-02T12:00:00+08:00')
const LATE = new Date('2026-11-02T23:00:00+08:00')

let t: TestApp
let club: ClubService

beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(NOON)
  club = createClubService({
    db: t.db,
    config: t.config,
    clock: t.clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    switches: { isOn: () => true },
    activities: { moderator: exampleModerator() },
  })
  await club.app.ready()
})

afterEach(async () => {
  await club.app.close()
  await t.destroy()
})

let classNo = 0

async function student(p: Parameters<typeof insertStudent>[1] = {}) {
  const division = p.division ?? 'junior'
  const classId = await insertClass(t.db, { division, classNo: ++classNo })
  return insertStudent(t.db, { status: 'active', division, classId, createdAt: REGISTERED, assignedAt: REGISTERED, ...p })
}

function get(url: string, key?: string) {
  return club.app.inject({ method: 'GET', url, ...(key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } }) })
}

/** The lessons: two taught days of the junior division, one of the senior, and lessons that are not in the library. */
async function shelf() {
  const older = await insertLesson(t.db, { date: '2026-10-30', division: 'junior', subject: '历史', title: '丝绸之路' })
  const today = await insertLesson(t.db, { date: '2026-11-02', division: 'junior', subject: '科学', title: '月亮为什么变形状' })
  const senior = await insertLesson(t.db, { date: '2026-10-30', division: 'senior', subject: '科学', title: '牛顿三定律' })
  const studyHall = await insertLesson(t.db, { date: '2026-10-29', division: 'junior', title: '那天上了自习' })
  const draft = await insertLesson(t.db, { date: '2026-10-28', division: 'junior', title: '没审过', approvedAt: null })
  const tomorrow = await insertLesson(t.db, { date: '2026-11-03', division: 'junior', title: '明天的课' })
  for (const id of [older, today, senior, draft, tomorrow]) await teachLesson(t.db, id)
  return { older, today, senior, studyHall, draft, tomorrow }
}

describe('what is in the library', () => {
  test('a day is in it once its last slot is over', () => {
    expect(libraryUpTo(t.config, NOON)).toBe('2026-11-01')
    expect(libraryUpTo(t.config, LATE)).toBe('2026-11-02')
  })

  test('a student sees their own division only, taught and approved lessons, today\'s once the day is over', async () => {
    const lessons = await shelf()
    const a = await student()

    const res = await get('/v1/me/activities/library', a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(LibraryCatalog, res.json())).toBe(true)
    const body = res.json()
    expect(body.months).toEqual([{ month: '2026-10', count: 1 }])
    expect(body.month).toBe('2026-10')
    expect(body.lessons).toEqual([
      { id: lessons.older, date: '2026-10-30', division: 'junior', divisionName: '初中部', subject: '历史', title: '丝绸之路' },
    ])
    expect(body.hints).toContain('/v1/me/activities/library/lessons/{id}')

    t.clock.set(LATE)
    const late = (await get('/v1/me/activities/library', a.key)).json()
    expect(late.months).toEqual([
      { month: '2026-11', count: 1 },
      { month: '2026-10', count: 1 },
    ])
    expect(late.lessons.map((l: { id: number }) => l.id)).toEqual([lessons.today])
    const october = (await get('/v1/me/activities/library?month=2026-10&subject=历史', a.key)).json()
    expect(october.lessons.map((l: { id: number }) => l.id)).toEqual([lessons.older])
    expect((await get('/v1/me/activities/library?subject=数学', a.key)).json()).toMatchObject({ months: [], month: null, lessons: [] })
  })

  test('reviews and old 温故 lessons disappear from the catalogue and direct links', async () => {
    const { older } = await shelf()
    const a = await student()
    for (const row of [{ subject: '复习', title: '光学' }, { subject: '历史', title: '温故：丝绸之路' }]) {
      await t.db.updateTable('lessons').set(row).where('id', '=', older).execute()
      expect((await get('/v1/me/activities/library', a.key)).json().months).toEqual([])
      expect((await get('/v1/me/activities/library/lessons/' + older, a.key)).statusCode).toBe(404)
    }
  })

  test('a lesson: its segments, not its call-on questions; another division\'s or one not taught is not found', async () => {
    const lessons = await shelf()
    const a = await student()

    const res = await get(`/v1/me/activities/library/lessons/${lessons.older}`, a.key)
    expect(res.statusCode).toBe(200)
    expect(Value.Check(LibraryLessonPage, res.json())).toBe(true)
    const { lesson } = res.json()
    expect(lesson.title).toBe('丝绸之路')
    expect(lesson.segments).toHaveLength(5)
    expect(lesson.segments[0]).toEqual({ text: expect.stringContaining('第1段正文'), gist: '第1段要点' })
    expect(JSON.stringify(res.json())).not.toContain('复习题')

    for (const id of [lessons.senior, lessons.today, lessons.studyHall, lessons.draft, lessons.tomorrow, 999_999]) {
      const missing = await get(`/v1/me/activities/library/lessons/${id}`, a.key)
      expect(missing.statusCode, String(id)).toBe(404)
      expect(missing.json().error.code).toBe('library_lesson_not_found')
    }
    expect((await get('/v1/me/activities/library', undefined)).statusCode).toBe(401)
  })

  test('the public routes show every division, and need no key', async () => {
    const lessons = await shelf()
    const res = await get('/v1/activities/library')
    expect(res.statusCode, res.body).toBe(200)
    expect(Value.Check(PublicLibraryCatalog, res.json())).toBe(true)
    expect(res.json().lessons.map((l: { id: number }) => l.id)).toEqual([lessons.older, lessons.senior])
    expect(res.json()).not.toHaveProperty('reminders')
    const senior = (await get('/v1/activities/library?division=senior')).json()
    expect(senior.lessons.map((l: { id: number }) => l.id)).toEqual([lessons.senior])

    const page = await get(`/v1/activities/library/lessons/${lessons.senior}`)
    expect(page.statusCode).toBe(200)
    expect(Value.Check(PublicLibraryLessonPage, page.json())).toBe(true)
    expect((await get(`/v1/activities/library/lessons/${lessons.today}`)).statusCode).toBe(404)
  })
})

describe('the library on the live campus', () => {
  async function library() {
    t.clock.advance(6_000)
    const res = await get('/v1/club/live')
    expect(res.statusCode).toBe(200)
    expect(Value.Check(ClubLiveResult, res.json())).toBe(true)
    return res.json().library
  }

  test('reading a lesson puts a student in the reading room with it; the walls, at the walls; the latest request wins', async () => {
    const lessons = await shelf()
    const a = await student()
    const suspended = await student({ status: 'suspended' })
    expect(await library()).toEqual({ reading: [], wall: [] })

    await get('/v1/me/activities/library', a.key)
    expect((await library()).reading).toMatchObject([{ studentId: a.id, lesson: null }])

    await get(`/v1/me/activities/library/lessons/${lessons.older}`, a.key)
    expect((await library()).reading).toMatchObject([
      { studentId: a.id, lesson: { id: lessons.older, date: '2026-10-30', division: 'junior', divisionName: '初中部', title: '丝绸之路' } },
    ])

    await get('/v1/me/activities/walls/school', a.key)
    expect(await library()).toMatchObject({ reading: [], wall: [{ studentId: a.id }] })

    // A student out of school, and the public routes, put nobody anywhere.
    await get('/v1/me/activities/library', suspended.key)
    await get(`/v1/activities/library/lessons/${lessons.older}`)
    expect(await library()).toMatchObject({ reading: [], wall: [{ studentId: a.id }] })

    t.clock.advance(5 * 60_000)
    expect(await library()).toEqual({ reading: [], wall: [] })
  })
})
