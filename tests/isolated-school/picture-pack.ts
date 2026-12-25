import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { createPictureReader, type Picture, type PictureResult } from '../../src/registration/portrait-reader.js'
import { character, drawCharacter, numbers, PLAIN, plainColours, plainFigure } from './pack-drawings.js'

// The pictures the group picture is tried with, made by a program and the same at every run: one of each kind the school
// takes or refuses, and those the sets of students have (portraits.ts). `manifest.json` lists every one with what was
// measured in the file itself, and `SHA256SUMS` has their fingerprints; the fingerprint of the pack is that file's own.
//
// Beside the pack, `made` keeps what the school's own program makes of each picture a set may have, so that a set of 301
// goes in within seconds.

const KB = 1024
const MAX_BYTES = 5 * KB * KB

export const PACK_DIR = '.sim/portrait-pack'
export const MADE_DIR = '.sim/portrait-made'

export interface PackedPicture {
  file: string
  /** The points of the standard it is for. */
  for: string[]
  note: string
  bytes: number
  sha256: string
  /** As a browser shows it: a PNG turned by its mark, a WebP not. Null when nothing can be measured. */
  width: number | null
  height: number | null
  figureWidth: number | null
  figureHeight: number | null
  /** Wholly clear pixels, of all of them, in percent. */
  clearPercent: number | null
  /** What the school does with it. */
  expected: 'taken' | 'refused'
  /** The school's `reason`, or `payload_too_large`, which is an error of its own. */
  reason: string | null
  /** Of a figure of one colour: red, green and blue. */
  colour?: readonly number[]
}

type Drawn = Pick<PackedPicture, 'file' | 'for' | 'note'> & { body: Buffer; reason?: string; colour?: readonly number[] }

// ---- Files put together by hand ----

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

/** The first 33 bytes of a PNG are its signature and header. */
const withChunks = (png: Buffer, ...chunks: Buffer[]) => Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)])

/** Made exactly `bytes` long by a chunk that readers skip. */
function padded(png: Buffer, bytes: number): Buffer {
  const rest = bytes - png.length - 12
  if (rest < 0) throw new Error(`the picture has ${png.length} bytes already`)
  const next = numbers(rest)
  return withChunks(png, chunk('prVt', Buffer.from(Array.from({ length: rest }, () => Math.floor(next() * 256)))))
}

