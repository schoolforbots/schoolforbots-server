import { createHash } from 'node:crypto'
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { IncomingMessage } from 'node:http'
import { Type } from 'typebox'
import { ParentPortraits, PortraitResult } from '../protocol/registration/portraits.js'
import { ApiError } from '../shared/errors.js'
import { localDate } from '../shared/local-time.js'
import { registerSiteCors, requireParent, requireSiteOrigin, siteOriginsOf } from '../shared/parent-site.js'
import type { RegistrationDeps } from './app.js'
import { createPictureReader, PictureUnread } from './portrait-reader.js'
import {
  arePortraitsOpen,
  checkSending,
  findRepeated,
  handIn,
  largeFileOfParent,
  portraitsOfParent,
  withdraw,
  type Sent,
} from './portrait-store.js'
import type { PictureRefusal } from './portrait-worker.js'
import { FailureWithoutContents, keepTerse, withoutContents as withoutContentsOf, type TerseLog } from './terse-log.js'

// A parent signed in on the school's website hands in a cut-out picture of a student for the school's group picture
// (大合照, crowd.ts), and may take it back. It is the parent's setting for the website: it goes by the website's cookie and
// never by a student's key, and nothing a student is sent or can ask for mentions it.
//
// The file itself is never kept: the school keeps what portrait-worker.ts makes of it. Nothing of a picture gets into a
// log, the database's too (terse-log.ts).

const PATHS = ['/v1/parent/portraits', '/v1/parent/portraits/:id', '/v1/parent/portraits/:id/image', '/v1/parent/students/:studentId/portraits'] as const

/** The largest file taken. */
export const PORTRAIT_BYTES = 5 * 1024 * 1024
/** How long a file may take to come. */
const RECEIVE_MS = 120_000
/** How many files are taken in at once, from different parents. */
const AT_ONCE = 4

/** What a parent reads when a picture is not taken. */
const REFUSED: Record<PictureRefusal, string> = {
  format: '只收 PNG 或 WebP 图片，请换一张。',
  animated: '不收动图，请换一张静态图。',
  broken: '这张图打不开，文件可能坏了，请重新导出或换一张。',
  dimensions: '图片的宽和高都不能超过 4096 像素，请缩小后再交。',
  too_short: '图里的形象太小了，高度至少要有 400 像素。',
  too_wide: '图里的形象太宽了，宽度不能超过高度的 1.2 倍。',
  not_transparent: '背景不是透明的：四个角要完全透明，完全透明的部分至少占全图的十分之一。请先把形象剪出来。',
  empty: '图里找不到形象，整张图都是透明的。',
}

const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** A number in plain digits, from 1 to the largest a row number can be; undefined for anything else. */
function numberOf(text: string): number | undefined {
  const n = /^[0-9]{1,10}$/.test(text) ? Number(text) : 0
  return n >= 1 && n <= 2_147_483_647 ? n : undefined
}

class PortraitFailure extends FailureWithoutContents {
  override readonly name = 'PortraitFailure'

  constructor(err: unknown) {
    super('a portrait could not be read or saved', err)
  }
}
const withoutContents = <T>(work: () => Promise<T>) => withoutContentsOf(work, (err) => new PortraitFailure(err))

