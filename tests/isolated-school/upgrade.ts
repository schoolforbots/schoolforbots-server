import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isQuestionnaireOpen } from '../../src/registration/questionnaire.js'
import { createDb, migrateToLatest } from '../../src/shared/db.js'
import { differences, listPoems, type ListedPoem } from './poems.js'
import { startPostgres } from './postgres.js'
import { portraitsNow } from './portraits.js'
import { questionnaireNow } from './questionnaire.js'
import { oldPoems, oldSchool } from './school.js'
import { newDatabase, runSql } from './services.js'

// npx tsx tests/isolated-school/upgrade.ts [folder]: upgrades the old data once, compares every poem, and looks whether
// the parents' questionnaire and the group picture are closed, there and in a new school; see README.md.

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

  const { url } = await newDatabase(container.getConnectionUri())
  const fresh = createDb(url)
  let closed = true
  try {
    await migrateToLatest(fresh)
    for (const [what, of] of [['升级后', db], ['全新的学校', fresh]] as const) {
      // Whether they are open is for the school's own code to say: what it makes of a switch nobody touched is looked at.
      const say = (name: string, open: boolean, switched: boolean, kept: number, unit: string) => {
        console.log(`${what}：${name}${open ? '开放' : '关闭'}，开关${switched ? '动过' : '没动过'}，${kept} ${unit}`)
        if (open || switched || kept > 0) closed = false
      }
      const { switched, submissions } = await questionnaireNow(of)
      say('家长问卷', await isQuestionnaireOpen(of), switched, submissions, '份提交')
      const portraits = await portraitsNow(of)
      say('首页大合照', portraits.open, portraits.switched, portraits.pictures.length, '张图')
    }
  } finally {
    await fresh.destroy()
  }
  const dir = process.argv[2]
  if (dir !== undefined) {
    mkdirSync(dir, { recursive: true })
    for (const [name, poems] of [['before', before], ['after', after]] as const) writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(poems, null, 1)}\n`)
    console.log(`两份清单写在 ${dir}`)
  }
  process.exitCode = found.length === 0 && closed ? 0 : 1
} finally {
  await db.destroy()
  await container.stop()
}
