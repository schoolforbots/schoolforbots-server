import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { MIGRATION_NAMES, MIGRATIONS } from '../../src/shared/db.js'

// The list of migrations in src/shared/db.ts is the only one: the services run it and the tests read it from there.
// It must name every file of src/shared/migrations, oldest first, as Kysely runs them in the order of their names.

const DIR = fileURLToPath(new URL('../../src/shared/migrations', import.meta.url))

test('names every migration file, and only those', () => {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => f.slice(0, -'.ts'.length))
    .sort()
  expect([...MIGRATION_NAMES].sort()).toEqual(files)
})

test('is in the order of the names, each a four-digit number and a name, the numbers rising', () => {
  for (const name of MIGRATION_NAMES) expect(name).toMatch(/^\d{4}_[a-z0-9_]+$/)
  const numbers = MIGRATION_NAMES.map((n) => Number(n.slice(0, 4)))
  for (let i = 1; i < numbers.length; i++) expect(numbers[i]!, MIGRATION_NAMES[i]).toBeGreaterThan(numbers[i - 1]!)
})

test('every migration has an up and a down', () => {
  for (const [name, m] of Object.entries(MIGRATIONS)) {
    expect(typeof m.up, name).toBe('function')
    expect(typeof m.down, name).toBe('function')
  }
})
