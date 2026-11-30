import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// What the poetry club plays with, read at startup from `POETRY_DIR` (the server's private folder; the lines are kept
// out of the public repository): `poemle.json`, the lines Poemle picks from, and `chain-topics.txt`, the chain's topics.
// A file missing there is taken from the small examples in `data/poetry/`, with a warning: enough to run, not to play.

/** A Poemle line: as written, with its punctuation, and the poem it is from. */
export interface PoemleLine {
  readonly sentence: string
  readonly title: string
  readonly author: string
}

/** A chain topic: what to write about, how many characters a line, and the form (4 lines or 8). */
export interface ChainTopic {
  readonly topic: string
  readonly chars: 5 | 7
  readonly form: 'jueju' | 'lvshi'
}

export interface PoetryBank {
  readonly poemle: readonly PoemleLine[]
  readonly topics: readonly ChainTopic[]
}

/** The punctuation a line may have, in Poemle's set; anything else that is not a Chinese character is not allowed. */
export const POETRY_PUNCTUATION = new Set([
  '。', '，', '！', '？', '、', '；', '：', '「', '」', '『', '』', '《', '》', '—', '“', '”', '‘', '’',
  ',', '.', '!', '?', ';', ':',
])

/** A Chinese character (the CJK Unified Ideographs and their extension A). */
export const HAN = /^[㐀-䶿一-鿿]$/u

/** The characters of `text` alone, without its punctuation and whitespace; null when anything else is left. */
export function hanOnly(text: string): string | null {
  let out = ''
  for (const ch of text) {
    if (POETRY_PUNCTUATION.has(ch) || /\s/u.test(ch)) continue
    if (!HAN.test(ch)) return null
    out += ch
  }
  return out
}

export function parsePoemleLines(text: string, file: string): PoemleLine[] {
  const data: unknown = JSON.parse(text)
  if (!Array.isArray(data)) throw new Error(`${file}：应该是一个数组`)
  return data.map((item: unknown, i) => {
    const o = item as Record<string, unknown>
    const ok =
      typeof o === 'object' && o !== null &&
      typeof o.sentence === 'string' && typeof o.title === 'string' && typeof o.author === 'string'
    const chars = ok ? hanOnly(o.sentence as string) : null
    if (!ok || chars === null || chars.length === 0) throw new Error(`${file}：第 ${i + 1} 项不对，要有 sentence、title、author，句子只能有汉字和标点`)
    return { sentence: o.sentence as string, title: o.title as string, author: o.author as string }
  })
}

export function parseChainTopics(text: string, file: string): ChainTopic[] {
  const topics: ChainTopic[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const [topic, chars, form, ...rest] = line.split('|').map((s) => s.trim())
    const ok = topic && rest.length === 0 && (chars === '5' || chars === '7') && (form === '绝句' || form === '律诗')
    if (!ok) throw new Error(`${file}：第 ${i + 1} 行应该写成"题目|5 或 7|绝句或律诗"`)
    topics.push({ topic, chars: chars === '5' ? 5 : 7, form: form === '绝句' ? 'jueju' : 'lvshi' })
  })
  return topics
}

function readOrExample(dir: string, name: string, example: string): { file: string; text: string } {
  const real = join(dir, name)
  if (existsSync(real)) return { file: real, text: readFileSync(real, 'utf8') }
  const fallback = join('data/poetry', example)
  process.stderr.write(`[poetry] 未找到 ${real}，改用示例文件 ${fallback}（只有几条，部署前请放入真实题库）\n`)
  return { file: fallback, text: readFileSync(fallback, 'utf8') }
}

/** Reads the bank; a file that is there but wrong stops the start, as an empty one does. */
export function loadPoetryBank(dir: string): PoetryBank {
  const p = readOrExample(dir, 'poemle.json', 'poemle.example.json')
  const t = readOrExample(dir, 'chain-topics.txt', 'chain-topics.example.txt')
  const bank = { poemle: parsePoemleLines(p.text, p.file), topics: parseChainTopics(t.text, t.file) }
  if (bank.poemle.length === 0) throw new Error(`${p.file}：诗乐的句库是空的`)
  if (bank.topics.length === 0) throw new Error(`${t.file}：接龙的题目是空的`)
  return bank
}
