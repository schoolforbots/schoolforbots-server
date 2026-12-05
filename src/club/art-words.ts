import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArtWordEntry } from '../shared/schema.js'

// The art club's word bank, read at startup from `ART_DIR` (the server's private folder; the real words are kept out
// of the public repository): `words.txt`, one word a line, `word|category|alias1,alias2` (the aliases may be left
// out, with their `|`). A file missing there is taken from the small example in `data/art/`, with a warning. The
// example says how the file is written. A bank that cannot be read does not stop the club service: the art club then
// offers no words to draw, and guessing goes on (each picture keeps its own word).

export type ArtBank = readonly ArtWordEntry[]

/** How many words a student is offered to draw from. */
export const OFFERED_WORDS = 3
/** The most characters a word, an alias or a category may have. */
const MAX_WORD_CHARS = 12
const MAX_CATEGORY_CHARS = 20

/** A guess or an answer as compared: NFKC, lower case, without whitespace, punctuation or symbols. */
export function normalizeAnswer(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

/** The words of a `words.txt`; an error names the file and the line. */
export function parseArtWords(text: string, file: string): ArtWordEntry[] {
  const out: ArtWordEntry[] = []
  const seen = new Set<string>()
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const [word = '', category = '', aliasText = '', ...rest] = line.split('|').map((s) => s.trim())
    const aliases = aliasText === '' ? [] : aliasText.split(/[,，]/).map((s) => s.trim())
    const ok =
      rest.length === 0 &&
      normalizeAnswer(word) !== '' &&
      [...word].length <= MAX_WORD_CHARS &&
      category !== '' &&
      [...category].length <= MAX_CATEGORY_CHARS &&
      aliases.every((a) => normalizeAnswer(a) !== '' && [...a].length <= MAX_WORD_CHARS)
    if (!ok) throw new Error(`${file}：第 ${i + 1} 行应该写成"词|类别|别名1,别名2"（别名可以不写），比如"电脑|一种工具|计算机"`)
    const key = normalizeAnswer(word)
    if (seen.has(key)) throw new Error(`${file}：第 ${i + 1} 行的词"${word}"前面已经有了`)
    seen.add(key)
    out.push({ word, category, aliases })
  })
  return out
}

/** Reads the bank: `words.txt` in `dir`, or else the example. Throws when it cannot be read or has too few words. */
export function loadArtWords(dir: string, warn: (message: string) => void = (m) => process.stderr.write(`${m}\n`)): ArtBank {
  const real = join(dir, 'words.txt')
  let file = real
  if (!existsSync(real)) {
    file = join('data/art', 'words.example.txt')
    warn(`[art] 未找到 ${real}，改用示例文件 ${file}（只有几十个词，部署前请放入真实词库）`)
  }
  const words = parseArtWords(readFileSync(file, 'utf8'), file)
  if (words.length < OFFERED_WORDS) throw new Error(`${file}：美术社的词库至少要有 ${OFFERED_WORDS} 个词`)
  return words
}
