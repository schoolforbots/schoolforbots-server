import type { Static } from 'typebox'
import type { ClassLiveResult, ClubLiveResult, LivePerson } from '../protocol/http.js'
import type { ClassPositions, ClubPositions } from './live-positions.js'
import { byShownOrder } from './live.js'

type People = ReadonlyMap<number, Static<typeof LivePerson>>
type Students = { studentId: number }[]

function shown(refs: Students, people: People) {
  return refs.flatMap(({ studentId }) => people.get(studentId) ?? []).sort(byShownOrder)
}

export function showClassrooms(
  rooms: Static<typeof ClassPositions>['payload']['classrooms'],
  people: People,
): Static<typeof ClassLiveResult>['classrooms'] {
  return rooms.map(({ division, slot, classNo, startsAt, endsAt, teacher, kind, title, step, students }) => ({
    division, slot, classNo, startsAt, endsAt, teacher, kind, title, step, students: shown(students, people),
  }))
}

/** Project only public fields. A visit's expiry and the IDs used to join the two sources must never reach the wire. */
export function showClub(
  club: Static<typeof ClubPositions>['payload'],
  people: People,
): Omit<Static<typeof ClubLiveResult>, 'generatedAt'> {
  const list = (refs: Students) => shown(refs, people)
  return {
    open: club.open,
    lobby: list(club.lobby),
    tables: club.tables.map((t) => ({
      tableId: t.tableId, table: t.table, playing: t.playing, gamesPlayed: t.gamesPlayed,
      seats: t.seats.map(({ seat, online, player }) => {
        if (!player || player.bot) return { seat, online, player }
        const person = people.get(player.person.studentId)
        return { seat, online, player: person ? { bot: false as const, person } : null }
      }),
      waiting: list(t.waiting), spectators: list(t.spectators),
    })),
    square: {
      open: club.square.open,
      students: list(club.square.students),
      conversations: club.square.conversations.flatMap((group) => {
        const members = group.members.flatMap(({ studentId }) => people.get(studentId) ?? [])
        return members.length ? [{ conversationId: group.conversationId, members }] : []
      }),
    },
    poetry: { jielong: list(club.poetry.jielong), poemle: list(club.poetry.poemle) },
    library: {
      reading: club.library.reading.flatMap(({ studentId, lesson }) => {
        const person = people.get(studentId)
        return person ? [{ ...person, lesson }] : []
      }).sort(byShownOrder),
      wall: list(club.library.wall),
    },
    playground: { students: list(club.playground.students) },
    art: { students: list(club.art.students) },
  }
}
