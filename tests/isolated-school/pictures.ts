import { parseArgs } from 'node:util'
import { makePack, MADE_DIR, PACK_DIR } from './picture-pack.js'

// npx tsx tests/isolated-school/pictures.ts [--pack <folder>] [--made <folder>]: makes the pictures the group picture is
// tried with, see PORTRAITS.md.

const { values } = parseArgs({ options: { pack: { type: 'string', default: PACK_DIR }, made: { type: 'string', default: MADE_DIR } } })
console.log('正在生成图片包，要几分钟……')
const { fingerprint, pictures, wrong } = await makePack({ ...values, say: (line) => console.log(line) })
for (const line of wrong) console.error(line)
const bytes = pictures.reduce((n, p) => n + p.bytes, 0)
console.log(`共 ${pictures.length} 张，${(bytes / 1024 / 1024).toFixed(1)} MB，在 ${values.pack}\n${wrong.length === 0 ? '逐张复算：尺寸、形象区域、颜色和学校的检查结果都和清单一致' : `有 ${wrong.length} 处不对`}\n图片包指纹：${fingerprint}`)
process.exitCode = wrong.length === 0 ? 0 : 1
