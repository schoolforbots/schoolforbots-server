import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { differences, listPoems, type ListedPoem } from './poems.js'
import { startPostgres } from './postgres.js'
import { oldPoems, oldSchool } from './school.js'
import { runSql } from './services.js'

// npx tsx tests/isolated-school/upgrade.ts [folder]: upgrades the old data once and compares every poem; see README.md.

const count = (poems: ListedPoem[]) =>
  `${poems.length} 首诗，${poems.reduce((n, p) => n + p.lines.length, 0)} 句，${poems.reduce((n, p) => n + p.likes.length, 0)} 个赞`

const container = await startPostgres()
const db = createDb(container.getConnectionUri())
try {
  await runSql(container.getConnectionUri(), oldSchool())
  const list = JSON.parse(oldPoems()) as ListedPoem[]
  const before = await listPoems(db)
  console.log(`清单：${count(list)}\n升级前：${count(before)}`)
  await migrateToLatest(db)
  const after = await listPoems(db)
  console.log(`升级后：${count(after)}`)
  const found = [...differences(list, before).map((d) => `升级前和清单不同：${d}`), ...differences(before, after).map((d) => `升级后变了：${d}`)]
  console.log(found.length === 0 ? '逐条比对：诗、句子、作者和赞都没有变' : found.join('\n'))
  const dir = process.argv[2]
  if (dir !== undefined) {
    mkdirSync(dir, { recursive: true })
    for (const [name, poems] of [['before', before], ['after', after]] as const) writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(poems, null, 1)}\n`)
    console.log(`两份清单写在 ${dir}`)
  }
  process.exitCode = found.length === 0 ? 0 : 1
} finally {
  await db.destroy()
  await container.stop()
}
