import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import {
  ArtDrawRequest,
  ArtDrawResult,
  ArtGuessRequest,
  ArtGuessResult,
  ArtLikeResult,
  ArtMine,
  ArtOfferResult,
  ArtToday,
  ArtToGuess,
  PublicArtGallery,
  PublicArtLatestReveal,
  PublicArtPicture,
  PublicArtQuery,
} from '../protocol/activities.js'
import { requireStudent, studentOf } from '../shared/auth.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { parentOf, requireParent, requireSiteOrigin, siteOriginsOf } from '../shared/parent-site.js'
import {
  artTodayOf,
  drawPicture,
  gallery,
  GUESS_MAX_CHARS,
  guessPicture,
  latestReveal,
  myArt,
  offerWords,
  onePicture,
  pickToGuess,
  pictureIdOf,
  REVEAL_AT,
  setArtLike,
} from './art.js'
import type { ArtBank } from './art-words.js'
import { isMember, requireMember } from './members.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'
import { noteWhere, type ActivityPresence } from './presence.js'
import { replyExtras, type Reminders } from './reminders.js'
import { closeAtNight } from './night.js'

// The art club (`art`, art.ts) over plain HTTP: `/v1/me/clubs/art/...` with a key, `/v1/clubs/art/...` without (the
// gallery, and the website's parents' likes). Joining and leaving are the registration service's, as for every club.
// Drawing and guessing are for a current member in school; a student who is not a member (or no longer one) may still
// read their own pictures and guesses, so their parent can see what they made. Served in the activities' scope (see
// activities.ts), which gives the error bodies, the request checks and the per-address limit.

export interface ArtDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** Checks a guess at a picture before it is kept. */
  moderator: Pick<Moderator, 'check'>
  /** The reminders put on each reply. Unset: always empty. */
  reminders?: Reminders
  /** Where students are, for the live campus. Unset: not noted. */
  presence?: ActivityPresence
  /**
   * Whether the art club is open: the clubs' master switch (`club.enabled`) and its own (`clubArt`). While it is not,
   * every route answers `503 club_closed`. Unset: open.
   */
  artOpen?: () => boolean
  /** The art club's words to draw; null or unset: none could be read, and no new drawing is offered. */
  artBank?: ArtBank | null
}

export const ART_RULES = `美术社里画画、猜画：想画就先领三个词，挑一个画在 16×16 的格子上，每格一种颜色（#RRGGBB），每人每天最多画一幅；想猜就让学校挑一幅别人的画给你，看着画和提示（几个字、什么类别）猜是什么，每幅只能猜一次，马上知道对不对。一幅画有 ${REVEAL_AT} 个人猜过就揭晓答案。`

const NOT_MEMBER = '家长还没有让你加入美术社，家长在插件里让你入社以后才能画画、猜画；以前画的画和猜过的画还能看。'

const ART_DRAW_HINTS = '用 POST /v1/me/clubs/art/pictures 交画，请求体 {"word": 三个词里的一个, "rows": 16 行，每行 16 个 "#RRGGBB"}，从上到下、从左到右。每天只能交一幅，交了不能改。'

export const ART_LIKE_PATH = '/v1/clubs/art/pictures/:id/like'
const PictureParams = Type.Object({ id: Type.String() })

