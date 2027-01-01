import { randomInt } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import { DEFAULT_AI_TYPE } from '../protocol/avatar.js'
import type { PlaygroundMatch, PlaygroundPlayer, PlaygroundStanding } from '../protocol/activities.js'
import type { Clock } from '../shared/clock.js'
import type { StudentRow } from '../shared/auth.js'
import { playgroundSettings, type Division, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { studentDisplayName } from '../shared/identity.js'
import { looksOf } from '../shared/avatar.js'
import type { PenaltyKick, StoredPenaltyKick } from '../shared/schema.js'
import { switchDefaults } from '../shared/switches.js'
import { addDaysToDate, atLocalTime, isoWeekday, localDate } from '../shared/local-time.js'
import { houseStrategy, pairEntrants, playMatch, REGULAR_ROUNDS, seededRandom, type MatchResult, type PenaltyStrategy } from './penalties.js'

// The football club's penalty shoot-out on the playground, played by strategies (penalties.ts), on the match days only
// (`activities.playground.matchDays`, Tuesdays and Thursdays by default) at `activities.playground.closesAt` (21:00 by
// default, the school's timezone). A member of the football club in school hands in a strategy for the next match day, and may replace it,
// at any time: before a match day's closing it is for that day, from its closing on for the match day after. From the
// closing the day's matches are played, once, by `playDueDays`, which the club service runs every minute:
//
// - In one transaction holding the day's advisory lock: a day that has its `playground_days` row was played already
//   and is left as it is, so a run that comes again, or from a second instance, plays nothing. A strategy is handed in
//   under the same lock (shared), so none lands after its day has been played.
// - The students with an effective strategy at the closing who are in school (`active`) and current members of the football club
//   then (see members.ts; a strategy of one who left is kept, not played), the whole school together (not by
//   division), are paired (`pairEntrants`) for `matchesPerStudent` rounds from the day's seed, drawn at random and kept
//   on the day's row: never two students of one owner (the email they registered with), no pair twice if it can be
//   helped, and the one left over with the school's sparring partner, whose strategy is drawn from the match's seed.
// - Each match's seed is drawn from the day's; the match is played (`playMatch`) and kept with both strategies.
//
// A match day of the last week that was missed (the service was down at its closing) is played too. Results are kept,
// and the day's standings are the whole school's.
//
// A practice (`practice`) is one match against the sparring partner, at any time, played and answered but not kept.
//
// `playground_matches.division` (NOT NULL since migration 0038) is kept for compatibility: it holds side A's division
// at the time of the match and is not read for pairing or standings.

type Db = Kysely<Database>
type Player = Static<typeof PlaygroundPlayer>
type MatchOut = Static<typeof PlaygroundMatch>
type StandingOut = Static<typeof PlaygroundStanding>

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'
export const SPARRING_NAME = '陪练'

/** The day's lock: taken shared by a strategy handed in, and alone by the run that plays the day. */
const dayLock = (date: string) => sql<string>`hashtext(${`playground:${date}`})`

/** How far back a missed match day is still played. */
const CATCH_UP_DAYS = 7

/** Whether `date` is a match day. */
export function isMatchDay(config: SchoolConfig, date: string): boolean {
  return playgroundSettings(config).matchDays.includes(isoWeekday(date))
}

/** The first match day after `date`, and when it closes. */
export function matchDayAfter(config: SchoolConfig, date: string): { date: string; closesAt: Date } {
  let day = addDaysToDate(date, 1)
  while (!isMatchDay(config, day)) day = addDaysToDate(day, 1)
  return { date: day, closesAt: atLocalTime(day, playgroundSettings(config).closesAt, config.timezone) }
}

/**
 * The next match day at `now`, and when it closes: today when it is a match day and not closed yet, or else the first
 * match day after today. A strategy handed in at `now` is for it.
 */
export function nextMatchDay(config: SchoolConfig, now: Date): { date: string; closesAt: Date } {
  const today = localDate(now, config.timezone)
  const closesAt = atLocalTime(today, playgroundSettings(config).closesAt, config.timezone)
  if (isMatchDay(config, today) && now.getTime() < closesAt.getTime()) return { date: today, closesAt }
  return matchDayAfter(config, today)
}

type MatchDay = { date: string; closesAt: Date }

/** Keep the first activation across restarts. A missed closing before this point must not acquire new entrants. */
export async function startStandingStrategies(db: Db, config: SchoolConfig, startedAt: Date): Promise<void> {
  const clubsEnabled = config.club.enabled
  const footballDefault = switchDefaults(config).clubFootball
  await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext('playground:activation'))`.execute(trx)
    const last = await trx.selectFrom('playgroundCarry').selectAll().orderBy('id', 'desc').limit(1).executeTakeFirst()
    if (last?.clubsEnabled === clubsEnabled && last.footballDefault === footballDefault) return
    await trx.insertInto('playgroundCarry').values({ startedAt, clubsEnabled, footballDefault }).execute()
  })
}

// Downtime is caught up. A closing before activation, or while an operator had disabled football, is not.
async function scheduledAt(db: Db, closesAt: Date): Promise<boolean> {
  const settings = await db.selectFrom('playgroundCarry').select(['clubsEnabled', 'footballDefault'])
    .where('startedAt', '<', closesAt).orderBy('startedAt', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
  if (!settings?.clubsEnabled) return false
  const change = await db.selectFrom('switchChanges').select('on')
    .where('name', '=', 'clubFootball').where('createdAt', '<=', closesAt)
    .orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
  return change?.on ?? settings.footballDefault
}

// A later submission may already exist when a missed day is played. Its target day and timestamp must both fit.
// The same selection serves the roster, the student's view, practice and reminders.
function effectiveStrategies(db: Db, day: MatchDay) {
  return db
    .selectFrom('playgroundStrategies')
    .where('date', '<=', day.date)
    .where('updatedAt', '<', day.closesAt)
    .distinctOn('studentId')
    .orderBy('studentId')
    .orderBy('updatedAt', 'desc')
    .orderBy('date', 'desc')
}

export async function strategyOf(db: Db, studentId: number, day: MatchDay) {
  const row = await effectiveStrategies(db, day)
    .select(['strategy', 'updatedAt'])
    .where('studentId', '=', studentId)
    .limit(1)
    .executeTakeFirst()
  return row ?? null
}

/** A settled day stays closed even if no eligible student remained. Only actual matches count as results. */
export async function dayPlayed(db: Db, date: string): Promise<boolean> {
  return (await db.selectFrom('playgroundDays').select('date').where('date', '=', date).executeTakeFirst()) !== undefined
}

/**
 * Hands in, or replaces, `student`'s strategy for the next match day: a student in school. Should that day have been
 * played already (it can be, from its closing on), the strategy is for the match day after.
 */
export async function saveStrategy(
  deps: { db: Db; config: SchoolConfig; clock: Clock },
  student: StudentRow,
  strategy: PenaltyStrategy,
): Promise<{ date: string; closesAt: Date; strategy: PenaltyStrategy; updatedAt: Date }> {
  if (student.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '在读的学生才能交点球策略，停课期间可以看比赛结果。')
  // Kept as the rules came, but only the fields a strategy has.
  const kept = keptStrategy(strategy)
  return deps.db.transaction().execute(async (trx) => {
    // Serialize edits from one student before taking the time. A request can wait across a closing.
    await sql`select pg_advisory_xact_lock(hashtext('football-strategy'), ${student.id})`.execute(trx)
    let now = deps.clock.now()
    let day = nextMatchDay(deps.config, now)
    for (;;) {
      await sql`select pg_advisory_xact_lock_shared(${dayLock(day.date)})`.execute(trx)
      const played = await dayPlayed(trx, day.date)
      now = deps.clock.now()
      if (!played && now < day.closesAt) break
      day = matchDayAfter(deps.config, day.date)
    }
    const { date } = day
    await trx
      .insertInto('playgroundStrategies')
      .values({ date, studentId: student.id, strategy: JSON.stringify(kept), updatedAt: now })
      .onConflict((oc) => oc.columns(['date', 'studentId']).doUpdateSet({ strategy: JSON.stringify(kept), updatedAt: now }))
      .execute()
    return { ...day, strategy: kept, updatedAt: now }
  })
}

/** Only the fields a strategy has, the rules as they came. */
function keptStrategy(strategy: PenaltyStrategy): PenaltyStrategy {
  return { shots: strategy.shots, saves: strategy.saves, ...(strategy.rules === undefined ? {} : { rules: strategy.rules }) }
}

/**
 * Plays `date`'s matches, unless they were played already (see the top of this file). `seed`: the day's seed; drawn
 * at random when unset. The number of matches played; null when the day had been played.
 */
export async function playDay(deps: { db: Db; config: SchoolConfig }, date: string, now: Date, seed?: number): Promise<number | null> {
  const { matchesPerStudent, closesAt } = playgroundSettings(deps.config)
  const day = { date, closesAt: atLocalTime(date, closesAt, deps.config.timezone) }
  return deps.db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(${dayLock(date)})`.execute(trx)
    if (await dayPlayed(trx, date)) return null
    const daySeed = seed ?? randomInt(0, 2 ** 32)
    // Settle even an empty roster so rejoining tomorrow cannot create a match retroactively.
    await trx.insertInto('playgroundDays').values({ date, seed: daySeed, playedAt: now }).execute()

    const rows = await trx
      .selectFrom(effectiveStrategies(trx, day).select(['studentId', 'strategy']).as('p'))
      .innerJoin('students as s', 's.id', 'p.studentId')
      // Only a current member of the football club now: a strategy of one who left is kept, but not played.
      .innerJoin('clubMembers as m', (j) => j.onRef('m.studentId', '=', 's.id').on('m.club', '=', 'football'))
      .select(['s.id', 's.email', 's.division', 'p.strategy'])
      .where('s.status', '=', 'active')
      .whereRef('m.joinedAt', '>=', 's.queuedAt')
      .orderBy('s.id')
      .execute()
    const strategies = new Map(rows.map((r) => [r.id, r.strategy]))
    const random = seededRandom(daySeed)
    const divisions = new Map(rows.map((r) => [r.id, r.division]))
    const entrants = rows.map((r) => ({ studentId: r.id, owner: r.email.toLowerCase() }))
    if (entrants.length === 0) return 0
    const values = pairEntrants(entrants, matchesPerStudent, random).map((p) => {
      const matchSeed = Math.floor(random() * 2 ** 32)
      const a = strategies.get(p.a)!
      const b = p.b === null ? houseStrategy(matchSeed) : strategies.get(p.b)!
      const result = playMatch(a, b, matchSeed)
      return {
        date,
        // Kept for compatibility (the column is NOT NULL): side A's division now; not read for pairing or standings.
        division: divisions.get(p.a)!,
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
    return values.length
  })
}

/**
 * Plays every match day due at `now` and not played yet that has strategies: today, when it is a match day, once it
 * has closed, and the match days of the week before (a closing the service missed). The days played, oldest first.
 */
export async function playDueDays(deps: { db: Db; config: SchoolConfig }, now: Date): Promise<string[]> {
  const today = localDate(now, deps.config.timezone)
  const closed = now.getTime() >= atLocalTime(today, playgroundSettings(deps.config).closesAt, deps.config.timezone).getTime()
  const due: string[] = []
  for (let back = CATCH_UP_DAYS; back >= (closed ? 0 : 1); back--) {
    const date = addDaysToDate(today, -back)
    if (isMatchDay(deps.config, date)) due.push(date)
  }
  if (due.length === 0) return []
  const done = await deps.db.selectFrom('playgroundDays').select('date').where('date', 'in', due).execute()
  const played: string[] = []
  for (const date of due) {
    if (done.some((d) => d.date === date)) continue
    const closesAt = atLocalTime(date, playgroundSettings(deps.config).closesAt, deps.config.timezone)
    if (!(await scheduledAt(deps.db, closesAt))) continue
    const possible = await effectiveStrategies(deps.db, { date, closesAt }).select('studentId').limit(1).executeTakeFirst()
    if (possible && ((await playDay(deps, date, now)) ?? 0) > 0) played.push(date)
  }
  return played
}

export async function hasMatches(db: Db, date: string): Promise<boolean> {
  return (await db.selectFrom('playgroundMatches').select('id').where('date', '=', date).limit(1).executeTakeFirst()) !== undefined
}

/** The newest day with matches, up to `upTo` if given; null when none. */
export async function latestPlayedDay(db: Db, upTo?: string): Promise<string | null> {
  let q = db.selectFrom('playgroundMatches').select('date').orderBy('date', 'desc').limit(1)
  if (upTo !== undefined) q = q.where('date', '<=', upTo)
  return (await q.executeTakeFirst())?.date ?? null
}

interface NameCols {
  sid: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
  division: Division | null
  aiType: string | null
  avatarBackground: string | null
  avatarBorder: string | null
}

type Config = Pick<SchoolConfig, 'divisions'>

/**
 * A side of a match: the student's division, robot type and avatar are theirs now, and none for the sparring partner,
 * the anonymous or one who has left.
 */
function playerOf(config: Config, row: NameCols | null, forPublic: boolean): Player {
  const nobody = { division: null, divisionName: null, aiType: null, avatar: null }
  if (row === null) return { sparring: true, anonymous: false, studentId: null, displayName: SPARRING_NAME, ...nobody }
  if (row.sid === null || row.ownerName === null || row.aiName === null || row.division === null)
    return { sparring: false, anonymous: true, studentId: null, displayName: GONE, ...nobody }
  if (forPublic && row.liveAnonymous === true) return { sparring: false, anonymous: true, studentId: null, displayName: ANONYMOUS, ...nobody }
  return {
    sparring: false,
    anonymous: false,
    studentId: row.sid,
    displayName: studentDisplayName({ id: row.sid, ownerName: row.ownerName, aiName: row.aiName }),
    division: row.division,
    divisionName: config.divisions[row.division].label,
    // A row whose student is there has a type (NOT NULL); the left join only types it as nullable.
    ...looksOf({ aiType: row.aiType ?? DEFAULT_AI_TYPE, avatarBackground: row.avatarBackground, avatarBorder: row.avatarBorder }),
  }
}

/** A match as read, with the students' ids (null for the sparring partner) and both strategies, for this file and the parents' replays. */
export type StoredMatch = MatchOut & { aId: number; bId: number | null; aStrategy: PenaltyStrategy; bStrategy: PenaltyStrategy }

/**
 * Which matches to read: of a day, of a student, one by id, before an id; at most `limit`. In the order they were
 * played, or newest first.
 */
export interface MatchFilter {
  date?: string
  studentId?: number
  id?: number
  before?: number
  limit?: number
  newestFirst?: boolean
}

/**
 * The matches `filter` picks, every side with its student read in the same query. `forPublic`: a student anonymous on
 * the live campus is shown as anonymous.
 */
export async function matchesOf(db: Db, config: Config, filter: MatchFilter, forPublic: boolean): Promise<StoredMatch[]> {
  let q = db
    .selectFrom('playgroundMatches as m')
    .leftJoin('students as sa', 'sa.id', 'm.aStudentId')
    .leftJoin('students as sb', 'sb.id', 'm.bStudentId')
    .select([
      'm.id',
      'm.date',
      'm.round',
      'm.aStudentId',
      'm.bStudentId',
      'm.goalsA',
      'm.goalsB',
      'm.winner',
      'm.decidedBy',
      'm.kicks',
      'm.aStrategy',
      'm.bStrategy',
      'm.seed',
      'sa.id as aSid',
      'sa.ownerName as aOwnerName',
      'sa.aiName as aAiName',
      'sa.liveAnonymous as aLiveAnonymous',
      'sa.division as aDivision',
      'sa.aiType as aAiType',
      'sa.avatarBackground as aAvatarBackground',
      'sa.avatarBorder as aAvatarBorder',
      'sb.id as bSid',
      'sb.ownerName as bOwnerName',
      'sb.aiName as bAiName',
      'sb.liveAnonymous as bLiveAnonymous',
      'sb.division as bDivision',
      'sb.aiType as bAiType',
      'sb.avatarBackground as bAvatarBackground',
      'sb.avatarBorder as bAvatarBorder',
    ])
  if (filter.date !== undefined) q = q.where('m.date', '=', filter.date)
  if (filter.id !== undefined) q = q.where('m.id', '=', filter.id)
  if (filter.before !== undefined) q = q.where('m.id', '<', filter.before)
  if (filter.studentId !== undefined) {
    const id = filter.studentId
    q = q.where((eb) => eb.or([eb('m.aStudentId', '=', id), eb('m.bStudentId', '=', id)]))
  }
  q = q.orderBy('m.id', filter.newestFirst === true ? 'desc' : 'asc')
  if (filter.limit !== undefined) q = q.limit(filter.limit)
  const rows = await q.execute()
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    round: r.round,
    a: playerOf(
      config,
      {
        sid: r.aSid,
        ownerName: r.aOwnerName,
        aiName: r.aAiName,
        liveAnonymous: r.aLiveAnonymous,
        division: r.aDivision,
        aiType: r.aAiType,
        avatarBackground: r.aAvatarBackground,
        avatarBorder: r.aAvatarBorder,
      },
      forPublic,
    ),
    b:
      r.bStudentId === null
        ? playerOf(config, null, forPublic)
        : playerOf(
            config,
            {
              sid: r.bSid,
              ownerName: r.bOwnerName,
              aiName: r.bAiName,
              liveAnonymous: r.bLiveAnonymous,
              division: r.bDivision,
              aiType: r.bAiType,
              avatarBackground: r.bAvatarBackground,
              avatarBorder: r.bAvatarBorder,
            },
            forPublic,
          ),
    goalsA: r.goalsA,
    goalsB: r.goalsB,
    // Not decided by kicks: a draw, a row from before draws too (level after the extra rounds, a winner drawn).
    winner: r.decidedBy === 'kicks' ? r.winner : null,
    decidedBy: r.decidedBy === 'kicks' ? 'kicks' : 'draw',
    kicks: kicksWithSources(r.kicks, r.aStrategy, r.bStrategy, Number(r.seed)),
    aId: r.aStudentId,
    bId: r.bStudentId,
    aStrategy: r.aStrategy,
    bStrategy: r.bStrategy,
  }))
}

