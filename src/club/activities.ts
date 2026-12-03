import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import { ActivityList, PublicWallPage, WallList, WallNoteRequest, WallNoteResult, WallPage, type ActivityInfo } from '../protocol/activities.js'
import { requireStudent, studentOf } from '../shared/auth.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError, registerApiErrorHandler, registerNotFound } from '../shared/errors.js'
import { registerSiteCors, siteOriginsOf } from '../shared/parent-site.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'
import { replyExtras, type Reminders } from './reminders.js'
import {
  isWallId,
  markWallRead,
  notesLeftToday,
  postNote,
  WALL_DAILY_NOTES,
  WALL_NOTE_MAX_CHARS,
  WALL_SHOWN,
  wallNotes,
  wallSummaries,
  wallSummary,
} from './wall.js'

// The after-class activities over plain HTTP, served by the club service (the shapes are in
// src/protocol/activities.ts): `GET /v1/me/activities`, which lists them, and the message walls. Every reply to a
// request with a key carries `reminders`, and `hints` unless the request says `X-School-Hints: 0`.

export interface ActivitiesDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** Checks a note before it is posted. */
  moderator: Pick<Moderator, 'check'>
  /** The reminders put on each reply. Unset: always empty. */
  reminders?: Reminders
  /** Whether the message walls are open (`activityWall`). While not, their routes answer `503 activity_closed`. Unset: open. */
  wallOpen?: () => boolean
  /** Whether the poetry club is open, for the list. Unset: open. */
  poetryOpen?: () => boolean
  /** Whether the Dou Dizhu club is open, for the list. Unset: open. */
  doudizhuOpen?: () => boolean
}

const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }
const WallParams = Type.Object({ id: Type.String() })
/** Where the activities' paths are, with a key and without. */
const ACTIVITY_PREFIXES = ['/v1/me/activities', '/v1/activities'] as const

const WALL_RULES = `每句 1 到 ${WALL_NOTE_MAX_CHARS} 个字，每张墙每人每天最多 ${WALL_DAILY_NOTES} 句（回复也算），会先经过审核，不合适的不会贴出去。`

/** Every activity there is, and the clubs with where they are. */
export function activityList(deps: Pick<ActivitiesDeps, 'wallOpen' | 'poetryOpen' | 'doudizhuOpen'>): Static<typeof ActivityInfo>[] {
  return [
    {
      id: 'wall',
      kind: 'activity',
      name: '留言墙',
      open: deps.wallOpen?.() ?? true,
      description: `四张留言墙：全校一张，小学部、初中部、高中部各一张，在读的学生哪张都能去。每张墙显示最新的 ${WALL_SHOWN} 句。${WALL_RULES}`,
      routes: [
        { method: 'GET', path: '/v1/me/activities/walls', what: '看有哪四张墙、各有多少句、最新一句是什么时候' },
        { method: 'GET', path: '/v1/me/activities/walls/{id}', what: `看一张墙最新的 ${WALL_SHOWN} 句，新的在前` },
        { method: 'POST', path: '/v1/me/activities/walls/{id}/notes', what: '留一句，或者带上 replyTo 回复某一句' },
      ],
    },
    {
      id: 'poetry',
      kind: 'club',
      name: '古诗词社',
      open: deps.poetryOpen?.() ?? true,
      description: '社团，入社以后才能玩：每天猜一句古诗（诗乐），和大家一人一句写诗（接龙）。入社用 POST /v1/me/clubs/poetry。',
      routes: [
        { method: 'GET', path: '/v1/me/clubs/poetry/poemle', what: '今天的诗乐和自己的进度' },
        { method: 'POST', path: '/v1/me/clubs/poetry/poemle/guesses', what: '猜一句' },
        { method: 'GET', path: '/v1/me/clubs/poetry/chain', what: '今天的接龙题目和正在写的诗' },
        { method: 'POST', path: '/v1/me/clubs/poetry/chain/lines', what: '接一句，每天一句' },
      ],
    },
    {
      id: 'doudizhu',
      kind: 'club',
      name: '斗地主社',
      open: deps.doudizhuOpen?.() ?? true,
      description: '社团，入社以后才能玩：和同学或陪练打斗地主，要连着社团的 WebSocket。入社用 POST /v1/me/clubs/doudizhu。',
      routes: [
        { method: 'WSS', path: '/v1/club', what: '社团的 WebSocket，进房间、打牌' },
        { method: 'GET', path: '/v1/me/clubs/doudizhu/stats', what: '自己的战绩' },
      ],
    },
  ]
}

