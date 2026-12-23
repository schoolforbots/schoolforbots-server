import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { startPostgres } from './postgres.js'
import { startIsolatedSchool } from './school.js'

// npx tsx tests/isolated-school/start.ts [--port 8120] [--site http://localhost:4321] [--time-dir <folder>]: see README.md.

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8120' },
    site: { type: 'string', multiple: true, default: ['http://localhost:4321'] },
    'time-dir': { type: 'string', default: '.sim/isolated-school' },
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

console.log('正在启动临时数据库……')
const container = await startPostgres()

let stopping = false
const stop = () => {
  if (stopping) return
  stopping = true
  console.log('正在停止……')
  void school.close().finally(() => container.stop()).then(() => {
    console.log('已停止，临时数据库已删除。')
    process.exit(0)
  })
}
let school: Awaited<ReturnType<typeof startIsolatedSchool>>
try {
  school = await startIsolatedSchool({ postgresUrl: container.getConnectionUri(), port, sites: values.site, timeDir, onStop: stop })
} catch (err) {
  await container.stop()
  throw err
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop)
console.log(`测试学校已启动：${school.url}\n时间文件在 ${timeDir}\n按 Ctrl+C 停止，临时数据库会一起删掉。`)
