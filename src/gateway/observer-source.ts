import type { FastifyInstance } from 'fastify'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { expiredSourceHeader, ObserverSource, observerSourcePath, type SourcePlace } from '../shared/observer-source.js'
import { dataDeadline, type GatewayDeps, SOURCE_MS, validUntil } from './snapshot.js'
import { campusReads } from './environment.js'
import { inspectPositions } from './positions.js'

// Caddy blocks /internal/*. Only the edition job reads this, without access to the positions credential.
export function registerObserverSource(app: FastifyInstance, deps: GatewayDeps) {
  app.get(observerSourcePath, { exposeHeadRoute: false, schema: { response: { 200: ObserverSource, 503: { type: 'null' } } } },
    async (_request, reply) => {
      reply.header('cache-control', 'private, no-store')
      try {
        const result = await collect(deps)
        if (typeof result === 'number') return reply.code(503).header(expiredSourceHeader, result).send()
        return result
      } catch {
        return reply.code(503).send()
      }
    })
}

async function collect(deps: GatewayDeps) {
  const began = deps.clock.now().getTime()
  let last = began
  function now() {
    const at = deps.clock.now().getTime()
    if (!Number.isFinite(at) || at < last) throw Error('Invalid observation time')
    last = at
    return at
  }
  const signal = AbortSignal.timeout(SOURCE_MS)
  async function observe(read: Promise<unknown>) {
    const data = await read
    const received = now()
    if (signal.aborted || !data || typeof data !== 'object' || !('sampledAt' in data) ||
        typeof data.sampledAt !== 'string') throw Error('Missing source')
    const at = Date.parse(data.sampledAt)
    if (!Number.isFinite(at) || at < began || at > received) throw Error('Invalid sample time')
    return { data, at }
  }
  const [classRead, clubRead] = campusReads(deps, signal)
  const [rooms, activities] = await Promise.all([observe(classRead), observe(clubRead)])
  // Inspect each observation at capture before merging. The slower read may outlive
  // a visit in the faster one, which would otherwise disappear from the deadline.
  const school = inspectPositions(rooms.at, rooms.data, null, true)
  const social = inspectPositions(activities.at, null, activities.data, true)
  if (!school.classrooms || !social.club) throw Error('Incomplete campus')
  const until = Math.min(dataDeadline(school), dataDeadline(social), validUntil(school, began))
  const activeIds = new Set([...school.activeIds, ...social.activeIds])
  const members = activeIds.size ? await deps.db.transaction().setAccessMode('read only').execute(trx =>
    trx.selectFrom('students').select(['id', 'liveAnonymous']).where('id', 'in', [...activeIds])
      .where('status', 'in', MEMBER_STATUSES).execute()) : []
  if (members.length !== activeIds.size) throw Error('Unconfirmed campus')
  const checked = now()
  if (checked >= until) return until
  const { club, classrooms, sources } = inspectPositions(checked, rooms.data, activities.data, true)
  if (!club || !classrooms) throw Error('Inconsistent campus')
  const visible = new Set(members.filter(m => !m.liveAnonymous).map(m => m.id))
  const places: SourcePlace[] = []
  function add(activity: SourcePlace['activity'], people: { studentId: number }[]) {
    if (places.length >= 4 || !people.length || people.length > 2) return
    const studentIds = people.map(p => p.studentId)
    if (!studentIds.every(id => visible.has(id))) return
    const source = activity === 'conversation' ? sources.club : sources.class
    places.push({ activity, studentIds, eventAt: Date.parse(source.sampledAt!) })
  }
  // Classroom connections join the hub only after attendance is recorded. This proves
  // attendance, never participation in a specific discussion, answer or call-on.
  const at = Date.parse(sources.class.sampledAt!)
  for (const room of classrooms) {
    if (room.step.name !== 'doors' && room.step.name !== 'dismissal' &&
        Date.parse(room.startsAt) <= at && at < Date.parse(room.endsAt)) add(room.kind, room.students)
  }
  // Visits, lobby membership and reserved seats are not proof of taking part.
  if (club.square.open) for (const talk of club.square.conversations) {
    if (talk.members.length >= 2) add('conversation', talk.members)
  }
  return { validUntil: until, places: places.sort((a, b) => a.eventAt - b.eventAt) }
}
