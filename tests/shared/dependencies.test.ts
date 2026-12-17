import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

// src/shared is what every service builds on, so it depends on no service: nothing under it imports from the folders
// of the services and of what only one service does. What the services share goes into src/shared; what one service
// alone uses stays in its folder. The libraries every service uses (moderation, llm, protocol, ...) may be imported.

const SRC = fileURLToPath(new URL('../../src', import.meta.url))
const SERVICES = ['admin', 'class', 'club', 'gateway', 'lessons', 'ops', 'registration', 'square', 'tools', 'weekly']

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  )
}

/** Every relative module a source imports or re-exports, statically or not. */
function specsOf(source: string): string[] {
  return [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\1/g)].map((m) => m[2]!)
}

/** The folder under src that `spec`, imported by a file of `dir`, is in. */
const folderOf = (dir: string, spec: string) => relative(SRC, resolve(dir, spec)).split(sep)[0]!

test('the services and what only one of them does are folders of src', () => {
  const folders = readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  expect(folders).toEqual(expect.arrayContaining([...SERVICES, 'shared']))
})

test('nothing in src/shared imports from a service', () => {
  const wrong = tsFiles(join(SRC, 'shared')).flatMap((file) =>
    specsOf(readFileSync(file, 'utf8'))
      .filter((spec) => SERVICES.includes(folderOf(dirname(file), spec)))
      .map((spec) => `${relative(SRC, file).split(sep).join('/')} -> ${spec}`),
  )
  expect(wrong).toEqual([])
})

test('the gateway consumes contracts without importing services', () => {
  const wrong = tsFiles(join(SRC, 'gateway')).flatMap((file) =>
    specsOf(readFileSync(file, 'utf8')).filter((spec) => {
      const folder = folderOf(dirname(file), spec)
      return folder !== 'gateway' && SERVICES.includes(folder)
    }),
  )
  expect(wrong).toEqual([])
})

test('the check finds such an import, written in any of the ways', () => {
  const source = [
    "import { lessonSteps } from '../class/timeline.js'",
    "import type { StoredStats } from '../weekly/stats.js'",
    "export { ApiError } from '../registration/errors.js'",
    "const m = await import('../club/poetry.js')",
    "import '../square/square.js'",
    "import { lock } from './db.js'",
    "import { Moderator } from '../moderation/moderator.js'",
  ].join('\n')
  const dir = join(SRC, 'shared')
  expect(specsOf(source).map((spec) => folderOf(dir, spec))).toEqual(['class', 'weekly', 'registration', 'club', 'square', 'shared', 'moderation'])
})