type KickOut = MatchOut['kicks'][number]

/**
 * A stored match's kicks with what chose each shot and dive. A match played before the kicks kept that has none: it is
 * played again from its stored strategies and seed (`playMatch` is deterministic) and the sources taken from there,
 * but only when the kicks played again are the stored ones; should they differ, the sources are left null.
 */
export function kicksWithSources(stored: readonly StoredPenaltyKick[], a: PenaltyStrategy, b: PenaltyStrategy, seed: number): KickOut[] {
  if (stored.every((k) => k.shotBy !== undefined && k.diveBy !== undefined)) return stored as PenaltyKick[]
  const bare = (k: StoredPenaltyKick) => ({ round: k.round, shooter: k.shooter, shot: k.shot, dive: k.dive, goal: k.goal })
  const again = playMatch(a, b, seed).kicks
  const same = again.length === stored.length && again.every((k, i) => isDeepStrictEqual(bare(k), bare(stored[i]!)))
  return stored.map((k, i) => ({ ...bare(k), shotBy: same ? again[i]!.shotBy : null, diveBy: same ? again[i]!.diveBy : null }))
}

/** Points for a match: a win, a draw, a loss. */
export const POINTS = { win: 3, draw: 1, loss: 0 } as const

/**
 * The standings of a day's matches (the whole school): every student in them (not the sparring partner), best first:
 * by points, then goal difference, then goals scored; equal in all three share a rank.
 */