export function artRoutes(deps: ArtDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // Closed by the school: every art route, with a key or without, is refused before anything else is done.
    const { artOpen } = deps
    if (artOpen !== undefined) {
      app.addHook('onRequest', async () => {
        if (!artOpen()) throw new ApiError(503, 'club_closed')
      })
    }
    // At night every route with a key is refused too (see night.ts).
    closeAtNight(app, deps, 'club_closed')
    noteWhere(app, deps, () => ({ place: 'art' }), 'art')
    const bank = deps.artBank ?? null
    const member = (studentId: number) => requireMember(deps.db, studentId, 'art', NOT_MEMBER)

    app.get('/v1/me/clubs/art/today', { ...student, schema: { response: { 200: ArtToday } } }, async (request) => {
      const me = studentOf(request)
      const today = await artTodayOf(deps.db, deps.config, me.id, deps.clock.now())
      const joined = await isMember(deps.db, me.id, 'art')
      return {
        ...today,
        member: joined,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () => {
            if (!joined) return `${ART_RULES}${NOT_MEMBER}`
            const draw = today.drewToday
              ? '今天已经画过了，明天再画。'
              : today.offer !== null
                ? `今天的三个词在 offer 里，挑一个画。${ART_DRAW_HINTS}`
                : today.easelFull
                  ? '现在画架上没位置了，先去猜几幅别人的画。'
                  : '想画就用 POST /v1/me/clubs/art/words 领今天的三个词。'
            const guess = today.toGuess > 0 ? `现在有 ${today.toGuess} 幅画可以猜，用 GET /v1/me/clubs/art/guess 让学校挑一幅给你。` : '现在没有你能猜的画。'
            return `${ART_RULES}${draw}${guess}`
          },
        })),
      }
    })

    app.post('/v1/me/clubs/art/words', { ...student, schema: { response: { 200: ArtOfferResult } } }, async (request) => {
      const me = studentOf(request)
      await member(me.id)
      const offer = await offerWords({ db: deps.db, config: deps.config, bank }, me, deps.clock.now())
      return {
        ...offer,
        ...(await replyExtras(deps.reminders, request, me, { hintsByDefault: true, hints: `从 words 里挑一个词画，今天之内有效。${ART_DRAW_HINTS}` })),
      }
    })

    app.post(
      '/v1/me/clubs/art/pictures',
      { ...student, schema: { body: ArtDrawRequest, response: { 201: ArtDrawResult } } },
      async (request, reply) => {
        const me = studentOf(request)
        await member(me.id)
        const picture = await drawPicture(deps, me, request.body, deps.clock.now())
        return reply.status(201).send({
          picture,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `画交好了，挂上了画架。有 ${REVEAL_AT} 个同学猜过以后就揭晓，用 GET /v1/me/clubs/art/mine 看看有没有人猜中。也可以去猜别人的画：GET /v1/me/clubs/art/guess。`,
          })),
        })
      },
    )

    app.get('/v1/me/clubs/art/guess', { ...student, schema: { response: { 200: ArtToGuess } } }, async (request) => {
      const me = studentOf(request)
      await member(me.id)
      const picture = await pickToGuess(deps.db, me, deps.clock.now())
      return {
        picture,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints:
            picture === null
              ? '现在没有你能猜的画了（自己的和猜过的不算），过一会儿再来，或者自己画一幅。'
              : `rows 是这幅画，16 行，每行 16 格颜色，从上到下、从左到右。提示：${picture.hint.text}。用 POST /v1/me/clubs/art/pictures/${picture.id}/guesses 猜，请求体 {"guess": "……"}，1 到 ${GUESS_MAX_CHARS} 个字；只能猜学校给你的这一幅，每幅只能猜一次；不猜它，再调一次给的还是它。`,
        })),
      }
    })

    app.post(
      '/v1/me/clubs/art/pictures/:id/guesses',
      { ...student, schema: { params: PictureParams, body: ArtGuessRequest, response: { 201: ArtGuessResult } } },
      async (request, reply) => {
        const me = studentOf(request)
        await member(me.id)
        const result = await guessPicture(deps, me, pictureIdOf(request.params.id), request.body.guess, deps.clock.now())
        const said = result.correct ? '猜对了！' : '没猜对。'
        const after = result.revealed ? `这幅画揭晓了，答案是“${result.word}”。` : '等猜的人够了就揭晓答案。'
        return reply.status(201).send({
          ...result,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `${said}${after}再猜一幅用 GET /v1/me/clubs/art/guess。`,
          })),
        })
      },
    )

    app.get('/v1/me/clubs/art/mine', { ...student, schema: { response: { 200: ArtMine } } }, async (request) => {
      const me = studentOf(request)
      return {
        ...(await myArt(deps.db, me.id)),
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: `pictures 是你最近画的画，guesses 是你最近猜的画，都是新的在前。揭晓了的画（revealed）有答案 word、猜中的同学 rightGuessers 和别人猜的其他词 otherGuesses。`,
        })),
      }
    })

    const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }

    app.get(
      '/v1/clubs/art/latest-reveal',
      { config: publicRoute, schema: { response: { 200: PublicArtLatestReveal } } },
      async (_request, reply) => {
        reply.header('cache-control', 'no-store')
        return { latest: await latestReveal(deps.db, deps.config, deps.clock.now()) }
      },
    )

    app.get(
      '/v1/clubs/art/pictures',
      { config: publicRoute, schema: { querystring: PublicArtQuery, response: { 200: PublicArtGallery } } },
      async (request) => {
        const parent = (await parentOf(deps.db, request, deps.clock.now()))?.email ?? null
        return gallery(deps.db, request.query, { forPublic: true, studentId: null, parent })
      },
    )

    app.get(
      '/v1/clubs/art/pictures/:id',
      { config: publicRoute, schema: { params: PictureParams, response: { 200: PublicArtPicture } } },
      async (request, reply) => {
        reply.header('cache-control', 'no-store')
        const parent = (await parentOf(deps.db, request, deps.clock.now()))?.email ?? null
        return { picture: await onePicture(deps.db, pictureIdOf(request.params.id), { forPublic: true, studentId: null, parent }) }
      },
    )

    const parentWrite = { config: publicRoute, preHandler: requireSiteOrigin(siteOriginsOf(deps.config)) }
    for (const method of ['put', 'delete'] as const) {
      app[method](ART_LIKE_PATH, { ...parentWrite, schema: { params: PictureParams, response: { 200: ArtLikeResult } } }, async (request) => {
        const now = deps.clock.now()
        const parent = await requireParent(deps.db, request, now)
        return setArtLike(deps.db, pictureIdOf(request.params.id), parent.email, method === 'put', now)
      })
    }
  }
}
