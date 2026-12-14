import { randomBytes } from 'node:crypto'
import type { Static } from 'typebox'
import type { ClubLiveResult } from '../protocol/http.js'
import { squareConfig } from '../shared/config.js'
import { squareHoursOpenAt } from '../square/hours.js'
import { AnonIds, byShownOrder, livePeople } from '../shared/live.js'
import type { ClubDeps } from './app.js'
import { clubDoor } from './connection.js'
import type { ActivityPresence, ReadingLesson } from './presence.js'

// The club service's half of the live campus (`GET /v1/club/live`): who is in the doudizhu club, at which table or in
// the lobby, and who is in the poetry club's room, in the library, on the playground and in the art club (see presence.ts). Where they are only: no cards, no plays, no scores, no room ids (they are how an invitation is answered)
// and no invitations. On the square, who talks with whom, never what is said, nor the conversation ids the students
// use (they are how one knocks).

type Snapshot = Static<typeof ClubLiveResult>

/** Gives each of `ids` a random id kept in `kept` while it is there, and forgets those no longer there. */
function keepRandomIds(kept: Map<string, string>, ids: readonly string[]): void {
  const standing = new Set(ids)
  for (const id of kept.keys()) if (!standing.has(id)) kept.delete(id)
  for (const id of standing) if (!kept.has(id)) kept.set(id, randomBytes(9).toString('base64url'))
}

/**
 * Takes the club service's snapshots; one `AnonIds`, one table id for each room, and one id for each conversation on
 * the square, for all of them.
 */
export function clubLive(deps: ClubDeps, presence?: ActivityPresence): (now: number) => Promise<Snapshot> {
  const anonIds = new AnonIds(deps.db)
  const tableIds = new Map<string, string>()
  const conversationIds = new Map<string, string>()
  return async (now) => {
    const { club } = deps
    const rooms = club.rooms.live()
    const talks = deps.square?.liveConversations() ?? []

    // A random id for each room while it stands, and for each conversation while it goes on, forgotten once it is gone.
    keepRandomIds(tableIds, rooms.map((r) => r.roomId))
    keepRandomIds(conversationIds, talks.map((c) => c.id))

    const atTables = new Set(
      rooms.flatMap((r) => [
        ...r.seats.flatMap((s) => (s === null || s.bot ? [] : [s.studentId])),
        ...r.waiting,
        ...r.spectators,
      ]),
    )
    // At a table first, then the square, then the lobby: a student is shown in one place (see service.ts).
    const onSquare = (deps.square?.presentIds() ?? []).filter((id) => !atTables.has(id))
    const squareIds = new Set(onSquare)
    const lobby = club.online().filter((id) => !atTables.has(id) && !squareIds.has(id))
    const connected = new Set([...atTables, ...lobby, ...onSquare])
    // A student connected to the doudizhu club is shown there, not in an activity too.
    const jielong: number[] = []
    const poemle: number[] = []
    const reading: { id: number; lesson: ReadingLesson | null }[] = []
    const wall: number[] = []
    const playground: number[] = []
    const art: number[] = []
    for (const { studentId: id, where } of presence?.here(now) ?? []) {
      if (connected.has(id)) continue
      if (where.place === 'poetry') (where.spot === 'jielong' ? jielong : poemle).push(id)
      else if (where.place === 'playground') playground.push(id)
      else if (where.place === 'art') art.push(id)
      else if (where.spot === 'reading') reading.push({ id, lesson: where.lesson })
      else wall.push(id)
    }
    const people = await livePeople(deps.db, [...connected, ...jielong, ...poemle, ...reading.map((r) => r.id), ...wall, ...playground, ...art], anonIds, now)
    const squareOpen = deps.squareOn?.() ?? squareConfig(deps.config).enabled
    const shownInOrder = (ids: number[]) => ids.flatMap((id) => people.get(id) ?? [])
    const shown = (ids: number[]) => shownInOrder(ids).sort(byShownOrder)

    return {
      generatedAt: new Date(now).toISOString(),
      open: clubDoor(deps, new Date(now)) === null,
      lobby: shown(lobby),
      tables: rooms.map((r, i) => ({
        tableId: tableIds.get(r.roomId)!,
        table: i + 1,
        playing: r.playing,
        gamesPlayed: r.gamesPlayed,
        seats: r.seats.map((s, seat) => {
          if (s === null) return { seat, player: null, online: false }
          if (s.bot) return { seat, player: { bot: true as const, name: s.name }, online: true }
          const person = people.get(s.studentId)
          return { seat, player: person === undefined ? null : { bot: false as const, person }, online: s.online }
        }),
        waiting: shown(r.waiting),
        spectators: shown(r.spectators),
      })),
      square: {
        // Switched on, and within the square's hours for the whole school (a student's own class not counted).
        open: deps.square !== undefined && squareOpen && squareHoursOpenAt(deps.config, new Date(now)),
        students: shown(onSquare),
        // Only those shown on the square: one at a table is shown there alone.
        conversations: talks.flatMap((c) => {
          const members = shownInOrder(c.members.filter((id) => squareIds.has(id)))
          return members.length === 0 ? [] : [{ conversationId: conversationIds.get(c.id)!, members }]
        }),
      },
      poetry: { jielong: shown(jielong), poemle: shown(poemle) },
      library: {
        reading: reading
          .flatMap(({ id, lesson }) => {
            const person = people.get(id)
            return person === undefined ? [] : [{ ...person, lesson }]
          })
          .sort(byShownOrder),
        wall: shown(wall),
      },
      playground: { students: shown(playground) },
      art: { students: shown(art) },
    }
  }
}