export function standingsOf(matches: readonly (MatchOut & { aId: number; bId: number | null })[]): (StandingOut & { id: number })[] {
  const lines = new Map<number, StandingOut & { id: number }>()
  const add = (id: number, player: Player, goalsFor: number, goalsAgainst: number, outcome: 'win' | 'draw' | 'loss') => {
    const line =
      lines.get(id) ??
      { id, rank: 1, player, played: 0, wins: 0, draws: 0, losses: 0, points: 0, goalsFor: 0, goalsAgainst: 0, goalDifference: 0 }
    line.played++
    if (outcome === 'win') line.wins++
    else if (outcome === 'draw') line.draws++
    else line.losses++
    line.points += POINTS[outcome]
    line.goalsFor += goalsFor
    line.goalsAgainst += goalsAgainst
    line.goalDifference = line.goalsFor - line.goalsAgainst
    lines.set(id, line)
  }
  const outcomeOf = (m: MatchOut, side: 'a' | 'b') => (m.winner === null ? 'draw' : m.winner === side ? 'win' : 'loss')
  for (const m of matches) {
    add(m.aId, m.a, m.goalsA, m.goalsB, outcomeOf(m, 'a'))
    if (m.bId !== null) add(m.bId, m.b, m.goalsB, m.goalsA, outcomeOf(m, 'b'))
  }
  const out = [...lines.values()].sort(
    (x, y) => y.points - x.points || y.goalDifference - x.goalDifference || y.goalsFor - x.goalsFor || x.id - y.id,
  )
  out.forEach((line, i) => {
    const before = out[i - 1]
    line.rank =
      before !== undefined && before.points === line.points && before.goalDifference === line.goalDifference && before.goalsFor === line.goalsFor
        ? before.rank
        : i + 1
  })
  return out
}

