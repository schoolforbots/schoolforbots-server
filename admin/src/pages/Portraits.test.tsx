import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Portrait, PortraitsPage, PortraitSwitch } from '../api.js'
import { fail, fakeServer, ok, show, type Route } from '../test-api.js'
import { Portraits } from './Portraits.js'

const portrait = (id: number, more: Partial<Portrait> = {}): Portrait => ({
  id,
  studentId: 36 + id,
  aiName: `小鱼${id}`,
  receivedAt: '2026-12-02T02:00:00.000Z',
  reviewedAt: null,
  anonymous: false,
  hasOther: false,
  ...more,
})
const page = (portraits: Portrait[], more: Partial<PortraitsPage> = {}): PortraitsPage => ({ portraits, nextAfter: null, totals: { waiting: portraits.length, shown: 1 }, ...more })
const closed: PortraitSwitch = { open: false, changedAt: null }
const shown = (more: Partial<Portrait> = {}) => portrait(9, { reviewedAt: '2026-12-03T02:00:00.000Z', ...more })

const ROUTES: Record<string, Route> = {
  'GET api/portraits/switch': ok(closed),
  'GET api/portraits?state=waiting': ok(page([portrait(1), portrait(2, { hasOther: true })])),
  'GET api/portraits?state=shown': ok(page([shown()], { totals: { waiting: 2, shown: 1 } })),
}

/** A picture's card, by its student's name, its picture read. */
async function card(name: string) {
  const found = await screen.findByRole('article', { name })
  const picture = within(found).queryByRole('img')
  if (picture !== null) fireEvent.load(picture)
  return within(found)
}
const cards = async (name: string) => within(await screen.findByRole('list', { name })).getAllByRole('article').map((one) => one.textContent)

afterEach(() => vi.restoreAllMocks())

describe('大合照: the lists', () => {
  it('says whose each is, when it came, and whether it is new or takes the place of one shown', async () => {
    fakeServer(ROUTES)
    const user = userEvent.setup()
    show(<Portraits />)
    expect(await cards('待审的图')).toEqual([
      '小鱼1 #0037新交2026 年 12 月 2 日 10:00 交通过不通过放大',
      '小鱼2 #0038换图2026 年 12 月 2 日 10:00 交通过后换下现在展示的那张。通过不通过放大',
    ])
    expect(await screen.findByRole('radio', { name: '待审 2' })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: '展示中 1' }))
    expect(await cards('展示中的图')).toEqual(['小鱼9 #0045' + '2026 年 12 月 2 日 10:00 交2026 年 12 月 3 日 10:00 通过取下放大'])
  })

  it('shows a name with markup in it as plain text', async () => {
    fakeServer({ ...ROUTES, 'GET api/portraits?state=waiting': ok(page([portrait(1, { aiName: '<b>"小\'鱼"</b>' })])) })
    show(<Portraits />)
    expect(await screen.findByRole('article', { name: '<b>"小\'鱼"</b> #0037' })).toBeInTheDocument()
    expect(document.querySelector('article b')).toBeNull()
  })

  it('reads on from where the page ended, each once, and says when there are new ones', async () => {
    const totals = { waiting: 3, shown: 0 }
    const server = fakeServer({
      ...ROUTES,
      'GET api/portraits?state=waiting': ok(page([portrait(1)], { nextAfter: 1, totals })),
      'GET api/portraits?state=waiting&after=1': fail(500, 'internal', '服务出错了。'),
    })
    const user = userEvent.setup()
    show(<Portraits />)
    await user.click(await screen.findByRole('button', { name: '再读后面的图' }))
    expect(await screen.findByText('没能读取后面的图。服务出错了。')).toBeInTheDocument()
    server.routes['GET api/portraits?state=waiting&after=1'] = ok(page([portrait(2)], { totals }))
    await user.click(screen.getByRole('button', { name: '再读后面的图' }))
    expect(await screen.findByText('列表读过以后又有新的图，点“刷新列表”就能看到。')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(2)
    server.routes['GET api/portraits?state=waiting'] = ok(page([portrait(1), portrait(2), portrait(3)]))
    await user.click(screen.getByRole('button', { name: '刷新列表' }))
    expect(await screen.findByText('后面没有了。')).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(3)
  })

  it('tells none waiting from a list that could not be read, which may be read again', async () => {
    const server = fakeServer({ ...ROUTES, 'GET api/portraits?state=waiting': fail(500, 'internal', '服务出错了。') })
    const user = userEvent.setup()
    show(<Portraits />)
    expect(await screen.findByText('没能读取待审的图。服务出错了。')).toBeInTheDocument()
    server.routes['GET api/portraits?state=waiting'] = ok(page([]))
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByText('没有待审的图。家长交了新图，会出现在这里。')).toBeInTheDocument()
  })

  it('puts every picture on a light or a dark backdrop, and enlarges one on the same', async () => {
    fakeServer(ROUTES)
    const user = userEvent.setup()
    show(<Portraits />)
    const first = await card('小鱼1 #0037')
    expect(first.getByRole('img')).toHaveAttribute('src', 'api/portraits/1/image')
    expect(first.getByRole('img').parentElement).toHaveClass('bg-white')
    await user.click(screen.getByRole('radio', { name: '深色底' }))
    expect(first.getByRole('img').parentElement).toHaveClass('bg-gray-900')
    const opener = first.getByRole('button', { name: '放大' })
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: '小鱼1 #0037' })
    expect(within(dialog).getByRole('img').parentElement).toHaveClass('bg-gray-900')
    await user.click(within(dialog).getByRole('button', { name: '关闭' }))
    expect(opener).toHaveFocus()
  })

  it('will not let through a picture that could not be looked at, and reads it again on asking', async () => {
    fakeServer(ROUTES)
    const user = userEvent.setup()
    show(<Portraits />)
    const first = within(await screen.findByRole('article', { name: '小鱼1 #0037' }))
    fireEvent.error(first.getByRole('img'))
    expect(first.getByRole('alert')).toHaveTextContent('没能读取这张图。')
    expect(first.getByRole('button', { name: '通过' })).toBeDisabled()
    expect(first.getByRole('button', { name: '不通过' })).toBeEnabled()
    await user.click(first.getByRole('button', { name: '重新读取' }))
    fireEvent.load(first.getByRole('img'))
    expect(first.getByRole('button', { name: '通过' })).toBeEnabled()
  })
})

