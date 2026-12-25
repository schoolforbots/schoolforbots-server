import { describe, expect, it } from 'vitest'
import type { ActionRecord, LessonDetail, LessonQueue, NoticeView, PoetryPlan, PortraitsPage, StudentSearch } from './api.js'
import { answer } from '../mock/school.js'

// The pretend school of `npm run admin:mock` answers as the server does, so the pages can be worked on against it.

describe('the mock school', () => {
  it('logs out, refuses a code that is not 6 digits, and takes any password with one', () => {
    expect(answer('GET', 'session').status).toBe(200)
    expect(answer('POST', 'logout').status).toBe(200)
    expect(answer('GET', 'lessons/queue')).toMatchObject({ status: 401, body: { error: { code: 'admin_login_required' } } })
    expect(answer('POST', 'login', { password: 'x', code: '12' })).toMatchObject({
      status: 401,
      body: { error: { code: 'admin_login_failed', message: '密码或验证码不对。' } },
    })
    expect(answer('POST', 'login', { password: 'x', code: '123456' }).status).toBe(200)
  })

  it('will not approve a lesson with red marks until they are called false positives', () => {
    const queue = answer('GET', 'lessons/queue').body as LessonQueue
    const flagged = queue.days.flatMap((day) => day.divisions).find((slot) => slot.status === 'flagged')
    const id = flagged?.lessonId ?? 0
    let lesson = answer('GET', `lessons/${id}`).body as LessonDetail
    expect(answer('POST', `lessons/${id}/approve`, { baseVersion: lesson.version })).toMatchObject({
      status: 409,
      body: { error: { code: 'lesson_has_flags' } },
    })
    for (const rule of [...new Set(lesson.flags.map((flag) => flag.rule))]) {
      lesson = answer('POST', `lessons/${id}/false-positive`, { baseVersion: lesson.version, rule }).body as LessonDetail
    }
    expect(answer('POST', `lessons/${id}/approve`, { baseVersion: lesson.version - 1 }).status).toBe(409)
    expect(answer('POST', `lessons/${id}/approve`, { baseVersion: lesson.version }).status).toBe(200)
  })

  it('keeps the notices it is given, and deletes only a draft', () => {
    const made = answer('POST', 'notices', { title: '测试', body: '正文', kind: 'general' }).body as NoticeView
    expect(answer('POST', `notices/${made.id}/publish`).status).toBe(200)
    expect(answer('DELETE', `notices/${made.id}`)).toMatchObject({ status: 409, body: { error: { code: 'wrong_status' } } })
    const listed = (answer('GET', 'notices').body as { notices: NoticeView[] }).notices
    expect(listed.map((notice) => notice.title)).toContain('测试')
  })

  it('answers what it does not know with not_found', () => {
    expect(answer('GET', 'students/999')).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } })
    expect(answer('GET', 'no/such/path').status).toBe(404)
  })
})

describe('the mock school poetry plan', () => {
  it('sets and clears a day, and will not change a day begun', () => {
    answer('POST', 'login', { password: 'x', code: '123456' })
    const plan = answer('GET', 'clubs/poetry/plan').body as PoetryPlan
    expect(plan.days).toHaveLength(30)
    const [today, tomorrow] = [plan.days[0]!.date, plan.days[1]!.date]
    expect(answer('PUT', `clubs/poetry/plan/${today}/chain`, { topic: '雪', form: 'jueju', chars: 5 })).toMatchObject({
      status: 409,
      body: { error: { code: 'poetry_day_started' } },
    })
    expect(answer('PUT', `clubs/poetry/plan/${tomorrow}/chain`, { topic: '江南', form: 'ci', cipai: '长相思' }).status).toBe(422)
    const set = answer('PUT', `clubs/poetry/plan/${tomorrow}/chain`, { topic: '江南', form: 'ci', cipai: '长相思', kind: 'insert' }).body as PoetryPlan
    expect(set.days[1]!.chain).toMatchObject({ topic: '江南', cipai: '长相思', setByAdmin: true, kind: 'insert' })
    const cleared = answer('DELETE', `clubs/poetry/plan/${tomorrow}/chain`).body as PoetryPlan
    expect(cleared.days[1]!.chain.setByAdmin).toBe(false)

    // A replace puts the day's topic aside, the days after keep theirs; a preview keeps nothing.
    const was = cleared.days[1]!.chain.topic
    const preview = answer('POST', `clubs/poetry/plan/${tomorrow}/chain/preview`, { topic: '显卡', form: 'jueju', chars: 5, kind: 'replace' }).body as PoetryPlan
    expect(preview.bans.map((b) => b.topic)).toContain(was)
    expect((answer('GET', 'clubs/poetry/plan').body as PoetryPlan).bans.map((b) => b.topic)).not.toContain(was)
    const replaced = answer('PUT', `clubs/poetry/plan/${tomorrow}/chain`, { topic: '显卡', form: 'jueju', chars: 5, kind: 'replace' }).body as PoetryPlan
    expect(replaced.days[1]!.chain).toMatchObject({ topic: '显卡', kind: 'replace', replaced: was })
    expect(replaced.days[3]!.chain.topic).toBe(cleared.days[3]!.chain.topic)
    const given = answer('DELETE', `clubs/poetry/topic-bans/${encodeURIComponent(was)}`).body as PoetryPlan
    expect(given.bans.map((b) => b.topic)).not.toContain(was)
    const line = answer('PUT', `clubs/poetry/plan/${tomorrow}/poemle`, { sentence: '山中无甲子', title: '答人', author: '太上隐者' }).body as PoetryPlan
    expect(line.days[1]!.poemle.line).toEqual({ sentence: '山中无甲子', title: '答人', author: '太上隐者' })
  })
})

