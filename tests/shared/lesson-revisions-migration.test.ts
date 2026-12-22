import { Migrator } from 'kysely/migration'
import { expect, test } from 'vitest'
import { migrationProvider as provider } from '../../src/shared/db.js'
import { slotRevision } from '../../src/lessons/store.js'
import { createTestDb } from '../helpers/db.js'
import { insertLesson } from '../helpers/factories.js'

test('existing lessons start at zero and older inserts need no revision row', async () => {
  const { db, destroy } = await createTestDb()
  try {
    const migrator = new Migrator({ db, provider })
    expect((await migrator.migrateTo('0045_art_reveals')).error).toBeUndefined()
    const key = { date: '2027-02-15', division: 'junior' as const }
    const id = await insertLesson(db, key)
    expect((await migrator.migrateToLatest()).error).toBeUndefined()
    expect(await slotRevision(db, key)).toBe('0')
    await insertLesson(db, { ...key, date: '2027-02-16' })
    await db.insertInto('lessonRevisions').values({ ...key, revision: '9007199254740993' }).execute()
    expect(await slotRevision(db, key)).toBe('9007199254740993')
    expect((await db.selectFrom('lessons').select('id').execute()).map(l => l.id)).toContain(id)
    expect((await db.selectFrom('lessons').select('id').execute())).toHaveLength(2)
  } finally {
    await destroy()
  }
})