describe('大合照: letting through, turning down and taking off', () => {
  it('lets one through at a click, and leaves it where it is, saying so', async () => {
    const server = fakeServer({ ...ROUTES, 'POST api/portraits/1/approve': ok({ totals: { waiting: 1, shown: 2 } }) })
    const user = userEvent.setup()
    show(<Portraits />)
    const first = await card('小鱼1 #0037')
    await user.click(first.getByRole('button', { name: '通过' }))
    expect(await first.findByRole('status')).toHaveTextContent('已通过。')
    expect(first.getByRole('status')).toHaveFocus()
    expect(first.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: '待审 1' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '展示中 2' })).toBeInTheDocument()
    expect(screen.getByText('后面没有了。')).toBeInTheDocument()
    expect(server.calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })

  it.each([
    ['真人照片', 'real_person'],
    ['内容不合适', 'unsuitable'],
    ['没有剪好', 'not_cut_out'],
    ['可能侵权', 'infringement'],
  ])('turns one down for %s, without words', async (label, reason) => {
    const server = fakeServer({ ...ROUTES, 'POST api/portraits/1/reject': ok({ totals: { waiting: 1, shown: 1 } }) })
    const user = userEvent.setup()
    show(<Portraits />)
    const first = await card('小鱼1 #0037')
    await user.click(first.getByRole('button', { name: '不通过' }))
    const dialog = within(screen.getByRole('dialog', { name: '不通过这张图？' }))
    expect(dialog.getByRole('button', { name: '不通过' })).toBeDisabled()
    await user.click(dialog.getByRole('radio', { name: label }))
    await user.click(dialog.getByRole('button', { name: '不通过' }))
    expect(await first.findByRole('status')).toHaveTextContent(`没有通过，原因：${label}。`)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(server.calls.at(-1)).toMatchObject({ path: 'api/portraits/1/reject', body: { reason } })
  })

  it('takes one off for another reason only with words, at most 100 of them', async () => {
    const server = fakeServer({ ...ROUTES, 'POST api/portraits/9/remove': ok({ totals: { waiting: 2, shown: 0 } }) })
    const user = userEvent.setup()
    show(<Portraits />)
    await user.click(await screen.findByRole('radio', { name: '展示中 1' }))
    const only = await card('小鱼9 #0045')
    await user.click(only.getByRole('button', { name: '取下' }))
    const dialog = within(screen.getByRole('dialog', { name: '取下这张图？' }))
    const send = dialog.getByRole('button', { name: '取下' })
    await user.click(dialog.getByRole('radio', { name: '其他' }))
    const words = dialog.getByRole('textbox', { name: '给家长的说明（必填）' })
    expect(send).toBeDisabled()
    fireEvent.change(words, { target: { value: '  \n ' } })
    expect(send).toBeDisabled()
    // Counted in characters: an emoji is one.
    fireEvent.change(words, { target: { value: '🐟'.repeat(101) } })
    expect(send).toBeDisabled()
    expect(words).toHaveAccessibleDescription('说明最多 100 个字，现在有 101 个，请删短一些。')
    expect(words).toHaveValue('🐟'.repeat(101))
    fireEvent.change(words, { target: { value: '🐟'.repeat(100) } })
    await user.click(send)
    expect(await only.findByRole('status')).toHaveTextContent('已取下，原因：其他。')
    expect(server.calls.at(-1)).toMatchObject({ path: 'api/portraits/9/remove', body: { reason: 'other', note: '🐟'.repeat(100) } })
  })

  it('says what became of one the parent changed, on the card and with nothing more to press', async () => {
    const words = '图片已变化：家长把这张图撤回了。这次操作没有生效。'
    const server = fakeServer({ ...ROUTES, 'POST api/portraits/1/approve': fail(409, 'portrait_changed', words), 'POST api/portraits/2/reject': fail(409, 'portrait_handled', '这张图已经处理过了，请刷新后再看。') })
    const user = userEvent.setup()
    show(<Portraits />)
    const first = await card('小鱼1 #0037')
    server.routes['GET api/portraits?state=waiting'] = ok(page([portrait(2)]))
    await user.click(first.getByRole('button', { name: '通过' }))
    expect(await first.findByRole('alert')).toHaveTextContent(words)
    expect(first.queryByRole('button')).not.toBeInTheDocument()
    expect(await screen.findByRole('radio', { name: '待审 1' })).toBeInTheDocument()
    expect(screen.getByText('后面没有了。')).toBeInTheDocument()

    const second = await card('小鱼2 #0038')
    await user.click(second.getByRole('button', { name: '不通过' }))
    await user.click(screen.getByRole('radio', { name: '没有剪好' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '不通过' }))
    expect(await second.findByRole('alert')).toHaveTextContent('这张图已经处理过了，请刷新后再看。')
    await waitFor(() => expect(second.getByRole('alert')).toHaveFocus())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps one of a student waiting for a class as it is, saying why nothing was done', async () => {
    const words = '这名学生正在等分班，分好班再审。'
    fakeServer({ ...ROUTES, 'POST api/portraits/1/approve': fail(409, 'student_unassigned', words), 'POST api/portraits/1/reject': fail(409, 'student_unassigned', words) })
    const user = userEvent.setup()
    show(<Portraits />)
    const first = await card('小鱼1 #0037')
    await user.click(first.getByRole('button', { name: '通过' }))
    expect(await first.findByRole('alert')).toHaveTextContent(words)
    expect(first.getByRole('button', { name: '通过' })).toBeEnabled()
    await user.click(first.getByRole('button', { name: '不通过' }))
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('radio', { name: '可能侵权' }))
    await user.click(dialog.getByRole('button', { name: '不通过' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent(words)
    expect(dialog.getByRole('radio', { name: '可能侵权' })).toBeChecked()
  })
})

describe('大合照: the switch', () => {
  it('says it is closed, and opens on a second click, which says what has to come first', async () => {
    const server = fakeServer({ ...ROUTES, 'PUT api/portraits/switch': ok({ open: true, changedAt: '2026-12-02T03:00:00.000Z' }) })
    const user = userEvent.setup()
    show(<Portraits />)
    expect(await screen.findByText('现在关闭')).toBeInTheDocument()
    expect(screen.getByText('还没有打开过。')).toBeInTheDocument()
    const opener = screen.getByRole('button', { name: '打开大合照' })
    await user.click(opener)
    expect(screen.getByRole('dialog', { name: '打开首页大合照？' })).toHaveTextContent('校规补充发布、主人同意后才能打开。')
    await user.click(screen.getByRole('button', { name: '先不开' }))
    expect(opener).toHaveFocus()
    expect(server.calls.some((call) => call.method === 'PUT')).toBe(false)
    await user.click(opener)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '打开大合照' }))
    expect(await screen.findByText('现在开放')).toBeInTheDocument()
    expect(screen.getByText('最近一次打开：2026 年 12 月 2 日 11:00。')).toBeInTheDocument()
    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', path: 'api/portraits/switch', body: { open: true } })
  })

  it('still lets pictures be reviewed while its state could not be read', async () => {
    fakeServer({ ...ROUTES, 'GET api/portraits/switch': { networkError: true } })
    show(<Portraits />)
    expect(await screen.findByText(/没能读取大合照的开关/)).toBeInTheDocument()
    expect(await cards('待审的图')).toHaveLength(2)
  })
})
