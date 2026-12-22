import type { FastifyInstance } from 'fastify'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { ObserverSource, observerSourcePath, type SourcePlace } from '../shared/observer-source.js'
import { dataDeadline, type GatewayDeps, validUntil } from './snapshot.js'
import { readCampus } from './environment.js'
import { inspectPositions } from './positions.js'

// Caddy blocks /internal/*. Only the edition job reads this, without access to the positions credential.
export function registerObserverSource(app: FastifyInstance, deps: GatewayDeps) {
  app.get(observerSourcePath, { exposeHeadRoute: false, schema: { response: { 200: ObserverSource, 503: { type: 'null' } } } },
    async (_request, reply) => {
      reply.header('cache-control', 'private, no-store')
      try {
        return await collect(deps)
      } catch {
        return reply.code(503).send()
      }
    })
}

async function collect(deps: GatewayDeps) {
  const [rooms, activities] = await readCampus(deps)
  const now = deps.clock.now().getTime()
  const sample = inspectPositions(now, rooms, activities, true)
  const { club, classrooms, activeIds, sources } = sample
  if (!club || !classrooms) throw Error('Incomplete campus')
  const until = Math.min(dataDeadline(sample), validUntil(sample, now))
  const members = activeIds.size ? await deps.db.transaction().setAccessMode('read only').execute(trx =>
    trx.selectFrom('students').select(['id', 'liveAnonymous']).where('id', 'in', [...activeIds])
      .where('status', 'in', MEMBER_STATUSES).execute()) : []
  if (members.length !== activeIds.size || deps.clock.now().getTime() >= until) throw Error('Unconfirmed campus')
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
