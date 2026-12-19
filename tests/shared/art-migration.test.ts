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
const ART = ['art_offers', 'art_pictures', 'art_assignments', 'art_guesses', 'art_likes']
const PIXELS = 'a1'.repeat(768)

test('0045 indexes public reveals and can be rolled back without changing existing pictures', async () => {
  await migrateOk(migrator.migrateTo('0044_review_sources'))
  const s = await insertStudent(t.db)
  await sql`insert into art_pictures (student_id, date, word, category, pixels, created_at, guess_count, revealed_at)
    values (${s.id}, '2026-11-02', '电脑', '一种工具', ${PIXELS}, now(), 3, now())`.execute(t.db)
  const index = async () => (await sql`select to_regclass('art_pictures_latest_reveal_idx')::text as name`.execute(t.db)).rows[0]
  for (const target of ['0045_art_reveals', '0044_review_sources', '0045_art_reveals']) {
    await migrateOk(migrator.migrateTo(target))
    expect(await index()).toEqual({ name: target === '0045_art_reveals' ? 'art_pictures_latest_reveal_idx' : null })
    expect(await t.db.selectFrom('artPictures').select('pixels').execute()).toEqual([{ pixels: PIXELS }])
  }
})

test('0039 adds the art club\'s offers, pictures, assignments, guesses and likes, five new tables, and can be undone and applied again', async () => {
  await migrateOk(migrator.migrateTo('0038_playground'))
  for (const name of ART) expect(await tableNames()).not.toContain(name)

  await migrateOk(migrator.migrateToLatest())
  expect(await tableNames()).toEqual(expect.arrayContaining(ART))
  const s = await insertStudent(t.db)
  const picture = (date: string, pixels = PIXELS) =>
    sql`insert into art_pictures (student_id, date, word, category, pixels, created_at) values (${s.id}, ${date}, '电脑', '一种工具', ${pixels}, now()) returning id`.execute(t.db)
  const { rows } = await picture('2026-11-02')
  // One picture a student and day; 256 colours of 6 lowercase hex digits.
  await expect(picture('2026-11-02')).rejects.toThrow(/art_pictures_student_date_key/)
  await expect(picture('2026-11-03', PIXELS.slice(2))).rejects.toThrow(/check/)
  await expect(picture('2026-11-04', 'A1'.repeat(768))).rejects.toThrow(/check/)
  const id = (rows[0] as { id: number }).id
  await sql`insert into art_guesses (picture_id, student_id, guess, correct, created_at) values (${id}, ${s.id}, '猫', false, now())`.execute(t.db)
  await expect(sql`insert into art_guesses (picture_id, student_id, guess, correct, created_at) values (${id}, ${s.id}, '狗', false, now())`.execute(t.db)).rejects.toThrow(/art_guesses_pkey/)
  await expect(sql`update art_pictures set removed_at = now() where id = ${id}`.execute(t.db)).rejects.toThrow(/art_pictures_removed_together/)

  await migrateOk(migrator.migrateTo('0038_playground'))
  for (const name of ART) expect(await tableNames()).not.toContain(name)
  await migrateOk(migrator.migrateToLatest())
})
