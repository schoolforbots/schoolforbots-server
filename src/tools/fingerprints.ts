import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
// A build-time tool: es-module-lexer is a dev dependency, which the image does not have. Run it in the build stage of
// the Dockerfile, after `npm run build`, never in the image.
import { init, parse } from 'es-module-lexer'
import { isEntryPoint } from './entry-point.js'

// Writes dist/fingerprints.json: for each service of the image, one hash of everything it runs. deploy.sh compares
// them between the running image and a new one before it deploys a single service, and refuses when another
// service's hash differs: then the change reaches that service too, and it needs a full deploy.
//
// A service's hash covers:
//   - every compiled file its entry points reach through static imports, and through dynamic imports of a plain
//     relative path (any other dynamic import is an error: the graph could not be followed);
//   - the files its modules read at run time, as READERS declares: any module that can read files or load code
//     (node:fs, node:module, node:worker_threads, node:child_process) must be in READERS, or this is an error;
//   - the production dependencies (their entries in package-lock.json), package.json without its version, scripts and
//     dev dependencies, and the major version of Node.
// Paths are relative to the root (the image's /app, the build stage's /build): dist/ and the files the image ships.
//
// Besides, `deploy` is one hash of the deployment files (deploy/: the compose file, the Caddyfile, the scripts, the
// backup's image), which every service runs under: deploy.sh deploys a single service only when it is the same in the
// new image as in every image running. The build stage has deploy/ for this only; the image does not ship it.

export const FORMAT = 1

/**
 * What in deploy/ the `deploy` hash leaves out, relative to deploy/ (`*` matches within a name): only for a trial on
 * one machine or for the tests, examples to copy from, and the env files with the secrets. Everything else in deploy/
 * counts, a new file too. .dockerignore leaves out the same, with `deploy/` before each.
 */
export const DEPLOY_EXCLUDED = [
  'compose.local.yml',
  'smoke-test.sh',
  'test-*.sh',
  '*.example',
  '.env',
  '.env.*',
  'backup.env',
]

/** Each service and the programs that run in its container, relative to dist/. */
export interface Layout {
  services: Record<string, (dist: string) => string[]>
  /** Module (relative to dist/) → what it reads, relative to the root: a file, or a folder and all under it. */
  readers: Record<string, string[]>
  /** What the image ships besides dist/ and node_modules/: every file under these must be read by some reader. */
  shipped: string[]
}

const tools = (dist: string) =>
  readdirSync(join(dist, 'tools'))
    .filter((name) => name.endsWith('.js') && name !== 'fingerprints.js')
    .sort()
    .map((name) => `tools/${name}`)

export const LAYOUT: Layout = {
  services: {
    // The tools run in the registration container: deploy.sh runs class-busy there, and the operator the others.
    // The registration service starts portrait-worker.js itself, for each picture a parent hands in.
    registration: (dist) => ['registration/main.js', 'registration/run-daily-job.js', 'registration/portrait-worker.js', ...tools(dist)],
    class: () => ['class/main.js', 'tools/healthcheck.js'],
    club: () => ['club/main.js', 'tools/healthcheck.js', 'tools/class-busy.js'],
    gateway: () => ['gateway/main.js', 'tools/healthcheck.js'],
  },
  readers: {
    'admin/app.js': ['admin/dist'],
    'club/art-words.js': ['data/art'],
    'club/poetry-bank.js': ['data/poetry'],
    'club/word-lists.js': ['config/club'],
    'llm/prompts.js': ['data/prompts'],
    'moderation/load.js': ['data/moderation'],
    // Reads the file SCHOOL_CONFIG names; the example is what a trial on one machine uses.
    'shared/config.js': ['config/school.example.json'],
    'shared/school-rules.js': ['school-rules'],
    // Starts the program next to it, which reads what it is sent.
    'registration/portrait-reader.js': ['dist/registration/portrait-worker.js'],
    'registration/portrait-worker.js': [],
    // Read nothing the image ships: the disk's free space, the path of the program, or files the operator names.
    'ops/alerts.js': [],
    'tools/entry-point.js': [],
    'tools/dev-seed.js': [],
    'tools/import-lesson.js': [],
    'tools/sim-bots.js': [],
    'tools/sim-club.js': [],
    'tools/tidy-word-list.js': [],
  },
  shipped: ['admin/dist', 'school-rules', 'data', 'config'],
}

const LOADERS = new Set(
  ['fs', 'fs/promises', 'module', 'worker_threads', 'child_process'].flatMap((name) => [name, `node:${name}`]),
)

