import { writeFileSync } from 'node:fs'
import sharp, { type Sharp } from 'sharp'

// A program of its own, not a module of the service: reads one picture a parent sent and makes the four files the school
// keeps of it. `createPictureReader` runs one at a time, so a picture made to use up memory or time, or to crash the
// decoder, ends this process and not the service. It is started as it is, in development too: Node leaves out the
// types, so nothing here may need more than that, and it imports no module of ours.
//
// In: the file on stdin, its length in bytes as the only argument. Out, on stdout: the length of the JSON that follows
// (4 bytes), `WorkerAnswer` as JSON, then the files one after the other. Anything but exit code 0 is a failure of the
// school's, not of the picture.
//
// The website looks a picture over by the same numbers before it is sent; the school's answer is the one that counts.

/** Why a picture is not taken. */
export type PictureRefusal = 'format' | 'animated' | 'broken' | 'dimensions' | 'too_short' | 'too_wide' | 'not_transparent' | 'empty'

export type WorkerAnswer = { peakMb: number } & (
  | { refused: PictureRefusal }
  /** `ratio`: the figure's width over its height. `files`: in the order they follow, `size` as `portrait_files` has it. */
  | { ratio: number; files: { size: number; bytes: number }[] }
)

const MAX_SIDE = 4096
const MIN_HEIGHT = 400
/** From this alpha of 0 to 255 on, a pixel is the figure's; only 0 is wholly clear. */
const FIGURE_ALPHA = 128

/** The one for looking at, and those for the group picture: the figure's height at most, and the most bytes. */
const LARGE = { size: 0, height: 1200, bytes: 300 * 1024, qualities: [85, 70, 50, 30] }
const SMALL = [
  { size: 160, height: 160, bytes: 3276, qualities: [60, 45, 30, 18] },
  { size: 192, height: 192, bytes: 3584, qualities: [60, 45, 30, 18] },
  { size: 320, height: 320, bytes: 10_240, qualities: [60, 45, 30, 18] },
]
/** Tried in turn once no quality is small enough. */
const SHRINK = [1, 0.85, 0.7, 0.5, 0.35, 0.2]

/** How to turn a picture upright, by its EXIF orientation: degrees clockwise, then upside down, then left to right. */
const UPRIGHT: Record<number, [degrees: number, flip: boolean, flop: boolean]> = {
  2: [0, false, true],
  3: [180, false, false],
  4: [0, true, false],
  5: [90, false, true],
  6: [90, false, false],
  7: [270, false, true],
  8: [270, false, false],
}

class Refused extends Error {}
function refuse(reason: PictureRefusal): never {
  throw new Refused(reason)
}

/** Runs a step that decodes the file: what it cannot decode is a broken file. */
async function decoding<T>(step: Promise<T>): Promise<T> {
  return step.catch(() => refuse('broken'))
}

/**
 * The format and the size, from the headers alone. A PNG is walked chunk by chunk: the letters that mark an animation
 * may be in the text of a still one too.
 */
function readHeader(file: Buffer): { kind: 'png' | 'webp'; width: number; height: number } {
  if (file.length >= 33 && file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (file.toString('latin1', 12, 16) !== 'IHDR') refuse('broken')
    for (let at = 8; at + 8 <= file.length; at += 12 + file.readUInt32BE(at)) {
      const type = file.toString('latin1', at + 4, at + 8)
      if (type === 'acTL') refuse('animated')
      if (type === 'IDAT') break
    }
    return { kind: 'png', width: file.readUInt32BE(16), height: file.readUInt32BE(20) }
  }
  if (file.length >= 30 && file.toString('latin1', 0, 4) === 'RIFF' && file.toString('latin1', 8, 12) === 'WEBP') {
    const type = file.toString('latin1', 12, 16)
    if (type === 'VP8X') {
      if ((file[20]! & 2) !== 0) refuse('animated')
      return { kind: 'webp', width: file.readUIntLE(24, 3) + 1, height: file.readUIntLE(27, 3) + 1 }
    }
    if (type === 'VP8L') {
      const bits = file.readUInt32LE(21)
      return { kind: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (type === 'VP8 ') return { kind: 'webp', width: file.readUInt16LE(26) & 0x3fff, height: file.readUInt16LE(28) & 0x3fff }
    refuse('broken')
  }
  return refuse('format')
}

interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** Where the figure is, by the alpha of every pixel, once the background is found to be clear. */
async function findFigure(open: () => Sharp): Promise<{ box: Box; width: number; height: number }> {
  const { data: alpha, info } = await decoding(
    open().toColourspace('srgb').ensureAlpha().extractChannel('alpha').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true }),
  )
  const { width, height } = info
  let clear = 0
  let top = -1
  let bottom = -1
  let left = width
  let right = -1
  for (let y = 0; y < height; y++) {
    const row = y * width
    let first = -1
    let last = -1
    for (let x = 0; x < width; x++) {
      const a = alpha[row + x]!
      if (a === 0) clear++
      else if (a >= FIGURE_ALPHA) {
        if (first < 0) first = x
        last = x
      }
    }
    if (first < 0) continue
    if (top < 0) top = y
    bottom = y
    if (first < left) left = first
    if (last > right) right = last
  }
  const corners = [0, width - 1, (height - 1) * width, height * width - 1]
  if (corners.some((at) => alpha[at] !== 0) || clear * 10 < width * height) refuse('not_transparent')
  if (top < 0) refuse('empty')
  // Given back now, not whenever memory is next collected: the picture is decoded again next, which takes the most.
  const memory = alpha.buffer as ArrayBuffer & { transfer(size: number): ArrayBuffer }
  memory.transfer(0)
  return { box: { left, top, width: right - left + 1, height: bottom - top + 1 }, width, height }
}

