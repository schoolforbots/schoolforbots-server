import type { ReactNode } from 'react'
import type { LessonQueue, Loaded } from './api.js'
import { navigate } from './route.js'
import { Broadcasts } from './pages/Broadcasts.js'
import { Clubs } from './pages/Clubs.js'
import { Data } from './pages/Data.js'
import { Notices } from './pages/Notices.js'
import { Review } from './pages/Review.js'
import { Schedule } from './pages/Schedule.js'
import { Students } from './pages/Students.js'
import { Switches } from './pages/Switches.js'
import { Weekly } from './pages/Weekly.js'

// Every page of the admin, in one list: which group of the sidebar it is in, who may open it, and whether it changes
// things. A new page is one entry here (and its component); the sidebar, the address, the check of who may open it
// and the note on a phone follow from it. The server checks every route by the same roles (`src/admin/roles.ts`):
// hiding a page here is only for the eye.
//
// The groups are the teams the admin serves: the founders see how far the school has come (里程), the upkeep team the
// numbers of each day and week and the switches (运维), the operations team prepares, schedules, reviews and edits
// what is taught (教学), customer service looks students up (学生). What is sent to everyone (发布) and the admin's
// own settings (系统) are for the admin alone for now.

/** A role an account may have; `admin` may open and change everything. */
export type Role = 'admin' | 'board' | 'maintain' | 'ops' | 'cs'

export const ROLE_NAMES: Record<Role, string> = {
  admin: '管理员',
  board: '创始团队',
  maintain: '维护团队',
  ops: '运营团队',
  cs: '客服团队',
}

export type GroupKey = 'milestones' | 'upkeep' | 'teaching' | 'students' | 'publishing' | 'system'

/** The groups, in the order of the sidebar, each with the roles that may open its pages (the admin aside). */
export const GROUPS: { key: GroupKey; name: string; roles: Role[] }[] = [
  { key: 'milestones', name: '里程', roles: ['board'] },
  { key: 'upkeep', name: '运维', roles: ['maintain'] },
  { key: 'teaching', name: '教学', roles: ['ops'] },
  { key: 'students', name: '学生', roles: ['cs'] },
  { key: 'publishing', name: '发布', roles: [] },
  { key: 'system', name: '系统', roles: [] },
]

/**
 * What a page is given: the lesson queue the sidebar counts (审课 and 排课 show it too), the rest of its address, and
 * whether this account may open another page (a page offers a way there only if it may).
 */
export interface PageContext {
  queue: Loaded<LessonQueue>
  rest: string[]
  may: (key: string) => boolean
}

export interface AdminPage {
  key: string
  name: string
  group: GroupKey
  /** The page changes things: on a phone it says to open it on a computer, rather than showing itself. */
  editing: boolean
  render: (context: PageContext) => ReactNode
}

export const PAGES: AdminPage[] = [
  { key: 'milestones', name: '学校里程', group: 'milestones', editing: false, render: () => <Data view="milestones" /> },
  {
    key: 'today',
    name: '今天',
    group: 'upkeep',
    editing: false,
    render: ({ may }) => <Data view="today" onGoReview={may('review') ? () => navigate('review') : undefined} />,
  },
  { key: 'weekly', name: '每周复盘', group: 'upkeep', editing: false, render: () => <Weekly view="review" /> },
  { key: 'moderation', name: '审核', group: 'upkeep', editing: true, render: () => <Weekly view="moderation" /> },
  {
    key: 'costs',
    name: '花费和插件',
    group: 'upkeep',
    editing: false,
    render: () => (
      <div className="space-y-6">
        <Weekly view="costs" />
        <Data view="plugins" />
      </div>
    ),
  },
  { key: 'clubs', name: '社团数据', group: 'upkeep', editing: false, render: () => <Clubs /> },
  { key: 'switches', name: '开关和维护', group: 'upkeep', editing: true, render: () => <Switches /> },
  { key: 'schedule', name: '排课', group: 'teaching', editing: true, render: ({ queue }) => <Schedule queue={queue} /> },
  { key: 'review', name: '审课', group: 'teaching', editing: true, render: ({ queue }) => <Review queue={queue} /> },
  { key: 'students', name: '查学生', group: 'students', editing: false, render: () => <Students /> },
  { key: 'notices', name: '公告', group: 'publishing', editing: true, render: () => <Notices /> },
  { key: 'broadcasts', name: '广播', group: 'publishing', editing: true, render: () => <Broadcasts /> },
]

/** The pages of old addresses, gone to where their parts are now. */
export const MOVED: Record<string, string> = { data: 'today' }

/** The roles that may open a page: its group's, and the admin's. */
export function rolesOf(page: AdminPage): Role[] {
  return ['admin', ...(GROUPS.find((group) => group.key === page.group)?.roles ?? [])]
}

/** Whether an account with `roles` may open `page`. */
export function canOpen(page: AdminPage, roles: readonly Role[]): boolean {
  return rolesOf(page).some((role) => roles.includes(role))
}

/** The pages an account may open, in the order of the sidebar. */
export function pagesFor(roles: readonly Role[]): AdminPage[] {
  const order = GROUPS.map((group) => group.key)
  return PAGES.filter((page) => canOpen(page, roles)).sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
}
