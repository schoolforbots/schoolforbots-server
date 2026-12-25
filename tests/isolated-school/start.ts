import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ADMIN_PATH } from './back-office.js'
import { HTTPS_FLAGS, optionsOf, originsOf, sayHttps, startHttps, type Https } from './https.js'
import { LogBook } from './logs.js'
import { startPostgres } from './postgres.js'
import { startIsolatedSchool } from './school.js'

// npx tsx tests/isolated-school/start.ts [--port 8120] [--site http://localhost:4321] [--time-dir <folder>] [--fresh]:
// see README.md, and QUESTIONNAIRE.md for the parents' questionnaire. With --https [--site-dir <built website>]
// [--before-dir <the one before>], both are behind HTTPS too: see PORTRAITS.md for that and for the group picture.

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8120' },
    site: { type: 'string', multiple: true, default: ['http://localhost:4321'] },
    'time-dir': { type: 'string', default: '.sim/isolated-school' },
    fresh: { type: 'boolean', default: false },
    https: { type: 'boolean', default: false },
    ...HTTPS_FLAGS,
  },
})
const port = Number(values.port)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('端口要写 1 到 65535 的整数')
  process.exit(2)
}
if (!values.site.every((site) => /^https?:\/\/[^/]+$/.test(site))) {
  console.error('--site 要写成 http://localhost:4321 这样，后面不带斜杠')
  process.exit(2)
}
const timeDir = resolve(values['time-dir'])
const sites = values.https ? [...values.site, ...originsOf(values)] : values.site

console.log('正在启动临时数据库……')
const container = await startPostgres()
const databaseLog = new LogBook()

let stopping = false
const stop = () => {
  if (stopping) return
  stopping = true
  console.log('正在停止……')
  void Promise.resolve(https?.close()).finally(() => school.close()).finally(() => container.stop()).then(() => {
    console.log('已停止，临时数据库已删除。')
    process.exit(0)
  })
}
let school: Awaited<ReturnType<typeof startIsolatedSchool>>
let https: Https | null = null
try {
  const written = await container.logs()
  written.on('data', (chunk: Buffer | string) => databaseLog.write(chunk))
  school = await startIsolatedSchool({ postgresUrl: container.getConnectionUri(), port, sites, timeDir, databaseLog, fresh: values.fresh, onStop: stop })
} catch (err) {
  await container.stop()
  throw err
}
if (values.https) {
  console.log('正在启动 HTTPS……')
  try {
    https = await startHttps(optionsOf(values, port))
    school.behind(https)
  } catch (err) {
    await school.close().finally(() => container.stop())
    throw err
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop)
if (!existsSync(fileURLToPath(new URL('../../admin/dist/index.html', import.meta.url)))) {
  console.log('后台页面还没打包，要用后台先停下来运行 npm --prefix admin ci 和 npm run admin:build')
}
console.log(`测试学校已启动：${school.url}\n后台：${school.url}${ADMIN_PATH}/\n时间文件在 ${timeDir}\n按 Ctrl+C 停止，临时数据库会一起删掉。`)
if (https !== null) console.log(sayHttps(https))
