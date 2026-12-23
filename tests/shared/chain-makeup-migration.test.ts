import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { createTestDb } from '../helpers/db.js'
import { insertStudent } from '../helpers/factories.js'

const BEFORE = '0047_observer'
const AFTER = '0048_chain_makeup'

let t: Awaited<ReturnType<typeof createTestDb>>
let migrator: Migrator

beforeEach(async () => {
  t = await createTestDb()
  migrator = new Migrator({ db: t.db, provider })
  await to(BEFORE)
})
afterEach(() => t.destroy())

async function to(name: string) {
  const { error } = await migrator.migrateTo(name)
  expect(error).toBeUndefined()
}

const rows = async (query: string) => (await sql.raw<Record<string, unknown>>(query).execute(t.db)).rows

test('0048 leaves every poem, line, author and like as it was, and can be undone and applied again', async () => {
  const students = [await insertStudent(t.db), await insertStudent(t.db), await insertStudent(t.db), await insertStudent(t.db)]
  // A finished poem, two half ones, a ci, and one from before the tunes (no line_chars), as the version before wrote them.
  await sql`insert into chain_poems (date, topic, chars, form, cipai, line_chars, line_count, started_at, completed_at) values
    ('2026-11-02', '冬夜', 5, 'jueju', null, null, 4, '2026-11-02T04:00:00Z', '2026-11-02T05:00:00Z'),
    ('2026-11-02', '冬夜', 5, 'jueju', null, '{5,5,5,5}', 4, '2026-11-02T06:00:00Z', null),
    ('2026-11-03', '江南', null, 'ci', '忆江南', '{3,5,7,7,5}', 5, '2026-11-03T04:00:00Z', null),
    ('2026-11-04', '春江', 7, 'lvshi', null, '{7,7,7,7,7,7,7,7}', 8, '2026-11-04T04:00:00Z', null)`.execute(t.db)
  for (const [poem, count] of [[1, 4], [2, 1], [3, 3], [4, 2]] as const) {
    for (let i = 1; i <= count; i++) {
      await sql`insert into chain_lines (poem_id, index, student_id, text, written_at)
        values (${poem}, ${i}, ${students[i - 1]!.id}, ${`第${poem}首第${i}句`}, ${new Date(Date.UTC(2026, 10, 1 + poem, 4, i))})`.execute(t.db)
    }
  }
  await sql`insert into chain_likes (poem_id, email, liked_at) values (1, 'mum@example.com', now()), (1, 'dad@example.com', now()), (2, 'mum@example.com', now())`.execute(t.db)

  const all = async () => ({
    poems: await rows('select * from chain_poems order by id'),
    lines: await rows('select poem_id, index, student_id, text, written_at from chain_lines order by poem_id, index'),
    likes: await rows('select * from chain_likes order by poem_id, email'),
  })
  const before = await all()
  expect([before.poems.length, before.lines.length, before.likes.length]).toEqual([4, 10, 3])
  for (const name of [AFTER, BEFORE, AFTER]) {
    await to(name)
    expect(await all()).toEqual(before)
  }
  expect(await rows('select distinct made_up_on from chain_lines')).toEqual([{ madeUpOn: null }])
  expect(await rows('select * from chain_makeup_reminders')).toEqual([])
})

test('the version before writes on as it did, and the new rules hold for lines made up and reminders', async () => {
  const [a, b] = [await insertStudent(t.db), await insertStudent(t.db)]
  await to(AFTER)
  await sql`insert into chain_poems (date, topic, chars, form, line_chars, line_count, started_at)
    select d, '冬夜', 5, 'jueju', '{5,5,5,5}', 4, now() from unnest(array['2026-11-02', '2026-11-03', '2026-11-04']) d`.execute(t.db)
  // Without the new column, as many days as there are.
  for (const poem of [1, 2, 3]) {
    await sql`insert into chain_lines (poem_id, index, student_id, text, written_at) values (${poem}, 1, ${a.id}, '寒灯照窗纱', now())`.execute(t.db)
  }
  await sql`update chain_poems set completed_at = now() where id = 3`.execute(t.db)

  const makeUp = (poem: number, index: number, student: number, day: string) =>
    sql`insert into chain_lines (poem_id, index, student_id, text, written_at, made_up_on) values (${poem}, ${index}, ${student}, '夜雪落空山', now(), ${day})`.execute(t.db)
  await makeUp(1, 2, b.id, '2026-11-05')
  await expect(makeUp(2, 2, b.id, '2026-11-05')).rejects.toThrow(/chain_lines_one_makeup_a_day/)
  await makeUp(2, 2, b.id, '2026-11-06')

  const remind = (student: number, poem: number, day: string) =>
    sql`insert into chain_makeup_reminders (student_id, poem_id, reminded_on, reminded_at) values (${student}, ${poem}, ${day}, now())`.execute(t.db)
  await remind(b.id, 1, '2026-11-05')
  await expect(remind(b.id, 1, '2026-11-06')).rejects.toThrow(/chain_makeup_reminders_pkey/)
  await expect(remind(b.id, 2, '2026-11-05')).rejects.toThrow(/chain_makeup_reminders_one_a_day/)
  await remind(a.id, 1, '2026-11-05')
})
