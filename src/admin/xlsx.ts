import { crc32, deflateRawSync } from 'node:zlib'

// An Excel workbook of one sheet, every cell of it text. A CSV would lose what people write: Excel takes `=1+1` in one
// for a formula, `0037` for 37 and `1-2` for a date.

/** `rows` as an .xlsx file, the first of them the head. `widths`: of the columns, 26 at most, in characters. */
export function textWorkbook(sheetName: string, rows: readonly (readonly string[])[], widths: readonly number[]): Buffer {
  const cell = (text: string, column: number, row: number) =>
    `<c r="${String.fromCharCode(65 + column)}${row + 1}" s="${row === 0 ? 2 : 1}" t="inlineStr"><is><t xml:space="preserve">${escaped(text)}</t></is></c>`
  const cols = widths.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('')
  const data = rows.map((row, r) => `<row r="${r + 1}">${row.map((text, c) => cell(text, c, r)).join('')}</row>`).join('')
  const all = `A1:${String.fromCharCode(64 + widths.length)}${rows.length}`
  return zip([
    [
      '[Content_Types].xml',
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${MAIN}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${MAIN}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${MAIN}.styles+xml"/></Types>`,
    ],
    ['_rels/.rels', relationships([['officeDocument', 'xl/workbook.xml']])],
    [
      'xl/workbook.xml',
      `<workbook xmlns="${SHEET}" xmlns:r="${RELATION}"><sheets><sheet name="${escaped(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    ['xl/_rels/workbook.xml.rels', relationships([['worksheet', 'worksheets/sheet1.xml'], ['styles', 'styles.xml']])],
    // Format 49 is Excel's own "text". The head is bold; the rest wraps, so a line break shows as one.
    [
      'xl/styles.xml',
      `<styleSheet xmlns="${SHEET}"><fonts count="2"><font><sz val="11"/></font><font><b/><sz val="11"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/>${[0, 1].map((font) => `<xf numFmtId="49" fontId="${font}" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`).join('')}</cellXfs></styleSheet>`,
    ],
    // The head stays put as the rows scroll. A number kept as text is meant, so Excel does not mark it.
    [
      'xl/worksheets/sheet1.xml',
      `<worksheet xmlns="${SHEET}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${data}</sheetData><ignoredErrors><ignoredError sqref="${all}" numberStoredAsText="1"/></ignoredErrors></worksheet>`,
    ],
  ])
}

const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const RELATION = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml'

const relationships = (targets: [type: string, target: string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${targets.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${RELATION}/${type}" Target="${target}"/>`).join('')}</Relationships>`

/** `text` inside an element or an attribute. Characters XML has no way to write (most control characters) become `�`. */
function escaped(text: string): string {
  return (
    text
      .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
      // Excel reads `_x0041_` as the character of that number, so the `_` of one somebody wrote is given by its own.
      .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  )
}

/** A zip archive of XML files, dated 1 January 1980, the first day a zip can say. */
function zip(files: readonly (readonly [path: string, xml: string])[]): Buffer {
  const entries: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [path, xml] of files) {
    const content = Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`)
    const packed = deflateRawSync(content)
    // What the entry and the directory both say: version 2.0, no flags, deflated, time, date, checksum, sizes, the
    // path's length, no extra field.
    const said = numbers([2, 20], [2, 0], [2, 8], [2, 0], [2, 0x21], [4, crc32(content)], [4, packed.length], [4, content.length], [2, path.length], [2, 0])
    const entry = Buffer.concat([numbers([4, 0x04034b50]), said, Buffer.from(path), packed])
    entries.push(entry)
    // Then no comment, disk 0, no attributes, and where the entry starts.
    directory.push(numbers([4, 0x02014b50], [2, 20]), said, numbers([2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), Buffer.from(path))
    offset += entry.length
  }
  const listed = Buffer.concat(directory)
  const end = numbers([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, listed.length], [4, offset], [2, 0])
  return Buffer.concat([...entries, listed, end])
}

/** Each number in as many bytes as it says, the lowest first. */
function numbers(...fields: [bytes: 2 | 4, value: number][]): Buffer {
  const out = Buffer.alloc(fields.reduce((sum, [bytes]) => sum + bytes, 0))
  let at = 0
  for (const [bytes, value] of fields) at = out.writeUIntLE(value, at, bytes)
  return out
}
