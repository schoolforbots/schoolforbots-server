import { sql, type Kysely } from 'kysely'
import type { Database } from '../shared/db.js'
import type { PoemleTopEntry } from '../shared/schema.js'

/** How many of a day's best `GET /v1/clubs/poetry/poemle/days/{date}` shows. */
export const POEMLE_TOP = 10

/** A Poemle day's results: how many played (made a guess) and solved it, and the ten best, best first. */
export interface PoemleStats {
  players: number
  solvers: number
  top: PoemleTopEntry[]
}

/**
 * A day's results as its guesses give them: the best are those who solved it in the fewest guesses, then the earlier,
 * then by student id.
 */
export async function poemleStatsOf(db: Kysely<Database>, date: string): Promise<PoemleStats> {
  const counts = await db
    .selectFrom('poemleAttempts')
    .select([
      sql<string>`count(*) filter (where jsonb_array_length(guesses) > 0)`.as('players'),
      sql<string>`count(*) filter (where solved_at is not null)`.as('solvers'),
    ])
    .where('date', '=', date)
    .executeTakeFirstOrThrow()
  const best = await db
    .selectFrom('poemleAttempts')
    .select(['studentId', 'solvedAt', sql<number>`jsonb_array_length(guesses)`.as('count')])
    .where('date', '=', date)
    .where('solvedAt', 'is not', null)
    .orderBy(sql`jsonb_array_length(guesses)`)
    .orderBy('solvedAt')
    .orderBy('studentId')
    .limit(POEMLE_TOP)
    .execute()
  return {
    players: Number(counts.players),
    solvers: Number(counts.solvers),
    top: best.map((r) => ({ studentId: r.studentId, guesses: Number(r.count), solvedAt: r.solvedAt!.toISOString() })),
  }
}

/** A day's results: as kept on the day when its guesses are gone, else from its guesses. */
export async function poemleResultsOf(
  db: Kysely<Database>,
  day: { date: string; archivedPlayers: number | null; archivedSolvers: number | null; archivedTop: PoemleTopEntry[] | null },
): Promise<PoemleStats> {
  if (day.archivedPlayers !== null && day.archivedSolvers !== null && day.archivedTop !== null) {
    return { players: day.archivedPlayers, solvers: day.archivedSolvers, top: day.archivedTop }
  }
  return poemleStatsOf(db, day.date)
}

/**
 * For every Poemle day before `beforeDate` (`YYYY-MM-DD`): keeps its results on its row (once; a day kept before is
 * left as it is), then deletes its guesses. To be run in one transaction, which the nightly job holds its lock in, so
 * the results kept are those of the guesses deleted. A day with no row has no guesses either (each guess names its
 * day's row), so there is nothing to keep or delete for it, and no row is made for it.
 */
export async function archivePoemleDays(
  trx: Kysely<Database>,
  beforeDate: string,
  now: Date,
): Promise<{ daysArchived: number; attemptsDeleted: number }> {
  const days = await trx
    .selectFrom('poemleDays')
    .select('date')
    .where('date', '<', beforeDate)
    .where('archivedAt', 'is', null)
    .orderBy('date')
    .forUpdate()
    .execute()
  for (const { date } of days) {
    const stats = await poemleStatsOf(trx, date)
    await trx
      .updateTable('poemleDays')
      .set({ archivedPlayers: stats.players, archivedSolvers: stats.solvers, archivedTop: JSON.stringify(stats.top), archivedAt: now })
      .where('date', '=', date)
      .execute()
  }
  const deleted = await trx.deleteFrom('poemleAttempts').where('date', '<', beforeDate).executeTakeFirstOrThrow()
  return { daysArchived: days.length, attemptsDeleted: Number(deleted.numDeletedRows) }
}
