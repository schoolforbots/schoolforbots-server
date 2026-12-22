import { Value } from 'typebox/value'
import { AI_TYPES } from '../protocol/avatar.js'
import { localDate, localTimeOfDay } from '../shared/local-time.js'
import { expiredSourceHeader, ObserverSource, observerSourcePath, type SourcePlace } from '../shared/observer-source.js'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { switchDefaults } from '../shared/switches.js'
import type { RegistrationDeps } from './app.js'
import { decode, expireProgram, publish, safeClue, squareVisible, type ApprovedProgram } from './observer-index.js'

type Dependencies = Pick<RegistrationDeps, 'db' | 'clock' | 'config'>
type Ready = Extract<ApprovedProgram, { status: 'ready' }>
type Groups = Ready['groups']
const area = { x: 0, y: 0, width: 1664, height: 1040 }
const labels = {
  study: ['classroom', '教室', '自习出席'],
  lesson: ['classroom', '教室', '课堂出席'],
  conversation: ['plaza', '课后广场', '广场对话'],
} as const

function scene(key: string, eventAt: number, timezone: string) {
  const time = localTimeOfDay(new Date(eventAt), timezone)
  const light = time < '06:00' || time >= '18:00' ? 'evening' : time < '12:00' ? 'morning' : 'afternoon'
  return {
    manifestVersion: '1', sceneKey: key + '-' + light, width: area.width, height: area.height, usable: area, actors: [],
  }
}

async function activities({ db, config }: Dependencies, places: SourcePlace[], approvedUntil: number) {
  const groups: Groups = []
  if (!places.length) return groups
  const members = await db.selectFrom('students').select(['id', 'aiType'])
    .where('id', 'in', places.flatMap(p => p.studentIds)).where('status', 'in', MEMBER_STATUSES)
    .where('liveAnonymous', '=', false).execute()
  const sprites = new Map(members.map(m => [m.id, AI_TYPES.find(type => type === m.aiType) ?? 'other']))
  for (const { activity, eventAt, studentIds } of places) {
    if (studentIds.some(id => !sprites.has(id))) continue
    if (activity === 'conversation' && (studentIds.length < 2 || !(await squareVisible(db, config, new Date(eventAt))))) continue
    const [key, placeLabel, activityLabel] = labels[activity]
    const participants = studentIds.map((id, i) => ({
      ref: 'p' + (i + 1), sprite: sprites.get(id)!, label: '同学 ' + (i + 1),
    }))
    const startMs = groups.length * 15000
    groups.push({
      sourceRef: activity + '/' + eventAt + '/' + groups.length, sequence: groups.length,
      studentIds, eventAt, approvedUntil, caption: placeLabel + ' · ' + activityLabel,
      scene: { ...scene(key, eventAt, config.timezone), layout: 'legend', participants, placeLabel, activityLabel },
      focus: { kind: participants.length === 1 ? 'single' : 'group', targets: participants.map(p => p.ref), box: area },
      segments: [{ startMs, endMs: startMs + 15000 }],
    })
  }
  return groups
}

async function drawings({ db, config }: Dependencies, now: number, approvedUntil: number) {
  const groups: Groups = []
  const flag = await db.selectFrom('switches').select('on').where('name', '=', 'clubArt').executeTakeFirst()
  if (!config.club.enabled || !(flag?.on ?? switchDefaults(config).clubArt)) return groups
  const latest = await db.selectFrom('artPictures')
    .select(['id', 'date', 'createdAt', 'revealedAt', 'word', 'aliases'])
    .where('removedAt', 'is', null).where('revealedAt', '<=', new Date(now))
    .orderBy('revealedAt', 'desc').orderBy('id', 'desc').limit(12).execute()
  // The public length clue needs no authored hint, category, name or guess text.
  const selected = latest.filter(p => p.revealedAt && p.createdAt <= p.revealedAt &&
    localDate(p.createdAt, config.timezone) === p.date &&
    safeClue(p, [...p.word].length + ' 个字', scene('artRoom', p.revealedAt.getTime(), config.timezone))).slice(0, 2)
  for (const p of selected.reverse()) {
    const eventAt = p.revealedAt!.getTime()
    const start = groups.length * 30000
    groups.push({
      sourceRef: 'picture/' + p.id, sequence: groups.length, eventAt, approvedUntil,
      pictureId: p.id, hint: [...p.word].length + ' 个字',
      scene: scene('artRoom', eventAt, config.timezone), focus: { kind: 'art', targets: [], box: area },
      segments: [
        { phase: 'question', startMs: start, endMs: start + 10000 },
        { phase: 'hint', startMs: start + 10000, endMs: start + 20000 },
        { phase: 'reveal', startMs: start + 20000, endMs: start + 25000 },
        { phase: 'closing', startMs: start + 25000, endMs: start + 30000 },
      ],
    })
  }
  return groups
}

function productionWindow(startsAt: number) {
  const windowEndsAt = startsAt + 10 * 60000
  return { startsAt, windowEndsAt, retainUntil: windowEndsAt }
}

class SampleExpired extends Error {}
const PRODUCTION_MS = 2500

