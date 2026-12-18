import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  computeFingerprints,
  DEPLOY_EXCLUDED,
  deployExcluded,
  LAYOUT,
  type Layout,
  serialize,
} from '../../src/tools/fingerprints.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

const lock = (prod: string, dev: string, version = '1.0.0') =>
  JSON.stringify({
    name: 'x',
    version,
    lockfileVersion: 3,
    packages: {
      '': { name: 'x', version, dependencies: { p: '^1' }, devDependencies: { d: '^1' } },
      'node_modules/p': { version: prod, integrity: `sha512-p${prod}` },
      'node_modules/d': { version: dev, integrity: `sha512-d${dev}`, dev: true },
    },
  })

/** A built tree like the image's: three services sharing dist/shared, one reading school-rules/. */
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'fingerprints-'))
  roots.push(root)
  put(root, 'dist/registration/main.js', "import { a } from '../shared/a.js'\nimport { rules } from './rules.js'\nimport './only.js'\nimport 'p'\n")
  put(root, 'dist/registration/only.js', 'export const only = 1\n')
  put(root, 'dist/registration/rules.js', "import { readFileSync } from 'node:fs'\nexport const rules = () => readFileSync('school-rules/1.md')\n")
  put(root, 'dist/class/main.js', "import { a } from '../shared/a.js'\nexport const later = () => import('./later.js')\n")
  put(root, 'dist/class/later.js', 'export const later = 1\n')
  put(root, 'dist/club/main.js', "export * from '../shared/a.js'\nconsole.log(import.meta.url)\n")
  put(root, 'dist/shared/a.js', "import { b } from './b.js'\nexport const a = b\n")
  put(root, 'dist/shared/b.js', 'export const b = 1\n')
  put(root, 'dist/tools/healthcheck.js', "import { createServer } from 'node:http'\n")
  put(root, 'school-rules/1.md', 'rule one\n')
  put(root, 'package.json', JSON.stringify({ name: 'x', version: '1.0.0', type: 'module', dependencies: { p: '^1' }, devDependencies: { d: '^1' } }))
  put(root, 'package-lock.json', lock('1.0.0', '1.0.0'))
  put(root, 'deploy/compose.yml', 'services: {}\n')
  put(root, 'deploy/Caddyfile', ':443\n')
  put(root, 'deploy/backup/backup.sh', 'echo backup\n')
  put(root, 'deploy/compose.local.yml', 'services: {}\n')
  return root
}

const layout: Layout = {
  services: {
    registration: () => ['registration/main.js', 'tools/healthcheck.js'],
    class: () => ['class/main.js', 'tools/healthcheck.js'],
    club: () => ['club/main.js', 'tools/healthcheck.js'],
  },
  readers: { 'registration/rules.js': ['school-rules'] },
  shipped: ['school-rules'],
}

const hashes = async (root: string, node = '24', l = layout) => (await computeFingerprints(root, node, l)).services

/** Which services' hashes differ after `change`. */
async function changedBy(change: (root: string) => void, node = '24'): Promise<string[]> {
  const root = fixture()
  const before = await hashes(root)
  change(root)
  const after = await hashes(root, node)
  return Object.keys(before).filter((s) => before[s] !== after[s])
}

