import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import sharp, { type Sharp } from 'sharp'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { createPictureReader, type Picture, type PictureReader } from '../../src/registration/portrait-reader.js'
import { draw, goodPng, goodWebp, padded, withChunk } from '../helpers/portraits.js'

// What the school makes of a picture a parent hands in, and which it does not take, by the very program that reads them
// (portrait-worker.ts); and that whatever happens to that program happens to it alone.

const MB5 = 5 * 1024 * 1024

let reader: PictureReader
beforeAll(() => {
  reader = createPictureReader()
})
afterAll(() => reader.close())

async function taken(file: Buffer): Promise<Picture> {
  const result = await reader.read(file)
  expect(result).not.toHaveProperty('refused')
  return result as Picture
}
const refusal = async (file: Buffer) => ((await reader.read(file)) as { refused?: string }).refused

/** Each file kept: its size in `portrait_files`, and its pixels. */
const looked = (picture: Picture) =>
  Promise.all(
    picture.files.map(async ({ size, body }) => {
      const { data, info } = await sharp(body).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      const at = (x: number, y: number) => {
        const from = (Math.floor(y * (info.height - 1)) * info.width + Math.floor(x * (info.width - 1))) * 4
        return [...data.subarray(from, from + 4)]
      }
      return { size, bytes: body.length, format: (await sharp(body).metadata()).format, width: info.width, height: info.height, at }
    }),
  )

/** Pixels no encoder makes small. */
const noise = (x: number, y: number) => {
  const n = Math.imul(x * 73_856_093 ^ y * 19_349_663, 2_654_435_761) >>> 0
  return [n & 255, (n >> 8) & 255, (n >> 16) & 255] as const
}

describe('a good picture', () => {
  test.each([
    ['PNG', goodPng],
    ['WebP', goodWebp],
  ])('%s: four WebP files, of the figure alone, each small enough', async (_name, make) => {
    const picture = await taken(await make())
    expect(picture.ratio).toBe(0.5)
    const files = await looked(picture)
    expect(files.map((f) => [f.size, f.format, f.width, f.height])).toEqual([
      [0, 'webp', 400, 800],
      [160, 'webp', 80, 160],
      [192, 'webp', 96, 192],
      [320, 'webp', 160, 320],
    ])
    for (const file of files) expect(file.at(0, 0)[3]).toBeGreaterThan(200)
  })

  test.each([
    ['png', { width: 1600, height: 2600, figure: { left: 100, top: 100, width: 1200, height: 2400 } }],
    ['webp', { width: 1600, height: 2600, figure: { left: 100, top: 100, width: 1200, height: 2400 } }],
  ] as const)('a large %s of noise is made smaller until it fits', async (format, drawn) => {
    // As a WebP it is made with loss, or it would be more than may be sent.
    const image = draw({ ...drawn, colour: noise })
    const file = await (format === 'png' ? image.png() : image.webp({ quality: 80 })).toBuffer()
    const caps = [300 * 1024, 3276, 3584, 10_240]
    const files = await looked(await taken(file))
    for (const [i, f] of files.entries()) {
      expect(f.bytes, String(f.size)).toBeLessThanOrEqual(caps[i]!)
      expect(f.height).toBeLessThanOrEqual(f.size === 0 ? 1202 : f.size)
      expect(Math.abs(f.width / f.height - 0.5)).toBeLessThan(0.03)
    }
  })

  test.each([
    ['of one colour, by its palette', () => draw({ width: 600, height: 1000 }).png({ palette: true })],
    ['in grey', () => draw({ width: 600, height: 1000, colour: () => [90, 90, 90] }).toColourspace('b-w').png()],
    ['of 16 bits, interlaced', () => draw({ width: 600, height: 1000 }).toColourspace('rgb16').png({ progressive: true })],
    ['without loss', () => draw({ width: 600, height: 1000 }).webp({ lossless: true })],
  ])('%s', async (_name, make) => {
    const files = await looked(await taken(await make().toBuffer()))
    expect(files.map((f) => [f.width, f.height])).toEqual([[400, 800], [80, 160], [96, 192], [160, 320]])
    expect(files[0]!.at(0.5, 0.5)[3]).toBe(255)
  })

  test('the letters that mark an animation, in the text of a still PNG', async () => {
    await taken(withChunk(await goodPng(), 'tEXt', Buffer.from('Comment\0acTL and ANIM')))
  })

  test('what is fainter than half is left out of the figure, and not cut off inside it', async () => {
    // A glow of alpha 127 around the figure, and one of 128 that belongs to it.
    const around = (alpha: number) => (x: number, y: number) => (x >= 80 && x < 520 && y >= 80 && y < 920 ? alpha : 0)
    expect((await looked(await taken(await draw({ width: 600, height: 1000, around: around(127) }).png().toBuffer())))[0]).toMatchObject({ width: 400, height: 800 })
    expect((await looked(await taken(await draw({ width: 600, height: 1000, around: around(128) }).png().toBuffer())))[0]).toMatchObject({ width: 440, height: 840 })
  })
})

