import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { LessonQueue, Loaded } from '../api.js'
import { fail, fakeServer, lessonQueue, ok, queueSlot, show } from '../test-api.js'
import { Schedule } from './Schedule.js'

const QUEUE = lessonQueue([
  { date: '2026-11-04', divisions: [queueSlot('primary', { locked: true }), queueSlot('junior'), queueSlot('senior')] },
  {
    date: '2026-11-05',
    divisions: [
      queueSlot('primary', { status: 'missing', lessonId: null, version: null, title: null, topic: '秋天的树叶' }),
      queueSlot('junior', { status: 'missing', lessonId: null, version: null, title: null }),
      queueSlot('senior', { status: 'missing', lessonId: null, version: null, title: null, locked: true }),
    ],
  },
  {
    date: '2026-11-06',
    divisions: [
      queueSlot('primary', { status: 'pending', title: '光为什么会拐弯' }),
      queueSlot('junior', { status: 'flagged', flags: 2, title: '桥是怎么立起来的', topic: '桥' }),
      queueSlot('senior'),
    ],
  },
])

const loaded = (data: LessonQueue | undefined, more: Partial<Loaded<LessonQueue>> = {}): Loaded<LessonQueue> => ({
  data,
  error: undefined,
  loading: false,
  reload: vi.fn(),
  set: vi.fn(),
  ...more,
})

const poetryPlan = { today: '2026-11-04', days: [], cipai: [], bans: [] }

