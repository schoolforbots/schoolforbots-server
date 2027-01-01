import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountProvider } from '../account.js'
import type { QuestionnaireHistory, QuestionnaireOverview, QuestionnaireParent, QuestionnaireStats, QuestionnaireSubmission, QuestionnaireSubmissionsPage, Role } from '../api.js'
import { fail, fakeServer, ok, questionnaireForm as form, show, type Route } from '../test-api.js'
import { Questionnaire } from './Questionnaire.js'

const parent: QuestionnaireParent = {
  id: 3,
  email: 'mu***@example.com',
  students: [
    { studentId: 37, displayName: '阿杰家的小鱼 #0037', status: 'active' },
    { studentId: 38, displayName: '阿杰家的小猫 #0038', status: 'dropped' },
  ],
}
const overview = (more: Partial<QuestionnaireOverview> = {}): QuestionnaireOverview => ({ open: false, changedAt: null, parents: 2, submissions: 8, form, ...more })
const stats = (scope: 'latest' | 'all', [good, fair]: [number, number], more: Partial<QuestionnaireStats> = {}): QuestionnaireStats => ({
  scope,
  submissions: good + fair,
  questions: [
    { id: 'mood', answered: good + fair, options: [{ id: 'good', count: good }, { id: 'fair', count: fair }, { id: 'poor', count: 0 }] },
    { id: 'wishes', answered: 0, options: [{ id: 'read', count: 0 }, { id: 'draw', count: 0 }, { id: 'play', count: 0 }] },
    { id: 'words', answered: 1, options: [] },
  ],
  ...more,
})
const sent = (id: number, more: Partial<QuestionnaireSubmission> = {}) => ({
  id,
  seq: 1,
  submittedAt: '2026-12-02T02:00:00.000Z',
  answers: { mood: '很好', wishes: null, words: null },
  parent,
  ...more,
})
const page = (submissions: QuestionnaireSubmissionsPage['submissions'], nextBefore: number | null = null): QuestionnaireSubmissionsPage => ({ submissions, nextBefore })

const ROUTES: Record<string, Route> = {
  'GET api/questionnaire': ok(overview()),
  'GET api/questionnaire/stats?scope=latest': ok(stats('latest', [7, 1])),
  'GET api/questionnaire/stats?scope=all': ok(stats('all', [1, 2])),
  'GET api/questionnaire/submissions': ok(page([sent(8)])),
}
const as = (...roles: Role[]) => (
  <AccountProvider value={{ name: 'one', roles }}>
    <Questionnaire />
  </AccountProvider>
)
/** The list of the submissions, or of a parent's own, an entry each. */
const entries = async (name: string) => within(await screen.findByRole('list', { name })).getAllByRole('article').map((one) => one.textContent)

afterEach(() => vi.restoreAllMocks())

describe('家长问卷: the numbers', () => {
  it('gives every option its count and whole percentage of those who answered, and none where nobody did', async () => {
    fakeServer(ROUTES)
    show(<Questionnaire />)
    const first = await screen.findByRole('region', { name: '第 1 题 示例单选：最近怎么样？' })
    expect(first).toHaveTextContent('8 份答了这一题')
    // 87.5% and 12.5%, each half rounded up.
    expect(within(first).getAllByRole('listitem').map((one) => one.textContent)).toEqual(['很好7 份，88%', '还行1 份，13%', '不太好0 份，0%'])
    const second = screen.getByRole('region', { name: '第 2 题 示例多选：想多做哪些事？' })
    expect(second).toHaveTextContent('0 份答了这一题。可以多选，各项合计可能超过 100%')
    expect(within(second).getAllByRole('listitem').map((one) => one.textContent)).toEqual(['看书0 份', '画画0 份', '下棋0 份'])
    expect(screen.getByRole('region', { name: '第 3 题 示例文字：还想说什么？' })).toHaveTextContent('1 份写了内容')
  })

  it('starts from each parent’s latest, says which it is, and changes nothing else for all of them', async () => {
    const server = fakeServer(ROUTES)
    const user = userEvent.setup()
    show(<Questionnaire />)
    expect(await screen.findByText('现在按每位家长最近一份统计，共 8 份。')).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: '所有提交' }))
    expect(await screen.findByText('现在按所有提交统计，共 3 份。')).toBeInTheDocument()
    expect(screen.getByText('还行').parentElement).toHaveTextContent('2 份，67%')
    expect(screen.getByRole('group', { name: '交过问卷的家长' })).toHaveTextContent('2 位')
    expect(screen.getByRole('group', { name: '一共收到' })).toHaveTextContent('8 份')
    expect(server.calls.filter((call) => call.path.includes('submissions'))).toHaveLength(1)
  })
})