/** Two PNGs of the same size as one that moves. */
function animatedPng(first: Buffer, second: Buffer): Buffer {
  const data = (png: Buffer) => {
    const parts: Buffer[] = []
    for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
      if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
    }
    return Buffer.concat(parts)
  }
  const number = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const control = (seq: number) =>
    chunk('fcTL', Buffer.concat([number(seq), first.subarray(16, 24), number(0), number(0), Buffer.from([0, 1, 0, 2, 0, 0])]))
  return Buffer.concat([
    first.subarray(0, 33), chunk('acTL', Buffer.concat([number(2), number(0)])), control(0), chunk('IDAT', data(first)),
    control(1), chunk('fdAT', Buffer.concat([number(2), data(second)])), chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The character on a full background, with exactly `clear` of its pixels cleared, from the four corners inwards. */
async function cornersCut(seed: number, side: number, clear: number): Promise<Buffer> {
  const figure = await drawCharacter(seed, side * 0.6, side * 0.9, { margin: 0 }).png().toBuffer()
  const data = await sharp({ create: { width: side, height: side, channels: 4, background: '#cfe3f5' } }).composite([{ input: figure }]).raw().toBuffer()
  const from = (i: number) => {
    const [x, y] = [i % side, Math.floor(i / side)]
    return Math.min(x, side - 1 - x) + Math.min(y, side - 1 - y)
  }
  const order = Array.from({ length: side * side }, (_, i) => i).sort((a, b) => from(a) - from(b) || a - b)
  for (const i of order.slice(0, clear)) data.fill(0, i * 4, i * 4 + 4)
  return sharp(data, { raw: { width: side, height: side, channels: 4 } }).png().toBuffer()
}

/** What is taken out of a picture (B12), to look for in the files the school hands out. */
export const TRACES = ['isolated-school-author', 'isolated-school-place', 'GPSLatitude', 'Exif', 'http://ns.adobe.com/xap']
const EXIF = {
  IFD0: { Artist: TRACES[0]!, Copyright: TRACES[0]!, ImageDescription: TRACES[1]! },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '31/1 13/1 4800/100', GPSLongitudeRef: 'E', GPSLongitude: '121/1 28/1 1200/100' },
}

async function special(): Promise<Drawn[]> {
  const png = (seed: number, width: number, height: number, margin = 60) => drawCharacter(seed, width, height, { margin }).png().toBuffer()
  const clear = { r: 0, g: 0, b: 0, alpha: 0 }
  /** The character on a canvas of its own size. */
  const on = (seed: number, figure: [number, number], canvas: [number, number]) =>
    drawCharacter(seed, ...figure, { margin: 0 })
      .extend({
        left: Math.floor((canvas[0] - figure[0]) / 2), right: Math.ceil((canvas[0] - figure[0]) / 2),
        top: Math.floor((canvas[1] - figure[1]) / 2), bottom: Math.ceil((canvas[1] - figure[1]) / 2), background: clear,
      })
      .png()
      .toBuffer()
  const good = await png(2001, 500, 900)
  // The margin is there before the white is put under it all.
  const opaque = async (seed: number) => sharp(await png(seed, 500, 900)).flatten({ background: '#ffffff' })
  const frames = await Promise.all([2004, 2005].map((seed) => drawCharacter(seed, 400, 700, { margin: 60 }).raw().toBuffer()))
  const moving = () => sharp(Buffer.concat(frames), { raw: { width: 520, height: 820 * 2, channels: 4, pageHeight: 820 } })

  const corner = await sharp(await png(2009, 500, 900))
    .composite([{ input: { create: { width: 24, height: 24, channels: 4, background: '#335577' } }, left: 620 - 24, top: 1020 - 24 }])
    .png()
    .toBuffer()
  const halo = async () => {
    const { data, info } = await drawCharacter(2020, 500, 900, { margin: 90 }).raw().toBuffer({ resolveWithObject: true })
    const alpha = await sharp(data, { raw: info as never }).extractChannel(3).blur(22).raw().toBuffer()
    for (let i = 0; i < info.width * info.height; i++) {
      // Under the figure's own edge the halo is not to add up to half.
      if (data[i * 4 + 3]! === 0) data.set([255, 214, 90, Math.min(110, Math.round(alpha[i]! * 0.8))], i * 4)
    }
    return sharp(data, { raw: info as never }).png().toBuffer()
  }
  const sideways = await sharp(await png(2021, 500, 900)).rotate(270).png().toBuffer()
  const broken = (file: Buffer) => file.subarray(0, Math.floor(file.length * 0.6))
  const webp = (seed: number) => drawCharacter(seed, 500, 900, { margin: 60 }).webp({ quality: 90 }).toBuffer()

  const taken = (file: string, points: string[], note: string, body: Buffer): Drawn => ({ file, for: points, note, body })
  const refused = (file: string, point: string, reason: string, note: string, body: Buffer): Drawn => ({ file, for: [point, 'B05'], note, body, reason })
  return [
    taken('B02-good.png', ['B02'], '合格的 PNG', good),
    taken('B02-good.webp', ['B02'], '合格的 WebP', await webp(2002)),

    refused('B03-01.jpg', 'B03.1', 'format', 'JPG', await (await opaque(2003)).jpeg({ quality: 90 }).toBuffer()),
    refused('B03-02-jpg-inside.png', 'B03.2', 'format', '把 JPG 的扩展名改成 .png', await (await opaque(2006)).jpeg({ quality: 90 }).toBuffer()),
    refused('B03-03.svg', 'B03.3', 'format', 'SVG', Buffer.from(character(2007, 500, 900))),
    refused('B03-04-moving.gif', 'B03.4', 'format', 'GIF 动图', await moving().gif({ delay: [400, 400], loop: 0 }).toBuffer()),
    refused('B03-04-moving.png', 'B03.4', 'animated', '动态 PNG', animatedPng(await png(2004, 400, 700), await png(2005, 400, 700))),
    refused('B03-04-moving.webp', 'B03.4', 'animated', '动态 WebP', await moving().webp({ delay: [400, 400], loop: 0 }).toBuffer()),
    refused('B03-05-over-5MB.png', 'B03.5', 'payload_too_large', '比 5 MB 多 1 个字节', padded(good, MAX_BYTES + 1)),
    refused('B03-06-4097-wide.png', 'B03.6', 'dimensions', '宽 4097 像素', await on(2008, [500, 900], [4097, 1000])),
    refused('B03-06-4097-high.png', 'B03.6', 'dimensions', '高 4097 像素', await on(2008, [500, 900], [1000, 4097])),
    refused('B03-07-figure-399.png', 'B03.7', 'too_short', '形象高度 399 像素', await png(2010, 220, 399)),
    refused('B03-08-figure-1210x1000.png', 'B03.8', 'too_wide', '形象高度 1000 像素、宽度 1210 像素', await drawCharacter(2011, 1210, 1000, { margin: 60, wide: true }).png().toBuffer()),
    refused('B03-09-no-clear-part.png', 'B03.9', 'not_transparent', '没有透明背景', await (await opaque(2012)).png().toBuffer()),
    refused('B03-10-one-corner.png', 'B03.10', 'not_transparent', '只有右下角不透明，完全透明的像素超过 10%', corner),
    refused('B03-11-clear-9.9.png', 'B03.11', 'not_transparent', '四个角都透明，完全透明的像素是全图的 9.9%', await cornersCut(2013, 1000, 99_000)),
    refused('B03-12-all-clear.png', 'B03.12', 'empty', '全图透明', await sharp({ create: { width: 600, height: 900, channels: 4, background: clear } }).png().toBuffer()),
    refused('B03-13-broken.png', 'B03.13', 'broken', '只有前面六成的 PNG，打不开', broken(good)),
    refused('B03-13-broken.webp', 'B03.13', 'broken', '只有前面六成的 WebP，打不开', broken(await webp(2014))),

    taken('B04-5MB.png', ['B04'], '正好 5 MB', padded(await png(2015, 500, 900), MAX_BYTES)),
    taken('B04-4096.png', ['B04'], '宽和高都是 4096 像素', await on(2016, [1600, 2800], [4096, 4096])),
    taken('B04-figure-400.png', ['B04'], '形象高度 400 像素', await png(2017, 220, 400)),
    taken('B04-figure-1200x1000.png', ['B04'], '形象高度 1000 像素、宽度 1200 像素', await drawCharacter(2018, 1200, 1000, { margin: 60, wide: true }).png().toBuffer()),
    taken('B04-clear-10.png', ['B04'], '四个角透明，完全透明的像素正好是全图的 10%', await cornersCut(2019, 1000, 100_000)),

    taken('B12-author-and-place.png', ['B12'], '带作者和拍摄地点的 PNG', withChunks(
      await drawCharacter(2022, 500, 900, { margin: 60 }).withExif(EXIF).png().toBuffer(),
      chunk('tEXt', Buffer.from(`Author\0${TRACES[0]!}`, 'latin1')), chunk('tEXt', Buffer.from(`Location\0${TRACES[1]!}`, 'latin1')),
    )),
    taken('B12-author-and-place.webp', ['B12'], '带作者和拍摄地点的 WebP', await drawCharacter(2023, 500, 900, { margin: 60 }).withExif(EXIF).webp({ quality: 90 }).toBuffer()),

    taken('J5-halo.png', ['J5', 'B06', 'F02'], '形象外面有一圈很淡的光晕，不透明度不到 50%', await halo()),
    taken('J6-turned.png', ['J6'], '带旋转标记的 PNG：文件里是横的，Chrome 打开是正的', await sharp(sideways).withMetadata({ orientation: 6 }).png().toBuffer()),
    taken('J6-turned.webp', ['J6'], '带旋转标记的 WebP：文件里是正的，Chrome 不看标记，打开也是正的', await drawCharacter(2024, 500, 900, { margin: 60 }).withMetadata({ orientation: 6 }).webp({ quality: 90 }).toBuffer()),

    taken('J11-250KB.png', ['J2', 'J11'], '正好 250 KB', padded(await png(2025, 300, 560), 250 * KB)),
    taken('J11-1MB.png', ['J2', 'J3', 'J11'], '正好 1 MB', padded(await png(2026, 500, 900), KB * KB)),
    ...(await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const n = String(i + 1).padStart(2, '0')
        return taken(`B10-${n}.png`, ['B10', 'C01', 'C02', 'J4'], `合格的小图 ${n}，12 张各不相同`, await png(2100 + i, 260, 460, 40))
      }),
    )),
  ]
}

