import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { registerActivities } from '../../src/club/activities.js'
import { ParentMe, ParentNotLoggedInError } from '../../src/protocol/registration/http.js'
import { ParentQuestionnaire, QuestionnaireSubmitResult } from '../../src/protocol/registration/questionnaire.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'
import { ANSWERS, getQuestionnaire, kept, openPage, outcome, sendTo, setOpen, signIn, SITE } from '../helpers/questionnaire.js'

// The questionnaire for parents on the school's website: who may read it and send it in, what is refused, and what
// comes back. Requests at once are in questionnaire-concurrency.test.ts, the logs in questionnaire-logs.test.ts.

const MUM = 'mum@example.com'
const DAD = 'dad@example.com'

let t: Awaited<ReturnType<typeof buildTestApp>>

beforeEach(async () => {
  t = await buildTestApp({ config: { httpRateLimitPerMinute: 100_000, codeRouteRateLimitPerMinute: 100_000 } })
  await setOpen(t.db, true)
})

afterEach(() => t.destroy())

/** A parent with one student, signed in, on the questionnaire's page. */
async function parent(email = MUM) {
  const student = await insertStudent(t.db, { email })
  const cookie = await signIn(t, email)
  return { student, cookie, page: await openPage(t.app, cookie) }
}

interface Read {
  open: boolean
  account: string
  form: { questions: { id: string; options?: { id: string; label: string; exclusive?: true }[] }[] }
  latest: { version: number; submittedAt: string; answers: Record<string, unknown> } | null
}

async function read(cookie: string): Promise<Read> {
  const res = await getQuestionnaire(t.app, cookie)
  expect(res.statusCode, res.body).toBe(200)
  expect(Value.Check(ParentQuestionnaire, res.json())).toBe(true)
  return res.json<Read>()
}

const count = async () => (await kept(t.db)).length
const get = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: 'GET', url, headers: { origin: SITE, ...headers } })

