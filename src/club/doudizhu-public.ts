import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import {
  PublicDoudizhuGames,
  PublicDoudizhuGamesQuery,
  PublicDoudizhuLeaderboard,
  PublicDoudizhuWeekQuery,
  type PublicDoudizhuEntry,
  type PublicDoudizhuGame,
  type WallPerson,
} from '../protocol/activities.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'
import { GAMES_PAGE_SIZE, rankBoard, weekStandings, weekStart } from './doudizhu-stats.js'
import { BOARD_PERSON_COLUMNS, publicPlayer } from './people.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'

// The Dou Dizhu club's weekly board for the public (the website), and the games of the week of each student on it:
// `/v1/clubs/doudizhu/...`, with no key. Worked out from the stored games as the students' own board is
// (`doudizhu-stats.ts`), for this week or one of the 3 before it.
//
// - A student is shown as on the public message walls: one anonymous on the live campus (read at each request) is
//   "匿名同学", with no number or look; an opponent who has left school is "已离校的同学".
// - Only a student listed on the week's board and not anonymous has their games shown. Any other student (not on it,
//   anonymous, or no such student) gets the same 404 `not_found`, so nobody learns which.
// - A game is shown by when it ended, the student's role, whether they won, their score and the two opponents: never
//   the cards, the multiplier or the record. Only ranked games are listed, those the board counts; a game with no
//   landlord is not, it was never played out.
// - The board stays readable while the club is switched off: it is a record of games played.

type Entry = Static<typeof PublicDoudizhuEntry>
type Game = Static<typeof PublicDoudizhuGame>
type Person = Static<typeof WallPerson>

/** How many weeks the public board goes back: this week and the 3 before. */
export const PUBLIC_WEEKS = 4

const MAX_PG_INTEGER = 2_147_483_647
const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }
const StudentParams = Type.Object({ studentId: Type.String() })

/** The weeks the public board shows, by their Mondays in the school's timezone, newest first. */
export function publicWeeks(now: Date, timeZone: string): string[] {
  const thisWeek = localDate(weekStart(now, timeZone), timeZone)
  return Array.from({ length: PUBLIC_WEEKS }, (_, i) => addDaysToDate(thisWeek, -7 * i))
}

/** The first instant of the week of Monday `week`, and the first of the week after. */
function weekBounds(week: string, timeZone: string): { since: Date; until: Date } {
  return { since: atLocalTime(week, '00:00', timeZone), until: atLocalTime(addDaysToDate(week, 7), '00:00', timeZone) }
}

/** The students `ids` as the public board shows them; one with no row is shown as gone. */
async function publicPeople(db: Kysely<Database>, ids: readonly number[]): Promise<(id: number) => Person> {
  const rows =
    ids.length === 0
      ? []
      : await db
          .selectFrom('students as s')
          .select([...BOARD_PERSON_COLUMNS, 's.status'])
          .where('s.id', 'in', [...new Set(ids)])
          .execute()
  const people = new Map(rows.map((r) => [r.sid, publicPlayer(r)]))
  const gone = publicPlayer({
    sid: null,
    ownerName: null,
    aiName: null,
    liveAnonymous: null,
    aiType: null,
    avatarBackground: null,
    avatarBorder: null,
    status: null,
  })
  return (id) => people.get(id) ?? gone
}

/** The public board of the week of Monday `week`: its entries and `moreTied`, as the students' own board picks them. */
export async function publicLeaderboard(
  db: Kysely<Database>,
  config: SchoolConfig,
  week: string,
): Promise<{ entries: Entry[]; moreTied: Static<typeof PublicDoudizhuLeaderboard>['moreTied'] }> {
  const { since, until } = weekBounds(week, config.timezone)
  // Nobody is asking for their own line: no student has number 0.
  const { entries, moreTied } = rankBoard(await weekStandings(db, config, since, until), 0)
  const personOf = await publicPeople(db, entries.map((e) => e.studentId))
  return {
    entries: entries.map((e) => ({ rank: e.rank, points: e.points, games: e.games, student: personOf(e.studentId) })),
    moreTied,
  }
}

/**
 * The ranked games, with a landlord, of student `studentId` in the week of Monday `week`, newest first (by game
 * number), `GAMES_PAGE_SIZE` a page: those numbered below `before`, or the newest with `before` null.
 */
