import { crc32, inflateRawSync } from 'node:zlib'
import { expect } from 'vitest'

/** The files of a zip archive, as its directory lists them, each checked against its checksum. */
function unzip(file: Buffer): Map<string, string> {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]))
  const files = new Map<string, string>()
  let at = file.readUInt32LE(end + 16)
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    const [packed, size, pathLength] = [file.readUInt32LE(at + 20), file.readUInt32LE(at + 24), file.readUInt16LE(at + 28)]
    const path = file.toString('utf8', at + 46, at + 46 + pathLength)
    const entry = file.readUInt32LE(at + 42)
    const start = entry + 30 + file.readUInt16LE(entry + 26) + file.readUInt16LE(entry + 28)
    const content = inflateRawSync(file.subarray(start, start + packed))
    expect([content.length, crc32(content)], path).toEqual([size, file.readUInt32LE(at + 16)])
    files.set(path, content.toString('utf8'))
    at += 46 + pathLength
  }
  return files
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', amp: '&' }

/**
 * The rows of a workbook's sheet, every cell of which must be kept as text, read as Excel reads them: `_x0041_` is the
 * character of that number, so one somebody wrote comes out as they did only if the file gives its `_` as `_x005F_`.
 */
export function rowsOf(file: Buffer): string[][] {
  const sheet = unzip(file).get('xl/worksheets/sheet1.xml')!
  return [...sheet.matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map(([, row]) =>
    [...row!.matchAll(/<c ([^>]*)>(.*?)<\/c>/gs)].map(([, attributes, cell]) => {
      expect(attributes).toContain('t="inlineStr"')
      const text = /^<is><t xml:space="preserve">([^<>]*)<\/t><\/is>$/.exec(cell!)
      expect(text, cell).not.toBeNull()
      return text![1]!.replace(/&(\w+);/g, (_, name: string) => ENTITIES[name]!).replace(/_x([0-9A-Fa-f]{4})_/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    }),
  )
}