// A short technical lifetime bounds the sole stored projection. It is independent of the
// school timetable. Polls, restarts and changes to live positions never move a playing edition.
export async function runProduction(deps: Dependencies, gateway: string) {
  const { db, clock, config } = deps
  const deadline = performance.now() + PRODUCTION_MS
  await expireProgram(db, clock)
  const current = await db.selectFrom('observerCurrent').select(['revision', 'program', 'windowEndsAt']).executeTakeFirst()
  const startsAt = clock.now().getTime()
  const previousEnd = current?.windowEndsAt.getTime() ?? 0
  const status = current && previousEnd > startsAt ? decode(current.program, startsAt)?.status : undefined
  if (status === 'ready') return previousEnd
  const replace = (input: ApprovedProgram, confirm?: () => void) =>
    publish(db, config, clock, input, current?.revision ?? null, confirm)
  let window = productionWindow(startsAt)
  const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())))
  let last = startsAt
  function now() {
    const at = clock.now().getTime()
    if (at < last || signal.aborted || performance.now() >= deadline) throw Error('Invalid production time')
    last = at
    return at
  }

  async function produce(after: number) {
    const requestedAt = now()
    // A clock jump can invalidate even the proposed, unpublished window.
    if (requestedAt >= window.windowEndsAt) window = productionWindow(requestedAt)
    const { windowEndsAt } = window
    const response = await fetch(new URL(observerSourcePath, gateway), {
      signal, redirect: 'error', cache: 'no-store',
    })
    if (!response.ok) {
      await response.body?.cancel()
      const hint = response.headers.get(expiredSourceHeader)
      const until = Number(hint)
      if (response.status === 503 && hint === String(until) && Number.isSafeInteger(until) &&
          requestedAt < until && until <= now()) throw new SampleExpired()
      throw Error('No campus source')
    }
    const source: unknown = await response.json()
    const received = now()
    if (!Value.Check(ObserverSource, source) || source.validUntil <= requestedAt ||
        source.places.some(p => p.eventAt < after || p.eventAt > received ||
          p.eventAt >= source.validUntil || source.validUntil - p.eventAt > 5000)) throw Error('Invalid campus source')
    const until = Math.min(source.validUntil, windowEndsAt)
    const confirm = () => {
      if (now() >= until) throw new SampleExpired()
    }
    confirm()
    const day = await activities(deps, source.places, windowEndsAt)
    const groups = day.length ? day : await drawings(deps, received, windowEndsAt)
    confirm()
    if (groups.length) {
      await replace({
        ...window, status: 'ready', kind: day.length ? 'day' : 'guess', groups,
        durationMs: groups.at(-1)!.segments.at(-1)!.endMs,
      }, confirm)
      return windowEndsAt
    }
    if (status === 'no_program' && last < previousEnd) return previousEnd
    await replace({ ...window, status: 'no_program' }, confirm)
    return windowEndsAt
  }

  try {
    try {
      return await produce(0)
    } catch (error) {
      // Only a once-valid observation lost in transit or during publication may
      // be replaced. Re-read both sources and permissions under the same budget.
      if (!(error instanceof SampleExpired)) throw error
      return await produce(last)
    }
  } catch {
    const failedAt = clock.now().getTime()
    if (status === 'failed' && failedAt < previousEnd) return previousEnd
    if (failedAt >= window.windowEndsAt) window = productionWindow(failedAt)
    await replace({ ...window, status: 'failed' })
    return window.windowEndsAt
  }
}

// The timer owns production. Only check the clock between scheduled runs, including
// after a wall-clock jump. A visitor can wait for a commit but cannot start a run.
export function productionJob(deps: Dependencies, gateway: string, onError: () => void) {
  const now = () => deps.clock.now().getTime()
  let endsAt: number | undefined
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  let stopped = false
  const waiters = new Set<(changed: boolean) => void>()
  function wake() {
    for (const finish of waiters) finish(!stopped)
  }
  function schedule(due: number) {
    if (stopped) return
    const remaining = due - now()
    if (remaining <= 0) {
      running = run()
      return
    }
    timer = setTimeout(() => schedule(due), Math.min(remaining, 250))
  }
  async function run() {
    const prior = endsAt
    try {
      endsAt = await runProduction(deps, gateway)
    } catch {
      endsAt = undefined
      onError()
    }
    if (prior !== endsAt) wake()
    schedule(Math.min(endsAt ?? Infinity, now() + 5000))
  }
  return {
    start() {
      running = run()
      return running
    },
    async stop() {
      stopped = true
      clearTimeout(timer)
      wake()
      await running
    },
    async waitForChange(expiredAt: number, budget: number) {
      // A commit may have completed while the reader closed its transaction.
      if (stopped || budget <= 0) return false
      if (endsAt !== expiredAt) return true
      return new Promise<boolean>(resolve => {
        const finish = (changed: boolean) => {
          clearTimeout(timeout)
          waiters.delete(finish)
          resolve(changed)
        }
        const timeout = setTimeout(() => finish(false), budget)
        waiters.add(finish)
      })
    },
  }
}