// ---- Those of the sets ----

export type Kind = 'plain' | 'coloured' | 'wide'
export const KINDS: Readonly<Record<Kind, number>> = { plain: 300, coloured: 300, wide: 30 }
export const isKind = (kind: unknown): kind is Kind => typeof kind === 'string' && Object.hasOwn(KINDS, kind)

/** The name of the `n`th of a kind, from 1. Coloured ones are PNG and WebP in turn. */
export const fileOf = (kind: Kind, n: number) =>
  `${kind}/${kind}-${String(n).padStart(3, '0')}.${kind === 'coloured' && n % 2 === 0 ? 'webp' : 'png'}`

const colours = plainColours()

async function drawnOf(kind: Kind, n: number): Promise<Drawn> {
  const file = fileOf(kind, n)
  if (kind === 'plain') {
    return { file, for: ['F03'], note: '纯色人形', colour: colours[n - 1]!, body: await plainFigure(colours[n - 1]!).png().toBuffer() }
  }
  if (kind === 'wide') {
    // Every height is one a figure 1.2 times as wide has whole pixels for.
    const height = 500 + ((n - 1) % 10) * 50
    return { file, for: ['F02'], note: '形象宽度正好是高度的 1.2 倍', body: await drawCharacter(3000 + n, (height * 6) / 5, height, { margin: 40, wide: true }).png().toBuffer() }
  }
  const next = numbers(n * 31 + 7)
  const height = 800 + Math.round(next() * 800)
  const width = Math.round(height * (0.405 + next() * 0.39))
  const image = drawCharacter(n, width, height, { margin: 40 })
  return { file, for: ['F02', 'G03', 'G04'], note: '彩色角色', body: await (n % 2 === 0 ? image.webp({ quality: 90 }) : image.png()).toBuffer() }
}