describe('家长问卷: the submissions', () => {
  it('lists them with whose they are and every answer, and reads older ones after', async () => {
    fakeServer({
      ...ROUTES,
      'GET api/questionnaire/submissions': ok(page([sent(8, { seq: 2, answers: { mood: '还行', wishes: '看书；画画', words: '<b>测试</b>' } })], 8)),
      'GET api/questionnaire/submissions?before=8': ok(page([sent(7)])),
    })
    const user = userEvent.setup()
    show(as('ops'))
    expect(await entries('逐份内容')).toEqual([
      '2026 年 12 月 2 日 10:00，第 2 份历次提交家长编号 3mu***@example.com阿杰家的小鱼 #0037在读阿杰家的小猫 #0038已退学' +
        '第 1 题 示例单选：最近怎么样？还行第 2 题 示例多选：想多做哪些事？看书；画画第 3 题 示例文字：还想说什么？<b>测试</b>',
    ])
    await user.click(screen.getByRole('button', { name: '再读更早的提交' }))
    expect(await screen.findByText('没有更早的提交了。')).toBeInTheDocument()
    const listed = await entries('逐份内容')
    expect(listed).toHaveLength(2)
    expect(listed[1]).toContain('第 2 题 示例多选：想多做哪些事？没填')
  })

  it('shows a parent’s from the first to the last, marking what changed but nothing of the first', async () => {
    const history: QuestionnaireHistory = {
      parent,
      submissions: [
        { ...sent(5), changed: null },
        { ...sent(6, { seq: 2 }), changed: [] },
        { ...sent(8, { seq: 3 }), changed: ['mood', 'words'] },
      ],
    }
    fakeServer({ ...ROUTES, 'GET api/questionnaire/parents/3': ok(history) })
    const user = userEvent.setup()
    show(<Questionnaire />)
    const opener = await screen.findByRole('button', { name: '看家长编号 3 的历次提交' })
    await user.click(opener)
    expect(screen.getByRole('dialog', { name: '家长编号 3 的历次提交' })).toBeInTheDocument()
    const [first, second, third] = await entries('历次提交')
    expect(first).toContain('第 1 份')
    expect(first).not.toMatch(/有变化|一样/)
    expect(second).toContain('和前一份完全一样。')
    expect(third).toMatch(/最近怎么样？有变化.*想多做哪些事？没填.*还想说什么？有变化/)
    await user.click(screen.getByRole('button', { name: '关闭' }))
    expect(opener).toHaveFocus()
  })

  it('shows the whole email to the admin alone, one at a time', async () => {
    const server = fakeServer({ ...ROUTES, 'POST api/questionnaire/parents/3/reveal': ok({ value: 'mum@example.com' }) })
    const user = userEvent.setup()
    const { unmount } = show(as('ops', 'cs'))
    await screen.findByText('mu***@example.com')
    expect(screen.queryByRole('button', { name: /显示完整/ })).not.toBeInTheDocument()
    unmount()

    show(<Questionnaire />)
    await user.click(await screen.findByRole('button', { name: '显示完整的邮箱（家长编号 3）' }))
    expect(await screen.findByText('mum@example.com')).toBeInTheDocument()
    expect(server.calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })
})

describe('家长问卷: opening and closing', () => {
  it('explains immediate access, allows cancellation and opens only on confirmation', async () => {
    const server = fakeServer({ ...ROUTES, 'PUT api/questionnaire/open': ok(overview({ open: true, changedAt: '2026-12-02T03:00:00.000Z' })) })
    const user = userEvent.setup()
    show(<Questionnaire />)
    expect(await screen.findByText('现在关闭')).toBeInTheDocument()
    const opener = screen.getByRole('button', { name: '打开问卷' })
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: '打开家长问卷？' })
    expect(dialog).toHaveTextContent('打开以后，所有登录学校网站的家长马上能看到问卷、能提交。')
    expect(dialog).not.toHaveTextContent('校规补充发布')
    await user.click(within(dialog).getByRole('button', { name: '先不开' }))
    expect(opener).toHaveFocus()
    expect(server.calls.some((call) => call.method === 'PUT')).toBe(false)

    await user.click(opener)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '打开问卷' }))
    expect(await screen.findByText('已打开，家长现在就能填。')).toHaveFocus()
    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', body: { open: true } })
    expect(screen.getByText('现在开放')).toBeInTheDocument()
    expect(screen.getByText(/最近一次打开：2026 年 12 月 2 日 11:00/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭问卷' })).toBeInTheDocument()
  })

  it('is not offered to operations or customer service', async () => {
    fakeServer(ROUTES)
    show(as('ops', 'cs'))
    expect(await screen.findByText(/只有管理员能打开和关闭/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开问卷' })).not.toBeInTheDocument()
  })
})

