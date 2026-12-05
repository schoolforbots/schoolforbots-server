import { Migrator } from 'kysely/migration'
import { sql } from 'kysely'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator

beforeEach(async () => {
  t = await createTestDb()
  migrator = new Migrator({ db: t.db, provider })
})

afterEach(async () => {
  await t.destroy()
})

async function migrateOk(run: Promise<{ error?: unknown }>) {
  const { error } = await run
  expect(error).toBeUndefined()
}

const tableNames = async () => (await t.db.introspection.getTables()).map((x) => x.name)
const PLAYGROUND = ['playground_strategies', 'playground_days', 'playground_matches']

test('0038 adds the playground\'s strategies, days and matches, three new tables, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0037_wall_notes'))
  for (const name of PLAYGROUND) expect(await tableNames()).not.toContain(name)

  await migrateOk(migrator.migrateToLatest())
  expect(await tableNames()).toEqual(expect.arrayContaining(PLAYGROUND))
  const s = await insertStudent(t.db)
  const strategy = JSON.stringify({ shots: ['L', 'L', 'L', 'L', 'L'], saves: ['R', 'R', 'R', 'R', 'R'] })
  await sql`insert into playground_strategies (date, student_id, strategy, updated_at) values ('2026-11-02', ${s.id}, ${strategy}, now())`.execute(t.db)
  // One strategy a student and day.
  await expect(
    sql`insert into playground_strategies (date, student_id, strategy, updated_at) values ('2026-11-02', ${s.id}, ${strategy}, now())`.execute(t.db),
  ).rejects.toThrow(/playground_strategies_pkey/)
  await sql`insert into playground_days (date, seed, played_at) values ('2026-11-02', 4294967295, now())`.execute(t.db)
  // One row a day: a day is played once.
  await expect(sql`insert into playground_days (date, seed, played_at) values ('2026-11-02', 1, now())`.execute(t.db)).rejects.toThrow(/playground_days_pkey/)
  const match = (winner: string) => sql`insert into playground_matches
      (date, division, round, a_student_id, b_student_id, a_strategy, b_strategy, seed, goals_a, goals_b, winner, decided_by, kicks)
      values ('2026-11-02', 'junior', 1, ${s.id}, null, ${strategy}, ${strategy}, 1, 0, 5, ${winner}, 'kicks', '[]')`
  await match('b').execute(t.db)
  await expect(match('c').execute(t.db)).rejects.toThrow(/check/)

  await migrateOk(migrator.migrateTo('0037_wall_notes'))
  for (const name of PLAYGROUND) expect(await tableNames()).not.toContain(name)
  await migrateOk(migrator.migrateToLatest())
})

test('0040 lets a match be a draw (winner null, decided_by draw), keeps what the old version writes, and can be undone', async () => {
  await migrateOk(migrator.migrateTo('0039_art_club'))
  const s = await insertStudent(t.db)
  const strategy = JSON.stringify({ shots: ['L', 'L', 'L', 'L', 'L'], saves: ['R', 'R', 'R', 'R', 'R'] })
  await sql`insert into playground_days (date, seed, played_at) values ('2026-11-02', 1, now())`.execute(t.db)
  const match = (winner: string | null, decidedBy: string) => sql`insert into playground_matches
      (date, division, round, a_student_id, b_student_id, a_strategy, b_strategy, seed, goals_a, goals_b, winner, decided_by, kicks)
      values ('2026-11-02', 'junior', 1, ${s.id}, null, ${strategy}, ${strategy}, 1, 0, 0, ${winner}, ${decidedBy}, '[]')`
  await expect(match(null, 'kicks').execute(t.db)).rejects.toThrow(/null/)
  await expect(match('a', 'draw').execute(t.db)).rejects.toThrow(/check/)

  await migrateOk(migrator.migrateToLatest())
  // What the old version writes.
  await match('a', 'kicks').execute(t.db)
  await match('b', 'coin').execute(t.db)
  // A draw.
  await match(null, 'draw').execute(t.db)
  await expect(match('a', 'dice').execute(t.db)).rejects.toThrow(/check/)
  await expect(match('c', 'kicks').execute(t.db)).rejects.toThrow(/check/)

  // Undone: the draws go, the rest stays.
  await migrateOk(migrator.migrateTo('0039_art_club'))
  const left = await sql<{ decidedBy: string }>`select decided_by from playground_matches order by id`.execute(t.db)
  expect(left.rows.map((r) => r.decidedBy)).toEqual(['kicks', 'coin'])
  await expect(match(null, 'kicks').execute(t.db)).rejects.toThrow(/null/)
  await migrateOk(migrator.migrateToLatest())
})