describe('computeFingerprints', () => {
  test('the same tree gives the same hashes, and each service its own', async () => {
    const root = fixture()
    const a = await hashes(root)
    expect(await hashes(root)).toEqual(a)
    expect(Object.keys(a)).toEqual(['registration', 'class', 'club'])
    expect(new Set(Object.values(a)).size).toBe(3)
  })

  test('a file only the registration service uses changes its hash only', async () => {
    expect(await changedBy((root) => put(root, 'dist/registration/only.js', 'export const only = 2\n'))).toEqual(['registration'])
  })

  test('a definition in protocol/registration/, which only the registration service reaches, changes its hash only', async () => {
    const root = fixture()
    put(root, 'dist/registration/main.js', "import { Me } from '../protocol/registration/http.js'\nimport { a } from '../shared/a.js'\n")
    put(root, 'dist/protocol/registration/http.js', "import { b } from '../../shared/b.js'\nexport const Me = b\n")
    const before = await hashes(root)
    put(root, 'dist/protocol/registration/http.js', "import { b } from '../../shared/b.js'\nexport const Me = [b]\n")
    const after = await hashes(root)
    expect(Object.keys(before).filter((s) => before[s] !== after[s])).toEqual(['registration'])
  })

  test('a file in shared, even one reached through another, changes every hash', async () => {
    expect(await changedBy((root) => put(root, 'dist/shared/b.js', 'export const b = 2\n'))).toEqual(['registration', 'class', 'club'])
  })

  test('a file a reader reads changes the hashes of the services that reach the reader only', async () => {
    expect(await changedBy((root) => put(root, 'school-rules/1.md', 'rule one, changed\n'))).toEqual(['registration'])
    expect(await changedBy((root) => put(root, 'school-rules/2.md', 'rule two\n'))).toEqual(['registration'])
  })

  test('a dynamic import of a plain relative path is followed', async () => {
    expect(await changedBy((root) => put(root, 'dist/class/later.js', 'export const later = 2\n'))).toEqual(['class'])
  })

  test('a dynamic import that is not a plain string is an error', async () => {
    const root = fixture()
    put(root, 'dist/class/main.js', "const name = './later.js'\nexport const later = () => import(name)\n")
    await expect(hashes(root)).rejects.toThrow(/dist\/class\/main\.js imports something that is not a plain string/)
  })

  test('a module that reads files and is not in readers is an error', async () => {
    const root = fixture()
    put(root, 'dist/club/main.js', "import { readFileSync } from 'fs'\n")
    await expect(hashes(root)).rejects.toThrow(/dist\/club\/main\.js can read files or load code/)
    put(root, 'dist/club/main.js', "import { createRequire } from 'node:module'\n")
    await expect(hashes(root)).rejects.toThrow(/dist\/club\/main\.js can read files or load code/)
  })

  test('a file the image ships that no reader reads is an error', async () => {
    const root = fixture()
    put(root, 'data/extra.txt', 'x')
    await expect(hashes(root, '24', { ...layout, shipped: ['school-rules', 'data'] })).rejects.toThrow(
      /data\/extra\.txt is in the image but no module/,
    )
  })

  test('a missing module, or a reader that is not there, is an error', async () => {
    const root = fixture()
    put(root, 'dist/club/main.js', "import './gone.js'\n")
    await expect(hashes(root)).rejects.toThrow(/dist\/club\/gone\.js does not exist/)
    await expect(hashes(fixture(), '24', { ...layout, readers: { ...layout.readers, 'gone.js': [] } })).rejects.toThrow(
      /names dist\/gone\.js/,
    )
  })

  test('a new release (the version) and dev dependencies change nothing', async () => {
    const bump = (root: string) => {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      put(root, 'package.json', JSON.stringify({ ...pkg, version: '1.1.0', scripts: { x: 'y' }, devDependencies: { d: '^2' } }))
      put(root, 'package-lock.json', lock('1.0.0', '2.0.0', '1.1.0'))
    }
    expect(await changedBy(bump)).toEqual([])
  })

  test('a production dependency, package.json and the major version of Node change every hash', async () => {
    const all = ['registration', 'class', 'club']
    expect(await changedBy((root) => put(root, 'package-lock.json', lock('1.0.1', '1.0.0')))).toEqual(all)
    expect(
      await changedBy((root) =>
        put(root, 'package.json', JSON.stringify({ name: 'x', version: '1.0.0', type: 'commonjs', dependencies: { p: '^1' } })),
      ),
    ).toEqual(all)
    expect(await changedBy(() => {}, '26')).toEqual(all)
  })
})

