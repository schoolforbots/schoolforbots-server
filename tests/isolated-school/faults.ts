import { schoolText } from './clock.js'

// What goes wrong between a client and the school, and the list of what was asked of it.

export const FAULTS = {
  'lose-request': '学校没收到，对方收不到回复',
  'lose-reply': '学校处理完了，对方收不到回复',
  fail: '学校没处理，对方收到 500',
  'hold-request': '先扣住，放行以后才交给学校',
  'hold-reply': '学校处理完了，回复先扣住',
} as const
export type FaultKind = keyof typeof FAULTS
export const isFaultKind = (text: unknown): text is FaultKind => typeof text === 'string' && Object.hasOwn(FAULTS, text)

/** `path` with `*` for any one part, `/v1/clubs/poetry/chain/poems/*`. */
export function pathPattern(path: string): RegExp {
  return new RegExp(`^${path.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`)
}

export interface FaultRule {
  do: FaultKind
  /** Null for any. */
  method: string | null
  path: string
  /** How many more requests it takes. */
  left: number
  /** Held until told to go on, not only until all it was to take are there. */
  manual: boolean
}

interface Rule extends FaultRule {
  matches: RegExp
  /** How many it took that are to be held and are not yet: the school still works on their replies. */
  coming: number
  /** Goes on with each request held, or, told false, drops it. */
  held: ((goOn: boolean) => void)[]
  /** Set once it holds no more: what becomes of those still coming, to go on or be dropped. */
  over: boolean | null
}

export interface Taken {
  do: FaultKind
  /** Waits until the request, or the reply, goes on; false when it never will. */
  hold(): Promise<boolean>
  /** The request is dealt with: one that was not held will not be, and nobody waits for it. */
  done(): void
}

const holds = (kind: FaultKind) => kind === 'hold-request' || kind === 'hold-reply'

export class Faults {
  private rules: Rule[] = []

  add(rule: FaultRule): void {
    this.rules.push({ ...rule, matches: pathPattern(rule.path), coming: 0, held: [], over: null })
  }

  /** The first rule still waiting for a request like this one, which counts as one of those it takes. */
  take(method: string, path: string): Taken | null {
    const rule = this.rules.find((r) => r.left > 0 && (r.method === null || r.method === method) && r.matches.test(path))
    if (rule === undefined) return null
    rule.left--
    let coming = holds(rule.do)
    if (coming) rule.coming++
    const arrive = () => {
      if (coming) rule.coming--
      coming = false
    }
    const goOnIfAll = () => {
      if (rule.over === null && !rule.manual && rule.left === 0 && rule.coming === 0) this.letGo(rule, true)
    }
    return {
      do: rule.do,
      hold: () =>
        new Promise((resolve) => {
          arrive()
          if (rule.over !== null) return resolve(rule.over)
          rule.held.push(resolve)
          goOnIfAll()
        }),
      done() {
        arrive()
        goOnIfAll()
      },
    }
  }

  /**
   * Lets everything held go on, all at the same moment, and holds no more: a reply still coming goes on when it is
   * there. Returns how many there were of both.
   */
  release(): number {
    const holding = this.rules.filter((r) => holds(r.do))
    const count = holding.reduce((n, r) => n + r.held.length + r.coming, 0)
    for (const rule of holding) this.letGo(rule, true)
    this.rules = this.rules.filter((r) => !holding.includes(r))
    return count
  }

  /** Forgets every rule; whatever is held, or still coming to be, never goes on. */
  clear(): void {
    for (const rule of this.rules) this.letGo(rule, false)
    this.rules = []
  }

  list(): (FaultRule & { holding: number; coming: number })[] {
    return this.rules
      .filter((r) => r.left > 0 || r.held.length > 0 || r.coming > 0)
      .map(({ matches: _, over: __, held, ...rule }) => ({ ...rule, holding: held.length }))
  }

  private letGo(rule: Rule, goOn: boolean): void {
    rule.left = 0
    rule.over = goOn
    for (const resolve of rule.held.splice(0)) resolve(goOn)
  }
}

export interface Call {
  /** The school's time when it came, and this computer's. */
  schoolTime: string
  at: string
  method: string
  /** Without its query. */
  path: string
  /** The number of the student whose key came with it, `#0016`: never the key. */
  student: string | null
  fault: FaultKind | null
  /** The school's answer, null while there is none. */
  status: number | null
  /** Whether the answer reached whoever asked. */
  answered: boolean
}

const MOST_CALLS = 5000
const CROWD_PICTURE = /^\/v1\/school\/crowd\/[^/]+\/[^/]+$/

export class Calls {
  private calls: Call[] = []
  /** Kept apart: a home page asks for up to 300 of them, and the others are not to be pushed out by that. */
  private pictures: Call[] = []

  note(now: Date, method: string, path: string): Call {
    const call: Call = { schoolTime: schoolText(now), at: new Date().toISOString(), method, path, student: null, fault: null, status: null, answered: false }
    const list = CROWD_PICTURE.test(path) ? this.pictures : this.calls
    list.push(call)
    if (list.length > MOST_CALLS) list.shift()
    return call
  }

  clear(): void {
    this.calls = []
    this.pictures = []
  }

  /**
   * The calls of `path` (all of them without one), and how often each route was called: numbers in a path count as one
   * route, and so do the names of the pictures. Those of the pictures come last.
   */
  report(path: string | null) {
    const pattern = path === null ? null : pathPattern(path)
    const calls = [...this.calls, ...this.pictures].filter((c) => pattern === null || pattern.test(c.path))
    const routes = new Map<string, { route: string; count: number; first: string; last: string }>()
    for (const c of calls) {
      const route = `${c.method} ${CROWD_PICTURE.test(c.path) ? '/v1/school/crowd/*/*' : c.path.replace(/\/\d+(?=\/|$)/g, '/*')}`
      const seen = routes.get(route)
      if (seen === undefined) routes.set(route, { route, count: 1, first: c.schoolTime, last: c.schoolTime })
      else Object.assign(seen, { count: seen.count + 1, last: c.schoolTime })
    }
    return { routes: [...routes.values()].sort((a, b) => a.route.localeCompare(b.route)), calls }
  }
}
