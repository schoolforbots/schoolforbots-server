// Development only. No application entry point imports this file or accepts fixture commands.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'kysely'
import { loadSchoolConfig } from '../src/shared/config.js'
import { createDb, migrateToLatest } from '../src/shared/db.js'
import { HELP, openSchool } from './observer-school.example.js'

const [flag, webPort = '4321', schoolPort = '18084', ...extra] = process.argv.slice(2)
const validPort = (p: string) => /^[1-9]\d{0,4}$/.test(p) && Number(p) <= 65535
if (process.env.NODE_ENV !== 'test' || flag !== '--isolated' || extra.length ||
    !validPort(webPort) || !validPort(schoolPort) || schoolPort === webPort ||
    process.env.DATABASE_URL || process.env.DOCKER_HOST || Object.keys(process.env).some(k => /^PG[A-Z]/.test(k))) {
  console.error('Requires an isolated test environment, --isolated and no database or Docker host overrides.')
  process.exit(1)
}

const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
  encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
}).trim()
const revision = run('git', 'rev-parse', 'HEAD')
const dirty = !!run('git', 'status', '--porcelain')
const context = run('docker', 'context', 'show')
const endpoint = run('docker', 'context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}')
if (!/^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/.test(endpoint)) throw Error('Local Docker required')
const docker = (...args: string[]) => run('docker', '--context', context, ...args)
const host = '127.0.0.1'
const port = Number(schoolPort)
const name = 'observer-example-' + randomUUID()
const password = randomUUID()
const config = loadSchoolConfig('config/school.example.json')
config.siteOrigins = ['http://' + host + ':' + webPort, 'http://localhost:' + webPort]
const input = createInterface({ input: process.stdin, terminal: false })
const stop = () => input.close()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
let stopped = false
input.once('close', () => { stopped = true })

async function serve(db: ReturnType<typeof createDb>) {
  for (let i = 0; ; i++) {
    if (stopped) return
    try {
      await sql`select 1`.execute(db)
      break
    } catch {
      if (i === 60) throw Error('Temporary database unavailable')
      await delay(250)
    }
  }
  await migrateToLatest(db)
  const print = (event: object) => console.log(JSON.stringify(event))
  const school = await openSchool({ db, config, port, print })
  try {
    console.log(HELP)
    print({ revision, dirty, ...school.status() })
    if (stopped) return
    for await (const line of input) {
      if (line.trim() === 'stop') break
      if (line.trim() !== '') print(await school.command(line))
    }
  } finally {
    await school.close()
  }
}

async function main() {
  console.log('Disposable container: ' + name)
  const container = docker('run', '--pull=never', '--rm', '-d', '--name', name,
    '--tmpfs', '/var/lib/postgresql/data', '-p', host + '::5432',
    '-e', 'POSTGRES_PASSWORD=' + password, 'postgres:17-alpine', '-c', 'track_commit_timestamp=on')
  try {
    const address = docker('port', container, '5432/tcp')
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw Error('Unsafe database binding')
    const db = createDb('postgres://postgres:' + password + '@' + address + '/postgres', undefined, 1000)
    try {
      await serve(db)
    } finally {
      await db.destroy()
    }
  } finally {
    docker('rm', '-f', container)
    console.log('Removed ' + name)
  }
}

main().catch(() => {
  console.error('Example failed. Check local Docker, the cached image, port and cleanup for ' + name)
  process.exitCode = 1
}).finally(stop)