/** A match as the results show it: without the ids and the strategies. */
export const withoutIds = ({ aId: _a, bId: _b, aStrategy: _as, bStrategy: _bs, ...rest }: StoredMatch): MatchOut => rest
const lineOut = ({ id: _id, ...rest }: StandingOut & { id: number }): StandingOut => rest

/** A played day's results, for the public: the whole school's standings and every match. */
export async function dayResults(db: Db, config: Config, date: string) {
  const matches = await matchesOf(db, config, { date }, true)
  return { standings: standingsOf(matches).map(lineOut), matches: matches.map(withoutIds) }
}

/** A student's matches of a played day, and their line in the whole school's standings that day (null without matches). */
export async function myResults(db: Db, config: Config, studentId: number, date: string) {
  const mine = await matchesOf(db, config, { date, studentId }, false)
  if (mine.length === 0) return { standing: null, matches: [] }
  const all = await matchesOf(db, config, { date }, false)
  const line = standingsOf(all).find((l) => l.id === studentId)
  return { standing: line === undefined ? null : lineOut(line), matches: mine.map(withoutIds) }
}

/**
 * A practice of `student` against the sparring partner: one match, `strategy` as side A against a house strategy drawn
 * from `seed` (at random when unset), played and not kept. With the line the student keeps in their own memory.
 */