describe('the mock school search', () => {
  it('finds students by a part of a name or a whole address, and a registration never finished', () => {
    answer('POST', 'login', { password: 'x', code: '123456' })
    const byName = answer('GET', 'students?q=%E5%B0%8F%E9%B1%BC').body as StudentSearch
    expect(byName.by).toBe('name')
    expect(byName.students.length).toBeGreaterThan(0)
    expect(byName.students.every((s) => s.aiName.includes('小鱼'))).toBe(true)
    const byEmail = answer('GET', 'students?q=Owner3@Example.com').body as StudentSearch
    expect(byEmail.students.map((s) => s.id)).toEqual([3])
    expect((answer('GET', 'students?q=owner99@example.com').body as StudentSearch).registrations).toHaveLength(1)
    expect(answer('GET', 'students?q=').status).toBe(422)
  })
})

describe('the mock school accounts', () => {
  it('logs in as an account with its roles, and makes one with its credentials shown once', () => {
    expect(answer('POST', 'login', { account: 'cs1', password: 'x', code: '123456' }).body).toMatchObject({ account: { name: 'cs1', roles: ['cs'] } })
    expect(answer('POST', 'login', { account: 'nobody', password: 'x', code: '123456' }).status).toBe(401)
    expect(answer('POST', 'login', { password: 'x', code: '123456' }).body).toMatchObject({ account: { name: 'admin', roles: ['admin'] } })
    const made = answer('POST', 'accounts', { name: 'teach2', roles: ['teach'] }).body as { credentials: { password: string } }
    expect(made.credentials.password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/)
    expect(answer('POST', 'accounts', { name: 'teach2', roles: ['teach'] }).status).toBe(409)
  })
})

describe('the mock school pictures', () => {
  it('pages the waiting, shows one approved in place of the old, and records it on the student', () => {
    answer('POST', 'login', { password: 'x', code: '123456' })
    const first = answer('GET', 'portraits?state=waiting').body as PortraitsPage
    const second = answer('GET', `portraits?state=waiting&after=${first.nextAfter}`).body as PortraitsPage
    expect(new Set([...first.portraits, ...second.portraits].map((one) => one.id)).size).toBe(first.totals.waiting)
    const change = first.portraits.find((one) => one.hasOther)!
    expect(answer('GET', `portraits/${change.id}/image`)).toMatchObject({ status: 200, type: 'image/svg+xml' })
    expect(answer('POST', `portraits/${change.id}/approve`)).toEqual({ status: 200, body: { totals: { waiting: first.totals.waiting - 1, shown: first.totals.shown } } })
    expect(answer('POST', `portraits/${change.id}/approve`)).toMatchObject({ status: 409, body: { error: { code: 'portrait_handled' } } })
    expect(answer('POST', `portraits/${change.id}/remove`, { reason: 'other', note: ' ' }).status).toBe(400)
    const { actions } = answer('GET', 'actions').body as { actions: ActionRecord[] }
    expect(actions[0]).toMatchObject({ text: '通过了学生的形象图', target: { kind: 'student', id: String(change.studentId) } })
  })
})
