import type { AdminRole } from '../shared/schema.js'

// Who may use each route of the admin API. `admin` may use every one; every other account only those its roles are
// listed for. Every route behind the login must be in `ROUTE_ROLES`: one that is not stops the start (see
// `rolesOfRoute`), so a new route cannot be left open by forgetting it. The pages hide what an account may not use
// (`admin/src/pages.tsx`), but this is the check.
//
// The roles are the teams the admin serves: the founders (board) see the school's milestones; operations (ops) the
// numbers of each day and week, the moderation, the spend and the clubs; the teaching team (teach) prepares, reviews
// and plans lessons and the poetry club's days; customer service (cs) looks students up and gives back the day's tries;
// maintenance (maintain) runs the switches and the maintenance windows. What is sent to everyone and the accounts are
// for `admin` alone.

/** Every role an account may be given, `admin` aside. */
export const ADMIN_ROLES: readonly AdminRole[] = ['board', 'ops', 'teach', 'cs', 'maintain']

/** Any account that is logged in. */
const ANY = 'any' as const

/** `METHOD /path` (as registered under `api/`) → the roles besides `admin` that may use it; `[]` for `admin` alone. */
export const ROUTE_ROLES: Record<string, readonly AdminRole[] | typeof ANY> = {
  'GET /session': ANY,
  'POST /logout': ANY,

  // 学校里程 (board) and 今天, 花费和插件 (ops): one answer; the lessons' reminders only go to who may review them.
  'GET /stats/daily': ['board', 'ops'],

  'GET /weekly': ['ops'],
  'GET /weekly/weeks': ['ops'],
  'POST /exclusions': ['ops'],
  'GET /clubs/doudizhu': ['ops'],
  // 留言墙: operations and customer service look after it and may take notes down.
  'GET /walls': ['ops', 'cs'],
  'POST /walls/notes/:id/remove': ['ops', 'cs'],
  // 美术社: the same teams may take a picture down.
  'POST /art/pictures/:id/remove': ['ops', 'cs'],
  // 家长问卷: operations read what parents think, customer service writes back to them; both may export it. Opening
  // it to parents, and the whole of an email, are the admin's.
  'GET /questionnaire': ['ops', 'cs'],
  'GET /questionnaire/stats': ['ops', 'cs'],
  'GET /questionnaire/submissions': ['ops', 'cs'],
  'GET /questionnaire/parents/:id': ['ops', 'cs'],
  'POST /questionnaire/export': ['ops', 'cs'],
  'PUT /questionnaire/open': [],
  'POST /questionnaire/parents/:id/reveal': [],
  // 大合照: the pictures go on the home page for everyone to see, so all of it is the admin's.
  'GET /portraits': [],
  'GET /portraits/:id/image': [],
  'POST /portraits/:id/approve': [],
  'POST /portraits/:id/reject': [],
  'POST /portraits/:id/remove': [],
  'GET /portraits/switch': [],
  'PUT /portraits/switch': [],

  'GET /lessons/slot': ['teach'],
  'GET /lessons/queue': ['teach'],
  'GET /lessons/:id': ['teach'],
  'PUT /lessons/:id/parts': ['teach'],
  'PUT /lessons/:id/subject': ['teach'],
  'POST /lessons/:id/rewrite': ['teach'],
  'POST /lessons/:id/restore': ['teach'],
  'POST /lessons/:id/false-positive': ['teach'],
  'POST /lessons/:id/call-on-ok': ['teach'],
  'POST /lessons/:id/approve': ['teach'],
  'POST /lessons/paste': ['teach'],
  'GET /prompts': ['teach'],
  'GET /topics': ['teach'],
  'PUT /topics/:date/:division': ['teach'],
  'PUT /subjects/:date/:division': ['teach'],
  'GET /clubs/poetry/plan': ['teach'],
  'PUT /clubs/poetry/plan/:date/chain': ['teach'],
  'DELETE /clubs/poetry/plan/:date/chain': ['teach'],
  'POST /clubs/poetry/plan/:date/chain/preview': ['teach'],
  'DELETE /clubs/poetry/topic-bans/:topic': ['teach'],
  'PUT /clubs/poetry/plan/:date/poemle': ['teach'],
  'DELETE /clubs/poetry/plan/:date/poemle': ['teach'],

  // Customer service reads, and gives back the day's tries; penalties are the admin's.
  'GET /students': ['cs'],
  'GET /students/:id': ['cs'],
  'GET /students/:id/messages': ['cs'],
  'GET /students/:id/records': ['cs'],
  'POST /students/:id/intro-attempts': ['cs'],
  'POST /students/:id/avatar-changes': ['cs'],
  'POST /messages/:id/conversation': ['cs'],
  // The whole of an email or an address: the admin's, recorded.
  'POST /students/:id/reveal': [],
  'POST /messages/:id/ip': [],
  'POST /students/:id/suspend': [],
  'POST /students/:id/withdraw': [],
  'POST /students/:id/lift': [],
  'DELETE /students/:id/intro': [],

  'GET /switches': ['maintain'],
  'PUT /switches/:name': ['maintain'],
  'GET /maintenance': ['maintain'],
  'PUT /maintenance': ['maintain'],

  'GET /notices': [],
  'POST /notices': [],
  'PUT /notices/:id': [],
  'POST /notices/:id/publish': [],
  'POST /notices/:id/withdraw': [],
  'DELETE /notices/:id': [],
  'GET /broadcasts': [],
  'GET /broadcasts/classes': [],
  'POST /broadcasts': [],
  'PUT /broadcasts/:id': [],
  'POST /broadcasts/:id/publish': [],
  'POST /broadcasts/:id/withdraw': [],
  'DELETE /broadcasts/:id': [],

  'GET /accounts': [],
  'POST /accounts': [],
  'PUT /accounts/:id': [],
  'POST /accounts/:id/credentials': [],
  'GET /actions': [],
}

/** The roles of a route, by its method and path under `api/`; throws for a route not listed, so it cannot be missed. */
export function rolesOfRoute(method: string, path: string): readonly AdminRole[] | typeof ANY {
  // An unknown address under api/ is a 404 for anyone logged in, whatever the method.
  if (path === '/*') return ANY
  // Fastify answers HEAD for every GET: it takes the GET's roles.
  const roles = ROUTE_ROLES[`${method === 'HEAD' ? 'GET' : method} ${path}`]
  if (roles === undefined) throw new Error(`admin route ${method} ${path} has no roles in src/admin/roles.ts`)
  return roles
}

/** Whether an account with `roles` (`admin` for the admin) may use a route allowed for `allowed`. */
export function mayUse(roles: readonly ('admin' | AdminRole)[], allowed: readonly AdminRole[] | typeof ANY): boolean {
  if (allowed === ANY || roles.includes('admin')) return true
  return allowed.some((role) => roles.includes(role))
}
