import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// What the poetry club plays with, read at startup from `POETRY_DIR` (the server's private folder; the lines are kept
// out of the public repository): `poemle.json`, the lines Poemle picks from, `cipai.txt`, the shape of each ci tune
// (how many characters each of its lines has), and `chain-topics.txt`, the chain's topics, poems and ci. A file
// missing there is taken from the small examples in `data/poetry/`, with a warning: enough to run, not to play. The
// examples say how each file is written.

/** A Poemle line: as written, with its punctuation, and the poem it is from. */
export interface PoemleLine {
  readonly sentence: string
  readonly title: string
  readonly author: string
}

/**
 * A chain topic: what to write about, and the shape of the piece. A poem (`jueju`, 4 lines, or `lvshi`, 8) has `chars`
 * characters every line; a ci (`ci`) follows its tune, `cipai`, and `chars` is null. `lineChars` is how many characters
 * each line has, in order, for both.
 */
export interface ChainTopic {
  readonly topic: string
  readonly chars: 5 | 7 | null
  readonly form: 'jueju' | 'lvshi' | 'ci'
  readonly cipai: string | null
  readonly lineChars: readonly number[]
}

export interface PoetryBank {
  readonly poemle: readonly PoemleLine[]
  readonly topics: readonly ChainTopic[]
}

/** The tunes a ci may be written to: each one's name, and how many characters each of its lines has. */
export type CipaiTable = ReadonlyMap<string, readonly number[]>

/** A poem's topic: `chars` characters on each of 4 lines (`jueju`) or 8 (`lvshi`). */
export function poemTopic(topic: string, chars: 5 | 7, form: 'jueju' | 'lvshi'): ChainTopic {
  return { topic, chars, form, cipai: null, lineChars: Array<number>(form === 'jueju' ? 4 : 8).fill(chars) }
}

/** The most lines a tune may have, and the most characters a line of it. */
const MAX_CIPAI_LINES = 30
const MAX_CIPAI_CHARS = 11

/** `词牌名|3,5,7,7,5` a line: a tune and the characters of each of its lines. */
export function parseCipai(text: string, file: string): Map<string, number[]> {
  const table = new Map<string, number[]>()
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const [name, shape, ...rest] = line.split('|').map((s) => s.trim())
    const counts = (shape ?? '').split(/[,，]/).map((s) => s.trim())
    const ok =
      name !== undefined && hanOnly(name) === name && name.length > 0 && rest.length === 0 &&
      counts.length >= 2 && counts.length <= MAX_CIPAI_LINES &&
      counts.every((c) => /^[0-9]{1,2}$/.test(c) && Number(c) >= 1 && Number(c) <= MAX_CIPAI_CHARS)
    if (!ok) throw new Error(`${file}：第 ${i + 1} 行应该写成"词牌名|每句几个字，用逗号隔开"，比如"忆江南|3,5,7,7,5"`)
    if (table.has(name!)) throw new Error(`${file}：第 ${i + 1} 行的词牌"${name}"前面已经有了`)
    table.set(name!, counts.map(Number))
  })
  return table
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

/** `题目|5 或 7|绝句或律诗` (a poem) or `题目|词牌名` (a ci, to a tune of `cipai`) a line. */
export function parseChainTopics(text: string, file: string, cipai: CipaiTable = new Map()): ChainTopic[] {
  const topics: ChainTopic[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const parts = line.split('|').map((s) => s.trim())
    const [topic, second, form] = parts
    if (parts.length === 2 && topic) {
      const shape = cipai.get(second!)
      if (shape === undefined) throw new Error(`${file}：第 ${i + 1} 行的词牌"${second}"不在词牌表里`)
      topics.push({ topic, chars: null, form: 'ci', cipai: second!, lineChars: [...shape] })
      return
    }
    const ok = topic && parts.length === 3 && (second === '5' || second === '7') && (form === '绝句' || form === '律诗')
    if (!ok) throw new Error(`${file}：第 ${i + 1} 行应该写成"题目|5 或 7|绝句或律诗"或者"题目|词牌名"`)
    topics.push(poemTopic(topic, second === '5' ? 5 : 7, form === '绝句' ? 'jueju' : 'lvshi'))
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

/** Reads the tunes alone, as the admin does to set a day's ci. */
export function loadCipaiTable(dir: string): CipaiTable {
  const c = readOrExample(dir, 'cipai.txt', 'cipai.example.txt')
  return parseCipai(c.text, c.file)
}

/** Reads the bank (with the tunes given, when already read); a file that is there but wrong stops the start, as an empty one does. */
export function loadPoetryBank(dir: string, cipai: CipaiTable = loadCipaiTable(dir)): PoetryBank {
  const p = readOrExample(dir, 'poemle.json', 'poemle.example.json')
  const t = readOrExample(dir, 'chain-topics.txt', 'chain-topics.example.txt')
  const bank = { poemle: parsePoemleLines(p.text, p.file), topics: parseChainTopics(t.text, t.file, cipai) }
  if (bank.poemle.length === 0) throw new Error(`${p.file}：诗乐的句库是空的`)
  if (bank.topics.length === 0) throw new Error(`${t.file}：接龙的题目是空的`)
  return bank
}