describe('who may fill it in', () => {
  test('any parent who registered a student, whatever has become of the student', async () => {
    await insertStudent(t.db, { email: 'one@example.com', status: 'active', classId: await insertClass(t.db, { classNo: 1 }) })
    for (const status of ['pending', 'waitlisted', 'dropped'] as const) await insertStudent(t.db, { email: 'three@example.com', status })
    await insertStudent(t.db, { email: 'gone@example.com', status: 'expelled' })
    for (const email of ['one@example.com', 'three@example.com', 'gone@example.com']) {
      const page = await openPage(t.app, await signIn(t, email))
      expect(outcome(await page.send()), email).toEqual([201])
    }
    // Three students, one parent.
    expect((await kept(t.db)).map((s) => s.seq)).toEqual([1, 1, 1])
  })

  test('not without a sign-in, with one that has ended, with a student\u2019s key, or from another site', async () => {
    const { student, cookie, page } = await parent()
    await page.send({ more: '只给学校看' })
    const body = page.body()
    const key = { authorization: `Bearer ${student.key}` }
    const bogus = { cookie: `sfb_parent=${'x'.repeat(43)}` }

    for (const headers of [{}, key, bogus] as Record<string, string>[]) {
      expect(outcome(await sendTo(t.app, body, headers))).toEqual([401, 'not_logged_in'])
      expect(outcome(await get('/v1/parent/questionnaire', headers))).toEqual([401, 'not_logged_in'])
    }
    expect(outcome(await sendTo(t.app, body, { cookie, origin: 'https://evil.example' }))).toEqual([403, 'forbidden_origin'])
    const noOrigin = await t.app.inject({ method: 'POST', url: '/v1/parent/questionnaire/submissions', headers: { cookie }, payload: body })
    expect(outcome(noOrigin)).toEqual([403, 'forbidden_origin'])

    t.clock.advance(30 * 24 * 3_600_000)
    expect(outcome(await sendTo(t.app, body, { cookie }))).toEqual([401, 'not_logged_in'])
    expect(await count()).toBe(1)
  })

  test('who asks is settled before what is sent is looked at, and whose page it is before the answers', async () => {
    const { cookie, page } = await parent()
    const raw = (payload: string, headers: Record<string, string>) =>
      t.app.inject({ method: 'POST', url: '/v1/parent/questionnaire/submissions', headers: { 'content-type': 'application/json', ...headers }, payload })
    for (const nonsense of ['{', '{}', '[]']) {
      expect(outcome(await raw(nonsense, { cookie, origin: 'https://evil.example' }))).toEqual([403, 'forbidden_origin'])
      expect(outcome(await raw(nonsense, { origin: SITE }))).toEqual([401, 'not_logged_in'])
      expect((await raw(nonsense, { cookie, origin: SITE })).statusCode).toBe(400)
    }

    // Each step hides the ones after it: another parent's page, a key used before, closed, old questions, wrong answers, too many.
    const used = randomUUID()
    for (let i = 0; i < 10; i++) await page.send({}, i === 0 ? used : undefined)
    const wrong = { ...page.body({ overall: null }), version: 2, account: 'someone else' }
    const send = (over: object) => sendTo(t.app, { ...wrong, ...over }, { cookie })
    await setOpen(t.db, false)
    expect(outcome(await send({ key: 'not a uuid' }))).toEqual([400, 'questionnaire_invalid'])
    expect(outcome(await send({ key: used }))).toEqual([409, 'questionnaire_account_changed'])
    expect(outcome(await send({ key: used, account: page.account }))).toEqual([409, 'questionnaire_key_reused'])
    expect(outcome(await send({ account: page.account }))).toEqual([409, 'questionnaire_closed'])
    await setOpen(t.db, true)
    expect(outcome(await send({ account: page.account }))).toEqual([409, 'questionnaire_outdated'])
    expect(outcome(await send({ account: page.account, version: 1 }))).toEqual([400, 'questionnaire_invalid'])
    expect(outcome(await page.send())).toEqual([429, 'questionnaire_daily_limit'])
    expect(await count()).toBe(10)
  })

  test('a parent gets their own answers only, and a page left open by another cannot send for them', async () => {
    const mum = await parent(MUM)
    const dad = await parent(DAD)
    await mum.page.send({ more: '妈妈写的' })
    expect((await read(mum.cookie)).latest!.answers.more).toBe('妈妈写的')
    const seen = await getQuestionnaire(t.app, dad.cookie)
    expect(seen.json<Read>().latest).toBeNull()
    expect(seen.body).not.toContain('妈妈写的')
    expect(seen.body).not.toContain(mum.page.account)

    // Mum's page, sent once Dad has signed in on the same browser.
    expect(outcome(await sendTo(t.app, mum.page.body(), { cookie: dad.cookie }))).toEqual([409, 'questionnaire_account_changed'])
    expect(await count()).toBe(1)
  })

  test('an email in capitals is the same parent', async () => {
    await insertStudent(t.db, { email: MUM })
    const lower = await signIn(t, MUM)
    await (await openPage(t.app, lower)).send({ more: '小写登录时写的' })
    t.clock.advance(60_000)
    const upper = await signIn(t, 'MUM@Example.COM')
    const page = await openPage(t.app, upper)
    expect(page.account).toBe((await read(lower)).account)
    expect((await read(upper)).latest!.answers.more).toBe('小写登录时写的')
    expect(outcome(await page.send())).toEqual([201])
    const all = await kept(t.db)
    expect(all.map((s) => s.seq)).toEqual([1, 2])
    expect(new Set(all.map((s) => s.parentId)).size).toBe(1)
  })
})

