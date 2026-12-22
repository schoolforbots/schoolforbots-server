import { expect, test } from 'vitest'
import { publish } from '../../src/registration/observer-index.js'
import { exampleConfig } from '../helpers/app.js'
import { createTestDb } from '../helpers/db.js'
import { createTestClock } from '../helpers/clock.js'
import { insertStudent } from '../helpers/factories.js'
import { sampleProgram } from '../../scripts/observer-program.example.js'

test('synthetic day keeps the departure cut and the empty recorded playground', async () => {
  const now = new Date('2026-05-01T00:00:00Z')
  const input = sampleProgram('day', now.getTime(), [])
  if (input.status !== 'ready') throw Error('missing day')
  expect(input.groups.map(g => [g.segments[0]?.startMs, g.scene.sceneKey, g.focus.kind, g.scene.actors.length])).toEqual([
    [0, 'library', 'single', 1], [10000, 'playground', 'group', 2],
    [20000, 'playground', 'single', 1], [30000, 'playground', 'environment', 0],
  ])
  const { db, destroy } = await createTestDb()
  try {
    const ids = []
    for (let i = 0; i < 2; i++) ids.push((await insertStudent(db, { status: 'active' })).id)
    await publish(db, exampleConfig(), createTestClock(now), sampleProgram('day', now.getTime(), [], ids))
  } finally {
    await destroy()
  }
})

test('synthetic guess has independent complete canvases, with no earlier reveal', () => {
  const input = sampleProgram('guess', Date.parse('2026-05-01T00:00:00Z'), [7, 8])
  if (input.status !== 'ready') throw Error('missing guess')
  expect(input.groups.map(g => g.pictureId)).toEqual([7, 8])
  expect(input.groups.flatMap(g => g.segments.map(s => [s.startMs, s.phase]))).toEqual([
    [0, 'question'], [10000, 'hint'], [20000, 'reveal'], [25000, 'closing'],
    [30000, 'question'], [40000, 'hint'], [50000, 'reveal'], [55000, 'closing'],
  ])
})
