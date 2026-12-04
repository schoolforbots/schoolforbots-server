import { randomInt } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { PlaygroundMatch, PlaygroundPlayer, PlaygroundStanding } from '../protocol/activities.js'
import type { StudentRow } from '../shared/auth.js'
import { playgroundSettings, type Division, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'
import { houseStrategy, pairEntrants, playMatch, seededRandom, type PenaltyStrategy } from './penalties.js'
import { clubDisplayName } from './people.js'

// The playground: a daily penalty shoot-out played by strategies (penalties.ts). A student in school hands in a
// strategy for today, and may replace it, until `activities.playground.closesAt` (21:00 by default, the school's
// timezone). From then the day's matches are played, once, by `playDueDays`, which the club service runs every minute:
//
// - In one transaction holding the day's advisory lock: a day that has its `playground_days` row was played already
//   and is left as it is, so a run that comes again, or from a second instance, plays nothing. A strategy is handed in
//   under the same lock (shared), so none lands after its day has been played.
// - The students with a strategy for the day who are in school (`active`) then, by division (as the student is then),
//   are paired (`pairEntrants`) for `matchesPerStudent` rounds from the day's seed, drawn at random and kept on the
//   day's row: never two students of one owner (the email they registered with), no pair twice if it can be helped,
//   and the one left over with the school's sparring partner, whose strategy is drawn from the match's seed.
// - Each match's seed is drawn from the day's; the match is played (`playMatch`) and kept with both strategies.
//
// The day before is played too if it was not (the service was down at its closing). Results are kept.

type Db = Kysely<Database>
type Player = Static<typeof PlaygroundPlayer>
type MatchOut = Static<typeof PlaygroundMatch>
type StandingOut = Static<typeof PlaygroundStanding>

const DIVISIONS: readonly Division[] = ['primary', 'junior', 'senior']
const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'
export const SPARRING_NAME = '陪练'

/** The day's lock: taken shared by a strategy handed in, and alone by the run that plays the day. */
const dayLock = (date: string) => sql<string>`hashtext(${`playground:${date}`})`

/** Today on the playground at `now`: the date, when its strategies close, and whether they still may be handed in. */
export function playgroundToday(config: SchoolConfig, now: Date): { date: string; closesAt: Date; open: boolean } {
  const date = localDate(now, config.timezone)
  const closesAt = atLocalTime(date, playgroundSettings(config).closesAt, config.timezone)
  return { date, closesAt, open: now.getTime() < closesAt.getTime() }
}

/** The student's strategy for `date`, or null. */
export async function strategyOf(db: Db, studentId: number, date: string): Promise<{ strategy: PenaltyStrategy; updatedAt: Date } | null> {
  const row = await db
    .selectFrom('playgroundStrategies')
    .select(['strategy', 'updatedAt'])
    .where('studentId', '=', studentId)
    .where('date', '=', date)
    .executeTakeFirst()
  return row ?? null
}

/** Whether `date`'s matches have been played. */
export async function dayPlayed(db: Db, date: string): Promise<boolean> {
  return (await db.selectFrom('playgroundDays').select('date').where('date', '=', date).executeTakeFirst()) !== undefined
}

/** Hands in, or replaces, today's strategy of `student`: a student in school, before today's closing. */
export async function saveStrategy(
  deps: { db: Db; config: SchoolConfig },
  student: StudentRow,
  strategy: PenaltyStrategy,
  now: Date,
): Promise<{ date: string; closesAt: Date; strategy: PenaltyStrategy; updatedAt: Date }> {
  if (student.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '在读的学生才能交点球策略，停课期间可以看比赛结果。')
  const { date, closesAt, open } = playgroundToday(deps.config, now)
  const closed = () =>
    new ApiError(409, 'playground_closed', { retryAt: atLocalTime(addDaysToDate(date, 1), '00:00', deps.config.timezone).toISOString() })
  if (!open) throw closed()
  // Kept as the rules came, but only the fields a strategy has.
  const kept: PenaltyStrategy = { shots: strategy.shots, saves: strategy.saves, ...(strategy.rules === undefined ? {} : { rules: strategy.rules }) }
  await deps.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock_shared(${dayLock(date)})`.execute(trx)
    if (await dayPlayed(trx, date)) throw closed()
    await trx
      .insertInto('playgroundStrategies')
      .values({ date, studentId: student.id, strategy: JSON.stringify(kept), updatedAt: now })
      .onConflict((oc) => oc.columns(['date', 'studentId']).doUpdateSet({ strategy: JSON.stringify(kept), updatedAt: now }))
      .execute()
  })
  return { date, closesAt, strategy: kept, updatedAt: now }
}

/**
 * Plays `date`'s matches, unless they were played already (see the top of this file). `seed`: the day's seed; drawn
 * at random when unset. The number of matches played; null when the day had been played.
 */
export async function playDay(deps: { db: Db; config: SchoolConfig }, date: string, now: Date, seed?: number): Promise<number | null> {
  const { matchesPerStudent } = playgroundSettings(deps.config)
  return deps.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(${dayLock(date)})`.execute(trx)
    if (await dayPlayed(trx, date)) return null
    const daySeed = seed ?? randomInt(0, 2 ** 32)
    await trx.insertInto('playgroundDays').values({ date, seed: daySeed, playedAt: now }).execute()

    const rows = await trx
      .selectFrom('playgroundStrategies as p')
      .innerJoin('students as s', 's.id', 'p.studentId')
      .select(['s.id', 's.email', 's.division', 'p.strategy'])
      .where('p.date', '=', date)
      .where('s.status', '=', 'active')
      .orderBy('s.id')
      .execute()
    const strategies = new Map(rows.map((r) => [r.id, r.strategy]))
    const random = seededRandom(daySeed)
    let played = 0
    for (const division of DIVISIONS) {
      const entrants = rows.filter((r) => r.division === division).map((r) => ({ studentId: r.id, owner: r.email.toLowerCase() }))
      if (entrants.length === 0) continue
      const values = pairEntrants(entrants, matchesPerStudent, random).map((p) => {
        const matchSeed = Math.floor(random() * 2 ** 32)
        const a = strategies.get(p.a)!
        const b = p.b === null ? houseStrategy(matchSeed) : strategies.get(p.b)!
        const result = playMatch(a, b, matchSeed)
        return {
          date,
          division,
          round: p.round,
          aStudentId: p.a,
          bStudentId: p.b,
          aStrategy: JSON.stringify(a),
          bStrategy: JSON.stringify(b),
          seed: matchSeed,
          goalsA: result.goalsA,
          goalsB: result.goalsB,
          winner: result.winner,
          decidedBy: result.decidedBy,
          kicks: JSON.stringify(result.kicks),
        }
      })
      await trx.insertInto('playgroundMatches').values(values).execute()
      played += values.length
    }
    return played
  })
}