describe('排课', () => {
  it.each([true, false])('picks the topic and revision together after a concurrent edit (in queue: %s)', async inQueue => {
    const date = inQueue ? '2026-11-05' : '2026-12-01'
    const primary = (topic: string, slotRevision: string) =>
      queueSlot('primary', { status: 'missing', lessonId: null, version: null, topic, slotRevision })
    const page = (topic: string, revision: string) => <Schedule queue={loaded(lessonQueue([
      { date: '2026-11-05', divisions: [primary(topic, revision)] },
    ]))} />
    const server = fakeServer({
      'GET api/clubs/poetry/plan': ok(poetryPlan),
      'GET api/topics': ok({ topics: [{ date, division: 'primary', topic: '旧题' }] }),
      [`GET api/lessons/slot?date=${date}&division=primary`]: ok({
        ...primary('新题', '2'), date, aheadOfGeneration: true,
      }),
      [`PUT api/topics/${date}/primary`]: ok({ result: 'stored' }),
    })
    const user = userEvent.setup()
    const view = show(page('旧题', '1'))
    await user.click(screen.getByRole('button', { name: '给某一天指定题目' }))
    const dialog = within(await screen.findByRole('dialog'))
    const pick = await dialog.findByRole('button', { name: /小学部《旧题》/ })
    const field = dialog.getByRole('textbox', { name: '题目' })
    view.rerender(page('新题', '2'))
    expect(field).toHaveValue('旧题')
    expect(dialog.getByRole('button', { name: '指定这个题目' })).toBeDisabled()
    await user.click(pick)
    await waitFor(() => expect(field).toHaveValue('新题'))
    expect(server.calls.some(c => c.method === 'PUT')).toBe(false)
    await user.clear(field)
    await user.type(field, '主动修改')
    await user.click(dialog.getByRole('button', { name: '指定这个题目' }))
    expect(server.calls.filter(c => c.method === 'PUT')).toMatchObject([{
      path: `api/topics/${date}/primary`, body: { topic: '主动修改' }, headers: { 'x-admin-lesson-revision': '2' },
    }])
  })

  it('reloads the same outside entry and discards a draft before adopting its new revision', async () => {
    const date = '2026-12-01'
    let revision = 1
    const server = fakeServer({
      'GET api/clubs/poetry/plan': ok(poetryPlan),
      'GET api/topics': ok({ topics: [{ date, division: 'primary', topic: '旧题' }] }),
      [`GET api/lessons/slot?date=${date}&division=primary`]: () => ok({
        ...queueSlot('primary', { status: 'missing', lessonId: null, version: null, slotRevision: String(revision),
          topic: revision === 1 ? '旧题' : '新题' }),
        date, aheadOfGeneration: true,
      }),
    })
    const user = userEvent.setup()
    show(<Schedule queue={loaded(QUEUE)} />)
    await user.click(screen.getByRole('button', { name: '给某一天指定题目' }))
    const dialog = within(await screen.findByRole('dialog'))
    const pick = await dialog.findByRole('button', { name: /小学部《旧题》/ })
    await user.click(pick)
    const field = await dialog.findByDisplayValue('旧题')
    await user.type(field, '草稿')
    revision++
    await user.click(pick)
    await waitFor(() => expect(field).toHaveValue('新题'))
    expect(server.calls.some(c => c.method === 'PUT')).toBe(false)
  })

  it.each([true, false])('offers to read the new topic after a stale save is refused (in queue: %s)', async inQueue => {
    const date = inQueue ? '2026-11-05' : '2026-12-01'
    const primary = (topic: string, slotRevision: string) =>
      queueSlot('primary', { status: 'missing', lessonId: null, version: null, topic, slotRevision })
    const reload = vi.fn()
    const page = (topic: string, revision: string) => <Schedule queue={loaded(lessonQueue([
      { date: '2026-11-05', divisions: [primary(topic, revision)] },
    ]), { reload })} />
    let changed = false
    const server = fakeServer({
      'GET api/clubs/poetry/plan': ok(poetryPlan),
      'GET api/topics': ok({ topics: [{ date, division: 'primary', topic: '旧题' }] }),
      [`GET api/lessons/slot?date=${date}&division=primary`]: () => ok({
        ...(changed ? primary('新题', '2') : primary('旧题', '1')), date, aheadOfGeneration: true,
      }),
      [`PUT api/topics/${date}/primary`]: () => {
        changed = true
        return fail(409, 'stale_version', '这节课在别处改过了，刷新后再改。')
      },
    })
    const user = userEvent.setup()
    const view = show(page('旧题', '1'))
    await user.click(screen.getByRole('button', { name: '给某一天指定题目' }))
    const dialog = within(await screen.findByRole('dialog'))
    await user.click(await dialog.findByRole('button', { name: /小学部《旧题》/ }))
    const field = await dialog.findByDisplayValue('旧题')
    await user.type(field, '改')
    await user.click(dialog.getByRole('button', { name: '指定这个题目' }))
    expect(await dialog.findByText(/这节课在别处改过了/)).toBeVisible()
    expect(field).toHaveValue('旧题改')
    expect(reload).toHaveBeenCalledOnce()
    if (inQueue) view.rerender(page('新题', '2'))
    expect(dialog.getAllByRole('alert')).toHaveLength(1)
    await user.click(dialog.getByRole('button', { name: '读取新题目' }))
    await waitFor(() => expect(field).toHaveValue('新题'))
    expect(dialog.queryByText(/这节课在别处改过了/)).not.toBeInTheDocument()
    expect(dialog.getByRole('button', { name: '指定这个题目' })).toBeEnabled()
    expect(server.calls.filter(c => c.method === 'PUT')).toHaveLength(1)
  })

  it('lists the lesson days including today with their topics, and the poetry club’s days', async () => {
    fakeServer({ 'GET api/clubs/poetry/plan': ok(poetryPlan), 'GET api/topics': ok({ topics: [] }) })
    show(<Schedule queue={loaded(QUEUE)} />)

    const table = within(screen.getByRole('table', { name: '课程题目' }))
    expect(table.getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '11 月 4 日（周三）光的折射已开课光的折射已通过光的折射已通过',
      '11 月 5 日（周四）仅题目：《秋天的树叶》待生成改待生成指定当天已定',
      '11 月 6 日（周五）光为什么会拐弯待审桥是怎么立起来的题目：《桥》红笔 2 处光的折射已通过',
    ])
    // A lesson made already is shown, not given a topic here: that is done from 审课.
    expect(screen.queryByRole('button', { name: /11 月 6 日/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '给 11 月 5 日（周四） 初中部 指定题目' })).toBeInTheDocument()
    // A lesson begun cannot be changed.
    expect(screen.queryByRole('button', { name: '给 11 月 5 日（周四） 高中部 指定题目' })).not.toBeInTheDocument()
    expect(await screen.findByRole('table', { name: '古诗词社排期' })).toBeInTheDocument()
  })

  it('opens the topic dialog on the day and division chosen, and reads the queue again once a topic is given', async () => {
    const queue = loaded(QUEUE)
    const server = fakeServer({
      'GET api/clubs/poetry/plan': ok(poetryPlan),
      'GET api/topics': ok({ topics: [] }),
      'PUT api/topics/2026-11-05/junior': ok({ result: 'stored' }),
    })
    const user = userEvent.setup()
    show(<Schedule queue={queue} />)

    await user.click(screen.getByRole('button', { name: '给 11 月 5 日（周四） 初中部 指定题目' }))
    const dialog = within(screen.getByRole('dialog'))
    await user.type(dialog.getByRole('textbox', { name: /题目/ }), '桥')
    await user.click(dialog.getByRole('button', { name: '指定这个题目' }))

    expect(await screen.findByRole('status')).toHaveTextContent('已给')
    expect(server.calls.find((call) => call.method === 'PUT')).toMatchObject({
      path: 'api/topics/2026-11-05/junior',
      body: { topic: '桥' },
    })
    expect(queue.reload).toHaveBeenCalled()
  })

  it('says what failed when the queue could not be read', () => {
    fakeServer({ 'GET api/clubs/poetry/plan': ok(poetryPlan) })
    show(<Schedule queue={loaded(undefined, { error: { status: 0, code: 'network', message: '连不上服务器，检查网络后再试。' } as never })} />)
    expect(screen.getByRole('alert')).toHaveTextContent('没能读取课表。')
  })
})
