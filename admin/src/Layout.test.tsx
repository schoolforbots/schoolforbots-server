import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Role } from './api.js'
import { Layout } from './Layout.js'
import {
  dailyStats,
  dayNumbers,
  doudizhuPage,
  fakeServer,
  lessonQueue,
  ok,
  queueSlot,
  show,
  switches,
  weeklyPage,
  YESTERDAY,
} from './test-api.js'

function serve(queue = lessonQueue(), stats = dailyStats(7)) {
  return fakeServer({ 'GET api/stats/daily?days=7': ok(stats), 'GET api/lessons/queue': ok(queue) })
}

// Each test starts on no page, as a first visit does.
beforeEach(() => {
  window.history.replaceState(null, '', '/')
})

/** The sidebar's groups and their pages, as a reader of the list hears them. */
function sidebar() {
  const nav = within(screen.getByRole('navigation', { name: '后台页面' }))
  return nav.getAllByRole('list').map((list) => [
    list.getAttribute('aria-labelledby') === null ? '' : (document.getElementById(list.getAttribute('aria-labelledby')!)?.textContent ?? ''),
    within(list).getAllByRole('link').map((link) => link.textContent),
  ])
}

describe('the layout', () => {
  it('has the school’s name, the logout and the pages in their groups, the first one open', async () => {
    serve()
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(screen.getByText('机器人校园')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出登录' })).toBeInTheDocument()
    expect(sidebar()).toEqual([
      ['里程', ['学校里程']],
      ['运营数据', ['今天', '每周复盘', '审核', '花费和插件', '社团数据', '留言墙', '家长问卷']],
      ['教学', ['排课', '审课']],
      ['学生', ['查学生']],
      ['发布', ['公告', '广播', '大合照']],
      ['系统维护', ['开关和维护']],
      ['系统', ['账号管理', '操作记录']],
    ])
    // Who is logged in, at the sidebar's foot.
    expect(screen.getByText('管理员')).toBeInTheDocument()
    const nav = within(screen.getByRole('navigation', { name: '后台页面' }))
    expect(nav.getByRole('link', { name: '学校里程' })).toHaveAttribute('aria-current', 'page')
    // The address names the page, so a reload comes back to it.
    expect(window.location.hash).toBe('#/milestones')
    // The open page is named by the one h1, and the page itself is the main region of that name.
    expect(screen.getByRole('heading', { level: 1, name: '学校里程' })).toBeInTheDocument()
    expect(screen.getByRole('main', { name: '学校里程' })).toBeInTheDocument()
  })

  it('says it is logging out while it does', async () => {
    fakeServer({
      'GET api/stats/daily?days=7': ok(dailyStats(7)),
      'GET api/lessons/queue': ok(lessonQueue()),
      'POST api/logout': { pending: true },
    })
    const user = userEvent.setup()
    show(<Layout onLoggedOut={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '退出登录' }))
    expect(screen.getByRole('button', { name: '正在退出' })).toBeDisabled()
  })

  it('counts the lessons still to review beside 审课', async () => {
    serve(
      lessonQueue([
        {
          date: '2026-11-04',
          divisions: [
            queueSlot('primary', { status: 'pending', locked: true }),
            queueSlot('junior', { status: 'approved' }),
            queueSlot('senior', { status: 'flagged', flags: 2 }),
          ],
        },
        {
          date: '2026-11-05',
          divisions: [
            queueSlot('primary', { status: 'missing', lessonId: null, version: null }),
            queueSlot('junior', { status: 'pending' }),
            queueSlot('senior', { status: 'approved' }),
          ],
        },
      ]),
    )
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(await screen.findByRole('link', { name: '审课 · 待审 3' })).toBeInTheDocument()
  })

  it('leaves out of the count a lesson missing on a day the model does not make lessons for yet', async () => {
    serve(
      lessonQueue([
        {
          date: '2026-11-05',
          divisions: [queueSlot('primary', { status: 'missing', lessonId: null, version: null }), queueSlot('junior'), queueSlot('senior')],
        },
        {
          date: '2026-11-09',
          aheadOfGeneration: true,
          divisions: [
            queueSlot('primary', { status: 'missing', lessonId: null, version: null }),
            queueSlot('junior', { status: 'pending' }),
            queueSlot('senior'),
          ],
        },
      ]),
    )
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(await screen.findByRole('link', { name: '审课 · 待审 2' })).toBeInTheDocument()
  })

  it('says the count of lessons to review was not read, rather than showing none', async () => {
    fakeServer({ 'GET api/stats/daily?days=7': ok(dailyStats(7)), 'GET api/lessons/queue': { networkError: true } })
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(await screen.findByRole('link', { name: '审课 · 待审数没读到' })).toBeInTheDocument()
  })

  it('shows the weekly review, the student lookup, the clubs, the switches and the notices on their pages', async () => {
    fakeServer({
      'GET api/stats/daily?days=7': ok(dailyStats(7)),
      'GET api/lessons/queue': ok(lessonQueue()),
      'GET api/weekly': ok(weeklyPage()),
      'GET api/weekly/weeks': ok({ weeks: [] }),
      'GET api/switches': ok(switches()),
      'GET api/notices': ok({ notices: [] }),
      'GET api/clubs/doudizhu?days=7': ok(doudizhuPage(7)),
    })
    const user = userEvent.setup()
    show(<Layout onLoggedOut={vi.fn()} />)

    await user.click(screen.getByRole('link', { name: '每周复盘' }))
    expect(await within(screen.getByRole('main', { name: '每周复盘' })).findByRole('combobox', { name: '看哪一周' }))
      .toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '查学生' }))
    expect(within(screen.getByRole('main', { name: '查学生' })).getByRole('textbox', { name: '学号、名字或邮箱' }))
      .toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '社团数据' }))
    expect(await within(screen.getByRole('main', { name: '社团数据' })).findByRole('region', { name: /本周积分榜/ }))
      .toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '开关和维护' }))
    expect(await within(screen.getByRole('main', { name: '开关和维护' })).findByRole('region', { name: '老师用大模型' }))
      .toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '公告' }))
    // The notices' main action sits in the header, beside the page's name.
    expect(await within(screen.getByRole('banner')).findByRole('button', { name: '写新公告' })).toBeInTheDocument()
    expect(screen.queryByText('这一页还在做。')).not.toBeInTheDocument()
  })

  it('shows the review page under 审课, from the same list the sidebar counts', async () => {
    const server = serve(
      lessonQueue([
        {
          date: '2026-11-05',
          divisions: [
            queueSlot('primary', { status: 'approved' }),
            queueSlot('junior', { status: 'missing', lessonId: null, version: null }),
            queueSlot('senior', { status: 'approved', lessonId: 3 }),
          ],
        },
      ]),
    )
    window.history.replaceState(null, '', '/#/review')
    show(<Layout onLoggedOut={vi.fn()} />)

    const panel = within(await screen.findByRole('main', { name: '审课' }))
    expect(screen.getByRole('link', { name: '审课 · 待审 1' })).toHaveAttribute('aria-current', 'page')
    expect(panel.getByRole('button', { name: '初中部 待生成' })).toBeInTheDocument()
    expect(panel.getByText('这几天要审的课都审完了。')).toBeInTheDocument()
    expect(server.calls.filter((call) => call.path === 'api/lessons/queue')).toHaveLength(1)
  })

  it('opens the page named in the address', async () => {
    fakeServer({
      'GET api/stats/daily?days=7': ok(dailyStats(7)),
      'GET api/lessons/queue': ok(lessonQueue()),
      'GET api/switches': { pending: true },
    })
    window.history.replaceState(null, '', '/#/switches')
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(screen.getByRole('link', { name: '开关和维护' })).toHaveAttribute('aria-current', 'page')
  })

  it('sends the address of the old school data page to 今天', async () => {
    fakeServer({ 'GET api/stats/daily?days=7': { pending: true }, 'GET api/lessons/queue': ok(lessonQueue()) })
    window.history.replaceState(null, '', '/#data')
    show(<Layout onLoggedOut={vi.fn()} />)
    expect(await screen.findByRole('heading', { level: 1, name: '今天' })).toBeInTheDocument()
    expect(window.location.hash).toBe('#/today')
  })

  it('reads an address from before the paths, and follows the back button', async () => {
    fakeServer({ 'GET api/lessons/queue': ok(lessonQueue()), 'GET api/switches': { pending: true }, 'GET api/notices': { pending: true } })
    window.history.replaceState(null, '', '/#switches')
    show(<Layout onLoggedOut={vi.fn()} />)
    expect(screen.getByRole('link', { name: '开关和维护' })).toHaveAttribute('aria-current', 'page')

    window.history.replaceState(null, '', '/#/notices')
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
    expect(screen.getByRole('link', { name: '公告' })).toHaveAttribute('aria-current', 'page')
  })

  it.each<Role>(['board', 'ops', 'teach', 'cs', 'maintain'])('has no 大合照 for %s, in the sidebar or by its address', async (role) => {
    const server = fakeServer({})
    window.history.replaceState(null, '', '/#/portraits')
    show(<Layout onLoggedOut={vi.fn()} account={{ name: `${role}1`, roles: [role] }} />)

    expect(sidebar().flatMap(([, pages]) => pages)).not.toContain('大合照')
    expect(await screen.findByRole('heading', { level: 1 })).not.toHaveTextContent('大合照')
    expect(window.location.hash).not.toBe('#/portraits')
    expect(server.calls.filter((call) => call.path.startsWith('api/portraits'))).toEqual([])
  })

  it('gives maintenance the switches alone, and the teaching team its two pages', async () => {
    fakeServer({ 'GET api/lessons/queue': ok(lessonQueue()), 'GET api/switches': { pending: true }, 'GET api/maintenance': { pending: true } })
    const { unmount } = show(<Layout onLoggedOut={vi.fn()} account={{ name: 'maintain1', roles: ['maintain'] }} />)
    expect(sidebar()).toEqual([['系统维护', ['开关和维护']]])
    unmount()
    window.history.replaceState(null, '', '/')
    show(<Layout onLoggedOut={vi.fn()} account={{ name: 'teach1', roles: ['teach'] }} />)
    expect(sidebar()).toEqual([['教学', ['排课', '审课']]])
  })

  it('shows an account only the pages of its roles, and sends it from a page it may not open', async () => {
    fakeServer({ 'GET api/lessons/queue': ok(lessonQueue()), 'GET api/weekly': { pending: true }, 'GET api/weekly/weeks': { pending: true } })
    window.history.replaceState(null, '', '/#/notices')
    show(<Layout onLoggedOut={vi.fn()} account={{ name: 'ops1', roles: ['ops'] }} />)

    expect(sidebar()).toEqual([['运营数据', ['今天', '每周复盘', '审核', '花费和插件', '社团数据', '留言墙', '家长问卷']]])
    expect(await screen.findByRole('heading', { level: 1, name: '今天' })).toBeInTheDocument()
    expect(window.location.hash).toBe('#/today')
  })

  it('shows customer service 留言墙 and 家长问卷 under 运营数据, the pages of that group it may open', async () => {
    fakeServer({ 'GET api/walls': { pending: true } })
    window.history.replaceState(null, '', '/#/walls')
    show(<Layout onLoggedOut={vi.fn()} account={{ name: 'cs1', roles: ['cs'] }} />)

    expect(sidebar()).toEqual([
      ['运营数据', ['留言墙', '家长问卷']],
      ['学生', ['查学生']],
    ])
    expect(await screen.findByRole('heading', { level: 1, name: '留言墙' })).toBeInTheDocument()
  })
})