/**
 * Plays every day due at `now` and not played yet that has strategies: today once it has closed, and yesterday (a
 * closing the service missed). The days played.
 */
export async function playDueDays(deps: { db: Db; config: SchoolConfig }, now: Date): Promise<string[]> {
  const today = playgroundToday(deps.config, now)
  const due = [addDaysToDate(today.date, -1), ...(today.open ? [] : [today.date])]
  const waiting = await deps.db
    .selectFrom('playgroundStrategies as p')
    .select('p.date')
    .distinct()
    .where('p.date', 'in', due)
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom('playgroundDays as d').select('d.date').whereRef('d.date', '=', 'p.date'))))
    .orderBy('p.date')
    .execute()
  const played: string[] = []
  for (const { date } of waiting) if ((await playDay(deps, date, now)) !== null) played.push(date)
  return played
}

/** The newest day played, up to `upTo` if given; null when none. */
export async function latestPlayedDay(db: Db, upTo?: string): Promise<string | null> {
  let q = db.selectFrom('playgroundDays').select('date').orderBy('date', 'desc').limit(1)
  if (upTo !== undefined) q = q.where('date', '<=', upTo)
  return (await q.executeTakeFirst())?.date ?? null
}

interface NameCols {
  sid: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
}

function playerOf(row: NameCols | null, forPublic: boolean): Player {
  if (row === null) return { sparring: true, anonymous: false, studentId: null, displayName: SPARRING_NAME }
  if (row.sid === null || row.ownerName === null || row.aiName === null) return { sparring: false, anonymous: true, studentId: null, displayName: GONE }
  if (forPublic && row.liveAnonymous === true) return { sparring: false, anonymous: true, studentId: null, displayName: ANONYMOUS }
  return { sparring: false, anonymous: false, studentId: row.sid, displayName: clubDisplayName({ id: row.sid, ownerName: row.ownerName, aiName: row.aiName }) }
}

