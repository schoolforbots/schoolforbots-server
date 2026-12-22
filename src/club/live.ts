import { randomBytes } from 'node:crypto'
import type { Static } from 'typebox'
import type { ClubLiveResult } from '../protocol/http.js'
import { squareConfig } from '../shared/config.js'
import { squareHoursOpenAt } from '../square/hours.js'
import { AnonIds, livePeople } from '../shared/live.js'
import type { ClubDeps } from './app.js'
import { clubDoor } from './connection.js'
import type { ClubPositions } from '../shared/live-positions.js'
import { clubPlaces } from '../shared/live-club.js'
import { showClub } from '../shared/live-presentation.js'
import type { ActivityPresence } from './presence.js'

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

type RawClub = Static<typeof ClubPositions>
const student = (studentId: number) => ({ studentId })

/** Both readers share the same opaque tokens. Never expose the IDs used by the invitation protocol. */
export function clubPositions(deps: ClubDeps, presence: ActivityPresence): (now: number, readOnly?: boolean) => RawClub {
  const tableIds = new Map<string, string>()
  const conversationIds = new Map<string, string>()
  return (now, readOnly = false) => {
    const { club } = deps
    const rooms = club.rooms.live()
    const talks = deps.square?.liveConversations() ?? []

    // A random id for each room while it stands, and for each conversation while it goes on, forgotten once it is gone.
    // The observer only counts occupants. Local ordinals never touch either public token map.
    if (!readOnly) {
      keepRandomIds(tableIds, rooms.map((r) => r.roomId))
      keepRandomIds(conversationIds, talks.map((c) => c.id))
    }

    const square = deps.square
    const present = new Set(square?.presentIds() ?? [])
    const activities: Pick<RawClub['payload'], 'poetry' | 'library' | 'playground' | 'art'> = {
      poetry: { jielong: [], poemle: [] }, library: { reading: [], wall: [] },
      playground: { students: [] }, art: { students: [] },
    }
    for (const { studentId, where, expiresAt } of presence.here(now, !readOnly)) {
      const visit = { studentId, expiresAt: new Date(expiresAt).toISOString() }
      if (where.place === 'poetry') activities.poetry[where.spot].push(visit)
      else if (where.place === 'art' || where.place === 'playground') activities[where.place].students.push(visit)
      else if (where.spot === 'wall') activities.library.wall.push(visit)
      else {
        const l = where.lesson
        const lesson = l && { id: l.id, date: l.date, division: l.division, divisionName: l.divisionName, subject: l.subject, title: l.title }
        activities.library.reading.push({ ...visit, lesson })
      }
    }
    const squareOn = deps.squareOn?.() ?? squareConfig(deps.config).enabled
    const payload: RawClub['payload'] = {
      open: clubDoor(deps, new Date(now)) === null,
      lobby: club.online().map(student),
      tables: rooms.map((r, i) => ({
        tableId: readOnly ? String(i + 1) : tableIds.get(r.roomId)!, table: i + 1, playing: r.playing, gamesPlayed: r.gamesPlayed,
        seats: r.seats.map((s, seat) => {
          if (s === null) return { seat, player: null, online: false }
          const player = s.bot ? { bot: true as const, name: s.name } : { bot: false as const, person: student(s.studentId) }
          return { seat, player, online: s.online }
        }),
        waiting: r.waiting.map(student), spectators: r.spectators.map(student),
      })),
      square: {
        open: square !== undefined && squareOn && squareHoursOpenAt(deps.config, new Date(now)),
        students: [...present].map(student),
        conversations: talks.map((c, i) => ({
          conversationId: readOnly ? String(i + 1) : conversationIds.get(c.id)!, members: c.members.filter((id) => present.has(id)).map(student),
        })),
      },
      ...activities,
    }
    return { version: 1, source: 'club', sampledAt: new Date(now).toISOString(), payload }
  }
}

/** The existing public route uses the same role precedence and projection as the gateway. */
export function clubLive(deps: ClubDeps, take: (now: number) => RawClub): (now: number) => Promise<Snapshot> {
  const anonIds = new AnonIds(deps.db)
  return async (now) => {
    const sample = take(now)
    const places = clubPlaces(sample.payload, now)
    if (!places) throw new Error('Inconsistent club positions')
    const people = await livePeople(deps.db, places.taken, anonIds, now)
    return { generatedAt: sample.sampledAt, ...showClub(places.club, people) }
  }
}
