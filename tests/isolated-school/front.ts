import { parseArgs } from 'node:util'
import { HTTPS_FLAGS, optionsOf, sayHttps, startHttps } from './https.js'

// npx tsx tests/isolated-school/front.ts [--school 8120] [--site-dir <built website>] [--before-dir <the one before>]:
// the HTTPS of start.ts alone, for a school of a version that has none of its own; see PORTRAITS.md.

const { values } = parseArgs({ options: { school: { type: 'string', default: '8120' }, ...HTTPS_FLAGS } })
console.log('正在启动 HTTPS……')
const https = await startHttps(optionsOf(values, Number(values.school)))
console.log(`${sayHttps(https)}\n按 Ctrl+C 停止。`)
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    void https.close().then(() => {
      console.log('已停止。')
      process.exit(0)
    })
  })
}