type Raw = { data: Buffer; info: { width: number; height: number; channels: 1 | 2 | 3 | 4 } }
const rawOf = async (image: Sharp): Promise<Raw> => (await image.raw().toBuffer({ resolveWithObject: true })) as Raw
const fromRaw = (raw: Raw) => sharp(raw.data, { raw: raw.info })

/** The picture as WebP, `height` high at most and in at most `bytes`: of a lower quality, then smaller, until it fits. */
async function encode(open: () => Sharp, was: number, to: { height: number; bytes: number; qualities: number[] }): Promise<Buffer> {
  for (const shrink of SHRINK) {
    const height = Math.round(Math.min(was, to.height) * shrink)
    for (const quality of to.qualities) {
      const image = height < was ? open().resize({ height }) : open()
      const large = to === LARGE
      const out = await image.webp({ quality, alphaQuality: large ? 90 : quality, effort: large ? 4 : 6 }).toBuffer()
      if (out.length <= to.bytes) return out
    }
  }
  throw new Error('no size is small enough')
}

async function read(file: Buffer): Promise<{ ratio: number; files: { size: number; body: Buffer }[] }> {
  const header = readHeader(file)
  if (header.width > MAX_SIDE || header.height > MAX_SIDE) refuse('dimensions')
  const open = () => sharp(file, { limitInputPixels: MAX_SIDE * MAX_SIDE })
  const meta = await decoding(open().metadata())
  if ((meta.pages ?? 1) > 1) refuse('animated')
  if (meta.width > MAX_SIDE || meta.height > MAX_SIDE) refuse('dimensions')
  if (!meta.hasAlpha) refuse('not_transparent')

  const { box, width, height } = await findFigure(open)
  // Browsers turn a PNG by its EXIF orientation and leave a WebP as it is.
  const orientation = header.kind === 'png' ? (meta.orientation ?? 1) : 1
  const sideways = orientation >= 5
  const figure = sideways ? { width: box.height, height: box.width } : { width: box.width, height: box.height }
  if (figure.height < MIN_HEIGHT) refuse('too_short')
  if (figure.width * 10 > figure.height * 12) refuse('too_wide')

  // Down to raw pixels of the large one's size first: the decoder's full frames are gone before an encoder starts.
  const scale = LARGE.height / figure.height
  let raw: Raw
  if (header.kind === 'webp' && scale < 1) {
    // A WebP is scaled while it is decoded, so there is never a second full frame.
    const whole = { width: Math.round(width * scale), height: Math.round(height * scale) }
    const left = Math.min(whole.width - 1, Math.floor(box.left * scale))
    const top = Math.min(whole.height - 1, Math.floor(box.top * scale))
    const right = Math.min(whole.width, Math.ceil((box.left + box.width) * scale))
    const bottom = Math.min(whole.height, Math.ceil((box.top + box.height) * scale))
    raw = await decoding(
      rawOf(open().resize({ ...whole, fit: 'fill' }).extract({ left, top, width: right - left, height: bottom - top })),
    )
  } else {
    raw = await decoding(
      rawOf(
        open()
          .toColourspace('srgb')
          .extract(box)
          .resize({ [sideways ? 'width' : 'height']: LARGE.height, withoutEnlargement: true }),
      ),
    )
  }
  const turn = UPRIGHT[orientation]
  if (turn !== undefined) {
    const [degrees, flip, flop] = turn
    if (degrees !== 0) raw = await rawOf(fromRaw(raw).rotate(degrees))
    if (flip || flop) raw = await rawOf(fromRaw(raw).flip(flip).flop(flop))
  }

  const large = await encode(() => fromRaw(raw), raw.info.height, LARGE)
  const files = [{ size: LARGE.size, body: large }]
  const { height: largeHeight } = await sharp(large).metadata()
  for (const small of SMALL) files.push({ size: small.size, body: await encode(() => sharp(large), largeHeight, small) })
  return { ratio: Number((figure.width / figure.height).toFixed(4)), files }
}

/** Under memory pressure the system ends this process first, never the service. (Linux only.) */
try {
  writeFileSync('/proc/self/oom_score_adj', '1000')
} catch {
  // Not Linux.
}
sharp.cache(false)
sharp.concurrency(1)
// Whatever a file says it is, no other decoder is ever asked.
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: ['VipsForeignLoadPngBuffer', 'VipsForeignLoadWebpBuffer'] })

const file = Buffer.allocUnsafe(Number(process.argv[2]))
let filled = 0
for await (const chunk of process.stdin as AsyncIterable<Buffer>) filled += chunk.copy(file, filled)
if (filled !== file.length) throw new Error('the file did not come whole')

const made = await read(file).catch((err: unknown) => {
  if (err instanceof Refused) return { refused: err.message as PictureRefusal }
  throw err
})
const bodies = 'files' in made ? made.files.map((f) => f.body) : []
const peakMb = Math.round(process.resourceUsage().maxRSS / 1024)
const answer: WorkerAnswer =
  'files' in made
    ? { peakMb, ratio: made.ratio, files: made.files.map((f) => ({ size: f.size, bytes: f.body.length })) }
    : { peakMb, refused: made.refused }
const json = Buffer.from(JSON.stringify(answer))
const length = Buffer.alloc(4)
length.writeUInt32BE(json.length)
process.stdout.write(Buffer.concat([length, json, ...bodies]))