// ---- Looked at again ----

/** Measures a picture in its file, by section 2 of the standard: at least half opaque is the figure's, 0 is clear. */
export async function measure(body: Buffer) {
  const nothing = { width: null, height: null, figureWidth: null, figureHeight: null, clearPercent: null }
  const meta = await sharp(body, { limitInputPixels: false }).metadata().catch(() => null)
  if (meta === null) return nothing
  const read = await sharp(body, { limitInputPixels: false }).ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true }).catch(() => null)
  if (read === null) return { ...nothing, width: meta.width, height: meta.height }
  const { data, info: { width, height, channels } } = read
  let [clear, left, right, top, bottom] = [0, width, -1, height, -1]
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * channels + channels - 1]!
      if (alpha === 0) clear++
      if (alpha < 128) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
  }
  const figure = right < 0 ? [0, 0] : [right - left + 1, bottom - top + 1]
  const turned = meta.format === 'png' && (meta.orientation ?? 1) >= 5
  const [shown, shownFigure] = turned ? [[height, width], [figure[1]!, figure[0]!]] : [[width, height], figure]
  return {
    width: shown[0]!, height: shown[1]!, figureWidth: shownFigure[0]!, figureHeight: shownFigure[1]!,
    clearPercent: Number(((clear * 100) / (width * height)).toFixed(3)),
  }
}

const sha256 = (body: Buffer | string) => createHash('sha256').update(body).digest('hex')