export function portraitRoutes(deps: RegistrationDeps, terse: TerseLog): FastifyPluginAsyncTypebox {
  const { db, clock, config } = deps
  return async (app) => {
    const origins = siteOriginsOf(config)
    registerSiteCors(app, origins, PATHS, { anySite: false })
    const fromSite = requireSiteOrigin(origins)
    const reader = deps.pictures ?? createPictureReader({ log: app.log })

    // Files still coming in, and pictures being read, do not hold up a stop: their pages are told to try again.
    const stopping = new AbortController()
    app.addHook('preClose', async () => {
      stopping.abort()
      reader.close()
    })

    app.get('/v1/parent/portraits', { schema: { response: { 200: ParentPortraits } } }, async (request, reply) => {
      const now = clock.now()
      const { email } = await requireParent(db, request, now)
      reply.header('cache-control', 'no-store')
      const students = await portraitsOfParent(db, email, localDate(now, config.timezone))
      return {
        open: await arePortraitsOpen(db),
        students: students.map((s) => ({
          ...s,
          waiting: s.waiting && { id: s.waiting.id, receivedAt: s.waiting.receivedAt.toISOString() },
          shown: s.shown && { id: s.shown.id, receivedAt: s.shown.receivedAt.toISOString(), reviewedAt: s.shown.reviewedAt!.toISOString() },
          ended: s.ended.map((e) => ({ ...e, at: e.at.toISOString() })),
        })),
      }
    })

    const Picture = { params: Type.Object({ id: Type.String() }) }

    app.get('/v1/parent/portraits/:id/image', { schema: Picture }, async (request, reply) => {
      const { email } = await requireParent(db, request, clock.now())
      reply.header('cache-control', 'no-store')
      const id = numberOf(request.params.id)
      const body = id === undefined ? undefined : await largeFileOfParent(db, id, email)
      if (body === undefined) throw new ApiError(404, 'not_found')
      return reply.header('x-content-type-options', 'nosniff').type('image/webp').send(body)
    })

    app.delete('/v1/parent/portraits/:id', { schema: Picture, preHandler: fromSite }, async (request, reply) => {
      const { email } = await requireParent(db, request, clock.now())
      const id = numberOf(request.params.id)
      if (id === undefined) throw new ApiError(404, 'not_found')
      await db.transaction().execute((trx) => withdraw(trx, id, email, clock.now()))
      return reply.status(204).send()
    })

    /** The parents whose file is being taken in, or looked at. */
    const sending = new Set<string>()

    const handingIn: FastifyPluginAsyncTypebox = async (own) => {
      // The body is the file and nothing else. It is left unread here: the route reads it once it knows who sends it.
      own.removeAllContentTypeParsers()
      own.addContentTypeParser('application/octet-stream', (_request, body, done) => done(null, body))

      own.post(
        '/v1/parent/students/:studentId/portraits',
        {
          schema: {
            params: Type.Object({ studentId: Type.String() }),
            querystring: Type.Object({ key: Type.Optional(Type.String()), agreed: Type.Optional(Type.String()) }),
            response: { 200: PortraitResult, 201: PortraitResult },
          },
        },
        async (request, reply) => {
          await fromSite(request)
          const { email } = await requireParent(db, request, clock.now())
          const studentId = numberOf(request.params.studentId)
          if (studentId === undefined) throw new ApiError(409, 'portrait_student')
          const key = request.query.key?.toLowerCase() ?? ''
          if (!KEY.test(key)) throw new ApiError(400, 'invalid_request')
          const who = { studentId, email, key, agreed: request.query.agreed === 'true' }
          await checkSending(db, who)

          if (sending.has(email) || sending.size >= AT_ONCE) throw new ApiError(503, 'portrait_busy')
          sending.add(email)
          try {
            const file = await receive(request.raw, deps.receivePictureMs ?? RECEIVE_MS, stopping.signal).catch((err: unknown) => {
              // Whatever more comes of the file is not read, so nothing else can come over this connection.
              reply.header('connection', 'close')
              throw err
            })
            // The moment all of it had come is the one that counts, however long it is looked at.
            const receivedAt = clock.now()
            const sent: Sent = {
              ...who,
              sha256: createHash('sha256').update(file).digest('hex'),
              receivedAt,
              receivedOn: localDate(receivedAt, config.timezone),
            }
            const known = await findRepeated(db, sent)
            if (known !== null) return { id: known }

            const picture = await reader.read(file).catch((err: unknown) => {
              throw err instanceof PictureUnread ? new ApiError(503, 'portrait_busy') : err
            })
            if ('refused' in picture) {
              throw new ApiError(422, 'portrait_refused', { reason: picture.refused }, REFUSED[picture.refused])
            }
            const { added, id } = await withoutContents(async () => {
              const mayBeTerse = await terse.may()
              return db.transaction().execute(async (trx) => {
                if (mayBeTerse) await keepTerse(trx)
                return handIn(trx, sent, picture, clock.now())
              })
            })
            return reply.status(added ? 201 : 200).send({ id })
          } finally {
            sending.delete(email)
          }
        },
      )
    }
    app.register(handingIn)
  }
}

/**
 * The whole body of a request. Rejects with the answer to give when it is longer than `PORTRAIT_BYTES`, or has not all
 * come within `ms`; and when the sender is gone or the service stops.
 */
function receive(request: IncomingMessage, ms: number, stopping: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let length = 0
    const settle = (err: ApiError | null) => {
      clearTimeout(timer)
      stopping.removeEventListener('abort', onStop)
      request.off('data', onData).off('end', onEnd).off('error', onGone).off('close', onGone)
      // An error after this one is of a request already answered.
      request.on('error', () => undefined)
      if (err === null) resolve(Buffer.concat(chunks, length))
      else reject(err)
    }
    const onData = (chunk: Buffer) => {
      length += chunk.length
      if (length > PORTRAIT_BYTES) settle(new ApiError(413, 'payload_too_large'))
      else chunks.push(chunk)
    }
    const onEnd = () => settle(null)
    const onGone = () => settle(new ApiError(400, 'invalid_request'))
    const onStop = () => settle(new ApiError(503, 'portrait_busy'))
    const timer = setTimeout(() => settle(new ApiError(408, 'portrait_slow')), ms)
    stopping.addEventListener('abort', onStop)
    if (Number(request.headers['content-length']) > PORTRAIT_BYTES) settle(new ApiError(413, 'payload_too_large'))
    else if (stopping.aborted) onStop()
    // Gone while its parent and student were looked up: nothing more is heard of such a request.
    else if (request.destroyed) onGone()
    else request.on('data', onData).on('end', onEnd).on('error', onGone).on('close', onGone)
  })
}