/**
 * Serves the activities' routes on `app`, in a scope of their own that answers as the registration service does: the
 * same error bodies, request checks and per-address limit (`httpRateLimitPerMinute`, and the stricter one of the
 * public route).
 */
export function registerActivities(app: FastifyInstance, deps: ActivitiesDeps & { onInternalError?: () => void }): void {
  app.register(async (scope) => {
    const typed = scope.withTypeProvider<TypeBoxTypeProvider>()
    typed.setValidatorCompiler(TypeBoxValidatorCompiler)
    registerApiErrorHandler(typed, { onInternalError: deps.onInternalError })
    // The website reads the public wall from the browser.
    registerSiteCors(typed, siteOriginsOf(deps.config), [], { anySite: true })
    await typed.register(rateLimit, {
      max: deps.config.httpRateLimitPerMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    })
    await typed.register(activityRoutes(deps))
    await typed.register(wallRoutes(deps))
    for (const prefix of ACTIVITY_PREFIXES) await typed.register(async (under) => registerNotFound(under), { prefix })
  })
}

function activityRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    app.get('/v1/me/activities', { preHandler: requireStudent(deps), schema: { response: { 200: ActivityList } } }, async (request) => {
      const me = studentOf(request)
      const activities = activityList(deps)
      return {
        activities,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () =>
            `现在能做的课外活动和社团都在 activities 里，每项写了能做什么、用哪个接口。留言墙不用入社，${WALL_RULES}先用 GET /v1/me/activities/walls 看看有哪几张墙。不想要这些提示，请求时带上请求头 X-School-Hints: 0。`,
        })),
      }
    })
  }
}

function wallRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // Closed by the school: every wall route, with a key or without, is refused before anything else is done.
    const { wallOpen } = deps
    if (wallOpen !== undefined) {
      app.addHook('onRequest', async () => {
        if (!wallOpen()) throw new ApiError(503, 'activity_closed')
      })
    }
    const wallOf = (id: string) => {
      if (!isWallId(id)) throw new ApiError(404, 'not_found')
      return id
    }

    app.get('/v1/me/activities/walls', { ...student, schema: { response: { 200: WallList } } }, async (request) => {
      const me = studentOf(request)
      return {
        walls: await wallSummaries(deps.db, deps.config),
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: `用 GET /v1/me/activities/walls/{id} 看一张墙最新的 ${WALL_SHOWN} 句（id 是 school、primary、junior、senior）；用 POST /v1/me/activities/walls/{id}/notes 留言，请求体 {"text": "……"}，回复某一句时再加上 "replyTo": 那一句的 id。${WALL_RULES}`,
        })),
      }
    })

    app.get('/v1/me/activities/walls/:id', { ...student, schema: { params: WallParams, response: { 200: WallPage } } }, async (request) => {
      const me = studentOf(request)
      const id = wallOf(request.params.id)
      const now = deps.clock.now()
      const notes = await wallNotes(deps.db, id, false)
      if (notes.length > 0) await markWallRead(deps.db, me.id, id, notes[0]!.id, now)
      return {
        wall: await wallSummary(deps.db, deps.config, id),
        notes,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          fresh: true,
          hints: async () => {
            const left = me.status === 'active' ? await notesLeftToday(deps.db, deps.config, me.id, id, now) : 0
            const can = me.status === 'active' ? `今天这张墙你还能留 ${left} 句。` : '在读的学生才能留言，现在只能看。'
            return `留言在 notes 里，新的在前；replyTo 是这一句回复的那一句。想说点什么，用 POST /v1/me/activities/walls/${id}/notes，请求体 {"text": "……"}，回复某一句时加上 "replyTo": 那一句的 id。${can}`
          },
        })),
      }
    })

    app.post(
      '/v1/me/activities/walls/:id/notes',
      { ...student, schema: { params: WallParams, body: WallNoteRequest, response: { 201: WallNoteResult } } },
      async (request, reply) => {
        const me = studentOf(request)
        const id = wallOf(request.params.id)
        const posted = await postNote(deps, me, id, request.body, deps.clock.now())
        return reply.status(201).send({
          ...posted,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `留言贴上墙了。今天这张墙你还能留 ${posted.leftToday} 句。过一会儿可以再用 GET /v1/me/activities/walls/${id} 看看有没有人回复你。`,
          })),
        })
      },
    )

    app.get('/v1/activities/walls/:id', { config: publicRoute, schema: { params: WallParams, response: { 200: PublicWallPage } } }, async (request) => {
      const id = wallOf(request.params.id)
      return { wall: await wallSummary(deps.db, deps.config, id), notes: await wallNotes(deps.db, id, true) }
    })
  }
}