describe('just good enough', () => {
  test.each([
    ['exactly 5 MB', async () => padded(await goodPng(), MB5)],
    ['4096 pixels a side, PNG', () => draw({ width: 4096, height: 4096 }).png().toBuffer()],
    ['4096 pixels a side, WebP', () => draw({ width: 4096, height: 4096 }).webp().toBuffer()],
    [
      '4096 pixels a side, nearly all of it the figure, in an interlaced PNG of 16 bits',
      () => draw({ width: 4096, height: 4096, figure: { left: 98, top: 198, width: 3900, height: 3700 } }).toColourspace('rgb16').png({ progressive: true }).toBuffer(),
    ],
    ['a figure 400 pixels high', () => draw({ width: 600, height: 600, figure: { left: 200, top: 100, width: 200, height: 400 } }).png().toBuffer()],
    ['a figure 1000 high and 1200 wide', () => draw({ width: 1400, height: 1200, figure: { left: 100, top: 100, width: 1200, height: 1000 } }).png().toBuffer()],
    // 1000 by 1000 less the figure's 900 by 1000: exactly a tenth clear.
    ['exactly a tenth clear', () => draw({ width: 1000, height: 1000, figure: { left: 50, top: 0, width: 900, height: 1000 } }).png().toBuffer()],
  ])('%s', async (_name, make) => {
    const file = await make()
    expect(file.length).toBeLessThanOrEqual(MB5)
    await taken(file)
  })
})

