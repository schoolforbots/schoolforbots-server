import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import { clubPlaces } from '../shared/live-club.js'
import { ClassPositions, ClubPositions } from '../shared/live-positions.js'

type Rooms = Static<typeof ClassPositions>['payload']['classrooms']
type Source<T> =
  | { state: 'ok'; sampledAt: string; data: T }
  | { state: 'stale'; sampledAt: string; data: null }
  | { state: 'unavailable'; sampledAt: null; data: null }

const MAX_AGE_MS = 5000
const MAX_SKEW_MS = 2000
const unavailable = { state: 'unavailable', sampledAt: null, data: null } as const
const stale = (sampledAt: string) => ({ state: 'stale', sampledAt, data: null } as const)

function source<T>(now: number, sampledAt: string, data: T | null): Source<T> {
  const age = now - Date.parse(sampledAt)
  if (data === null || !Number.isFinite(age) || age < -1000) return unavailable
  if (age > MAX_AGE_MS) return stale(sampledAt)
  return { state: 'ok', sampledAt, data }
}

function unique<T>(values: T[]) {
  return new Set(values).size === values.length
}

function classrooms(rooms: Rooms): Rooms | null {
  if (!unique(rooms.map((r) => [r.division, r.slot, r.classNo].join('/')))) return null
  return unique(rooms.flatMap((r) => r.students.map((s) => s.studentId))) ? rooms : null
}

/** Resolve internal IDs before looking up identities. Null means no trustworthy source survived. */
export function resolvePositions(now: number, classInput: unknown, clubInput: unknown) {
  const sample = inspectPositions(now, classInput, clubInput)
  return sample.classrooms || sample.club ? sample : null
}

// Retain source diagnostics even if neither side is usable. A visitor needs a positive remaining lease.
export function inspectPositions(now: number, classInput: unknown, clubInput: unknown, requireLease = false) {
  let lesson = Value.Check(ClassPositions, classInput)
    ? source(now, classInput.sampledAt, classrooms(classInput.payload.classrooms)) : unavailable
  let activity = Value.Check(ClubPositions, clubInput)
    ? source(now, clubInput.sampledAt, clubPlaces(clubInput.payload, now)) : unavailable
  if (requireLease) {
    // Observer leases cannot start before their actual source observation.
    // Keep the legacy live feed's clock tolerance outside this path.
    if (lesson.data && Date.parse(lesson.sampledAt) > now) lesson = unavailable
    if (activity.data && Date.parse(activity.sampledAt) > now) activity = unavailable
    if (lesson.data && Date.parse(lesson.sampledAt) + MAX_AGE_MS <= now) lesson = stale(lesson.sampledAt)
    if (activity.data && Date.parse(activity.sampledAt) + MAX_AGE_MS <= now) activity = stale(activity.sampledAt)
  }
  if (lesson.data && activity.data) {
    const skew = Date.parse(lesson.sampledAt) - Date.parse(activity.sampledAt)
    if (skew > MAX_SKEW_MS) activity = stale(activity.sampledAt)
    if (skew < -MAX_SKEW_MS) lesson = stale(lesson.sampledAt)
  }

  const { data: rooms, ...classStatus } = lesson
  const { data: places, ...clubStatus } = activity
  const activeIds = places?.taken ?? new Set<number>()
  const visible = rooms?.map((room) => ({
    ...room,
    students: room.students.filter(({ studentId }) => {
      if (activeIds.has(studentId)) return false
      activeIds.add(studentId)
      return true
    }),
  }))
  return {
    sources: { class: classStatus, club: clubStatus },
    classrooms: visible ?? null, club: places?.club ?? null, activeIds,
    activeCount: rooms && places ? activeIds.size : null,
  }
}