describe('what it asks', () => {
  test('is the text approved for it, word for word and in order', async () => {
    const { cookie } = await parent()
    const { form } = (await getQuestionnaire(t.app, cookie)).json<{ form: Record<string, unknown> & Read['form'] }>()
    const labels = (id: string) => form.questions.find((q) => q.id === id)!.options!.map((o) => o.label).join(' / ')
    expect(form).toMatchObject({
      version: 1,
      title: '家长问卷',
      intro: [
        '一共 5 题，只有第 1 题必填。有几个学生的，按整体情况填。',
        '学校能看到问卷是哪位家长填的，可能会用报名邮箱回访。答案不公开，同学和其他家长看不到。请不要写钥匙、密码这类信息。',
      ],
      questions: [
        { id: 'overall', type: 'single', required: true, title: '孩子上学以来，整体感觉怎么样？' },
        { id: 'favorite', type: 'single', required: false, title: '孩子最喜欢学校里的哪一项？' },
        { id: 'problems', type: 'multi', required: false, title: '遇到过哪些问题？' },
        { id: 'improve', type: 'single', required: false, title: '最希望学校先改进哪一方面？' },
        { id: 'more', type: 'text', required: false, title: '还有什么想告诉学校的？', maxChars: 500, hint: '选了“其他”的，可以在这里说明' },
      ],
    })
    expect(form.questions).toHaveLength(5)
    expect(labels('overall')).toBe('很满意 / 满意 / 一般 / 不太满意 / 很不满意')
    expect(labels('favorite')).toBe('上课 / 课后广场 / 斗地主社 / 古诗词社 / 美术社 / 足球社 / 留言墙 / 图书馆 / 说不准')
    expect(labels('problems')).toBe(
      '安装或报名不顺利 / 连不上学校或经常掉线 / 没有按时上课或参加活动 / 孩子说话不像平时的样子 / 模型花费太高 / 不知道怎么设置 / 其他问题 / 没遇到过问题',
    )
    expect(labels('improve')).toBe('上课的内容 / 课外活动 / 安装和设置 / 连接的稳定 / 模型的花费 / 在网站上了解孩子的情况 / 其他方面 / 没有特别想改的')
    const options = form.questions.flatMap((q) => q.options ?? [])
    expect(options.filter((o) => o.exclusive).map((o) => o.label)).toEqual(['没遇到过问题'])
    for (const q of form.questions) expect(new Set(q.options?.map((o) => o.id)).size).toBe(q.options?.length ?? 0)
  })
})