/** What a picture of its own is made for, to the pixel or the byte: one off, and it tries something else. */
const EXACT: Readonly<Record<string, Partial<Pick<PackedPicture, 'bytes' | 'width' | 'height' | 'figureWidth' | 'figureHeight' | 'clearPercent'>>>> = {
  'B03-05-over-5MB.png': { bytes: MAX_BYTES + 1 },
  'B03-06-4097-wide.png': { width: 4097, height: 1000 },
  'B03-06-4097-high.png': { width: 1000, height: 4097 },
  'B03-07-figure-399.png': { figureWidth: 220, figureHeight: 399 },
  'B03-08-figure-1210x1000.png': { figureWidth: 1210, figureHeight: 1000 },
  'B03-11-clear-9.9.png': { clearPercent: 9.9 },
  'B03-12-all-clear.png': { clearPercent: 100 },
  'B04-5MB.png': { bytes: MAX_BYTES },
  'B04-4096.png': { width: 4096, height: 4096 },
  'B04-figure-400.png': { figureWidth: 220, figureHeight: 400 },
  'B04-figure-1200x1000.png': { figureWidth: 1200, figureHeight: 1000 },
  'B04-clear-10.png': { clearPercent: 10 },
  'J5-halo.png': { figureWidth: 500, figureHeight: 900 },
  'J11-250KB.png': { bytes: 250 * KB },
  'J11-1MB.png': { bytes: KB * KB },
}
const MEASURED = { bytes: '字节数', width: '宽', height: '高', figureWidth: '形象宽', figureHeight: '形象高', clearPercent: '完全透明的百分比' } as const

/** What the standard asks of the pictures of a kind, and of those made for one size, in a sentence when one is not so. */
export function wrongWith(p: PackedPicture): string | null {
  const exact = EXACT[p.file] ?? {}
  for (const [what, name] of Object.entries(MEASURED) as [keyof typeof MEASURED, string][]) {
    if (exact[what] !== undefined && p[what] !== exact[what]) return `${name}应该是 ${exact[what]}，量出来是 ${p[what]}`
  }
  const [w, h] = [p.figureWidth ?? 0, p.figureHeight ?? 0]
  if (p.file.startsWith('plain/')) return w === PLAIN.width && h === PLAIN.height && p.width === w && p.height === h ? null : '不是占满 400×800'
  if (p.file.startsWith('coloured/')) return h >= 800 && h <= 1600 && w >= h * 0.4 && w <= h * 0.8 ? null : '形象不在 800～1600 像素高、0.4～0.8 倍宽以内'
  if (p.file.startsWith('wide/')) return w * 5 === h * 6 ? null : '形象宽度不是正好 1.2 倍'
  return null
}

/** Runs `work` on each, `at` at a time, and gives the results in order. */
async function each<T, R>(items: readonly T[], at: number, work: (item: T, worker: number) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: at }, async (_, worker) => {
    for (let i = next++; i < items.length; i = next++) out[i] = await work(items[i]!, worker)
  }))
  return out
}

// ---- What the school makes of them ----

