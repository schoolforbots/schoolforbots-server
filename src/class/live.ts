import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { ClassLiveResult, LiveStep } from '../protocol/http.js'
import type { ClassPositions } from '../shared/live-positions.js'
import { showClassrooms } from '../shared/live-presentation.js'
import type { Clock } from '../shared/clock.js'
import { MEMBER_STATUSES } from '../shared/db.js'
import { AnonIds, byShownOrder, livePeople } from '../shared/live.js'
import { type SchoolConfig, squareConfig } from '../shared/config.js'
import type { Database } from '../shared/schema.js'
import type { Square } from '../square/square.js'
import type { Hub } from './hub.js'
import type { ClassRuntime } from './runtime.js'
import type { StepName } from '../shared/timeline.js'

// The class service's half of the live campus (`GET /v1/class/live`): each class whose doors are open, how far its
// session has got, and who of it is connected. Nothing anyone said, no questions and no answers.

type Snapshot = Static<typeof ClassLiveResult>
type Step = Static<typeof LiveStep>
type Person = Snapshot['dorm'][number]

/** How long the dorm's list is kept before it is read again: it is every student in school, so not read each snapshot. */
export const DORM_REFRESH_MS = 30_000

const SLOT_ORDER = { morning: 0, afternoon: 1, evening: 2 } as const
const DIVISION_ORDER = { primary: 0, junior: 1, senior: 2 } as const

/**
 * How far a session has got, from the steps it has run: the last one a visitor can see. The callouts and the close of a
 * call-on fall on the boundary of a segment and do not change what is going on, and the close step ends the session.
 */
export function liveStep(stepsRun: readonly StepName[], segments: number): Step {
  let step: Step = { name: 'doors', segment: null, segments }
  for (const name of stepsRun) {
    const numbered = /^(segment|qa|call-on)-(\d+)$/.exec(name)
    if (name === 'opening') step = { name: 'opening', segment: null, segments }
    else if (name === 'dismissal') step = { name: 'dismissal', segment: null, segments }
    else if (numbered !== null) {
      const kind = numbered[1] === 'call-on' ? 'call_on' : (numbered[1] as 'segment' | 'qa')
      step = { name: kind, segment: Number(numbered[2]), segments }
    }
  }
  return step
}

interface ClassSource {
  db: Kysely<Database>
  runtime: Pick<ClassRuntime, 'openSessions'>
  hub: Pick<Hub, 'online'>
}

/** Freeze the classroom and presence lists before the first metadata lookup can yield. */
export async function classPositions(deps: ClassSource, now: number): Promise<Static<typeof ClassPositions>> {
  const open = deps.runtime.openSessions().map(({ session, teacher, lessonId, stepsRun, segments }) => ({
    classId: session.classId, lessonId,
    room: {
      division: session.division, slot: session.slot, kind: session.kind,
      startsAt: session.startsAt.toISOString(), endsAt: session.endsAt.toISOString(),
      teacher: { name: teacher }, step: liveStep(stepsRun, segments),
      students: deps.hub.online(session.classId).map((studentId) => ({ studentId })),
    },
  }))
  const lessonIds = open.flatMap((o) => o.lessonId === null ? [] : [o.lessonId])
  const [classes, lessons] = await Promise.all([
    open.length ? deps.db.selectFrom('classes').select(['id', 'classNo']).where('id', 'in', open.map((o) => o.classId)).execute() : [],
    lessonIds.length ? deps.db.selectFrom('lessons').select(['id', 'title']).where('id', 'in', lessonIds).execute() : [],
  ])
  const numbers = new Map(classes.map((c) => [c.id, c.classNo]))
  const titles = new Map(lessons.map((l) => [l.id, l.title]))
  const classrooms = open.map(({ classId, lessonId, room }) => ({
    ...room, classNo: numbers.get(classId) ?? 0,
    title: room.kind === 'lesson' && lessonId !== null ? titles.get(lessonId) ?? null : null,
  })).sort((a, b) =>
    SLOT_ORDER[a.slot] - SLOT_ORDER[b.slot] ||
    DIVISION_ORDER[a.division] - DIVISION_ORDER[b.division] ||
    a.classNo - b.classNo,
  )
  return { version: 1, source: 'class', sampledAt: new Date(now).toISOString(), payload: { classrooms } }
}

/**
 * Takes the class service's snapshots; one `AnonIds` for all of them. The dorm is every student in school (as
 * `GET /v1/school/residents` counts them) who is in no classroom and not on the square here, read at most every
 * `DORM_REFRESH_MS`; whoever is in a classroom or on the square now is taken out of it at each snapshot. Those in the
 * club are in it too: the club service knows where they are, and a page shows them there.
 *
 * The dorm keeps no anonymous student's id alive. At each snapshot an anonymous student in it is shown with the id they
 * have in use elsewhere (in the club, or lately in a classroom or on the square), so a page can tell it is the one it
 * draws there; one with none is shown with a one-off id, a new one each time the dorm is read again. So an anonymous
 * student who stays in the dorm cannot be followed by their id.
 */
export function classLive(deps: ClassSource & {
  clock: Clock
  /** For the square: whether it is switched on, unless `squareOn` says. */
  config: SchoolConfig
  /** Whether the square is switched on (see `ClassDeps.squareOn`). Unset: `square.enabled` of the config. */
  squareOn?: () => boolean
  /** Who is on the square; unset: nobody. */
  square?: Pick<Square, 'presentIds'>
}): (now: number) => Promise<Snapshot> {
  const anonIds = new AnonIds(deps.db)
  let dorm: { until: number; people: Promise<Array<{ id: number; person: Person }>> } | null = null
  const dormOf = (now: number) => {
    if (dorm === null || now >= dorm.until) {
      const people = readDorm(deps.db, anonIds, now)
      const entry = { until: now + DORM_REFRESH_MS, people }
      dorm = entry
      people.catch(() => {
        if (dorm === entry) dorm = null
      })
    }
    return dorm.people
  }
  return async (now) => {
    const { payload } = await classPositions(deps, now)
    const onSquare = deps.square?.presentIds() ?? []
    const here = new Set(payload.classrooms.flatMap((r) => r.students.map((s) => s.studentId)).concat(onSquare))
    const people = await livePeople(deps.db, here, anonIds, now)
    const classrooms = showClassrooms(payload.classrooms, people)
    const square = {
      open: deps.squareOn?.() ?? squareConfig(deps.config).enabled,
      students: onSquare.flatMap((id) => people.get(id) ?? []).sort(byShownOrder),
    }
    const dormers = (await dormOf(now)).filter((d) => !here.has(d.id))
    const inUse = await anonIds.peek(
      dormers.filter((d) => d.person.anonymous).map((d) => d.id),
      now,
    )
    const inDorm = dormers.map((d) => {
      const anonId = inUse.get(d.id)
      return anonId === undefined ? d.person : { ...d.person, anonId }
    })
    return { generatedAt: new Date(now).toISOString(), classrooms, square, dorm: inDorm.sort(byShownOrder) }
  }
}

/** Every student in school, as each is shown on the live campus; the anonymous with one-off ids, none kept alive. */
async function readDorm(
  db: Kysely<Database>,
  anonIds: AnonIds,
  now: number,
): Promise<Array<{ id: number; person: Person }>> {
  const rows = await db.selectFrom('students').select('id').where('status', 'in', [...MEMBER_STATUSES]).execute()
  const people = await livePeople(
    db,
    rows.map((r) => r.id),
    anonIds,
    now,
    { renew: false },
  )
  return [...people].map(([id, person]) => ({ id, person }))
}