describe('家长问卷: the Excel file', () => {
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  const exportButton = () => screen.findByRole('button', { name: '导出 Excel' })

  it('is saved under the school’s day, and said to be recorded', async () => {
    fakeServer({ ...ROUTES, 'POST api/questionnaire/export': { status: 200, raw: 'PK', type: XLSX } })
    const saved: { name: string; size: number }[] = []
    let made: Blob | undefined
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (file: Blob) => ((made = file), 'blob:one'), revokeObjectURL: () => {} }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, size: made!.size })
    })
    const user = userEvent.setup()
    show(as('cs'))
    await user.click(await exportButton())
    expect(await screen.findByText(/^已导出全部提交，.*这次导出记进了操作记录。$/)).toBeInTheDocument()
    expect(saved).toEqual([{ name: expect.stringMatching(/^家长问卷 \d{4}-\d\d-\d\d\.xlsx$/), size: 2 }])
  })

  it('a refusal, or an answer that is no Excel file, saves nothing and is said', async () => {
    const server = fakeServer({ ...ROUTES, 'POST api/questionnaire/export': fail(500, 'internal_error', '学校出错了，稍后再试。') })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click')
    const user = userEvent.setup()
    show(<Questionnaire />)
    await user.click(await exportButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('没能导出。学校出错了，稍后再试。')
    server.routes['POST api/questionnaire/export'] = { status: 200, raw: '<html>' }
    await user.click(await exportButton())
    expect(await screen.findByText('没能导出。服务器没有正常回应（200），稍后再试。')).toBeInTheDocument()
    expect(click).not.toHaveBeenCalled()
  })
})

describe('家长问卷: nothing there, or nothing read', () => {
  it('says nobody has filled it in, with every option at 0 and nothing to export', async () => {
    const none = stats('latest', [0, 0])
    fakeServer({
      ...ROUTES,
      'GET api/questionnaire': ok(overview({ parents: 0, submissions: 0 })),
      'GET api/questionnaire/stats?scope=latest': ok(none),
      'GET api/questionnaire/submissions': ok(page([])),
    })
    show(<Questionnaire />)
    expect(await screen.findByText(/^还没有人填。/)).toBeInTheDocument()
    const first = await screen.findByRole('region', { name: '第 1 题 示例单选：最近怎么样？' })
    expect(within(first).getAllByRole('listitem').map((one) => one.textContent)).toEqual(['很好0 份', '还行0 份', '不太好0 份'])
    expect(screen.getByRole('button', { name: '导出 Excel' })).toBeDisabled()
    expect(screen.getByText('还没有提交，没有可以导出的。')).toBeInTheDocument()
  })

  it('says so when it cannot be read, never as 0, and reads again when asked', async () => {
    const broken = fail(500, 'internal_error', '学校出错了，稍后再试。')
    const server = fakeServer({ 'GET api/questionnaire': broken })
    const user = userEvent.setup()
    show(<Questionnaire />)
    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取家长问卷。学校出错了，稍后再试。')
    expect(screen.queryByText(/0 [份位]/)).not.toBeInTheDocument()

    Object.assign(server.routes, ROUTES, { 'GET api/questionnaire/stats?scope=latest': broken, 'GET api/questionnaire/submissions': broken })
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByText(/没能读取统计/)).toBeInTheDocument()
    expect(await screen.findByText(/没能读取逐份内容/)).toBeInTheDocument()
    expect(screen.queryByText(/ 0 份|还没有人填/)).not.toBeInTheDocument()
    Object.assign(server.routes, ROUTES)
    for (const again of screen.getAllByRole('button', { name: '重新读取' })) await user.click(again)
    expect(await screen.findByText('现在按每位家长最近一份统计，共 8 份。')).toBeInTheDocument()
    expect(await entries('逐份内容')).toHaveLength(1)
  })
})