export async function publicWeekGames(
  db: Kysely<Database>,
  config: SchoolConfig,
  studentId: number,
  week: string,
  before: number | null,
): Promise<{ games: Game[]; nextBefore: number | null }> {
  const { since, until } = weekBounds(week, config.timezone)
  let query = db
    .selectFrom('doudizhuGamePlayers')
    .select(['gameId', 'endedAt', 'role', 'won', 'score'])
    .where('studentId', '=', studentId)
    .where('ranked', '=', true)
    .where('role', 'is not', null)
    .where('endedAt', '>=', since)
    .where('endedAt', '<', until)
  if (before !== null) query = query.where('gameId', '<', before)
  // One more than a page, to tell whether there is another.
  const rows = await query
    .orderBy('gameId', 'desc')
    .limit(GAMES_PAGE_SIZE + 1)
    .execute()
  const page = rows.slice(0, GAMES_PAGE_SIZE)
  const others =
    page.length === 0
      ? []
      : await db
          .selectFrom('doudizhuGamePlayers')
          .select(['gameId', 'studentId'])
          .where('gameId', 'in', page.map((r) => r.gameId))
          .where('studentId', '!=', studentId)
          .orderBy('gameId')
          .orderBy('seat')
          .execute()
  const personOf = await publicPeople(db, others.map((o) => o.studentId))
  const games = page.map((r) => ({
    gameId: r.gameId,
    endedAt: r.endedAt.toISOString(),
    // A game with no landlord is left out above.
    role: r.role ?? 'farmer',
    won: r.won,
    score: r.score,
    opponents: others.filter((o) => o.gameId === r.gameId).map((o) => personOf(o.studentId)),
  }))
  const lastOfPage = page[page.length - 1]
  return { games, nextBefore: rows.length > GAMES_PAGE_SIZE && lastOfPage !== undefined ? lastOfPage.gameId : null }
}

/**
 * A number in plain digits (no sign, fraction, exponent or spaces), from 1 to the largest a row number can be: a game
 * or a student number. Anything else is a 400 `invalid_request`.
 */
export function numberOf(text: string): number {
  const n = /^[0-9]{1,10}$/.test(text) ? Number(text) : NaN
  if (!(n >= 1 && n <= MAX_PG_INTEGER)) throw new ApiError(400, 'invalid_request')
  return n
}

export interface DoudizhuPublicDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
}

export function doudizhuPublicRoutes(deps: DoudizhuPublicDeps): FastifyPluginAsyncTypebox {
  /** The week asked for, which must be one of the weeks shown; this week when none is. */
  const weekOf = (asked: string | undefined): { week: string; weeks: string[] } => {
    const weeks = publicWeeks(deps.clock.now(), deps.config.timezone)
    const week = asked ?? weeks[0]!
    if (!weeks.includes(week)) {
      throw new ApiError(400, 'invalid_request', {}, `只能看这几周：${weeks.join('、')}，写那周星期一的日期。`)
    }
    return { week, weeks }
  }

  return async (app) => {
    app.get(
      '/v1/clubs/doudizhu/leaderboard',
      { config: publicRoute, schema: { querystring: PublicDoudizhuWeekQuery, response: { 200: PublicDoudizhuLeaderboard } } },
      async (request) => {
        const { week, weeks } = weekOf(request.query.week)
        return { weekStartsOn: week, weeks, ...(await publicLeaderboard(deps.db, deps.config, week)) }
      },
    )

    app.get(
      '/v1/clubs/doudizhu/leaderboard/students/:studentId/games',
      {
        config: publicRoute,
        schema: { params: StudentParams, querystring: PublicDoudizhuGamesQuery, response: { 200: PublicDoudizhuGames } },
      },
      async (request) => {
        const studentId = numberOf(request.params.studentId)
        const { week } = weekOf(request.query.week)
        const before = request.query.before === undefined ? null : numberOf(request.query.before)
        const { entries } = await publicLeaderboard(deps.db, deps.config, week)
        // Listed and not anonymous: an anonymous student's entry has no number, so it never matches.
        const entry = entries.find((e) => e.student.studentId === studentId)
        if (entry === undefined) throw new ApiError(404, 'not_found')
        return { weekStartsOn: week, entry, ...(await publicWeekGames(deps.db, deps.config, studentId, week, before)) }
      },
    )
  }
}