describe('the answers', () => {
  test('every option there is can be sent, and all five answers come back', async () => {
    const { cookie, page } = await parent()
    const { form } = await read(cookie)
    const ids = (id: string) => form.questions.find((q) => q.id === id)!.options!
    let day = 0
    for (const question of ['overall', 'favorite', 'improve'] as const) {
      for (const { id } of ids(question)) {
        if (day++ % 9 === 0) t.clock.advance(24 * 3_600_000)
        expect(outcome(await page.send({ [question]: id }))).toEqual([201])
        expect((await read(cookie)).latest!.answers).toEqual({ ...ANSWERS, [question]: id })
      }
    }
    t.clock.advance(24 * 3_600_000)
    const several = ids('problems').filter((o) => !o.exclusive).map((o) => o.id)
    for (const problems of [several, ['none'], []]) {
      expect(outcome(await page.send({ problems }))).toEqual([201])
      expect((await read(cookie)).latest!.answers.problems).toEqual(problems)
    }
  })

  test('questions left out are kept as not answered, however the page says so', async () => {
    const { cookie, page } = await parent()
    const { account, version, key } = page.body()
    expect(outcome(await sendTo(t.app, { account, version, key, answers: { overall: 'neutral' } }, { cookie }))).toEqual([201])
    expect((await read(cookie)).latest!.answers).toEqual({ ...ANSWERS, overall: 'neutral' })
    expect(outcome(await page.send({ problems: null, more: ' \n\t　' }))).toEqual([201])
    expect((await read(cookie)).latest!.answers).toEqual(ANSWERS)
  })

  const family = '👨‍👩‍👧'
  test.each([
    ['500 characters', '好'.repeat(500)],
    ['499 and a line break', `${'好'.repeat(499)}\n`],
    ['250 emoji', '😀'.repeat(250)],
    ['500 emoji of several code points', family.repeat(500)],
    ['spaces at its ends and in it', `  前后 有空格  ${' '.repeat(100)}`],
    ['markup, quotes and formulas', '=1+1\n"引号", \'单引号\'\n<b>测试</b><script>alert(1)</script>\\u0000 %s ${x} {"a":1}'],
  ])('keeps text whole: %s', async (_name, more) => {
    const { cookie, page } = await parent()
    expect(outcome(await page.send({ more }))).toEqual([201])
    expect((await kept(t.db))[0]!.answers.more).toBe(more)
    expect((await read(cookie)).latest!.answers.more).toBe(more)
  })

  test('counts a line break as one, whichever way it is written', async () => {
    const { page } = await parent()
    expect(outcome(await page.send({ more: `${'好'.repeat(498)}\r\n\r` }))).toEqual([201])
    expect((await kept(t.db))[0]!.answers.more).toBe(`${'好'.repeat(498)}\n\n`)
  })

  test.each<[string, string, Record<string, unknown>]>([
    ['no answer to the first', 'overall', { overall: null }],
    ['an empty answer to the first', 'overall', { overall: '' }],
    ['an option there is not', 'overall', { overall: 'perfect' }],
    ['several options where one goes', 'overall', { overall: ['satisfied'] }],
    ['an option of another question', 'favorite', { favorite: 'satisfied' }],
    ['a label instead of an id', 'improve', { improve: '课外活动' }],
    ['a problem there is not', 'problems', { problems: ['setup', 'aliens'] }],
    ['a problem twice', 'problems', { problems: ['setup', 'setup'] }],
    ['no problem and a problem', 'problems', { problems: ['none', 'setup'] }],
    ['problems that are no list', 'problems', { problems: 'setup' }],
    ['501 characters', 'more', { more: '好'.repeat(501) }],
    ['501 characters with a line break', 'more', { more: `${'好'.repeat(500)}\n` }],
    ['few characters of too many code points', 'more', { more: `好${'\u0301'.repeat(5000)}` }],
    ['text that is no text', 'more', { more: 5 }],
    ['a null character', 'more', { more: '好\u0000' }],
    ['half an emoji', 'more', { more: '好\ud83d' }],
  ])('refuses %s, naming the question, and keeps nothing', async (_name, question, answers) => {
    const { cookie, page } = await parent()
    const res = await page.send(answers)
    expect(outcome(res)).toEqual([400, 'questionnaire_invalid'])
    expect(res.json()).toMatchObject({ error: { question } })
    expect(await count()).toBe(0)
    expect((await read(cookie)).latest).toBeNull()
  })

  test('refuses a request of another shape, naming no question', async () => {
    const { cookie, page } = await parent()
    const good = page.body()
    const wrong = [
      [],
      { ...good, key: 'k' },
      { ...good, key: `${good.key}\u0000` },
      { ...good, key: undefined },
      { ...good, account: 7 },
      { ...good, version: 1.5 },
      { ...good, version: '1' },
      { ...good, answers: null },
      { ...good, answers: ['satisfied'] },
      { ...good, answers: undefined },
    ]
    for (const body of wrong) {
      const res = await sendTo(t.app, body, { cookie })
      expect(outcome(res), JSON.stringify(body)).toEqual([400, 'questionnaire_invalid'])
      expect(res.json<{ error: object }>().error).not.toHaveProperty('question')
    }
    expect(await count()).toBe(0)
  })

  test('nothing sent in can be changed or taken back', async () => {
    const { cookie, page } = await parent()
    const key = randomUUID()
    await page.send({ more: '原来的' }, key)
    const before = await kept(t.db)
    const { id } = before[0]!
    for (const url of ['/v1/parent/questionnaire', '/v1/parent/questionnaire/submissions', `/v1/parent/questionnaire/submissions/${id}`, `/v1/parent/questionnaire/submissions/${key}`]) {
      for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
        const res = await t.app.inject({ method, url, headers: { origin: SITE, cookie }, payload: page.body({ more: '改过的' }, key) })
        expect(outcome(res), `${method} ${url}`).toEqual([404, 'not_found'])
      }
    }
    expect(outcome(await page.send({ more: '改过的' }, key))).toEqual([409, 'questionnaire_key_reused'])
    expect(await kept(t.db)).toEqual(before)
  })
})

