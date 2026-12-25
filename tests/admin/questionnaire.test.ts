import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterEach, describe, expect, test } from 'vitest'
import type { QuestionnaireParentView, QuestionnaireStats, QuestionnaireSubmissionView } from '../../src/admin/questionnaire.js'
import { QUESTIONNAIRE } from '../../src/registration/questionnaire-form.js'
import type { AdminRole } from '../../src/shared/schema.js'
import { buildAdminTestApp, CSRF } from '../helpers/admin.js'
import { exampleConfig } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { captureLogs } from '../helpers/logs.js'
import { EIGHT_PARENTS, getQuestionnaire, openPage, outcome, sendAll, setOpen, signIn, THREE_PARENTS } from '../helpers/questionnaire.js'
import { rowsOf } from '../helpers/xlsx.js'

// 家长问卷 in the admin: who may use it, the numbers, every submission and whose it is, what changed between a parent's,
// the switch, the Excel file, and what the records and the logs say of it all.

let t: Awaited<ReturnType<typeof buildAdminTestApp>>
afterEach(async () => {
  await t.destroy()
})

/** The school with the questionnaire open, and no limit on requests that a set of submissions would reach. */
async function school(opts: Parameters<typeof buildAdminTestApp>[0] = {}) {
  t = await buildAdminTestApp({ config: exampleConfig({ codeRouteRateLimitPerMinute: 1000, httpRateLimitPerMinute: 1000 }), ...opts })
  await setOpen(t.db, true)
  return t.session()
}

