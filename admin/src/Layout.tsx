import { useEffect, useId, useState, type ReactNode } from 'react'
import { ApiError, compatibleQueue, LESSON_QUEUE_PATH, lessonsToReview, logout, useLoad, type LessonQueue, type SessionAccount } from './api.js'
import { DESKTOP, useMedia, WIDE } from './media.js'
import { GROUPS, MOVED, pagesFor, ROLE_NAMES, type AdminPage } from './pages.js'
import { navigate, routePath, useRoute } from './route.js'
import { Badge, Button, PAGE_ACTIONS_ID, Tip } from './ui.js'
import { cardSurface } from './components/ui/card.js'
import { Dialog, DialogTitle, SheetContent } from './components/ui/dialog.js'
import { cn } from './lib/utils.js'

// The frame of the admin pages, after HyperUI's analytics dashboard template: the school's name and the pages down a
// navy sidebar, in their groups (`pages.tsx`), the open one in teal, the account and logging out at its foot; on the
// right, a header with the page's name and its main actions (PageActions), and the page itself on the light grey.
// Narrower than `WIDE`, the sidebar slides in from the left as a sheet (components/ui/dialog.tsx), opened by a menu
// button at the top; on a phone, a page that changes things says to open it on a computer. The open page is in the address (`route.ts`).

/** The school's name, at the top of the navy sidebar (`onNavy`) and over the login card. */
export function Brand({ onNavy = false }: { onNavy?: boolean }) {
  return (
    <p className="flex items-center gap-3">
      <span
        aria-hidden="true"
        className={
          'grid size-10 place-content-center rounded-lg text-base font-bold ' +
          (onNavy ? 'bg-accent text-white' : 'bg-gray-900 text-white')
        }
      >
        校
      </span>
      <span className="flex flex-col leading-tight">
        <span className={'text-sm font-semibold ' + (onNavy ? 'text-white' : 'text-gray-900')}>机器人校园</span>
        <span className={'text-xs ' + (onNavy ? 'text-gray-300' : 'text-gray-600')}>运营后台</span>
      </span>
    </p>
  )
}

function NavItem({ page, current, badge, onOpen }: { page: AdminPage; current: boolean; badge?: string; onOpen: () => void }) {
  return (
    <li>
      <a
        href={routePath(page.key)}
        aria-current={current ? 'page' : undefined}
        aria-label={badge === undefined ? undefined : `${page.name} · ${badge}`}
        onClick={onOpen}
        className={
          'flex items-center justify-between gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors ' +
          (current ? 'bg-accent text-white' : 'text-gray-300 hover:bg-gray-800 hover:text-white')
        }
      >
        {page.name}
        {badge !== undefined && (
          <Badge tone="red" className="px-2">
            {badge}
          </Badge>
        )}
      </a>
    </li>
  )
}

/** The sidebar's pages under the names of their groups; a group with no page the account may open is left out. */
function Nav({
  pages,
  current,
  badges,
  onOpen,
}: {
  pages: AdminPage[]
  current: string
  badges: Record<string, string | undefined>
  onOpen: () => void
}) {
  return (
    <nav aria-label="后台页面" className="mt-6 space-y-5">
      {GROUPS.map((group) => {
        const inGroup = pages.filter((page) => page.group === group.key)
        if (inGroup.length === 0) return null
        return (
          <div key={group.key}>
            <p id={`nav-${group.key}`} className="px-4 text-xs font-medium tracking-wide text-gray-400">
              {group.name}
            </p>
            <ul aria-labelledby={`nav-${group.key}`} className="mt-1 space-y-1">
              {inGroup.map((page) => (
                <NavItem key={page.key} page={page} current={page.key === current} badge={badges[page.key]} onOpen={onOpen} />
              ))}
            </ul>
          </div>
        )
      })}
    </nav>
  )
}

/** A page that changes things, opened on a phone: what it is, and to open it on a computer. */
function OnComputer({ page }: { page: AdminPage }) {
  return (
    <div className={cn(cardSurface, 'p-5 text-sm text-gray-700')} role="status">
      <p className="font-medium text-gray-900">“{page.name}”这一页要改东西，请用电脑打开。</p>
      <p className="mt-2">手机上只能看只读的页面。</p>
    </div>
  )
}

const ADMIN: SessionAccount = { name: 'admin', roles: ['admin'] }