export interface Fingerprints {
  format: number
  node: string
  deploy: string
  services: Record<string, string>
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const toPosix = (path: string) => path.split(sep).join('/')

/** JSON with the keys of every object sorted, so that the same data always gives the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Every file under `path` (or `path` itself), relative to the root. */
function filesUnder(root: string, path: string): string[] {
  const full = join(root, path)
  if (!existsSync(full)) throw new Error(`fingerprints: ${path} does not exist`)
  if (!statSync(full).isDirectory()) return [path]
  return readdirSync(full, { recursive: true })
    .map((name) => posix.join(path, toPosix(String(name))))
    .filter((p) => statSync(join(root, p)).isFile())
}

const excludedPattern = new RegExp(
  `^(?:${DEPLOY_EXCLUDED.map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})$`,
)

/** Whether a file of deploy/ (relative to it) is left out of the `deploy` hash. */
export const deployExcluded = (path: string) => excludedPattern.test(path)

/** The hash of the deployment files in deploy/. */
function deployHash(root: string): string {
  const files = filesUnder(root, 'deploy')
    .map((f) => f.slice('deploy/'.length))
    .filter((f) => !deployExcluded(f))
    .sort()
  if (files.length === 0) throw new Error('fingerprints: deploy/ has no files')
  return sha256(files.map((f) => `file deploy/${f} ${sha256(readFileSync(join(root, 'deploy', f)))}`).join('\n'))
}

/** The modules (relative to dist/) that the entries reach, and the files they read (relative to the root). */
export function reach(root: string, entries: string[], layout: Layout = LAYOUT): { modules: string[]; reads: string[] } {
  const dist = join(root, 'dist')
  const seen = new Set<string>()
  const reads = new Set<string>()
  const queue = [...entries]
  while (queue.length > 0) {
    const mod = queue.shift() as string
    if (seen.has(mod)) continue
    seen.add(mod)
    const file = join(dist, mod)
    if (!existsSync(file)) throw new Error(`fingerprints: dist/${mod} does not exist`)
    if (!/\.(m?js)$/.test(mod)) continue // a JSON module, hashed as it is
    const [imports] = parse(readFileSync(file, 'utf8'), mod)
    let loads = false
    for (const imp of imports) {
      if (imp.d === -2) continue // import.meta
      const name = imp.n
      if (name === undefined) {
        throw new Error(`fingerprints: dist/${mod} imports something that is not a plain string; make it static`)
      }
      if (name.startsWith('./') || name.startsWith('../')) {
        const target = toPosix(relative(dist, resolve(dirname(file), name)))
        if (target.startsWith('..')) throw new Error(`fingerprints: dist/${mod} imports ${name}, outside dist/`)
        queue.push(target)
      } else if (name.startsWith('#') || name.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(name)) {
        if (!name.startsWith('node:')) throw new Error(`fingerprints: dist/${mod} imports ${name}, which is not followed`)
        if (LOADERS.has(name)) loads = true
      } else if (LOADERS.has(name)) {
        loads = true
      }
      // Anything else is a package: the production dependencies are in every hash.
    }
    if (loads) {
      const what = layout.readers[mod]
      if (what === undefined) {
        throw new Error(
          `fingerprints: dist/${mod} can read files or load code at run time; say in LAYOUT.readers (src/tools/fingerprints.ts) what it reads`,
        )
      }
      for (const path of what) for (const f of filesUnder(root, path)) reads.add(f)
    }
  }
  return { modules: [...seen].sort(), reads: [...reads].sort() }
}

/** What every service shares: the production dependencies, package.json and the major version of Node. */
function common(root: string, nodeMajor: string): string[] {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>
  // The version changes with every release, and the scripts and dev dependencies are not in the image.
  delete pkg.version
  delete pkg.scripts
  delete pkg.devDependencies
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { dev?: boolean; dependencies?: unknown }>
  }
  if (lock.packages === undefined) throw new Error('fingerprints: package-lock.json has no packages')
  const prod: Record<string, unknown> = { '': lock.packages['']?.dependencies ?? {} }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key !== '' && entry.dev !== true) prod[key] = entry
  }
  return [`node ${nodeMajor}`, `package.json ${sha256(canonical(pkg))}`, `dependencies ${sha256(canonical(prod))}`]
}

export async function computeFingerprints(
  root: string,
  nodeMajor = process.versions.node.split('.')[0] as string,
  layout: Layout = LAYOUT,
): Promise<Fingerprints> {
  await init
  const dist = join(root, 'dist')
  for (const mod of Object.keys(layout.readers)) {
    if (!existsSync(join(dist, mod))) throw new Error(`fingerprints: LAYOUT.readers names dist/${mod}, which does not exist`)
  }
  // Every file the image ships must be read by some reader, so that none can change without changing a hash.
  const claimed = new Set(Object.values(layout.readers).flatMap((paths) => paths.flatMap((p) => filesUnder(root, p))))
  for (const path of layout.shipped) {
    for (const f of filesUnder(root, path)) {
      if (!claimed.has(f)) throw new Error(`fingerprints: ${f} is in the image but no module in LAYOUT.readers reads it`)
    }
  }
  const shared = common(root, nodeMajor)
  const services: Record<string, string> = {}
  for (const [service, entriesOf] of Object.entries(layout.services)) {
    const { modules, reads } = reach(root, entriesOf(dist), layout)
    const lines = [
      ...shared,
      ...modules.map((m) => `file dist/${m} ${sha256(readFileSync(join(dist, m)))}`),
      ...reads.map((f) => `file ${f} ${sha256(readFileSync(join(root, f)))}`),
    ]
    services[service] = sha256(lines.join('\n'))
  }
  return { format: FORMAT, node: nodeMajor, deploy: deployHash(root), services }
}

/**
 * The file's text. deploy.sh reads it line by line (the image has the JSON, the server has no JSON parser): `"format"`
 * and `"deploy"` on lines of their own indented 2 spaces, and each service's hash on a line of its own indented 4.
 */
export function serialize(fingerprints: Fingerprints): string {
  return `${JSON.stringify(fingerprints, null, 2)}\n`
}

if (isEntryPoint(import.meta.url)) {
  const root = process.cwd()
  computeFingerprints(root).then(
    (fingerprints) => {
      const out = join(root, 'dist', 'fingerprints.json')
      writeFileSync(out, serialize(fingerprints))
      for (const [service, hash] of Object.entries(fingerprints.services)) console.log(`fingerprints: ${service} ${hash}`)
      console.log(`fingerprints: deploy ${fingerprints.deploy}`)
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err)
      process.exit(1)
    },
  )
}