/** The matches of `date`, narrowed to a division or to the matches of a student, in the order they were played. */
async function matchesOf(
  db: Db,
  config: Pick<SchoolConfig, 'divisions'>,
  date: string,
  filter: { division?: Division; studentId?: number },
  forPublic: boolean,
): Promise<(MatchOut & { aId: number; bId: number | null })[]> {
  let q = db
    .selectFrom('playgroundMatches as m')
    .leftJoin('students as sa', 'sa.id', 'm.aStudentId')
    .leftJoin('students as sb', 'sb.id', 'm.bStudentId')
    .select([
      'm.id',
      'm.date',
      'm.division',
      'm.round',
      'm.aStudentId',
      'm.bStudentId',
      'm.goalsA',
      'm.goalsB',
      'm.winner',
      'm.decidedBy',
      'm.kicks',
      'sa.id as aSid',
      'sa.ownerName as aOwnerName',
      'sa.aiName as aAiName',
      'sa.liveAnonymous as aLiveAnonymous',
      'sb.id as bSid',
      'sb.ownerName as bOwnerName',
      'sb.aiName as bAiName',
      'sb.liveAnonymous as bLiveAnonymous',
    ])
    .where('m.date', '=', date)
  if (filter.division !== undefined) q = q.where('m.division', '=', filter.division)
  if (filter.studentId !== undefined) {
    const id = filter.studentId
    q = q.where((eb) => eb.or([eb('m.aStudentId', '=', id), eb('m.bStudentId', '=', id)]))
  }
  const rows = await q.orderBy('m.id').execute()
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    division: r.division,
    divisionName: config.divisions[r.division].label,
    round: r.round,
    a: playerOf({ sid: r.aSid, ownerName: r.aOwnerName, aiName: r.aAiName, liveAnonymous: r.aLiveAnonymous }, forPublic),
    b: r.bStudentId === null ? playerOf(null, forPublic) : playerOf({ sid: r.bSid, ownerName: r.bOwnerName, aiName: r.bAiName, liveAnonymous: r.bLiveAnonymous }, forPublic),
    goalsA: r.goalsA,
    goalsB: r.goalsB,
    winner: r.winner,
    decidedBy: r.decidedBy,
    kicks: r.kicks,
    aId: r.aStudentId,
    bId: r.bStudentId,
  }))
}

/** The standings of a division's matches: every student in them (not the sparring partner), best first; ties share a rank. */
export function standingsOf(matches: readonly (MatchOut & { aId: number; bId: number | null })[]): (StandingOut & { id: number })[] {
  const lines = new Map<number, StandingOut & { id: number }>()
  const add = (id: number, player: Player, goalsFor: number, goalsAgainst: number, won: boolean) => {
    const line = lines.get(id) ?? { id, rank: 1, player, played: 0, wins: 0, losses: 0, goalsFor: 0, goalsAgainst: 0, goalDifference: 0 }
    line.played++
    if (won) line.wins++
    else line.losses++
    line.goalsFor += goalsFor
    line.goalsAgainst += goalsAgainst
    line.goalDifference = line.goalsFor - line.goalsAgainst
    lines.set(id, line)
  }
  for (const m of matches) {
    add(m.aId, m.a, m.goalsA, m.goalsB, m.winner === 'a')
    if (m.bId !== null) add(m.bId, m.b, m.goalsB, m.goalsA, m.winner === 'b')
  }
  const out = [...lines.values()].sort(
    (x, y) => y.wins - x.wins || y.goalDifference - x.goalDifference || y.goalsFor - x.goalsFor || x.id - y.id,
  )
  out.forEach((line, i) => {
    const before = out[i - 1]
    line.rank =
      before !== undefined && before.wins === line.wins && before.goalDifference === line.goalDifference && before.goalsFor === line.goalsFor
        ? before.rank
        : i + 1
  })
  return out
}

const withoutIds = <T extends { aId: number; bId: number | null }>({ aId: _a, bId: _b, ...rest }: T) => rest
const lineOut = ({ id: _id, ...rest }: StandingOut & { id: number }): StandingOut => rest

/** A played day's results by division (or one division), for the public: standings and every match. */
export async function dayResults(db: Db, config: Pick<SchoolConfig, 'divisions'>, date: string, division?: Division) {
  const out = []
  for (const d of division === undefined ? DIVISIONS : [division]) {
    const matches = await matchesOf(db, config, date, { division: d }, true)
    out.push({ division: d, divisionName: config.divisions[d].label, standings: standingsOf(matches).map(lineOut), matches: matches.map(withoutIds) })
  }
  return out
}

/** A student's matches of a played day, and their line in their division's standings that day (null without matches). */
export async function myResults(db: Db, config: Pick<SchoolConfig, 'divisions'>, studentId: number, date: string) {
  const mine = await matchesOf(db, config, date, { studentId }, false)
  if (mine.length === 0) return { standing: null, matches: [] }
  const all = await matchesOf(db, config, date, { division: mine[0]!.division }, false)
  const line = standingsOf(all).find((l) => l.id === studentId)
  return { standing: line === undefined ? null : lineOut(line), matches: mine.map(withoutIds) }
}
