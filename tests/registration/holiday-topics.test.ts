import { afterEach, expect, test } from 'vitest'
import { approve, saveDraft } from '../../src/lessons/store.js'
import type { LessonContent } from '../../src/shared/schema.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'

// The answers anyone can read, over a holiday added to and taken from the calendar while the back office takes away a
// topic given for one of its days: what a visitor sees follows the calendar alone. Monday 2026-11-23, noon.
const MON = '2026-11-23'
const TUE = '2026-11-24'
const WED = '2026-11-25'
const THU = '2026-11-26'
const TOPIC = '还没公开的题目'
const DRAFT = '还没审过的标题'

let t: Awaited<ReturnType<typeof buildAdminTestApp>>
afterEach(async () => {
  await t.destroy()
})

const lesson = (title: string): LessonContent => ({
  title,
  subject: '数学',
  segments: Array.from({ length: 5 }, (_, i) => ({ text: `第${i + 1}段讲稿`, gist: `第${i + 1}段要点` })),
  callOnQuestions: { review: '光从空气进到水里会怎样？', extension: '筷子放进水里为什么看起来弯了？' },
})

test('taking a topic away in a holiday shows nowhere in public, then or when the holiday is taken back', async () => {
  t = await buildAdminTestApp({ now: new Date(`${MON}T12:00:00+08:00`) })
  const cookie = await t.session()
  const store = { db: t.db, clock: t.clock, moderator: t.moderator }
  const topic = (value: string | null, revision: string) =>
    t.app.inject({
      method: 'PUT', url: t.url(`api/topics/${WED}/primary`), payload: { topic: value },
      headers: { ...CSRF, cookie, 'x-admin-school-date': MON, 'x-admin-lesson-revision': revision },
    })
  /** The three public answers, as sent. */
  async function visitor() {
    const seen: Record<string, string> = {}
    for (const path of ['next-school-day', 'timetable', 'school-calendar']) {
      const res = await t.app.inject({ method: 'GET', url: `/v1/${path}` })
      expect(res.statusCode).toBe(200)
      expect(res.body).not.toMatch(new RegExp(`${TOPIC}|${DRAFT}|lessonDay|topic|slotRevision`))
      seen[path] = res.body
    }
    return seen
  }
  /** The kind of each of the first days of the timetable, and what its first division is to learn. */
  const days = (seen: Record<string, string>) =>
    (JSON.parse(seen.timetable!).days as { date: string; kind: string; divisions: { subject: string | null; title: string | null }[] }[])
      .slice(0, 4)
      .map((d) => [d.date, d.kind, d.divisions[0]?.title ?? null])

  const { lessonId } = await saveDraft(store, { date: TUE, division: 'primary' }, lesson('光的折射'), { source: 'api', change: 'generate' })
  await approve(store, lessonId, 1)
  await saveDraft(store, { date: THU, division: 'primary' }, lesson(DRAFT), { source: 'api', change: 'generate' })
  expect((await topic(TOPIC, '0')).statusCode).toBe(200)

  const term = await visitor()
  expect(days(term)).toEqual([[MON, 'lesson', null], [TUE, 'lesson', '光的折射'], [WED, 'lesson', null], [THU, 'lesson', null]])

  t.config.calendar = { breaks: [{ from: WED, reopensOn: '2026-11-30', name: '临时放假' }] }
  const holiday = await visitor()
  expect(days(holiday)).toEqual([[MON, 'lesson', null], [TUE, 'lesson', '光的折射'], [WED, 'holiday', null], [THU, 'holiday', null]])
  expect(holiday['school-calendar']).toContain('临时放假')

  expect((await topic(null, '1')).statusCode).toBe(200)
  expect(await visitor()).toEqual(holiday)

  t.config.calendar = undefined
  expect(await visitor()).toEqual(term)
})