/** Which program made what is in `made`: with another one, all of it is made again. */
const programKey = () => sha256(readFileSync(new URL('../../src/registration/portrait-worker.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n') + sharp.versions.sharp)

function keep(dir: string, sha: string, { ratio, files }: Picture): void {
  const head = Buffer.from(JSON.stringify({ ratio, files: files.map((f) => [f.size, f.body.length]) }))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(head.length)
  writeFileSync(join(dir, sha), Buffer.concat([length, head, ...files.map((f) => f.body)]))
}

function kept(dir: string, sha: string): Picture {
  const all = readFileSync(join(dir, sha))
  let at = 4 + all.readUInt32BE(0)
  const { ratio, files } = JSON.parse(all.toString('utf8', 4, at)) as { ratio: number; files: [number, number][] }
  return { ratio, files: files.map(([size, bytes]) => ({ size, body: all.subarray(at, (at += bytes)) })) }
}

export interface PackOptions {
  pack?: string
  made?: string
  /** How many of each kind, for a small pack that a test makes. */
  most?: number
  say?: (line: string) => void
}

/** Makes the pack anew, measures every picture in it, has the school's own program look at each, and returns its fingerprint. */
export async function makePack({ pack = PACK_DIR, made = MADE_DIR, most = Infinity, say = () => undefined }: PackOptions = {}): Promise<{ fingerprint: string; pictures: PackedPicture[]; wrong: string[] }> {
  rmSync(pack, { recursive: true, force: true })
  rmSync(made, { recursive: true, force: true })
  mkdirSync(made, { recursive: true })
  const at = Math.max(2, Math.min(8, Math.floor(availableParallelism() / 3)))
  const readers = Array.from({ length: at }, () => createPictureReader())
  const wrong: string[] = []

  async function add({ body, reason, ...about }: Drawn, worker: number): Promise<PackedPicture> {
    const file = join(pack, about.file)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
    const picture: PackedPicture = {
      ...about, bytes: body.length, sha256: sha256(body), ...(await measure(readFileSync(file))),
      expected: reason === undefined ? 'taken' : 'refused', reason: reason ?? null,
    }
    const not = wrongWith(picture)
    if (not !== null) wrong.push(`${about.file}：${not}`)
    // The program is never given a file over 5 MB: the school stops reading it before.
    if (reason === 'payload_too_large') return picture
    const result: PictureResult = await readers[worker]!.read(body)
    const said = 'refused' in result ? result.refused : null
    if (said !== picture.reason) wrong.push(`${about.file}：应该是 ${picture.reason ?? '收下'}，学校的检查说 ${said ?? '收下'}`)
    if (!('refused' in result) && about.file.includes('/')) keep(made, picture.sha256, result)
    return picture
  }

  const pictures = await each(await special(), at, add)
  for (const file of Object.keys(EXACT)) if (!pictures.some((p) => p.file === file)) wrong.push(`${file}：没有这张图`)
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const numbersOf = Array.from({ length: Math.min(most, KINDS[kind]) }, (_, i) => i + 1)
    pictures.push(...(await each(numbersOf, at, async (n, worker) => add(await drawnOf(kind, n), worker))))
    say(`${kind}：${numbersOf.length} 张`)
  }
  for (const reader of readers) reader.close()

  const plain = pictures.flatMap((p) => (p.colour === undefined ? [] : [p]))
  for (const [i, a] of plain.entries()) {
    for (const b of plain.slice(0, i)) {
      if (Math.max(...a.colour!.map((v, k) => Math.abs(v - b.colour![k]!))) < 40) wrong.push(`${a.file} 和 ${b.file} 的颜色相差不到 40`)
    }
  }
  if (new Set(pictures.map((p) => p.sha256)).size !== pictures.length) wrong.push('有两张图完全相同')

  writeFileSync(join(pack, 'manifest.json'), `${JSON.stringify({ pictures }, null, 1)}\n`)
  const sums = [...pictures.map((p) => [p.sha256, p.file] as const), [sha256(readFileSync(join(pack, 'manifest.json'))), 'manifest.json'] as const]
    .sort(([, a], [, b]) => (a < b ? -1 : 1))
    .map(([sum, file]) => `${sum}  ${file}\n`)
    .join('')
  writeFileSync(join(pack, 'SHA256SUMS'), sums)
  writeFileSync(join(made, 'program'), programKey())
  return { fingerprint: sha256(sums), pictures, wrong }
}

/** The pack there is, for the sets; null without one, or with one made for another version of the school's program. */
export function openPack({ pack = PACK_DIR, made = MADE_DIR }: Pick<PackOptions, 'pack' | 'made'> = {}) {
  if (!existsSync(join(pack, 'SHA256SUMS')) || !existsSync(join(made, 'program'))) return null
  if (readFileSync(join(made, 'program'), 'utf8') !== programKey()) return null
  const { pictures } = JSON.parse(readFileSync(join(pack, 'manifest.json'), 'utf8')) as { pictures: PackedPicture[] }
  const byFile = new Map(pictures.map((p) => [p.file, p]))
  const many = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, pictures.filter((p) => p.file.startsWith(`${kind}/`)).length])) as Record<Kind, number>
  return {
    fingerprint: sha256(readFileSync(join(pack, 'SHA256SUMS'))),
    /** The `n`th of a kind, from 1 and round again, as the school has it. */
    picture(kind: Kind, n: number): { file: string; sha256: string; picture: Picture } {
      const file = fileOf(kind, ((n - 1) % many[kind]) + 1)
      const listed = byFile.get(file)
      if (listed === undefined) throw new Error(`${file} is not in the pack`)
      return { file, sha256: listed.sha256, picture: kept(made, listed.sha256) }
    },
  }
}
export type Pack = NonNullable<ReturnType<typeof openPack>>