export function Layout({ onLoggedOut, account = ADMIN }: { onLoggedOut: () => void; account?: SessionAccount }) {
  const roles = account.roles
  const route = useRoute()
  const wide = useMedia(WIDE)
  const desktop = useMedia(DESKTOP)
  const [menuOpen, setMenuOpen] = useState(false)
  const pages = pagesFor(roles)
  const page = pages.find((one) => one.key === route.page)
  const shown = page ?? pages[0]
  const titleId = useId()
  // 审课's count, and the list 审课 and 排课 show: read only for an account that may open them.
  const mayReview = pages.some((one) => one.key === 'review')
  const read = useLoad<LessonQueue>(mayReview ? LESSON_QUEUE_PATH : null)
  const { reload } = read
  useEffect(() => {
    if (!mayReview) return
    const onPage = () => {
      if (['review', 'schedule'].includes(window.location.hash.split('/')[1] ?? '')) reload()
    }
    const visible = () => { if (document.visibilityState === 'visible') reload() }
    window.addEventListener('hashchange', onPage)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.removeEventListener('hashchange', onPage)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [mayReview, reload])
  const invalid = read.data !== undefined && !compatibleQueue(read.data)
  const queue = invalid || read.error ? {
    ...read, data: undefined,
    error: read.error ?? new ApiError(428, 'lesson_revision_required', '课程数据不完整或版本不兼容，请刷新后重试。'),
  } : read
  // The count beside 审课; a list that could not be read says so, rather than looking like nothing to review.
  let reviewBadge: string | undefined
  if (queue.data !== undefined) {
    const toReview = lessonsToReview(queue.data)
    if (toReview > 0) reviewBadge = `待审 ${toReview}`
  } else if (queue.error !== undefined && !queue.loading) reviewBadge = '待审数没读到'
  const [leaving, setLeaving] = useState(false)
  const [leaveFailure, setLeaveFailure] = useState<string>()

  // An address with no page, or one this account may not open, goes to the first page it may; an old page's address
  // goes to where it is now.
  useEffect(() => {
    if (page !== undefined) return
    const moved = pages.find((one) => one.key === MOVED[route.page])
    const to = moved ?? shown
    if (to !== undefined) navigate(to.key, [], true)
  }, [page, shown, pages, route.page])

  useEffect(() => {
    if (shown !== undefined) document.title = `${shown.name} · 机器人校园后台`
  }, [shown])

  // The menu closes once the window is wide enough for the sidebar.
  useEffect(() => {
    if (wide) setMenuOpen(false)
  }, [wide])

  async function leave() {
    setLeaving(true)
    setLeaveFailure(undefined)
    try {
      await logout()
      onLoggedOut()
    } catch (error) {
      setLeaveFailure(`没能退出：${(error as ApiError).message}`)
      setLeaving(false)
    }
  }

  const sidebar = (
    <>
      <div className="p-4">
        <Brand onNavy />
        <Nav pages={pages} current={shown?.key ?? ''} badges={{ review: reviewBadge }} onOpen={() => setMenuOpen(false)} />
      </div>
      <div className="sticky inset-x-0 bottom-0 mt-auto border-t border-gray-800 bg-gray-900 p-4">
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="grid size-10 shrink-0 place-content-center rounded-full bg-accent text-sm font-semibold text-white uppercase">
            {account.name.slice(0, 1)}
          </span>
          <p className="min-w-0 flex-1 text-sm text-white">
            <strong className="block truncate font-medium">{account.name}</strong>
            <span className="block truncate text-xs text-gray-300">{roles.map((role) => ROLE_NAMES[role]).join('、')}</span>
          </p>
        </div>
        {leaveFailure !== undefined && (
          <p className="mt-3 text-xs text-white" role="alert">
            {leaveFailure}
          </p>
        )}
        <Button className="mt-3" block size="small" onClick={leave} disabled={leaving}>
          {leaving ? '正在退出' : '退出登录'}
        </Button>
      </div>
    </>
  )

  let content: ReactNode
  if (shown === undefined) content = <p className="text-sm text-gray-700">这个账号还没有能打开的页面，请找管理员。</p>
  else if (shown.editing && !desktop) content = <OnComputer page={shown} />
  else {
    const may = (key: string) => pages.some((one) => one.key === key)
    content = <div key={shown.key}>{shown.render({ queue, rest: page === undefined ? [] : route.rest, may })}</div>
  }

  return (
    <div className="flex min-h-screen bg-gray-50">
      {wide ? (
        <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col justify-between overflow-y-auto nav-dark bg-gray-900">
          {sidebar}
        </aside>
      ) : (
        menuOpen && (
          <Dialog onClose={() => setMenuOpen(false)}>
            <SheetContent id="menu" className="overflow-y-auto nav-dark bg-gray-900">
              <div className="flex items-center justify-between gap-2 px-4 pt-3">
                <DialogTitle className="text-sm font-semibold text-white">菜单</DialogTitle>
                <Button size="small" onClick={() => setMenuOpen(false)}>
                  关闭菜单
                </Button>
              </div>
              {sidebar}
            </SheetContent>
          </Dialog>
        )
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Narrower than the sidebar needs, the menu bar and the page's header stay at the top as the page scrolls. */}
        <div className={wide ? undefined : 'sticky top-0 z-30 shadow-sm'}>
          {!wide && (
            <div className="flex items-center gap-3 bg-gray-900 px-4 py-2">
              <Button size="small" aria-expanded={menuOpen} aria-controls="menu" aria-haspopup="dialog" onClick={() => setMenuOpen(true)}>
                菜单
              </Button>
              <span className="text-sm font-semibold text-white">机器人校园 · 后台</span>
            </div>
          )}
          <header className="flex min-h-15 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-gray-200 bg-white px-4 py-3 md:px-6">
            <h1 id={titleId} className="text-xl font-bold text-gray-900 md:text-2xl">
              {shown?.name ?? '没有可以打开的页面'}
            </h1>
            <div id={PAGE_ACTIONS_ID} className="flex flex-wrap items-center justify-end gap-2" />
          </header>
        </div>
        <main aria-labelledby={titleId} className="w-full min-w-0 flex-1 px-4 py-5 md:px-6">
          {content}
        </main>
      </div>
    </div>
  )
}

/** Before the session is known (checking it, or failing to): the page with nothing in the sidebar. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center bg-gray-50 px-6 pt-24">
      <Brand />
      <main className="mt-8 w-full max-w-md">{children}</main>
    </div>
  )
}