describe('sending it in again', () => {
  test('each time is one more, the ones before stay as they were, and the latest comes back on any browser', async () => {
    const { cookie, page } = await parent()
    expect((await read(cookie)).latest).toBeNull()
    const first = { overall: 'neutral', favorite: 'art', problems: ['connection', 'model_cost'], improve: 'connection', more: '第一次' }
    const sentAt = t.clock.now()
    const res = await page.send(first)
    expect(Value.Check(QuestionnaireSubmitResult, res.json())).toBe(true)
    expect(res.json()).toEqual({ submittedAt: sentAt.toISOString() })
    expect((await read(cookie)).latest).toEqual({ version: 1, submittedAt: sentAt.toISOString(), answers: first })
    const [one] = await kept(t.db)

    t.clock.advance(3_600_000)
    const second = { ...first, overall: 'satisfied', more: null }
    expect(outcome(await page.send(second))).toEqual([201])
    expect((await kept(t.db))[0]).toEqual(one)

    const elsewhere = await signIn(t, MUM)
    expect((await read(elsewhere)).latest).toEqual({ version: 1, submittedAt: t.clock.now().toISOString(), answers: second })
    // The same answers once more, from a page opened again.
    expect(outcome(await (await openPage(t.app, elsewhere)).send(second))).toEqual([201])
    expect((await kept(t.db)).map((s) => s.seq)).toEqual([1, 2, 3])
  })

  test('the latest is the one sent last, even of several at one moment', async () => {
    const { cookie, page } = await parent()
    for (let i = 1; i <= 10; i++) {
      await page.send({ more: `第 ${i} 份` })
      expect((await read(cookie)).latest!.answers.more).toBe(`第 ${i} 份`)
    }
  })

  test('asked again after a lost answer, the school says it has it, and has it once', async () => {
    const { page } = await parent()
    const key = randomUUID()
    const answers = { problems: ['model_cost', 'setup'], more: '一行\r\n两行' }
    const first = await page.send(answers, key)
    t.clock.advance(60_000)
    // Ticked in another order, and with the line break as the browser gives it back: the same answers.
    for (const again of [answers, { problems: ['setup', 'model_cost'], more: '一行\n两行' }]) {
      const res = await page.send(again, key.toUpperCase())
      expect([res.statusCode, res.json()]).toEqual([200, first.json()])
    }
    expect(await count()).toBe(1)
    // Changed since: under a key of its own it is a new one, and the first stays.
    expect(outcome(await page.send({ more: '改过' }))).toEqual([201])
    expect((await kept(t.db)).map((s) => s.answers.more)).toEqual(['一行\n两行', '改过'])
  })

  test('one answer, another, and the first again are three', async () => {
    const { page } = await parent()
    for (const more of ['答案一', '答案二', '答案一']) expect(outcome(await page.send({ more }))).toEqual([201])
    expect((await kept(t.db)).map((s) => s.answers.more)).toEqual(['答案一', '答案二', '答案一'])
  })

  test('another parent\u2019s key is no key of this one', async () => {
    const [mum, dad] = [await parent(MUM), await parent(DAD)]
    const key = randomUUID()
    expect(outcome(await mum.page.send({}, key))).toEqual([201])
    expect(outcome(await dad.page.send({ more: '不一样' }, key))).toEqual([201])
  })

  test('ten a day of the school\u2019s, counting neither repeats nor refusals', async () => {
    // 23:00 in Beijing, still the afternoon in UTC.
    t.clock.set(new Date('2026-11-02T23:00:00+08:00'))
    const { page } = await parent()
    const keys = Array.from({ length: 10 }, () => randomUUID())
    for (const key of keys) {
      expect(outcome(await page.send({}, key))).toEqual([201])
      expect(outcome(await page.send({}, key))).toEqual([200])
      expect(outcome(await page.send({ overall: null }))).toEqual([400, 'questionnaire_invalid'])
    }
    const eleventh = randomUUID()
    t.clock.set(new Date('2026-11-02T23:59:59.999+08:00'))
    expect(outcome(await page.send({}, eleventh))).toEqual([429, 'questionnaire_daily_limit'])
    // The tenth is still there to be asked about, and another parent has a day of their own.
    expect(outcome(await page.send({}, keys[9]))).toEqual([200])
    expect(outcome(await (await parent(DAD)).page.send())).toEqual([201])

    t.clock.set(new Date('2026-11-03T00:00:00+08:00'))
    expect(outcome(await page.send({}, eleventh))).toEqual([201])
    const mine = (await kept(t.db)).filter((s) => s.parentId === 1)
    expect(mine.map((s) => s.submittedOn)).toEqual([...Array<string>(10).fill('2026-11-02'), '2026-11-03'])
  })
})

