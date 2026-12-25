import type { ReactNode } from 'react'
import type { LessonQueue, Loaded, Role } from './api.js'
import { Accounts } from './pages/Accounts.js'
import { Actions } from './pages/Actions.js'
import { Broadcasts } from './pages/Broadcasts.js'
import { Clubs } from './pages/Clubs.js'
import { Data } from './pages/Data.js'
import { Notices } from './pages/Notices.js'
import { Portraits } from './pages/Portraits.js'
import { Questionnaire } from './pages/Questionnaire.js'
import { Review } from './pages/Review.js'
import { Schedule } from './pages/Schedule.js'
import { Students } from './pages/Students.js'
import { Switches } from './pages/Switches.js'
import { Walls } from './pages/Walls.js'
import { Weekly } from './pages/Weekly.js'

// Every page of the admin, in one list: which group of the sidebar it is in, who may open it, and whether it changes
// things. A new page is one entry here (and its component); the sidebar, the address, the check of who may open it
// and the note on a phone follow from it. The server checks every route by the same roles (`src/admin/roles.ts`):
// hiding a page here is only for the eye.
//
// The groups are the teams the admin serves: the founders see how far the school has come (里程); operations follow
// the numbers of each day and week, the moderation, the spend and the clubs (运营数据); the teaching team prepares,
// schedules, reviews and edits what is taught (教学); customer service looks students up (学生); maintenance runs the
// switches and the maintenance windows (系统维护). What is sent to everyone (发布) and the admin's own settings (系统)
// are for the admin alone for now.

/** A role an account may have; `admin` may open and change everything. */
export type { Role }

export const ROLE_NAMES: Record<Role, string> = {
  admin: '管理员',
  board: '创始团队',
  ops: '运营团队',
  teach: '教学团队',
  cs: '客服团队',
  maintain: '维护团队',
}

export type GroupKey = 'milestones' | 'operations' | 'teaching' | 'students' | 'publishing' | 'upkeep' | 'system'

/** The groups, in the order of the sidebar, each with the roles that may open its pages (the admin aside). */
export const GROUPS: { key: GroupKey; name: string; roles: Role[] }[] = [
  { key: 'milestones', name: '里程', roles: ['board'] },
  { key: 'operations', name: '运营数据', roles: ['ops'] },
  { key: 'teaching', name: '教学', roles: ['teach'] },
  { key: 'students', name: '学生', roles: ['cs'] },
  { key: 'publishing', name: '发布', roles: [] },
  { key: 'upkeep', name: '系统维护', roles: ['maintain'] },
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
  /** Roles besides its group's that may open it (and see it in the sidebar under that group). */
  alsoFor?: Role[]
  render: (context: PageContext) => ReactNode
}

export const PAGES: AdminPage[] = [
  { key: 'milestones', name: '学校里程', group: 'milestones', editing: false, render: () => <Data view="milestones" /> },
  { key: 'today', name: '今天', group: 'operations', editing: false, render: () => <Data view="today" /> },
  { key: 'weekly', name: '每周复盘', group: 'operations', editing: false, render: () => <Weekly view="review" /> },
  { key: 'moderation', name: '审核', group: 'operations', editing: true, render: () => <Weekly view="moderation" /> },
  {
    key: 'costs',
    name: '花费和插件',
    group: 'operations',
    editing: false,
    render: () => (
      <div className="space-y-6">
        <Weekly view="costs" />
        <Data view="plugins" />
      </div>
    ),
  },
  { key: 'clubs', name: '社团数据', group: 'operations', editing: false, render: () => <Clubs /> },
  // Operations look after the walls and take notes down; customer service may read them.
  { key: 'walls', name: '留言墙', group: 'operations', editing: true, alsoFor: ['cs'], render: () => <Walls /> },
  // Read on a phone too; only its switch, the admin's, asks for a computer.
  { key: 'questionnaire', name: '家长问卷', group: 'operations', editing: false, alsoFor: ['cs'], render: () => <Questionnaire /> },
  { key: 'switches', name: '开关和维护', group: 'upkeep', editing: true, render: () => <Switches /> },
  { key: 'schedule', name: '排课', group: 'teaching', editing: true, render: ({ queue }) => <Schedule queue={queue} /> },
  { key: 'review', name: '审课', group: 'teaching', editing: true, render: ({ queue }) => <Review queue={queue} /> },
  { key: 'students', name: '查学生', group: 'students', editing: false, render: ({ rest }) => <Students studentId={rest[0]} /> },
  { key: 'notices', name: '公告', group: 'publishing', editing: true, render: () => <Notices /> },
  { key: 'broadcasts', name: '广播', group: 'publishing', editing: true, render: () => <Broadcasts /> },
  // Looked at on a phone too, as the questionnaire is.
  { key: 'portraits', name: '大合照', group: 'publishing', editing: false, render: () => <Portraits /> },
  { key: 'accounts', name: '账号管理', group: 'system', editing: true, render: () => <Accounts /> },
  { key: 'actions', name: '操作记录', group: 'system', editing: false, render: () => <Actions /> },
]

/** The pages of old addresses, gone to where their parts are now. */
export const MOVED: Record<string, string> = { data: 'today' }

/** The roles that may open a page: its group's, and the admin's. */
export function rolesOf(page: AdminPage): Role[] {
  return ['admin', ...(GROUPS.find((group) => group.key === page.group)?.roles ?? []), ...(page.alsoFor ?? [])]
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
