import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import { ClassPositions, ClubPositions } from '../shared/live-positions.js'

type Rooms = Static<typeof ClassPositions>['payload']['classrooms']
type Club = Static<typeof ClubPositions>['payload']
type Student = { studentId: number }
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

// Reject ambiguous roles at the same priority. Across priorities, preserve the club's order:
// reserved seats (including disconnected players), waiting and watching, then square, lobby and recent visits.
function clubPlaces(input: Club, now: number) {
  const { tables, square, library, poetry } = input
  const taken = new Set<number>()
  if (!unique(tables.map((t) => t.tableId)) || !unique(tables.map((t) => t.table))) return null
  for (const table of tables) {
    if (table.seats.some((seat, i) => seat.seat !== i)) return null
    const seated = table.seats.flatMap(({ player }) => player && !player.bot ? [player.person] : [])
    for (const { studentId } of [...seated, ...table.waiting, ...table.spectators]) {
      if (taken.has(studentId)) return null
      taken.add(studentId)
    }
  }

  const present = new Set(square.students.map((s) => s.studentId))
  if (present.size !== square.students.length || !unique(input.lobby.map((s) => s.studentId))) return null
  if (!unique(square.conversations.map((c) => c.conversationId))) return null
  const members = square.conversations.flatMap((c) => c.members.map((s) => s.studentId))
  if (!unique(members) || members.some((id) => !present.has(id))) return null
  const claim = ({ studentId }: Student) => {
    if (taken.has(studentId)) return false
    taken.add(studentId)
    return true
  }
  const students = square.students.filter(claim)
  const visible = new Set(students.map((s) => s.studentId))
  const conversations = square.conversations.flatMap((group) => {
    const members = group.members.filter((s) => visible.has(s.studentId))
    return members.length ? [{ conversationId: group.conversationId, members }] : []
  })
  const lobby = input.lobby.filter(claim)
  const recent = (s: Student & { expiresAt: string }) => Date.parse(s.expiresAt) > now && !taken.has(s.studentId)
  const club = {
    open: input.open, tables, lobby, square: { open: square.open, students, conversations },
    poetry: { jielong: poetry.jielong.filter(recent), poemle: poetry.poemle.filter(recent) },
    library: { reading: library.reading.filter(recent), wall: library.wall.filter(recent) },
    playground: { students: input.playground.students.filter(recent) },
    art: { students: input.art.students.filter(recent) },
  }
  for (const visits of [
    club.poetry.jielong, club.poetry.poemle, club.library.reading,
    club.library.wall, club.playground.students, club.art.students,
  ]) {
    for (const visitor of visits) if (!claim(visitor)) return null
  }
  return { club, taken }
}

/** Resolve internal IDs before looking up identities. Null means no trustworthy source survived. */
export function resolvePositions(now: number, classInput: unknown, clubInput: unknown) {
  let lesson = Value.Check(ClassPositions, classInput)
    ? source(now, classInput.sampledAt, classrooms(classInput.payload.classrooms)) : unavailable
  let activity = Value.Check(ClubPositions, clubInput)
    ? source(now, clubInput.sampledAt, clubPlaces(clubInput.payload, now)) : unavailable
  if (lesson.data && activity.data) {
    const skew = Date.parse(lesson.sampledAt) - Date.parse(activity.sampledAt)
    if (skew > MAX_SKEW_MS) activity = stale(activity.sampledAt)
    if (skew < -MAX_SKEW_MS) lesson = stale(lesson.sampledAt)
  }
  if (!lesson.data && !activity.data) return null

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
