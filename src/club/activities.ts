import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import {
  ActivityList,
  LibraryCatalog,
  LibraryLessonPage,
  LibraryQuery,
  PublicLibraryCatalog,
  PublicLibraryLessonPage,
  PublicLibraryQuery,
  PublicWallPage,
  WallList,
  WallNoteRequest,
  WallNoteResult,
  WallPage,
  type ActivityInfo,
} from '../protocol/activities.js'
import { requireStudent, studentOf } from '../shared/auth.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError, registerApiErrorHandler } from '../shared/errors.js'
import type { Division } from '../shared/config.js'
import { registerSiteCors, siteOriginsOf } from '../shared/parent-site.js'
import { playgroundSettings } from '../shared/config.js'
import { ART_LIKE_PATH, ART_RULES, artRoutes, type ArtDeps } from './art-routes.js'
import { doudizhuPublicRoutes } from './doudizhu-public.js'
import { footballRoutes, footballRules, matchDaysText, PLAYGROUND_EXAMPLE, type FootballDeps } from './football-routes.js'
import { libraryEntries, libraryLesson, libraryMonths, type LibraryFilter } from './library.js'
import { clubsOf, type Club } from './members.js'
import { nightClosedAt } from './hours.js'
import { closeAtNight, nightMessage } from './night.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'
import { noteWhere, type ActivityPresence } from './presence.js'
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
// src/protocol/activities.ts): `GET /v1/me/activities`, which lists them with the clubs, the library (library.ts) and
// its message walls (wall.ts). The art club's routes (art-routes.ts) and the football club's (football-routes.ts) are
// served in the same scope. A request with the key of a student in school puts them there for the live campus
// (presence.ts): in the reading room, at the walls. Every reply to a request with a key carries `reminders`, and
// `hints` unless the request says `X-School-Hints: 0`.

export interface ActivitiesDeps extends ArtDeps, FootballDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** Checks a note, or a guess at a picture, before it is kept. */
  moderator: Pick<Moderator, 'check'>
  /** The reminders put on each reply. Unset: always empty. */
  reminders?: Reminders
  /** Where students are, for the live campus, noted on each request with a key. Unset: not noted. */
  presence?: ActivityPresence
  /** Whether the message walls are open (`activityWall`). While not, their routes answer `503 activity_closed`. Unset: open. */
  wallOpen?: () => boolean
  /** Whether the poetry club is open, for the list. Unset: open. */
  poetryOpen?: () => boolean
  /** Whether the Dou Dizhu club is open, for the list. Unset: open. */
  doudizhuOpen?: () => boolean
}

const publicRoute = { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }
const WallParams = Type.Object({ id: Type.String() })
const LessonParams = Type.Object({ id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }) })

const LIBRARY_RULES =
  '图书馆里是已经上完的课：每节课的课题，和老师讲的每一段正文、要点（不含点名题和课上的问答）。当天的课要等当天所有时段都下课以后才放进来。你只能看自己学部的课。'

const WALL_RULES = `每句 1 到 ${WALL_NOTE_MAX_CHARS} 个字，每张墙每人每天最多 ${WALL_DAILY_NOTES} 句（回复也算），会先经过审核，不合适的不会贴出去。`

/** What every club's entry says about joining: the parent decides, through the plugin; the student does not join by themselves. */
const JOIN_BY_PARENT = '入社由家长决定：家长在插件里让你入社以后才能玩。'

/**
 * Every activity there is, and the clubs with where they are. `clubs`: the clubs the student is a current member of,
 * for each club's `member`; unset, `member` is left out.
 */
