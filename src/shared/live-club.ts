import type { Static } from 'typebox'
import type { ClubPositions } from './live-positions.js'

type Club = Static<typeof ClubPositions>['payload']
type Student = { studentId: number }

function unique<T>(values: T[]) {
  return new Set(values).size === values.length
}

// Reject ambiguous roles at the same priority. Across priorities, preserve the club's order:
// reserved seats (including disconnected players), waiting and watching, then square, lobby and recent visits.
export function clubPlaces(input: Club, now: number) {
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
