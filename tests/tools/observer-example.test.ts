import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { visitSchedule } from '../../scripts/observer-runtime.example.js'

test('runtime visits keep their absolute expiry on repeat reads and disappear at the boundary', () => {
  const start = Date.parse('2026-12-17T01:15Z')
  const ids = Array.from({ length: 35 }, (_, i) => i + 1)
  const visits = visitSchedule(ids, start, false)
  expect(visits(start)).toHaveLength(35)
  expect(visits(start + 499)).toEqual(visits(start))
  expect(visits(start + 500)).toEqual(visits(start).slice(1))
  expect(visits(start + 17499)).toEqual([{ studentId: 35, expiresAt: new Date(start + 17500).toISOString() }])
  expect(visits(start + 17500)).toEqual([])
  const irregular = visitSchedule(ids, start, true)
  expect(irregular(start + 1)).toHaveLength(34)
  expect(irregular(start + 250).length).toBeLessThan(34)
})

test.each(['0', '65536', 'localhost', '4322'])('runtime rejects unsafe or colliding port %s', port => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/observer.example.ts', '--isolated', '4322', '--runtime', port], {
    encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test',
      DOCKER_CONTEXT: 'observer-test-nonexistent' },
  })
  expect(child.status).toBe(1)
  expect(child.stderr).toContain('Requires an isolated test environment')
})

test.each([
  ['production', '--isolated', ''],
  ['test', '', ''],
  ['test', '--isolated', 'postgres://example.invalid/shared'],
  ['test', '--isolated', 'postgres://127.0.0.1/shared'],
])('the sample refuses unsafe startup (%s, %s, %s) before accessing Docker', (mode, flag, database) => {
  for (const args of [[], ['4322', '--runtime']]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/observer.example.ts', flag, ...args], {
      encoding: 'utf8', env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: mode, DATABASE_URL: database,
        DOCKER_CONTEXT: 'observer-test-nonexistent',
      },
    })
    expect(child.status).toBe(1)
    expect(child.stderr).toContain('Requires an isolated test environment')
  }
})
