import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import { startIsolatedAdmin } from './backend.js'

// npx tsx tests/isolated-admin/start.ts [port]: see README.md.

const port = process.argv[2] === undefined ? 8099 : Number(process.argv[2])
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('端口要写 1 到 65535 的整数')
  process.exit(2)
}
if (!existsSync(fileURLToPath(new URL('../../admin/dist/index.html', import.meta.url)))) {
  console.error('后台页面还没打包，先运行 npm run admin:build')
  process.exit(2)
}

console.log('正在启动临时数据库……')
const container = await new PostgreSqlContainer('postgres:17-alpine')
  .withPassword(randomBytes(16).toString('hex'))
  // README.md finds one left behind by it.
  .withLabels({ 'schoolforbots.isolated-admin': 'true' })
  .start()
let backend: Awaited<ReturnType<typeof startIsolatedAdmin>>
try {
  backend = await startIsolatedAdmin({ postgresUrl: container.getConnectionUri(), port })
} catch (err) {
  await container.stop()
  throw err
}
console.log(`隔离后台已启动，控制页：${backend.url}/control\n按 Ctrl+C 停止，临时数据库会一起删掉。`)

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    console.log('正在停止……')
    void backend.close().finally(() => container.stop()).then(() => {
      console.log('已停止，临时数据库已删除。')
      process.exit(0)
    })
  })
}