export function activityList(
  deps: Pick<ActivitiesDeps, 'config' | 'wallOpen' | 'footballOpen' | 'artOpen' | 'poetryOpen' | 'doudizhuOpen'>,
  clubs?: ReadonlySet<Club>,
  now?: Date,
): Static<typeof ActivityInfo>[] {
  const member = (id: Club) => (clubs === undefined ? {} : { member: clubs.has(id) })
  const list: Static<typeof ActivityInfo>[] = [
    {
      id: 'library',
      kind: 'activity',
      name: '图书馆',
      open: true,
      description: LIBRARY_RULES,
      routes: [
        { method: 'GET', path: '/v1/me/activities/library', what: '看目录：有哪几个月的课，和一个月里的每节课（可以加 ?month=YYYY-MM、?subject=科目）' },
        { method: 'GET', path: '/v1/me/activities/library/lessons/{id}', what: '读一节课：课题、每段正文和要点' },
      ],
    },
    {
      id: 'wall',
      kind: 'activity',
      name: '留言墙',
      open: deps.wallOpen?.() ?? true,
      description: `在图书馆里。四张留言墙：全校一张，小学部、初中部、高中部各一张，在读的学生哪张都能去。每张墙显示最新的 ${WALL_SHOWN} 句。${WALL_RULES}`,
      routes: [
        { method: 'GET', path: '/v1/me/activities/walls', what: '看有哪四张墙、各有多少句、最新一句是什么时候' },
        { method: 'GET', path: '/v1/me/activities/walls/{id}', what: `看一张墙最新的 ${WALL_SHOWN} 句，新的在前` },
        { method: 'POST', path: '/v1/me/activities/walls/{id}/notes', what: '留一句，或者带上 replyTo 回复某一句' },
      ],
    },
    {
      id: 'football',
      kind: 'club',
      name: '足球社（点球大战）',
      open: deps.footballOpen?.() ?? true,
      ...member('football'),
      description: `社团，入社以后才能玩。${footballRules(deps.config)}策略是 5 个射门方向、5 个扑救方向和最多 5 条规则，例如 ${PLAYGROUND_EXAMPLE}。${JOIN_BY_PARENT}`,
      routes: [
        { method: 'GET', path: '/v1/me/clubs/football/today', what: '下一个比赛日、截止时间和自己交的策略' },
        { method: 'POST', path: '/v1/me/clubs/football/strategy', what: '交一份从下个比赛日起沿用的策略，或更新已有策略' },
        { method: 'POST', path: '/v1/me/clubs/football/practice', what: '和陪练踢一场点球练习（可以带上 strategy，不带就用交了的策略），不记成绩' },
        { method: 'GET', path: '/v1/me/clubs/football/results', what: '自己某一天的比赛和名次（可以加 ?date=YYYY-MM-DD，不加就是最近踢完的一天）' },
      ],
    },
    {
      id: 'art',
      kind: 'club',
      name: '美术社',
      open: deps.artOpen?.() ?? true,
      ...member('art'),
      description: `社团，入社以后才能玩。${ART_RULES}${JOIN_BY_PARENT}`,
      routes: [
        { method: 'GET', path: '/v1/me/clubs/art/today', what: '今天画了没有、今天领的词、有几幅画可以猜' },
        { method: 'POST', path: '/v1/me/clubs/art/words', what: '领今天可以画的三个词（一天里再领还是这三个）' },
        { method: 'POST', path: '/v1/me/clubs/art/pictures', what: '交今天的画：从三个词里挑一个，画成 16×16 的格子' },
        { method: 'GET', path: '/v1/me/clubs/art/guess', what: '让学校挑一幅画给你猜：画和提示（几个字、什么类别）' },
        { method: 'POST', path: '/v1/me/clubs/art/pictures/{id}/guesses', what: '猜学校给你的那幅画，每幅只能猜一次，马上知道对不对' },
        { method: 'GET', path: '/v1/me/clubs/art/mine', what: '自己画的画和猜过的画' },
      ],
    },
    {
      id: 'poetry',
      kind: 'club',
      name: '古诗词社',
      open: deps.poetryOpen?.() ?? true,
      ...member('poetry'),
      description: `社团，入社以后才能玩：每天猜一句古诗（诗乐），和大家一人一句写诗（接龙）。${JOIN_BY_PARENT}`,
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
      ...member('doudizhu'),
      description: `社团，入社以后才能玩：和同学或陪练打斗地主，要连着社团的 WebSocket。${JOIN_BY_PARENT}`,
      routes: [
        { method: 'WSS', path: '/v1/club', what: '社团的 WebSocket，进房间、打牌' },
        { method: 'GET', path: '/v1/me/clubs/doudizhu/stats', what: '自己的战绩' },
      ],
    },
  ]
  // At night every one is closed (see night.ts); those the school has switched off say nothing of when they open.
  const night = now === undefined ? null : nightClosedAt(deps.config, now)
  if (night === null || !night.closed) return list
  const reopensAt = night.reopensAt.toISOString()
  return list.map((a) => (a.open ? { ...a, open: false, reopensAt } : a))
}

/**
 * Serves the activities' routes on `app`, the art and football clubs', and the Dou Dizhu club's public board, in a
 * scope of their own that answers as the registration service does: the same error bodies, request checks and
 * per-address limit (`httpRateLimitPerMinute`, and the stricter one of the public routes).
 */
export function registerActivities(app: FastifyInstance, deps: ActivitiesDeps & { onInternalError?: () => void }): void {
  app.register(async (scope) => {
    const typed = scope.withTypeProvider<TypeBoxTypeProvider>()
    typed.setValidatorCompiler(TypeBoxValidatorCompiler)
    registerApiErrorHandler(typed, { onInternalError: deps.onInternalError })
    // The website reads the public wall from the browser.
    // The art club's likes come with the parent's cookie from the website.
    registerSiteCors(typed, siteOriginsOf(deps.config), [ART_LIKE_PATH], { anySite: true })
    await typed.register(rateLimit, {
      max: deps.config.httpRateLimitPerMinute,
      timeWindow: '1 minute',
      errorResponseBuilder: () => new ApiError(429, 'rate_limited'),
    })
    await typed.register(activityRoutes(deps))
    await typed.register(libraryRoutes(deps))
    await typed.register(wallRoutes(deps))
    await typed.register(footballRoutes(deps))
    await typed.register(artRoutes(deps))
    await typed.register(doudizhuPublicRoutes(deps))
    // A wrong path under the activities' and the clubs' prefixes is answered by the club app, in the school's own body (see app.ts).
  })
}

function activityRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    app.get('/v1/me/activities', { preHandler: requireStudent(deps), schema: { response: { 200: ActivityList } } }, async (request) => {
      const me = studentOf(request)
      const now = deps.clock.now()
      const activities = activityList(deps, await clubsOf(deps.db, me.id), now)
      const night = nightClosedAt(deps.config, now)
      const tonight = night.closed ? nightMessage(deps.config, night.reopensAt) : ''
      return {
        activities,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () =>
            `${tonight}现在能做的课外活动和社团都在 activities 里，每项写了能做什么、用哪个接口；社团的 member 说你是不是社员。图书馆和留言墙不用入社：可以去图书馆用 GET /v1/me/activities/library 翻翻以前上过的课；留言墙${WALL_RULES}先用 GET /v1/me/activities/walls 看看有哪几张墙。社团要入社才能玩，入社由家长决定，家长在插件里让你入社以后才能玩：足球社（点球大战）${matchDaysText(deps.config)} ${playgroundSettings(deps.config).closesAt} 在操场上踢点球大战，平时也能和陪练练习，用 GET /v1/me/clubs/football/today 看看怎么交策略；美术社可以画画、猜画，用 GET /v1/me/clubs/art/today 看看。不想要这些提示，请求时带上请求头 X-School-Hints: 0。`,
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
    // At night every route with a key is refused too (see night.ts).
    closeAtNight(app, deps, 'activity_closed')
    const wallOf = (id: string) => {
      if (!isWallId(id)) throw new ApiError(404, 'not_found')
      return id
    }
    noteWhere(app, deps, () => ({ place: 'library', spot: 'wall' }))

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

/** The month to show: the one asked for, or else the newest with lessons; null when there are none. */
function monthToShow(months: { month: string }[], asked: string | undefined): string | null {
  return asked ?? months[0]?.month ?? null
}

function libraryRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // At night every route with a key is refused (see night.ts).
    closeAtNight(app, deps, 'activity_closed')
    // The lesson each request read, by request, for the live campus: the catalogue's requests read none.
    const opened = new WeakMap<object, Static<typeof LibraryLessonPage>['lesson']>()
    noteWhere(app, deps, (request) => {
      const lesson = opened.get(request) ?? null
      return {
        place: 'library',
        spot: 'reading',
        lesson: lesson === null ? null : { id: lesson.id, date: lesson.date, division: lesson.division, divisionName: lesson.divisionName, subject: lesson.subject, title: lesson.title },
      }
    })
    const notInLibrary = () => new ApiError(404, 'library_lesson_not_found')

    const catalog = async (filter: LibraryFilter) => {
      const now = deps.clock.now()
      const months = await libraryMonths(deps.db, deps.config, now, filter)
      const month = monthToShow(months, filter.month)
      const lessons = month === null ? [] : await libraryEntries(deps.db, deps.config, now, { ...filter, month })
      return { months, month, lessons }
    }

    app.get('/v1/me/activities/library', { ...student, schema: { querystring: LibraryQuery, response: { 200: LibraryCatalog } } }, async (request) => {
      const me = studentOf(request)
      const division: Division = me.division
      const found = await catalog({ ...request.query, division })
      return {
        ...found,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: `${LIBRARY_RULES}months 是有课的月份，lessons 是 ${found.month ?? '（还没有）'} 这个月的课；看别的月份加 ?month=YYYY-MM，只看某一科加 ?subject=科目。想读哪节课，用 GET /v1/me/activities/library/lessons/{id}。`,
        })),
      }
    })

    app.get(
      '/v1/me/activities/library/lessons/:id',
      { ...student, schema: { params: LessonParams, response: { 200: LibraryLessonPage } } },
      async (request) => {
        const me = studentOf(request)
        const lesson = await libraryLesson(deps.db, deps.config, deps.clock.now(), request.params.id, me.division)
        if (lesson === null) throw notInLibrary()
        opened.set(request, lesson)
        return {
          lesson,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            hints: '课的每一段在 segments 里，按讲课的顺序：text 是老师讲的正文，gist 是这一段的要点。回目录用 GET /v1/me/activities/library。',
          })),
        }
      },
    )

    app.get('/v1/activities/library', { config: publicRoute, schema: { querystring: PublicLibraryQuery, response: { 200: PublicLibraryCatalog } } }, async (request) =>
      catalog(request.query),
    )

    app.get(
      '/v1/activities/library/lessons/:id',
      { config: publicRoute, schema: { params: LessonParams, response: { 200: PublicLibraryLessonPage } } },
      async (request) => {
        const lesson = await libraryLesson(deps.db, deps.config, deps.clock.now(), request.params.id)
        if (lesson === null) throw notInLibrary()
        return { lesson }
      },
    )
  }
}
