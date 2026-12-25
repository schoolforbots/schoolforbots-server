import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

// npx tsx tests/isolated-school/past.ts [--container <id>]: puts a class to watch again and a picture to like into the
// isolated school that is running, of this version or the one before; see QUESTIONNAIRE.md.

const { values } = parseArgs({ options: { container: { type: 'string' } } })
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'inherit'] }).trim()
const fail = (why: string): never => {
  console.error(why)
  process.exit(1)
}

// The HTTPS in front of a school has the label too.
const running = docker(['ps', '--format', '{{.ID}} {{.Image}}', '--filter', 'label=schoolforbots.isolated-school=true']).split('\n').flatMap((line) => {
  const [id, image] = line.split(' ')
  return image?.startsWith('postgres:') === true ? [id!] : []
})
if (running.length === 0) fail('没有正在运行的测试学校，先启动一所')
if (running.length > 1 && values.container === undefined) fail(`有几所测试学校在运行，用 --container 写明是哪一所：${running.join('、')}`)
const container = values.container === undefined ? running[0]! : (running.find((id) => id.startsWith(values.container!) || values.container!.startsWith(id)) ?? fail('这不是正在运行的测试学校'))

const psql = (database: string, input: string) => docker(['exec', '-i', container, 'psql', '-U', 'test', '-d', database, '-v', 'ON_ERROR_STOP=1', '-qAt'], input)
// One at a time, but for the moment of a reset.
const databases = psql('postgres', `select datname from pg_database where datname like 'isolated\\_%'`).split('\n').filter((name) => name !== '')
if (databases.length !== 1) fail('测试学校正在启动或重置，等一会儿再试')
psql(databases[0]!, readFileSync(new URL('./past.sql', import.meta.url), 'utf8'))
console.log('放好了：#0001 在 2026-12-22 晚上有一节能回放的课，当天有一幅画')