describe('the deployment files', () => {
  const deployOf = async (root: string) => (await computeFingerprints(root, '24', layout)).deploy

  test('a deployment file, a new one or one in backup/ changes the deploy hash and no service', async () => {
    for (const change of [
      (root: string) => put(root, 'deploy/Caddyfile', ':8443\n'),
      (root: string) => put(root, 'deploy/watchdog.sh', 'sleep 30\n'),
      (root: string) => put(root, 'deploy/backup/backup.sh', 'echo other\n'),
    ]) {
      const root = fixture()
      const before = await computeFingerprints(root, '24', layout)
      change(root)
      const after = await computeFingerprints(root, '24', layout)
      expect(after.deploy).not.toBe(before.deploy)
      expect(after.services).toEqual(before.services)
    }
  })

  test('the trial and test files, the examples and the env files change nothing', async () => {
    const root = fixture()
    const before = await deployOf(root)
    put(root, 'deploy/compose.local.yml', 'services: { x: {} }\n')
    put(root, 'deploy/smoke-test.sh', 'x\n')
    put(root, 'deploy/test-deploy-one.sh', 'x\n')
    put(root, 'deploy/env.example', 'IMAGE_TAG=main\n')
    put(root, 'deploy/backup.env.example', 'x\n')
    put(root, 'deploy/.env', 'IMAGE_TAG=v1\n')
    put(root, 'deploy/backup.env', 'x\n')
    expect(await deployOf(root)).toBe(before)
  })

  test('what is left out is matched by whole name', () => {
    expect(['test-env-tag.sh', 'env.example', '.env.new', 'compose.local.yml'].map(deployExcluded)).toEqual([true, true, true, true])
    expect(['backup/test-x.sh', 'compose.yml', 'deploy.sh', 'backup/drill.sh', 'env-tag.sh'].map(deployExcluded)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
  })

  test('no deploy/ is an error', async () => {
    const root = fixture()
    rmSync(join(root, 'deploy'), { recursive: true })
    await expect(computeFingerprints(root, '24', layout)).rejects.toThrow(/deploy does not exist/)
  })
})

describe('serialize', () => {
  test('is the format deploy.sh reads line by line', async () => {
    const text = serialize(await computeFingerprints(fixture(), '24', layout))
    const lines = text.split('\n')
    expect(lines).toContain('  "format": 1,')
    expect(lines.filter((l) => /^ {2}"deploy": "[0-9a-f]{64}",?$/.test(l))).toHaveLength(1)
    for (const service of ['registration', 'class', 'club']) {
      expect(lines.filter((l) => new RegExp(`^    "${service}": "[0-9a-f]{64}",?$`).test(l))).toHaveLength(1)
    }
    expect(JSON.parse(text)).toMatchObject({ format: 1, node: '24' })
  })
})

describe('LAYOUT', () => {
  const repo = join(import.meta.dirname, '..', '..')

  test('has the services deploy.sh deploys and compose.yml runs from the image', () => {
    const services = Object.keys(LAYOUT.services)
    const deploy = readFileSync(join(repo, 'deploy/deploy.sh'), 'utf8')
    expect(deploy.match(/^services=\((.*)\)$/m)?.[1]?.split(' ')).toEqual(services)
    const compose = readFileSync(join(repo, 'deploy/compose.yml'), 'utf8')
    const fromImage = [...compose.matchAll(/^ {2}([a-z]+):\n(?: {4}.*\n)*? {4}image: ghcr\.io\/schoolforbots\/server:\$\{([A-Z_]+):-/gm)]
    expect(fromImage.map((m) => [m[1], m[2]])).toEqual(services.map((s) => [s, `${s.toUpperCase()}_TAG`]))
    expect(compose.match(/ghcr\.io\/schoolforbots\/server/g)).toHaveLength(services.length)
  })

  test('.dockerignore leaves out of deploy/ what the deploy hash leaves out', () => {
    const ignored = readFileSync(join(repo, '.dockerignore'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('deploy'))
    expect(ignored).toEqual(DEPLOY_EXCLUDED.map((p) => `deploy/${p}`))
    expect(readFileSync(join(repo, 'Dockerfile'), 'utf8')).toMatch(/^COPY deploy\/ deploy\/\nRUN node dist\/tools\/fingerprints\.js$/m)
  })

  test('npm run lint:deps starts from the entry points of class, club and gateway', () => {
    const config = createRequire(import.meta.url)(join(repo, '.dependency-cruiser.cjs')) as {
      forbidden: { name: string; from: { path: string }; to: { path: string; reachable?: boolean } }[]
    }
    const rule = config.forbidden.find((r) => r.name === 'class-and-club-skip-registration-definitions')
    expect(rule?.to).toEqual({ path: '^dist/protocol/registration/', reachable: true })
    const from = new RegExp(rule?.from.path ?? '$^')
    const entries = (service: string) => (LAYOUT.services[service]?.('dist') ?? []).map((e) => `dist/${e}`)
    const otherServices = [...new Set([...entries('class'), ...entries('club'), ...entries('gateway')])]
    expect(otherServices.length).toBeGreaterThan(0)
    for (const entry of otherServices) expect(entry).toMatch(from)
    expect('dist/registration/main.js').not.toMatch(from)
  })

  test('ships what the Dockerfile copies into the image', () => {
    const dockerfile = readFileSync(join(repo, 'Dockerfile'), 'utf8')
    const shipped = [...dockerfile.matchAll(/^COPY --from=build \/build\/(\S+) /gm)].map((m) => m[1]?.replace(/\/$/, ''))
    expect(shipped.filter((p) => p !== 'dist' && p !== 'package.json').sort()).toEqual([...LAYOUT.shipped].sort())
  })
})
