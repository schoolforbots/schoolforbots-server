import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Static } from 'typebox'
import { Type } from 'typebox'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import type { SchoolCrowd } from '../protocol/registration/portraits.js'
import { ApiError } from '../shared/errors.js'
import type { RegistrationDeps } from './app.js'
import { arePortraitsOpen, visiblePortraits } from './portrait-store.js'

// The school's group picture (大合照) on the website's home page: the students whose parent handed in a picture that the
// school approved (portraits.ts), as they are now. Nobody has to tell it of a change: who has left, chose to be anonymous,
// was renamed or had their picture taken off is found when it is next read, `CROWD_TTL_MS` later at most.
//
// It says who is in it and nothing about them: not the parent, the email or the class, nor that somebody is suspended.

/** How long it is kept before it is read again. */
export const CROWD_TTL_MS = 10_000
/** With fewer there is no group picture. */
export const CROWD_MIN = 6
export const CROWD_MAX = 300
/** For how many each size of the pictures is made. */
const SIZES = [
  { size: 320, upTo: 30 },
  { size: 192, upTo: 120 },
  { size: 160, upTo: CROWD_MAX },
] as const

/** A picture's address may be asked for this often from one address, ten times the most there are to see. */
const PICTURES_PER_MINUTE = 3000

interface Snapshot {
  count: number
  plain: Buffer
  gzip: Buffer
  brotli: Buffer
  /** Every size of every picture in it, by `{token}/{size}`: a page that read it for fewer students asks for a larger one. */
  pictures: ReadonlyMap<string, Buffer>
}

export interface Crowd {
  /** As it is now, read from the database once however many ask. */
  now(): Promise<Snapshot>
}

export function createCrowd({ db, clock }: Pick<RegistrationDeps, 'db' | 'clock'>): Crowd {
  let kept: { at: number; snapshot: Promise<Snapshot> } | null = null
  let pictures: ReadonlyMap<string, Buffer> = new Map()

  async function read(at: Date): Promise<Snapshot> {
    // One view of the database, so a picture is not listed whose files are gone by the time they are read.
    const { rows, next } = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const rows = (await arePortraitsOpen(trx))
          ? await visiblePortraits(trx)
              .select(['p.id', 'p.token', 'p.ratio', 's.id as studentId', 's.aiName'])
              .orderBy('p.reviewedAt', 'desc')
              .orderBy('p.id', 'desc')
              .execute()
          : []
        const next = new Map<string, Buffer>()
        const missing: { id: number; token: string }[] = []
        for (const { id, token } of rows.length < CROWD_MIN ? [] : rows.slice(0, CROWD_MAX)) {
          const had = SIZES.map(({ size }) => [`${token}/${size}`, pictures.get(`${token}/${size}`)] as const)
          for (const [name, body] of had) if (body !== undefined) next.set(name, body)
          if (had.some(([, body]) => body === undefined)) missing.push({ id, token: token! })
        }
        if (missing.length > 0) {
          const tokens = new Map(missing.map((m) => [m.id, m.token]))
          const files = await trx
            .selectFrom('portraitFiles')
            .select(['portraitId', 'size', 'body'])
            .where('portraitId', 'in', [...tokens.keys()])
            .where('size', 'in', SIZES.map((s) => s.size))
            .execute()
          for (const f of files) next.set(`${tokens.get(f.portraitId)}/${f.size}`, f.body)
        }
        return { rows, next }
      })
    pictures = next

    const first = rows.length < CROWD_MIN ? [] : rows.slice(0, CROWD_MAX)
    const crowd: Static<typeof SchoolCrowd> = {
      generatedAt: at.toISOString(),
      more: rows.length < CROWD_MIN ? 0 : rows.length - first.length,
      size: SIZES.find((s) => first.length <= s.upTo)!.size,
      students: first.map((r) => ({ studentId: r.studentId, aiName: r.aiName, image: r.token!, ratio: r.ratio })),
    }
    const plain = Buffer.from(JSON.stringify(crowd))
    return { count: first.length, plain, gzip: gzipSync(plain), brotli: brotliCompressSync(plain), pictures: next }
  }

  return {
    now() {
      const at = clock.now()
      if (kept === null || Math.abs(at.getTime() - kept.at) >= CROWD_TTL_MS) {
        const snapshot = read(at)
        const mine = { at: at.getTime(), snapshot }
        kept = mine
        // A failed read is not kept: the next request reads again.
        snapshot.catch(() => {
          if (kept === mine) kept = null
        })
      }
      return kept.snapshot
    },
  }
}

export function crowdRoutes(crowd: Crowd): FastifyPluginAsyncTypebox {
  return async (app) => {
    // Any site's web page may read this, as it may the calendar: see `schoolRoutes`.
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
    })

    app.get('/v1/school/crowd', async (request, reply) => {
      const { plain, gzip, brotli } = await crowd.now()
      reply.header('cache-control', 'no-cache').header('vary', 'Accept-Encoding').type('application/json; charset=utf-8')
      const takes = encodingsOf(request.headers['accept-encoding'])
      if (takes.has('br')) return reply.header('content-encoding', 'br').send(brotli)
      if (takes.has('gzip')) return reply.header('content-encoding', 'gzip').send(gzip)
      return reply.send(plain)
    })

    // Only the pictures in the group picture now: any other address, of one taken off a moment ago too, finds nothing.
    app.get(
      '/v1/school/crowd/:token/:size.webp',
      {
        schema: { params: Type.Object({ token: Type.String(), size: Type.String() }) },
        config: { rateLimit: { max: PICTURES_PER_MINUTE, timeWindow: '1 minute' } },
      },
      async (request, reply) => {
        const { pictures } = await crowd.now()
        const body = pictures.get(`${request.params.token}/${request.params.size}`)
        if (body === undefined) throw new ApiError(404, 'not_found')
        return reply
          .header('cache-control', 'private, max-age=300')
          .header('x-content-type-options', 'nosniff')
          .type('image/webp')
          .send(body)
      },
    )
  }
}

/** Whether a request is for one of the pictures: a page asks for up to 300, so none is written to the log. */
export const isCrowdPicture = (url: string) => url.startsWith('/v1/school/crowd/')

/** The encodings an `Accept-Encoding` takes, without the ones it gives a weight of 0. */
function encodingsOf(header: string | string[] | undefined): Set<string> {
  const takes = new Set<string>()
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase())
    if (!params.some((p) => /^q=0(\.0*)?$/.test(p))) takes.add(name!)
  }
  return takes
}