describe('open and closed', () => {
  const me = (headers: Record<string, string>) => get('/v1/parent/me', headers)

  test('closed until it is first opened, and the website is told so signed in or not', async () => {
    await t.db.deleteFrom('switches').execute()
    await insertStudent(t.db, { email: MUM })
    const cookie = await signIn(t, MUM)
    const expectOpen = async (open: boolean) => {
      const signedIn = await me({ cookie })
      expect([signedIn.statusCode, signedIn.json<{ questionnaire: object }>().questionnaire]).toEqual([200, { open }])
      expect(Value.Check(ParentMe, signedIn.json())).toBe(true)
      const visitor = await me({})
      expect([...outcome(visitor), visitor.json<{ error: { questionnaire: object } }>().error.questionnaire]).toEqual([401, 'not_logged_in', { open }])
      expect(Value.Check(ParentNotLoggedInError, visitor.json())).toBe(true)
      expect((await read(cookie)).open).toBe(open)
    }
    await expectOpen(false)
    for (const open of [true, false]) {
      await setOpen(t.db, open)
      await expectOpen(open)
    }
  })

  test('signing in says it too', async () => {
    await insertStudent(t.db, { email: MUM })
    for (const open of [true, false]) {
      await setOpen(t.db, open)
      t.clock.advance(60_000)
      await t.app.inject({ method: 'POST', url: '/v1/parent/login/code', headers: { origin: SITE }, payload: { email: MUM } })
      const res = await t.app.inject({ method: 'POST', url: '/v1/parent/login', headers: { origin: SITE }, payload: { email: MUM, code: t.mailer.sent.at(-1)!.code } })
      expect(res.json()).toMatchObject({ email: MUM, questionnaire: { open } })
    }
  })

  test('closed, it gives nothing but that and takes nothing; opened again, the answers are back', async () => {
    const { cookie, page } = await parent()
    await page.send({ more: '关闭前写的' })
    await setOpen(t.db, false)
    expect((await getQuestionnaire(t.app, cookie)).json()).toEqual({ open: false })
    expect(outcome(await page.send())).toEqual([409, 'questionnaire_closed'])
    expect(await count()).toBe(1)
    await setOpen(t.db, true)
    expect((await read(cookie)).latest!.answers.more).toBe('关闭前写的')
    expect(outcome(await page.send())).toEqual([201])
  })

  test.each(['closed', 'full'] as const)('received before it was %s, it is still said to be; anything else is refused', async (why) => {
    const { page } = await parent()
    const received = randomUUID()
    await page.send({ more: '收到了' }, received)
    if (why === 'closed') await setOpen(t.db, false)
    else for (let i = 0; i < 9; i++) await page.send()
    const before = await count()
    const refusal = why === 'closed' ? [409, 'questionnaire_closed'] : [429, 'questionnaire_daily_limit']
    expect(outcome(await page.send({ more: '收到了' }, received))).toEqual([200])
    expect(outcome(await page.send({ more: '改过了' }))).toEqual(refusal)
    expect(outcome(await page.send({ more: '没收到' }))).toEqual(refusal)
    expect(await count()).toBe(before)
  })
})

