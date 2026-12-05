import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { hintOf, isRightGuess } from '../../src/club/art.js'
import { loadArtWords, normalizeAnswer, parseArtWords } from '../../src/club/art-words.js'

// The art club's word bank and how guesses are judged.

describe('the word bank', () => {
  test('a word a line, with its category and aliases; comments and blank lines skipped', () => {
    expect(parseArtWords('# 注释\n\n电脑|一种工具|计算机，电子计算机\n苹果|一种水果\n', 'w.txt')).toEqual([
      { word: '电脑', category: '一种工具', aliases: ['计算机', '电子计算机'] },
      { word: '苹果', category: '一种水果', aliases: [] },
    ])
  })

  test('a wrong line or a word twice names the file and the line', () => {
    expect(() => parseArtWords('电脑\n', 'w.txt')).toThrow(/w\.txt：第 1 行/)
    expect(() => parseArtWords('电脑|一种工具|计算机|多余\n', 'w.txt')).toThrow(/第 1 行/)
    expect(() => parseArtWords('苹果|一种水果\n！！|一种工具\n', 'w.txt')).toThrow(/第 2 行/)
    expect(() => parseArtWords('苹果|一种水果\n 苹果 |一种食物\n', 'w.txt')).toThrow(/第 2 行的词"苹果"前面已经有了/)
  })

  test('without words.txt the example is read, with a warning; the example is long enough and valid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'art-'))
    try {
      const warnings: string[] = []
      const bank = loadArtWords(dir, (m) => warnings.push(m))
      expect(bank.length).toBeGreaterThanOrEqual(30)
      expect(warnings[0]).toContain('words.example.txt')
      writeFileSync(join(dir, 'words.txt'), '电脑|一种工具\n苹果|一种水果\n')
      expect(() => loadArtWords(dir)).toThrow(/至少要有 3 个词/)
      writeFileSync(join(dir, 'words.txt'), '电脑|一种工具\n苹果|一种水果\n小猫|一种动物\n')
      expect(loadArtWords(dir, () => {})).toHaveLength(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('judging a guess', () => {
  test('normalised: whitespace, punctuation and symbols dropped, NFKC, lower case', () => {
    expect(normalizeAnswer(' 电 脑！')).toBe('电脑')
    expect(normalizeAnswer('ＩＰａｄ.')).toBe('ipad')
    expect(isRightGuess('计算机。', '电脑', ['计算机'])).toBe(true)
    expect(isRightGuess('电视', '电脑', ['计算机'])).toBe(false)
    expect(isRightGuess('！', '！', [])).toBe(false)
  })

  test('the hint: characters and category', () => {
    expect(hintOf('电脑', '一种工具')).toEqual({ length: 2, category: '一种工具', text: '2 个字，一种工具' })
    expect(hintOf('冰淇淋', '一种食物').length).toBe(3)
  })
})