describe('not taken', () => {
  const jpeg = () => draw({ width: 600, height: 1000 }).jpeg().toBuffer()
  const frames = () => {
    const [width, height] = [600, 1000]
    const still = Buffer.alloc(width * height * 2 * 4)
    for (let i = 0; i < still.length; i += 4) if ((i / 4) % width > 100 && (i / 4) % width < 500) still.set([(i / 4 / width) % 256, 80, 40, 255], i)
    return sharp(still, { raw: { width, height: height * 2, channels: 4, pageHeight: height } })
  }
  const clearShare = (clearColumns: number) =>
    // Columns of the figure over the whole height; the clear ones on both sides hold the corners.
    draw({ width: 1000, height: 1000, figure: { left: Math.floor(clearColumns / 2), top: 0, width: 1000 - clearColumns, height: 1000 } })

  test.each([
    ['a JPEG, whatever its name says', 'format', jpeg],
    ['an SVG', 'format', async () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1000"><rect x="100" y="100" width="400" height="800"/></svg>')],
    ['a GIF that moves', 'format', () => frames().gif().toBuffer()],
    ['a PNG that moves', 'animated', async () => withChunk(await goodPng(), 'acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]))],
    ['a WebP that moves', 'animated', () => frames().webp({ delay: [100, 100], loop: 0 }).toBuffer()],
    ['4097 wide', 'dimensions', () => draw({ width: 4097, height: 1000 }).png().toBuffer()],
    ['4097 high', 'dimensions', () => draw({ width: 600, height: 4097 }).webp().toBuffer()],
    ['a figure 399 pixels high', 'too_short', () => draw({ width: 600, height: 600, figure: { left: 200, top: 100, width: 200, height: 399 } }).png().toBuffer()],
    ['a figure 1000 high and 1210 wide', 'too_wide', () => draw({ width: 1400, height: 1200, figure: { left: 95, top: 100, width: 1210, height: 1000 } }).png().toBuffer()],
    ['no clear background', 'not_transparent', () => draw({ width: 600, height: 1000, around: () => 255 }).png().toBuffer()],
    ['no alpha at all', 'not_transparent', () => draw({ width: 600, height: 1000 }).flatten({ background: '#fff' }).png().toBuffer()],
    ['one corner that is not clear', 'not_transparent', () => draw({ width: 600, height: 1000, around: (x, y) => (x === 599 && y === 999 ? 1 : 0) }).png().toBuffer()],
    ['9.9% clear', 'not_transparent', () => clearShare(99).png().toBuffer()],
    ['nothing but clear pixels', 'empty', () => draw({ width: 600, height: 1000, figure: { left: 0, top: 0, width: 0, height: 0 } }).png().toBuffer()],
    ['cut short', 'broken', async () => (await goodPng()).subarray(0, 1500)],
    ['cut short, WebP', 'broken', async () => (await goodWebp()).subarray(0, 300)],
    ['a PNG of rubbish', 'broken', async () => Buffer.concat([(await goodPng()).subarray(0, 41), Buffer.alloc(4000, 7)])],
    ['nothing', 'format', async () => Buffer.alloc(0)],
  ])('%s: %s', async (_name, reason, make) => {
    expect(await refusal(await make())).toBe(reason)
  })

  test('a size its header lies about is not decoded', async () => {
    const png = Buffer.from(await goodPng())
    png.writeUInt32BE(100_000, 16)
    expect(await refusal(png)).toBe('dimensions')
  })
})

test('what a camera or a program wrote into the file is in none of the four', async () => {
  const exif = { IFD0: { Artist: 'SecretArtist', Copyright: 'SecretCopyright' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '31/1 14/1 2468/100' } }
  for (const image of [draw({ width: 600, height: 1000 }).png(), draw({ width: 600, height: 1000 }).webp()]) {
    const file = await image.withExif(exif).toBuffer()
    // It is there to be found.
    expect(file.includes('SecretArtist')).toBe(true)
    expect((await sharp(file).metadata()).exif).toBeDefined()
    for (const { body } of (await taken(file)).files) {
      for (const word of ['SecretArtist', 'SecretCopyright', 'Exif', 'EXIF', 'XMP ', 'ICCP']) expect(body.includes(word), word).toBe(false)
      expect((await sharp(body).metadata()).exif).toBeUndefined()
    }
  }
})

describe('turned by its EXIF orientation', () => {
  // As it is seen: 400 by 800, red above, blue below on the left, green below on the right.
  const RED = [220, 30, 30] as const
  const BLUE = [30, 30, 220] as const
  const GREEN = [30, 200, 30] as const
  const upright = () => draw({ width: 600, height: 1000, colour: (x, y) => (y < 500 ? RED : x < 300 ? BLUE : GREEN) }).png().toBuffer()
  /**
   * How to get from `upright` to the pixels in a file of each orientation, in steps: sharp turns before it flips,
   * whatever the order it is told in.
   */
  const STORED: Record<number, ((image: Sharp) => Sharp)[]> = {
    1: [],
    2: [(i) => i.flop()],
    3: [(i) => i.rotate(180)],
    4: [(i) => i.flip()],
    5: [(i) => i.rotate(270), (i) => i.flip()],
    6: [(i) => i.rotate(270)],
    7: [(i) => i.rotate(90), (i) => i.flip()],
    8: [(i) => i.rotate(90)],
  }
  const near = (pixel: number[], colour: readonly number[]) => colour.every((c, i) => Math.abs(pixel[i]! - c) < 60)

  async function stored(orientation: number): Promise<Buffer> {
    let file = await upright()
    for (const step of STORED[orientation]!) file = await step(sharp(file)).png().toBuffer()
    return sharp(file).withMetadata({ orientation }).png().toBuffer()
  }

  test.each([1, 2, 3, 4, 5, 6, 7, 8])('a PNG of orientation %i is upright in every file', async (orientation) => {
    const file = await stored(orientation)
    // sharp's own reading of the orientation agrees that this is how it is seen.
    const seen = await sharp(file).autoOrient().raw().toBuffer({ resolveWithObject: true })
    expect([seen.info.width, seen.info.height]).toEqual([600, 1000])

    const picture = await taken(file)
    expect(picture.ratio).toBe(0.5)
    for (const f of await looked(picture)) {
      expect(f.width / f.height).toBeCloseTo(0.5, 1)
      expect(near(f.at(0.5, 0.2), RED), `${f.size} above`).toBe(true)
      expect(near(f.at(0.2, 0.8), BLUE), `${f.size} below left`).toBe(true)
      expect(near(f.at(0.8, 0.8), GREEN), `${f.size} below right`).toBe(true)
    }
  })

  test('the figure is measured as it is seen', async () => {
    const lying = draw({ width: 1000, height: 600, figure: { left: 100, top: 100, width: 800, height: 390 } })
    // 390 high as stored, 800 once turned.
    expect(await refusal(await lying.clone().png().toBuffer())).toBe('too_short')
    expect((await taken(await lying.clone().withMetadata({ orientation: 6 }).png().toBuffer())).ratio).toBe(0.4875)
  })

  test('a WebP is left as it is, as browsers do', async () => {
    const file = await draw({ width: 600, height: 1000 }).withMetadata({ orientation: 6 }).webp().toBuffer()
    expect((await sharp(file).metadata()).orientation).toBe(6)
    expect((await taken(file)).ratio).toBe(0.5)
  })
})

describe('the process that reads them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portrait-worker-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  let mine: PictureReader | undefined
  afterEach(() => mine?.close())

  /** A program in the worker's place. */
  function program(source: string): URL {
    const file = join(dir, `${Math.random().toString(36).slice(2)}.mjs`)
    writeFileSync(file, source)
    return pathToFileURL(file)
  }

  test.each([
    ['runs out of memory', 'const hold = []; for (;;) hold.push(new Array(1e6).fill(hold.length))', /ended with/],
    ['crashes', 'process.abort()', /ended with/],
    ['hangs', 'setInterval(() => {}, 1000)', /too long/],
    ['does not stop talking', "const a = Buffer.alloc(65536); const go = () => process.stdout.write(a, go); go()", /too long/],
    ['says something else', "process.stdout.write('hello')", /could not be read/],
  ])('one that %s is no answer, and the next picture is read', async (_name, source, why) => {
    const bad = createPictureReader({ worker: program(source), workMs: source.includes('hold') ? 15_000 : 1500 })
    await expect(bad.read(await goodPng())).rejects.toThrow(why)
    // Its turn is over: another one gets to run, and fails the same way rather than wait for ever.
    await expect(bad.read(await goodPng())).rejects.toThrow(why)
    bad.close()
  })

  test('one at a time, in the order they came; one whose turn does not come is turned away', async () => {
    // Takes 400 ms, then turns the picture away with the time it began and ended.
    const slow = program(`
      const from = Date.now(); process.stdin.resume()
      setTimeout(() => { const json = Buffer.from(JSON.stringify({ peakMb: 1, refused: from + '-' + Date.now() })); const n = Buffer.alloc(4); n.writeUInt32BE(json.length); process.stdout.write(Buffer.concat([n, json]), () => process.exit(0)) }, 400)`)
    mine = createPictureReader({ worker: slow, waitMs: 60_000 })
    const file = Buffer.from('x')
    const times = (await Promise.all([1, 2, 3].map(() => mine!.read(file)))).map((r) => (r as { refused: string }).refused.split('-').map(Number))
    expect(times[1]![0]).toBeGreaterThanOrEqual(times[0]![1]!)
    expect(times[2]![0]).toBeGreaterThanOrEqual(times[1]![1]!)

    const impatient = createPictureReader({ worker: slow, waitMs: 100 })
    const [first, second] = await Promise.allSettled([impatient.read(file), impatient.read(file)])
    expect(first.status).toBe('fulfilled')
    expect(second).toMatchObject({ status: 'rejected', reason: { name: 'PictureUnread', message: expect.stringMatching(/turn/) } })
    impatient.close()
  })

  test('closing ends the one being read and the ones waiting', async () => {
    mine = createPictureReader({ worker: program('setInterval(() => {}, 1000)') })
    const all = Promise.allSettled([mine.read(Buffer.from('x')), mine.read(Buffer.from('y'))])
    await new Promise((r) => setTimeout(r, 200))
    mine.close()
    expect((await all).map((r) => r.status)).toEqual(['rejected', 'rejected'])
    await expect(mine.read(Buffer.from('z'))).rejects.toThrow(/stopping/)
  })
})
