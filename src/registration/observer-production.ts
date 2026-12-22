import { Value } from 'typebox/value'
import { AI_TYPES } from '../protocol/avatar.js'
import { localDate, localTimeOfDay } from '../shared/local-time.js'
import { ObserverSource, observerSourcePath, type SourcePlace } from '../shared/observer-source.js'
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

// A short technical lifetime bounds the sole stored projection. It is independent of the
// school timetable. Polls, restarts and changes to live positions never move a playing edition.
export async function runProduction(deps: Dependencies, gateway: string) {
  const { db, clock, config } = deps
  await expireProgram(db, clock)
  const current = await db.selectFrom('observerCurrent').select(['revision', 'program', 'windowEndsAt']).executeTakeFirst()
  const startsAt = clock.now().getTime()
  const status = current && current.windowEndsAt.getTime() > startsAt ? decode(current.program, startsAt)?.status : undefined
  if (status === 'ready') return
  const replace = (input: ApprovedProgram) => publish(db, config, clock, input, current?.revision ?? null)
  const windowEndsAt = startsAt + 10 * 60000
  const window = { startsAt, windowEndsAt, retainUntil: windowEndsAt }
  try {
    const response = await fetch(new URL(observerSourcePath, gateway), {
      signal: AbortSignal.timeout(2500), redirect: 'error', cache: 'no-store',
    })
    if (!response.ok) throw Error('No campus source')
    const source: unknown = await response.json()
    const now = clock.now().getTime()
    if (!Value.Check(ObserverSource, source) || source.validUntil <= now ||
        source.places.some(p => p.eventAt > now || now - p.eventAt >= 5000)) throw Error('Invalid campus source')
    const day = await activities(deps, source.places, windowEndsAt)
    const groups = day.length ? day : await drawings(deps, now, windowEndsAt)
    if (groups.length) {
      await replace({
        ...window, status: 'ready', kind: day.length ? 'day' : 'guess', groups,
        durationMs: groups.at(-1)!.segments.at(-1)!.endMs,
      })
      return
    }
    if (status !== 'no_program') await replace({ ...window, status: 'no_program' })
  } catch {
    if (status !== 'failed') await replace({ ...window, status: 'failed' })
  }
}