describe('on a phone', () => {
  /** A window as narrow as a phone: no query of a computer's width matches. */
  function phone() {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  }

  it('folds the sidebar into a menu, which closes when a page is chosen', async () => {
    phone()
    fakeServer({ 'GET api/stats/daily?days=7': ok(dailyStats(7)), 'GET api/lessons/queue': ok(lessonQueue()), 'GET api/weekly': { pending: true }, 'GET api/weekly/weeks': { pending: true } })
    const user = userEvent.setup()
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(screen.queryByRole('navigation', { name: '后台页面' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '菜单' }))
    const menu = within(screen.getByRole('dialog', { name: '菜单' }))
    expect(menu.getByRole('button', { name: '关闭菜单' })).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '每周复盘' }))
    expect(screen.queryByRole('navigation', { name: '后台页面' })).not.toBeInTheDocument()
    expect(await screen.findByRole('heading', { level: 1, name: '每周复盘' })).toBeInTheDocument()
    vi.unstubAllGlobals()
  })

  it('closes the menu on Esc or a click beside it, and gives the focus back to the menu button', async () => {
    phone()
    fakeServer({ 'GET api/stats/daily?days=7': { pending: true }, 'GET api/lessons/queue': ok(lessonQueue()) })
    const user = userEvent.setup()
    show(<Layout onLoggedOut={vi.fn()} />)

    const opener = screen.getByRole('button', { name: '菜单' })
    await user.click(opener)
    expect(screen.getByRole('dialog', { name: '菜单' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: '菜单' })).not.toBeInTheDocument()
    expect(opener).toHaveFocus()

    await user.click(opener)
    // The grey cover beside the panel is the panel's parent.
    const cover = screen.getByRole('dialog', { name: '菜单' }).parentElement!
    await user.click(cover)
    expect(screen.queryByRole('dialog', { name: '菜单' })).not.toBeInTheDocument()
    vi.unstubAllGlobals()
  })

  it('says to open a page that changes things on a computer', async () => {
    phone()
    const server = fakeServer({ 'GET api/lessons/queue': ok(lessonQueue()) })
    window.history.replaceState(null, '', '/#/switches')
    show(<Layout onLoggedOut={vi.fn()} />)

    expect(screen.getByRole('status')).toHaveTextContent('“开关和维护”这一页要改东西，请用电脑打开。')
    expect(server.calls.map((call) => call.path)).not.toContain('api/switches')
    vi.unstubAllGlobals()
  })
})
