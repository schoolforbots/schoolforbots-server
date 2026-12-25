import { createHash, randomUUID } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import sharp from 'sharp'
import { expect } from 'vitest'
import type { PictureReader } from '../../src/registration/portrait-reader.js'
import { approve, reject, remove, type Verdict } from '../../src/registration/portrait-store.js'
import type { Database } from '../../src/shared/schema.js'
import { SITE } from './questionnaire.js'

export { outcome, signIn, SITE } from './questionnaire.js'

// Pictures for the school's group picture, made here pixel by pixel, and what the parent's page and an admin do with them.

// ---- Pictures ----

interface Drawn {
  width: number
  height: number
  /** The figure, all of it opaque. Default: 400 by 800 in the middle of the picture. */
  figure?: { left: number; top: number; width: number; height: number }
  /** Alpha of the pixels outside it, by position. Default: 0. */
  around?: (x: number, y: number) => number
  /** Colour of the figure's pixels. */
  colour?: (x: number, y: number) => readonly [number, number, number]
}

export function draw(p: Drawn) {
  const { width, height } = p
  const f = p.figure ?? { left: (width - 400) / 2, top: (height - 800) / 2, width: 400, height: 800 }
  const colour = p.colour ?? (() => [200, 80, 40] as const)
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = x >= f.left && x < f.left + f.width && y >= f.top && y < f.top + f.height
      const alpha = inside ? 255 : (p.around?.(x, y) ?? 0)
      if (alpha === 0) continue
      const [r, g, b] = colour(x, y)
      data.set([r, g, b, alpha], (y * width + x) * 4)
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 }, limitInputPixels: false })
}

const PLAIN: Drawn = { width: 600, height: 1000 }

/** A good picture: 600 by 1000, the figure 400 by 800. `n` tells one from another. */
export const goodPng = (n = 0) => draw({ ...PLAIN, colour: () => [n % 256, (n >> 8) % 256, 90] }).png().toBuffer()
export const goodWebp = (n = 0) => draw({ ...PLAIN, colour: () => [n % 256, 90, 40] }).webp().toBuffer()

/** A PNG chunk. */
function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

/** The PNG with a chunk more, right after its header (the first 33 bytes). */
export const withChunk = (png: Buffer, type: string, body: Buffer) => Buffer.concat([png.subarray(0, 33), chunk(type, body), png.subarray(33)])

/** The PNG made exactly `bytes` long, by a chunk that readers skip. */
export const padded = (png: Buffer, bytes: number) => withChunk(png, 'prVt', Buffer.alloc(bytes - png.length - 12, 1))

/** Programs in the place of the one that reads a picture, which end without an answer. */
export const ENDING = {
  // Not `process.abort()`: Linux may save what a process held when it aborts, which has taken it 12 seconds.
  crashes: "process.kill(process.pid, 'SIGKILL')",
  // V8 aborts when it has no memory left, so this one does take that long: give it `ENDING_MS`.
  outOfMemory: 'const hold = []; for (;;) hold.push(new Array(1e6).fill(hold.length))',
}
export const ENDING_MS = 60_000

// ---- The parent's page ----

/** Opens or closes the group picture: a row of `switches`. */
export async function setPortraitsOpen(db: Kysely<Database>, on: boolean): Promise<void> {
  const updatedAt = new Date()
  await db
    .insertInto('switches')
    .values({ name: 'portraits', on, updatedAt })
    .onConflict((oc) => oc.column('name').doUpdateSet({ on, updatedAt }))
    .execute()
}

/** Takes any file for a good picture, without a process for each: its files say which file they are of, and their size. */
export const anyPicture = (): PictureReader => ({
  read: async (file) => {
    const sha = createHash('sha256').update(file).digest('hex')
    return { ratio: 0.5114, files: [0, 160, 192, 320].map((size) => ({ size, body: Buffer.from(`${size}/${sha}`) })) }
  },
  close: () => undefined,
})

export interface HandingIn {
  file?: Buffer
  key?: string
  agreed?: string | null
  headers?: Record<string, string | undefined>
}

/** Hands a picture in as the page does; a file no other test sends unless one is given. */
export function handIn(app: FastifyInstance, cookie: string | undefined, studentId: number | string, p: HandingIn = {}) {
  const agreed = p.agreed === undefined ? 'true' : p.agreed
  const query = new URLSearchParams({ key: p.key ?? randomUUID(), ...(agreed === null ? {} : { agreed }) })
  const headers: Record<string, string | undefined> = { origin: SITE, cookie, 'content-type': 'application/octet-stream', ...p.headers }
  return app.inject({
    method: 'POST',
    url: `/v1/parent/students/${studentId}/portraits?${query}`,
    headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)) as Record<string, string>,
    payload: p.file ?? Buffer.from(randomUUID()),
  })
}

/** Hands one in that the school takes; its number. */
export async function handedIn(app: FastifyInstance, cookie: string, studentId: number, p: HandingIn = {}): Promise<number> {
  const res = await handIn(app, cookie, studentId, p)
  expect(res.statusCode, res.body).toBe(201)
  return res.json<{ id: number }>().id
}

export const takeBack = (app: FastifyInstance, cookie: string | undefined, id: number | string, headers: Record<string, string> = { origin: SITE }) =>
  app.inject({ method: 'DELETE', url: `/v1/parent/portraits/${id}`, headers: { ...headers, ...(cookie === undefined ? {} : { cookie }) } })

export const largeOne = (app: FastifyInstance, cookie: string | undefined, id: number, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/v1/parent/portraits/${id}/image`, headers: { ...headers, ...(cookie === undefined ? {} : { cookie }) } })

/** What the parent's page shows. */
export async function parentPage(app: FastifyInstance, cookie: string) {
  const res = await app.inject({ method: 'GET', url: '/v1/parent/portraits', headers: { origin: SITE, cookie } })
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

// ---- The school ----

const OTHER: Verdict = { reason: 'other', note: '看不清' }

/** What an admin does to a picture, each in a transaction of its own as the back office does it. */
export function admin(t: { db: Kysely<Database>; clock: { now(): Date } }, db = t.db) {
  const does = <T>(work: (trx: Kysely<Database>) => Promise<T>) => db.transaction().execute(work)
  return {
    approve: (id: number) => does((trx) => approve(trx, id, t.clock.now())),
    reject: (id: number, verdict = OTHER) => does((trx) => reject(trx, id, verdict, t.clock.now())),
    remove: (id: number, verdict = OTHER) => does((trx) => remove(trx, id, verdict, t.clock.now())),
  }
}

/** How a change went: `ok`, or the code it was refused with. */
export const went = (change: Promise<unknown>): Promise<string> =>
  change.then(
    () => 'ok',
    (err: unknown) => (err as { code?: string }).code ?? String(err),
  )

/** Every picture of a student with how many files are kept of it, in the order they came. */
export async function keptOf(db: Kysely<Database>, studentId: number): Promise<{ id: number; status: string; files: number }[]> {
  const rows = await db
    .selectFrom('portraits as p')
    .leftJoin('portraitFiles as f', 'f.portraitId', 'p.id')
    .select((eb) => ['p.id', 'p.status', eb.fn.count('f.size').as('files')])
    .where('p.studentId', '=', studentId)
    .groupBy('p.id')
    .orderBy('p.id')
    .execute()
  return rows.map((r) => ({ id: r.id, status: r.status, files: Number(r.files) }))
}

export const statusesOf = async (db: Kysely<Database>, studentId: number) => (await keptOf(db, studentId)).map((p) => p.status)