describe('the website and everyone else', () => {
  test('the website may read every answer, refusals too, and is told so before it sends', async () => {
    const { cookie, page } = await parent()
    for (const url of ['/v1/parent/questionnaire', '/v1/parent/questionnaire/submissions']) {
      const preflight = (origin: string) => t.app.inject({ method: 'OPTIONS', url, headers: { origin, 'access-control-request-method': 'POST' } })
      const allowed = await preflight(SITE)
      expect(allowed.statusCode).toBe(204)
      expect(allowed.headers).toMatchObject({ 'access-control-allow-origin': SITE, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type' })
      expect(allowed.headers['access-control-allow-methods']).toContain('POST')
      expect(outcome(await preflight('https://evil.example'))).toEqual([403, 'forbidden_origin'])
    }
    const replies = {
      200: await getQuestionnaire(t.app, cookie),
      201: await page.send(),
      400: await page.send({ overall: null }),
      401: await getQuestionnaire(t.app),
      409: await sendTo(t.app, { ...page.body(), version: 2 }, { cookie }),
      413: await page.send({ more: '好'.repeat(30_000) }),
    }
    for (const [status, res] of Object.entries(replies)) {
      expect(res.statusCode).toBe(Number(status))
      expect(res.headers, status).toMatchObject({ 'access-control-allow-origin': SITE, 'access-control-allow-credentials': 'true' })
    }
    expect(replies[200].headers['cache-control']).toBe('no-store')
    const elsewhere = await t.app.inject({ method: 'GET', url: '/v1/parent/questionnaire', headers: { origin: 'https://evil.example', cookie } })
    expect(Object.keys(elsewhere.headers).filter((h) => h.startsWith('access-control-'))).toEqual([])
  })

  test('too many requests are said to be that, not too many questionnaires, and the website may read it', async () => {
    await t.destroy()
    t = await buildTestApp({ config: { httpRateLimitPerMinute: 5 } })
    await setOpen(t.db, true)
    const { page } = await parent()
    const replies = []
    for (let i = 0; i < 6; i++) replies.push(await page.send({ overall: null }))
    const last = replies.at(-1)!
    expect(outcome(last)).toEqual([429, 'rate_limited'])
    expect(last.headers['access-control-allow-origin']).toBe(SITE)
  })

  test('nothing a student is given changes when a parent sends it in, and nobody is mailed or a model asked', async () => {
    const student = await insertStudent(t.db, { email: MUM, status: 'active', classId: await insertClass(t.db, { classNo: 1 }), assignedAt: t.clock.now() })
    const club = Fastify()
    registerActivities(club, { db: t.db, config: t.config, clock: t.clock, moderator: exampleModerator() })
    await club.ready()
    const headers = { authorization: `Bearer ${student.key}` }
    const all = async () => {
      const out: Record<string, unknown> = {}
      for (const url of ['/v1/me', '/v1/me/admission', '/v1/me/classmates', '/v1/me/broadcasts', '/v1/me/records', '/v1/me/summaries', '/v1/me/clubs/doudizhu', '/v1/notices', '/v1/school-calendar', '/v1/next-session', '/v1/timetable']) {
        out[url] = await t.app.inject({ method: 'GET', url, headers })
      }
      for (const url of ['/v1/me/activities', '/v1/me/activities/walls', '/v1/me/activities/library']) out[url] = await club.inject({ method: 'GET', url, headers })
      return Object.fromEntries(Object.entries(out).map(([url, res]) => [url, [(res as { statusCode: number }).statusCode, (res as { body: string }).body]]))
    }
    try {
      const page = await openPage(t.app, await signIn(t, MUM))
      const before = await all()
      for (const [url, [status]] of Object.entries(before)) expect(status, url).toBe(200)
      const mails = t.mailer.sent.length
      expect(outcome(await page.send({ more: '学生不会知道' }))).toEqual([201])
      const after = await all()
      expect(after).toEqual(before)
      expect(JSON.stringify(after)).not.toMatch(/问卷|questionnaire|学生不会知道/)
      expect(t.mailer.sent).toHaveLength(mails)
      expect(await t.db.selectFrom('llmCalls').selectAll().execute()).toEqual([])
    } finally {
      await club.close()
    }
  })
})