const send = (cookie: string, method: string, path: string, payload?: object) =>
  t.app.inject({ method: method as 'GET', url: t.url(`api/${path}`), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

/** What a request that must succeed answers. */
async function read<T>(cookie: string, path: string): Promise<T> {
  const res = await send(cookie, 'GET', path)
  expect(res.statusCode, res.body).toBe(200)
  return res.json<T>()
}

type Listed = QuestionnaireSubmissionView & { parent: QuestionnaireParentView }
const list = (cookie: string, before?: number) =>
  read<{ submissions: Listed[]; nextBefore: number | null }>(cookie, `questionnaire/submissions${before === undefined ? '' : `?before=${before}`}`)
const history = (cookie: string, id: number) =>
  read<{ parent: QuestionnaireParentView; submissions: (QuestionnaireSubmissionView & { changed: string[] | null })[] }>(cookie, `questionnaire/parents/${id}`)

async function exported(cookie: string): Promise<string[][]> {
  const res = await send(cookie, 'POST', 'questionnaire/export')
  expect(res.statusCode, res.body.slice(0, 200)).toBe(200)
  return rowsOf(res.rawPayload)
}

/** From here on nothing can be recorded; what has been stays. */
const refuseRecords = () => sql`alter table admin_actions add constraint refuse_all check (false) not valid`.execute(t.db)

const records = () => t.db.selectFrom('adminActions').selectAll().orderBy('id').execute()

/** A student for each of `emails`, so their parents may sign in. */
async function enrol(emails: Iterable<string>) {
  for (const email of new Set(emails)) await insertStudent(t.db, { email, status: 'active' })
}

/** `answers` sent in by a parent with a student, from the website. */
async function sentBy(email: string, ...answers: object[]) {
  await enrol([email])
  await sendAll(t, answers.map((one) => [email, one]))
}

/** The question's options with a number, in the words of the form, and how many answered it. */
const numbersOf = ({ questions }: QuestionnaireStats) =>
  questions.map(({ id, answered, options }) => {
    const question = QUESTIONNAIRE.questions.find((one) => one.id === id)!
    const words = question.type === 'text' ? [] : question.options
    expect(options.map((option) => option.id)).toEqual(words.map((option) => option.id))
    return [answered, Object.fromEntries(options.flatMap(({ count }, i) => (count === 0 ? [] : [[words[i]!.label, count]])))]
  })

describe('who may use it', () => {
  const READ: [string, string][] = [
    ['GET', 'questionnaire'],
    ['GET', 'questionnaire/stats'],
    ['GET', 'questionnaire/submissions'],
    ['GET', 'questionnaire/parents/1'],
    ['POST', 'questionnaire/export'],
  ]
  const ADMIN_ONLY: [string, string, object?][] = [
    ['PUT', 'questionnaire/open', { open: false }],
    ['POST', 'questionnaire/parents/1/reveal'],
  ]
  const outcomes = async (cookie: string) => {
    const all: unknown[] = []
    for (const [method, path, body] of [...READ, ...ADMIN_ONLY]) {
      const res = await send(cookie, method, path, body)
      all.push(res.statusCode === 200 ? 200 : outcome(res))
      if (res.statusCode !== 200) expect(res.body).not.toContain('家长写的话')
    }
    return all
  }

  test('the admin everything; operations and customer service all but the switch and the whole email; nobody else anything', async () => {
    const admin = await school()
    await sentBy('mum@example.com', { more: '家长写的话' })
    const forbidden = [403, 'admin_forbidden']
    const reads = READ.map(() => 200)

    for (const role of ['ops', 'cs'] satisfies AdminRole[]) {
      t.passLoginLimit()
      expect(await outcomes(await t.sessionAs([role])), role).toEqual([...reads, forbidden, forbidden])
    }
    expect((await records()).map((row) => row.action)).toEqual(['export_questionnaire', 'export_questionnaire'])

    for (const role of ['board', 'teach', 'maintain'] satisfies AdminRole[]) {
      t.passLoginLimit()
      expect(await outcomes(await t.sessionAs([role])), role).toEqual([...READ, ...ADMIN_ONLY].map(() => forbidden))
    }
    const { key } = await insertStudent(t.db)
    const outside = {
      nobody: '',
      'a parent': await signIn(t, 'mum@example.com'),
      'a student’s key as a session': `sfb_admin=${key}`,
    }
    for (const [who, cookie] of Object.entries(outside)) {
      expect(await outcomes(cookie), who).toEqual([...READ, ...ADMIN_ONLY].map(() => [401, 'admin_login_required']))
    }
    const byKey = await t.app.inject({ method: 'GET', url: t.url('api/questionnaire/submissions'), headers: { authorization: `Bearer ${key}` } })
    expect(outcome(byKey)).toEqual([401, 'admin_login_required'])
    // Nothing refused was done, or recorded as if it were.
    expect(await records()).toHaveLength(2)
    expect((await read<{ open: boolean }>(admin, 'questionnaire')).open).toBe(true)

    expect(await outcomes(admin)).toEqual([...reads, 200, 200])
  })

  test('maintenance neither sees its switch among the others nor changes it there', async () => {
    await school()
    const maintain = await t.sessionAs(['maintain'])
    const before = await read<{ switches: { name: string }[] }>(maintain, 'switches')
    expect(before.switches.map((one) => one.name)).not.toContain('questionnaire')
    expect(outcome(await send(maintain, 'PUT', 'switches/questionnaire', { on: false }))).toEqual([404, 'not_found'])
    expect(await t.db.selectFrom('switches').select(['name', 'on']).execute()).toEqual([{ name: 'questionnaire', on: true }])
  })
})

describe('the numbers', () => {
  test('of each parent’s latest, or of all; the totals and the list are of all either way', async () => {
    const admin = await school()
    await enrol(THREE_PARENTS.map(([email]) => email))
    await sendAll(t, THREE_PARENTS)

    const latest = await read<QuestionnaireStats>(admin, 'questionnaire/stats')
    expect([latest.scope, latest.submissions]).toEqual(['latest', 3])
    expect(numbersOf(latest)).toEqual([
      [3, { 很满意: 2, 不太满意: 1 }],
      [2, { 足球社: 1, 美术社: 1 }],
      [2, { 模型花费太高: 1, 其他问题: 1, 不知道怎么设置: 1 }],
      [2, { 模型的花费: 1, 安装和设置: 1 }],
      [2, {}],
    ])
    expect(await read(admin, 'questionnaire/stats?scope=latest')).toEqual(latest)

    const all = await read<QuestionnaireStats>(admin, 'questionnaire/stats?scope=all')
    expect([all.scope, all.submissions]).toEqual(['all', 6])
    expect(numbersOf(all)).toEqual([
      [6, { 很满意: 2, 满意: 2, 一般: 1, 不太满意: 1 }],
      [5, { 上课: 2, 美术社: 2, 足球社: 1 }],
      [5, { 模型花费太高: 3, 连不上学校或经常掉线: 1, 没遇到过问题: 1, 其他问题: 1, 不知道怎么设置: 1 }],
      [4, { 模型的花费: 2, 连接的稳定: 1, 安装和设置: 1 }],
      [3, {}],
    ])

    expect(await read(admin, 'questionnaire')).toMatchObject({ parents: 3, submissions: 6, form: QUESTIONNAIRE })
    expect((await list(admin)).submissions).toHaveLength(6)
    expect((await send(admin, 'GET', 'questionnaire/stats?scope=some')).statusCode).toBe(400)
  })

  test('questions nobody answered are there with nothing, and so are all of them before anyone has sent it in', async () => {
    const admin = await school()
    const none = [[0, {}], [0, {}], [0, {}], [0, {}]]
    for (const scope of ['latest', 'all']) {
      expect(numbersOf(await read(admin, `questionnaire/stats?scope=${scope}`)), scope).toEqual([[0, {}], ...none])
    }
    expect(await read(admin, 'questionnaire')).toMatchObject({ parents: 0, submissions: 0 })
    expect(await list(admin)).toEqual({ submissions: [], nextBefore: null })

    await enrol(EIGHT_PARENTS.map(([email]) => email))
    await sendAll(t, EIGHT_PARENTS)
    for (const scope of ['latest', 'all']) {
      expect(numbersOf(await read(admin, `questionnaire/stats?scope=${scope}`)), scope).toEqual([[8, { 满意: 7, 一般: 1 }], ...none])
    }
  })
})

describe('the submissions', () => {
  test('newest first, each with its time, its parent, which of the parent’s it is, and the answers as they were given', async () => {
    const admin = await school()
    await enrol(THREE_PARENTS.map(([email]) => email))
    await sendAll(t, THREE_PARENTS)
    const { submissions } = await list(admin)
    expect(submissions.map((one) => [one.parent.email, one.seq])).toEqual([
      ['y***@example.com', 2],
      ['ji***@example.com', 3],
      ['bi***@example.com', 1],
      ['ji***@example.com', 2],
      ['y***@example.com', 1],
      ['ji***@example.com', 1],
    ])
    expect(submissions[1]).toMatchObject({
      submittedAt: '2026-11-02T04:05:00.000Z',
      answers: { overall: '很满意', favorite: '足球社', problems: '模型花费太高；其他问题', improve: '模型的花费', more: '第三次写的' },
    })
    expect(submissions[2]!.answers).toEqual({ overall: '很满意', favorite: null, problems: null, improve: null, more: null })
  })

  test('a new one is there at once, its text as it was written', async () => {
    const admin = await school()
    const more = '第一行\n“引号”, "quotes"\n<b>测试</b>\n<script>alert(1)</script>  '
    await sentBy('mum@example.com', { more })
    expect((await list(admin)).submissions[0]!.answers.more).toBe(more)
  })

  test('two hundred are read to the end, none twice and none missed, though more come in meanwhile', async () => {
    const admin = await school()
    const at = t.clock.now().getTime()
    const parent = await t.db.insertInto('questionnaireParents').values({ email: 'mum@example.com', createdAt: t.clock.now() }).returning('id').executeTakeFirstOrThrow()
    const add = async (count: number, from: number, time: (i: number) => number) => {
      const rows = Array.from({ length: count }, (_, i) => ({
        parentId: parent.id,
        seq: from + i,
        version: 1,
        submitKey: randomUUID(),
        submittedAt: new Date(time(i)),
        submittedOn: '2026-11-02',
        answers: JSON.stringify({ overall: 'satisfied', favorite: null, problems: [], improve: null, more: null }),
      }))
      return (await t.db.insertInto('questionnaireSubmissions').values(rows).returning('id').execute()).map((row) => row.id)
    }
    // Seven share each time, so a page ends among those of one; and the ids do not go by the time.
    const ids = await add(200, 1, (i) => at - Math.floor(i / 7) * 60_000)

    const seen: number[] = []
    let before: number | undefined
    for (;;) {
      const page = await list(admin, before)
      seen.push(...page.submissions.map((one) => one.id))
      if (page.nextBefore === null) break
      before = page.nextBefore
      await add(3, 201 + seen.length, () => at + 60_000)
    }
    expect(seen).toHaveLength(200)
    expect(new Set(seen)).toEqual(new Set(ids))
    expect((await list(admin)).submissions).toHaveLength(50)
    expect((await send(admin, 'GET', 'questionnaire/submissions?before=x')).statusCode).toBe(400)
  })

  test('the parent has every student of the email, each with the number once, as they are when looked at', async () => {
    const admin = await school()
    const email = 'mum@example.com'
    const students = [
      await insertStudent(t.db, { email, ownerName: '阿杰', aiName: '小鱼', status: 'active' }),
      await insertStudent(t.db, { email, ownerName: '阿杰', aiName: '小猫', status: 'dropped' }),
      await insertStudent(t.db, { email, ownerName: '阿杰', aiName: '小狗', status: 'expelled' }),
    ]
    await insertStudent(t.db, { email: 'other@example.com' })
    await sendAll(t, [[email, {}]])
    const named = (names: string[]) => names.map((name, i) => `阿杰家的${name} #${String(students[i]!.id).padStart(4, '0')}`)
    const shown = async () => {
      const [one] = (await list(admin)).submissions
      const same = await history(admin, one!.parent.id)
      expect(same.parent).toEqual(one!.parent)
      return one!.parent
    }

    const parent = await shown()
    expect(parent).toEqual({
      id: parent.id,
      email: 'mu***@example.com',
      students: named(['小鱼', '小猫', '小狗']).map((displayName, i) => ({
        studentId: students[i]!.id,
        displayName,
        status: ['active', 'dropped', 'expelled'][i],
      })),
    })
    expect((await exported(admin))[1]![4]).toBe(named(['小鱼', '小猫', '小狗']).join('；'))

    await t.db.updateTable('students').set({ aiName: '大鱼' }).where('id', '=', students[0]!.id).execute()
    await t.db.updateTable('students').set({ status: 'suspended' }).where('id', '=', students[0]!.id).execute()
    expect((await shown()).students[0]).toEqual({ studentId: students[0]!.id, displayName: named(['大鱼'])[0], status: 'suspended' })
    expect((await exported(admin))[1]![4]).toBe(named(['大鱼', '小猫', '小狗']).join('；'))
  })
})

describe('one parent’s', () => {
  test('from the first to the last, each with what changed since the one before', async () => {
    const admin = await school()
    await enrol(THREE_PARENTS.map(([email]) => email))
    await sendAll(t, THREE_PARENTS)
    const { submissions } = await list(admin)
    const changes = async (email: string) => {
      const { submissions: own } = await history(admin, submissions.find((one) => one.parent.email === email)!.parent.id)
      expect(own.map((one) => one.seq)).toEqual(own.map((_, i) => i + 1))
      return own.map((one) => one.changed)
    }
    expect(await changes('ji***@example.com')).toEqual([null, ['overall', 'problems', 'improve', 'more'], ['overall', 'favorite', 'problems', 'more']])
    expect(await changes('y***@example.com')).toEqual([null, ['overall', 'problems', 'improve', 'more']])
    expect(await changes('bi***@example.com')).toEqual([null])
    for (const id of ['999', '0', 'x', '99999999999']) expect(outcome(await send(admin, 'GET', `questionnaire/parents/${id}`)), id).toEqual([404, 'not_found'])
  })

  test('the same options ticked in another order are no change', async () => {
    const admin = await school()
    await sentBy('mum@example.com', { problems: ['setup', 'other', 'model_cost'] }, { problems: ['other', 'model_cost', 'setup'] }, { problems: ['other', 'setup'] })
    const [one] = (await list(admin)).submissions
    const { submissions } = await history(admin, one!.parent.id)
    expect(submissions.map((each) => each.changed)).toEqual([null, [], ['problems']])
  })
})

describe('the switch', () => {
  test('closed until the admin first opens it; each change holds at once and is recorded, with who and when', async () => {
    t = await buildAdminTestApp()
    const admin = await t.session()
    await insertStudent(t.db, { email: 'mum@example.com' })
    const mum = await signIn(t, 'mum@example.com')
    const forParents = async () => (await getQuestionnaire(t.app, mum)).json<{ open: boolean }>().open
    expect(await read(admin, 'questionnaire')).toMatchObject({ open: false, changedAt: null })
    // Closed already: nothing to change, nothing to record.
    expect((await send(admin, 'PUT', 'questionnaire/open', { open: false })).json()).toMatchObject({ open: false, changedAt: null })

    const times: Date[] = []
    for (const open of [true, true, false]) {
      t.clock.advance(60_000)
      times.push(t.clock.now())
      const res = await send(admin, 'PUT', 'questionnaire/open', { open })
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json()).toMatchObject({ open })
      expect(await forParents()).toBe(open)
    }
    const { actions } = await read<{ actions: { at: string; account: string; text: string }[] }>(admin, 'actions')
    expect(actions.map(({ at, account, text }) => [at, account, text])).toEqual([
      [times[2]!.toISOString(), 'admin', '关闭了家长问卷'],
      [times[0]!.toISOString(), 'admin', '打开了家长问卷'],
    ])
    for (const body of [{}, { open: 'yes' }, { open: true, more: 1 }]) expect((await send(admin, 'PUT', 'questionnaire/open', body)).statusCode).toBe(400)
    // Not a change of 开关和维护's.
    expect(await t.db.selectFrom('switchChanges').selectAll().execute()).toEqual([])
  })

  test('closed again, a page still open cannot send, and what was sent in is still read and exported', async () => {
    const admin = await school()
    await enrol(['mum@example.com'])
    const page = await openPage(t.app, await signIn(t, 'mum@example.com'))
    expect(outcome(await page.send())).toEqual([201])
    await send(admin, 'PUT', 'questionnaire/open', { open: false })
    expect(outcome(await page.send())).toEqual([409, 'questionnaire_closed'])
    expect((await list(admin)).submissions).toHaveLength(1)
    expect(await exported(admin)).toHaveLength(2)
  })

  test('is not changed when the change cannot be recorded', async () => {
    const admin = await school()
    await refuseRecords()
    expect((await send(admin, 'PUT', 'questionnaire/open', { open: false })).statusCode).toBe(500)
    expect((await read<{ open: boolean }>(admin, 'questionnaire')).open).toBe(true)
  })
})

describe('a parent’s whole email', () => {
  test('is in no answer but the one the admin asks for, which is recorded by the parent’s number', async () => {
    const admin = await school()
    const email = 'longname@example.com'
    await sentBy(email, {})
    const { id } = (await list(admin)).submissions[0]!.parent
    for (const path of ['questionnaire', 'questionnaire/stats', 'questionnaire/submissions', `questionnaire/parents/${id}`]) {
      expect((await send(admin, 'GET', path)).body, path).not.toContain('longname')
    }
    expect(JSON.stringify(await exported(admin))).not.toContain('longname')

    const res = await send(admin, 'POST', `questionnaire/parents/${id}/reveal`)
    expect([res.statusCode, res.json(), res.headers['cache-control']]).toEqual([200, { value: email }, 'no-store'])
    const last = (await records()).at(-1)!
    expect(last).toMatchObject({ accountName: 'admin', action: 'reveal_parent_email', targetKind: 'questionnaire_parent', targetId: String(id), detail: {} })
    expect(JSON.stringify(await records())).not.toContain('longname')
    expect(outcome(await send(admin, 'POST', 'questionnaire/parents/999/reveal'))).toEqual([404, 'not_found'])

    await refuseRecords()
    const unrecorded = await send(admin, 'POST', `questionnaire/parents/${id}/reveal`)
    expect(unrecorded.statusCode).toBe(500)
    expect(unrecorded.body).not.toContain('longname')
  })
})

describe('the Excel file', () => {
  test('a row for every submission, whatever is counted; a parent keeps the number, and two whose emails look alike have two', async () => {
    const admin = await school()
    await enrol(THREE_PARENTS.map(([email]) => email))
    await sendAll(t, THREE_PARENTS)
    await sentBy('jill@example.com', {})
    const [head, ...rows] = await exported(admin)
    expect(head).toEqual([
      '提交时间',
      '问卷版本',
      '家长编号',
      '邮箱',
      '名下学生',
      '第几份',
      '第 1 题 孩子上学以来，整体感觉怎么样？',
      '第 2 题 孩子最喜欢学校里的哪一项？',
      '第 3 题 遇到过哪些问题？',
      '第 4 题 最希望学校先改进哪一方面？',
      '第 5 题 还有什么想告诉学校的？',
    ])
    expect(rows).toHaveLength((await read<{ submissions: number }>(admin, 'questionnaire')).submissions)
    const { parent } = (await list(admin)).submissions[2]!
    expect(rows[2]).toEqual([
      '2026-11-02 12:05', '1', String(parent.id), 'ji***@example.com', parent.students[0]!.displayName, '3',
      '很满意', '足球社', '模型花费太高；其他问题', '模型的花费', '第三次写的',
    ])
    expect(rows[3]!.slice(6)).toEqual(['很满意', '没填', '没填', '没填', '没填'])
    // jia@ three times, and jill@ once.
    const alike = rows.filter((row) => row[3] === 'ji***@example.com').map((row) => row[2])
    expect([alike.length, new Set(alike).size]).toEqual([4, 2])
    expect((await exported(admin)).slice(1)).toEqual(rows)

    expect((await records()).map((row) => [row.accountName, row.action, row.detail])).toEqual([
      ['admin', 'export_questionnaire', { submissions: 7 }],
      ['admin', 'export_questionnaire', { submissions: 7 }],
    ])
  })

  test('what people wrote is text as they wrote it, whatever it begins with', async () => {
    await school()
    const written = ['=1+1', '+1', '-1', '@A1', '0037', '1-2', '123456789012345678', '  前后有空格  ', '甲,乙\t"丙"\n第二行', '<b>测试</b>&amp;', '_x0041_', '_x005F_x005f_', '👨‍👩‍👧']
    await insertStudent(t.db, { email: 'mum@example.com', ownerName: '=1+1', aiName: '=2+2' })
    // Ten a day.
    await sendAll(t, written.slice(0, 10).map((more) => ['mum@example.com', { more }]))
    t.clock.advance(24 * 3_600_000)
    await sendAll(t, written.slice(10).map((more) => ['mum@example.com', { more }]))
    const [, ...rows] = await exported(await t.session())
    expect(rows.map((row) => row.at(-1)).reverse()).toEqual(written)
    expect(rows[0]![4]).toMatch(/^=1\+1家的=2\+2 #\d{4,}$/)
  })

  test('a control character, which such a file cannot hold, is shown as a missing one', async () => {
    const admin = await school()
    await sentBy('mum@example.com', { more: '前\u0001\u001b后' })
    expect((await exported(admin))[1]!.at(-1)).toBe('前\uFFFD\uFFFD后')
  })

  test('before anyone has sent it in, the head alone', async () => {
    const admin = await school()
    expect(await exported(admin)).toHaveLength(1)
  })

  test('is not given when it cannot be recorded', async () => {
    const admin = await school()
    await sentBy('mum@example.com', { more: '家长写的话' })
    await refuseRecords()
    expect(outcome(await send(admin, 'POST', 'questionnaire/export'))).toEqual([500, 'internal_error'])
  })
})

describe('the logs', () => {
  test('of a failure to read or export hold neither what a parent wrote nor their email', async () => {
    const logs = captureLogs()
    const admin = await school({ logger: { level: 'info', stream: logs.stream } })
    const [text, name] = [`秘密${randomUUID()}`, `mum-${randomUUID()}`]
    await sentBy(`${name}@example.com`, { more: text })
    const { id } = (await list(admin)).submissions[0]!.parent

    // Reading `column` now fails with what is in it quoted in the error, as the worst of the database's do.
    const quoteOnRead = async (table: string, columns: string, column: string, type: string) => {
      await sql.raw(`alter table ${table} rename to ${table}_kept`).execute(t.db)
      await sql.raw(`create function quote_${column}(text) returns ${type} language plpgsql as $$ begin raise exception 'refused %', $1; end $$`).execute(t.db)
      await sql.raw(`create view ${table} as select ${columns}, quote_${column}(${column}::text) as ${column} from ${table}_kept`).execute(t.db)
    }
    const fails = async (requests: [string, string][]) => {
      for (const [method, path] of requests) {
        const seen = logs.entries().length
        const res = await send(admin, method, path)
        expect(outcome(res), path).toEqual([500, 'internal_error'])
        const logged = logs.entries().slice(seen)
        expect(logged.filter((entry) => entry.level === 50).map((entry) => entry.err), path).toEqual([
          expect.objectContaining({ kind: 'DatabaseError', code: 'P0001' }),
        ])
        for (const hidden of [text, name]) expect(JSON.stringify(logged) + res.body, path).not.toContain(hidden)
      }
    }
    const reads: [string, string][] = [['GET', 'questionnaire/submissions'], ['GET', `questionnaire/parents/${id}`], ['POST', 'questionnaire/export']]
    await quoteOnRead('questionnaire_submissions', 'id, parent_id, seq, version, submitted_at', 'answers', 'jsonb')
    await fails([...reads, ['GET', 'questionnaire/stats']])
    await sql.raw('drop view questionnaire_submissions').execute(t.db)
    await sql.raw('alter table questionnaire_submissions_kept rename to questionnaire_submissions').execute(t.db)
    await quoteOnRead('questionnaire_parents', 'id', 'email', 'text')
    await fails([...reads, ['POST', `questionnaire/parents/${id}/reveal`]])
    // Nothing was given, so nothing is recorded as given.
    expect(await records()).toEqual([])
  })
})