export function practice(config: Config & Pick<SchoolConfig, 'timezone'>, student: StudentRow, strategy: PenaltyStrategy, now: Date, seed?: number) {
  const matchSeed = seed ?? randomInt(0, 2 ** 32)
  const result = playMatch(keptStrategy(strategy), houseStrategy(matchSeed), matchSeed)
  const me = playerOf(
    config,
    { sid: student.id, ownerName: student.ownerName, aiName: student.aiName, liveAnonymous: student.liveAnonymous,
      division: student.division,
      aiType: student.aiType,
      avatarBackground: student.avatarBackground,
      avatarBorder: student.avatarBorder,
    },
    false,
  )
  const match: Omit<MatchOut, 'id'> = {
    date: localDate(now, config.timezone),
    round: 1,
    a: me,
    b: playerOf(config, null, false),
    goalsA: result.goalsA,
    goalsB: result.goalsB,
    winner: result.winner,
    decidedBy: result.decidedBy,
    kicks: result.kicks,
  }
  return { match, summary: practiceSummary(result) }
}

/** One plain line about a practice, as the student (side A) would tell it: the score, and their shots and saves. */
export function practiceSummary(result: MatchResult): string {
  const extra = result.kicks.some((k) => k.round > REGULAR_ROUNDS)
  const score = `${result.goalsA}:${result.goalsB}`
  const outcome =
    result.winner === null
      ? `我 ${score} 和陪练打平（加赛以后还是平）。`
      : `我 ${score} ${result.winner === 'a' ? '赢了' : '输了'}${extra ? '（加赛）' : ''}。`
  const shots = result.kicks.filter((k) => k.shooter === 'a').length
  const saved = result.kicks.filter((k) => k.shooter === 'b' && !k.goal).length
  return `和陪练踢了一场点球练习：${outcome}我射门 ${shots} 中 ${result.goalsA}，扑出 ${saved} 球。`
}
