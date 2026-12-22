import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'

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
