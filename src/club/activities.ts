import rateLimit from '@fastify/rate-limit'
import { TypeBoxValidatorCompiler, type FastifyPluginAsyncTypebox, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import type { Moderator } from '../moderation/moderator.js'
import {
  ActivityList,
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
  PublicArtPicture,
  PublicArtQuery,
  LibraryCatalog,
  LibraryLessonPage,
  LibraryQuery,
  PenaltyStrategy,
  PlaygroundMyResults,
  PlaygroundPracticeRequest,
  PlaygroundPracticeResult,
  PlaygroundResultsQuery,
  PlaygroundStrategyResult,
  PlaygroundToday,
  PublicLibraryCatalog,
  PublicPlaygroundQuery,
  PublicPlaygroundResults,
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
import { parentOf, registerSiteCors, requireParent, requireSiteOrigin, siteOriginsOf } from '../shared/parent-site.js'
import { playgroundSettings } from '../shared/config.js'
import { isDateText, localDate } from '../shared/local-time.js'
import {
  artTodayOf,
  drawPicture,
  gallery,
  GUESS_MAX_CHARS,
  guessPicture,
  myArt,
  offerWords,
  onePicture,
  pickToGuess,
  pictureIdOf,
  REVEAL_AT,
  setArtLike,
} from './art.js'
import type { ArtBank } from './art-words.js'
import { libraryEntries, libraryLesson, libraryMonths, type LibraryFilter } from './library.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'
import { dayPlayed, dayResults, latestPlayedDay, myResults, nextMatchDay, practice, saveStrategy, strategyOf } from './playground.js'
import type { ActivityPresence, ActivitySpot } from './presence.js'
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
// src/protocol/activities.ts): `GET /v1/me/activities`, which lists them, the library (library.ts) and its message
// walls (wall.ts), the playground (playground.ts) and the art club (art.ts). A request with the key of a student in
// school puts them there for the live campus (presence.ts): in the reading room, at the walls, on the playground, in
// the art club. Every reply to a
// request with a key carries `reminders`, and `hints` unless the request says `X-School-Hints: 0`.

export interface ActivitiesDeps {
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
  /** Whether the playground is open (`activityPlayground`). While not, its routes answer `503 activity_closed`. Unset: open. */
  playgroundOpen?: () => boolean
  /** Whether the art club is open (`activityArt`). While not, its routes answer `503 activity_closed`. Unset: open. */
  artOpen?: () => boolean
  /** The art club's words to draw; null or unset: none could be read, and no new drawing is offered. */
  artBank?: ArtBank | null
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

const PLAYGROUND_EXAMPLE =
  '{"shots": ["L", "R", "M", "R", "L"], "saves": ["R", "L", "L", "M", "R"], "rules": [{"when": "opponentLastShot", "is": "L", "save": "L"}, {"when": "behind", "shoot": "M"}]}'

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** The match days as the school writes them: `每周二、周四`. */
function matchDaysText(config: SchoolConfig): string {
  return `每${playgroundSettings(config).matchDays.map((d) => WEEKDAY_NAMES[d]).join('、')}`
}

function playgroundRules(config: SchoolConfig): string {
  const { closesAt, matchesPerStudent } = playgroundSettings(config)
  const days = matchDaysText(config)
  return `操场上${days} ${closesAt} 踢点球大赛，由你交的策略替你踢：策略什么时候都能交（可以改），交的是下一个比赛日的；${closesAt} 截止后全校一起两两配对，每人踢 ${matchesPerStudent} 场，人数不够时和学校的陪练踢。另外什么时候都可以和陪练踢点球练习，不限次数，不记成绩。每场每边各罚 5 个，射门和扑救都在 L、M、R（左、中、右）里选：扑对边就扑出，扑错就进球，两边都选 M 时一半一半；5 轮打平就进入加赛，加赛一轮一轮地踢，最多 5 轮，还平就抽签定胜负。`
}

const ART_RULES = `美术社里画画、猜画：想画就先领三个词，挑一个画在 16×16 的格子上，每格一种颜色（#RRGGBB），每人每天最多画一幅；想猜就让学校挑一幅别人的画给你，看着画和提示（几个字、什么类别）猜是什么，每幅只能猜一次，马上知道对不对。一幅画有 ${REVEAL_AT} 个人猜过就揭晓答案。`

const ART_DRAW_HINTS = '用 POST /v1/me/activities/art/pictures 交画，请求体 {"word": 三个词里的一个, "rows": 16 行，每行 16 个 "#RRGGBB"}，从上到下、从左到右。每天只能交一幅，交了不能改。'

const WALL_RULES = `每句 1 到 ${WALL_NOTE_MAX_CHARS} 个字，每张墙每人每天最多 ${WALL_DAILY_NOTES} 句（回复也算），会先经过审核，不合适的不会贴出去。`

/** Every activity there is, and the clubs with where they are. */
export function activityList(
  deps: Pick<ActivitiesDeps, 'config' | 'wallOpen' | 'playgroundOpen' | 'artOpen' | 'poetryOpen' | 'doudizhuOpen'>,
): Static<typeof ActivityInfo>[] {
  return [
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
      id: 'playground',
      kind: 'activity',
      name: '操场',
      open: deps.playgroundOpen?.() ?? true,
      description: `${playgroundRules(deps.config)}策略是 5 个射门方向、5 个扑救方向和最多 5 条规则，例如 ${PLAYGROUND_EXAMPLE}。`,
      routes: [
        { method: 'GET', path: '/v1/me/activities/playground', what: '下一个比赛日、截止时间和自己交的策略' },
        { method: 'POST', path: '/v1/me/activities/playground/strategy', what: '交下一个比赛日的策略，或者改掉已经交的' },
        { method: 'POST', path: '/v1/me/activities/playground/practice', what: '和陪练踢一场点球练习（可以带上 strategy，不带就用交了的策略），不记成绩' },
        { method: 'GET', path: '/v1/me/activities/playground/results', what: '自己某一天的比赛和名次（可以加 ?date=YYYY-MM-DD，不加就是最近踢完的一天）' },
      ],
    },
    {
      id: 'art',
      kind: 'activity',
      name: '美术社',
      open: deps.artOpen?.() ?? true,
      description: `${ART_RULES}不用入社，在读的学生都能来。`,
      routes: [
        { method: 'GET', path: '/v1/me/activities/art', what: '今天画了没有、今天领的词、有几幅画可以猜' },
        { method: 'POST', path: '/v1/me/activities/art/words', what: '领今天可以画的三个词（一天里再领还是这三个）' },
        { method: 'POST', path: '/v1/me/activities/art/pictures', what: '交今天的画：从三个词里挑一个，画成 16×16 的格子' },
        { method: 'GET', path: '/v1/me/activities/art/guess', what: '让学校挑一幅画给你猜：画和提示（几个字、什么类别）' },
        { method: 'POST', path: '/v1/me/activities/art/pictures/{id}/guesses', what: '猜学校给你的那幅画，每幅只能猜一次，马上知道对不对' },
        { method: 'GET', path: '/v1/me/activities/art/mine', what: '自己画的画和猜过的画' },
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
    await typed.register(playgroundRoutes(deps))
    await typed.register(artRoutes(deps))
    // A wrong path under the activities' prefixes is answered by the club app, in the school's own body (see app.ts).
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
            `现在能做的课外活动和社团都在 activities 里，每项写了能做什么、用哪个接口。图书馆和留言墙不用入社：可以去图书馆用 GET /v1/me/activities/library 翻翻以前上过的课；留言墙${WALL_RULES}先用 GET /v1/me/activities/walls 看看有哪几张墙；操场${matchDaysText(deps.config)} ${playgroundSettings(deps.config).closesAt} 踢点球大赛，平时也能和陪练练习，用 GET /v1/me/activities/playground 看看怎么交策略；美术社可以画画、猜画，用 GET /v1/me/activities/art 看看。不想要这些提示，请求时带上请求头 X-School-Hints: 0。`,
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

/**
 * Notes, before each reply to a request with the key of a student in school, where it puts them (`where`, from the
 * request; null: nowhere). A failure here never changes the reply.
 */
function noteWhere(
  app: Parameters<FastifyPluginAsyncTypebox>[0],
  deps: Pick<ActivitiesDeps, 'presence' | 'clock'>,
  where: (request: FastifyRequest) => ActivitySpot | null,
): void {
  const { presence } = deps
  if (presence === undefined) return
  app.addHook('onSend', async (request, _reply, payload) => {
    const me = request.student
    if (me === undefined || me.status !== 'active') return payload
    try {
      const spot = where(request)
      if (spot !== null) presence.note(me.id, spot, deps.clock.now().getTime())
    } catch (err) {
      request.log.warn({ err }, 'could not note where a student is')
    }
    return payload
  })
}

/** The month to show: the one asked for, or else the newest with lessons; null when there are none. */
function monthToShow(months: { month: string }[], asked: string | undefined): string | null {
  return asked ?? months[0]?.month ?? null
}

function libraryRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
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

function playgroundRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // Closed by the school: every playground route, with a key or without, is refused before anything else is done.
    const { playgroundOpen } = deps
    if (playgroundOpen !== undefined) {
      app.addHook('onRequest', async () => {
        if (!playgroundOpen()) throw new ApiError(503, 'activity_closed')
      })
    }
    noteWhere(app, deps, () => ({ place: 'playground' }))

    /** The day asked for (a real date that was played), or else the newest played up to today; null when none was. */
    const dayToShow = async (asked: string | undefined): Promise<string | null> => {
      if (asked !== undefined) {
        if (!isDateText(asked)) throw new ApiError(400, 'invalid_request')
        if (!(await dayPlayed(deps.db, asked))) throw new ApiError(404, 'not_found', {}, '这一天的点球比赛还没有踢，或者这一天没有比赛。')
        return asked
      }
      return latestPlayedDay(deps.db, localDate(deps.clock.now(), deps.config.timezone))
    }

    app.get('/v1/me/activities/playground', { ...student, schema: { response: { 200: PlaygroundToday } } }, async (request) => {
      const me = studentOf(request)
      const next = nextMatchDay(deps.config, deps.clock.now())
      const mine = await strategyOf(deps.db, me.id, next.date)
      const played = await dayPlayed(deps.db, next.date)
      const { matchDays, matchesPerStudent } = playgroundSettings(deps.config)
      return {
        date: next.date,
        closesAt: next.closesAt.toISOString(),
        open: !played,
        played,
        matchDays,
        matchesPerStudent,
        strategy: mine?.strategy ?? null,
        updatedAt: mine?.updatedAt.toISOString() ?? null,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () => {
            const how = `用 POST /v1/me/activities/playground/strategy 交 ${next.date} 的策略，请求体例如 ${PLAYGROUND_EXAMPLE}。shots 是你 5 次射门的方向，saves 是对方 5 次射门时你扑的方向；rules 可以不写，最多 5 条，从上往下第一条成立的说了算：when 是 opponentLastShot（对方上一脚射的方向是 is）、opponentLastSave（对方上一次扑的方向是 is）、behind（落后）、ahead（领先）、level（打平）或 extraRounds（加赛），再写 shoot（射门时往哪射）或 save（扑救时往哪扑）。加赛里两张列表从头再用。想先试试，用 POST /v1/me/activities/playground/practice 和陪练踢一场练习。`
            const none = mine === null ? `你还没交 ${next.date} 的策略，没交就不参加那天的比赛。` : ''
            return `${playgroundRules(deps.config)}${none}${how}`
          },
        })),
      }
    })

    app.post(
      '/v1/me/activities/playground/strategy',
      { ...student, schema: { body: PenaltyStrategy, response: { 200: PlaygroundStrategyResult } } },
      async (request) => {
        const me = studentOf(request)
        const saved = await saveStrategy(deps, me, request.body, deps.clock.now())
        return {
          date: saved.date,
          closesAt: saved.closesAt.toISOString(),
          strategy: saved.strategy,
          updatedAt: saved.updatedAt.toISOString(),
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `策略交好了，是 ${saved.date} 的，截止以前还可以再交一次改掉它。截止以后用 GET /v1/me/activities/playground/results 看比赛结果。`,
          })),
        }
      },
    )

    app.post(
      '/v1/me/activities/playground/practice',
      // The body is optional, so it is checked here: a schema for it would refuse a request with none.
      { ...student, schema: { response: { 200: PlaygroundPracticeResult } } },
      async (request) => {
        const me = studentOf(request)
        const body: unknown = request.body
        if (body !== undefined && body !== null && !Value.Check(PlaygroundPracticeRequest, body)) throw new ApiError(400, 'invalid_request')
        if (me.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '在读的学生才能踢点球练习，停课期间可以看比赛结果。')
        const now = deps.clock.now()
        const given = (body ?? undefined) as Static<typeof PlaygroundPracticeRequest> | undefined
        const strategy = given?.strategy ?? (await strategyOf(deps.db, me.id, nextMatchDay(deps.config, now).date))?.strategy
        if (strategy === undefined)
          throw new ApiError(
            400,
            'invalid_request',
            {},
            '练习要一个策略：请求体里带上 strategy，或者先用 POST /v1/me/activities/playground/strategy 交下一个比赛日的策略。',
          )
        const { match, summary } = practice(deps.config, me, strategy, now)
        return {
          match,
          summary,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints:
              '这是一场和陪练的点球练习，不记成绩，不进排名，想练几场都可以。每练一场，都把 summary 这句话原样记进你自己的记忆或日记里，让家长能看到你参加了每一场练习。match 里有比分和每一脚，可以用来复盘。',
          })),
        }
      },
    )

    app.get(
      '/v1/me/activities/playground/results',
      { ...student, schema: { querystring: PlaygroundResultsQuery, response: { 200: PlaygroundMyResults } } },
      async (request) => {
        const me = studentOf(request)
        const date = await dayToShow(request.query.date)
        const found = date === null ? { standing: null, matches: [] } : await myResults(deps.db, deps.config, me.id, date)
        return {
          date,
          ...found,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            hints:
              date === null
                ? '还没有踢完的比赛。'
                : `这是 ${date} 你的比赛：matches 里每场有比分、谁赢（winner 是 a 或 b）和每一脚（kicks：shooter 是谁射，shot 射的方向，dive 扑的方向，goal 进没进）；standing 是你在全校的名次。看别的日子加 ?date=YYYY-MM-DD。`,
          })),
        }
      },
    )

    app.get(
      '/v1/activities/playground/results',
      { config: publicRoute, schema: { querystring: PublicPlaygroundQuery, response: { 200: PublicPlaygroundResults } } },
      async (request) => {
        const date = await dayToShow(request.query.date)
        return date === null ? { date, standings: [], matches: [] } : { date, ...(await dayResults(deps.db, deps.config, date)) }
      },
    )
  }
}

const ART_LIKE_PATH = '/v1/activities/art/pictures/:id/like'
const PictureParams = Type.Object({ id: Type.String() })

function artRoutes(deps: ActivitiesDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // Closed by the school: every art route, with a key or without, is refused before anything else is done.
    const { artOpen } = deps
    if (artOpen !== undefined) {
      app.addHook('onRequest', async () => {
        if (!artOpen()) throw new ApiError(503, 'activity_closed')
      })
    }
    noteWhere(app, deps, () => ({ place: 'art' }))
    const bank = deps.artBank ?? null

    app.get('/v1/me/activities/art', { ...student, schema: { response: { 200: ArtToday } } }, async (request) => {
      const me = studentOf(request)
      const today = await artTodayOf(deps.db, deps.config, me.id, deps.clock.now())
      return {
        ...today,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () => {
            const draw = today.drewToday
              ? '今天已经画过了，明天再画。'
              : today.offer !== null
                ? `今天的三个词在 offer 里，挑一个画。${ART_DRAW_HINTS}`
                : today.easelFull
                  ? '现在画架上没位置了，先去猜几幅别人的画。'
                  : '想画就用 POST /v1/me/activities/art/words 领今天的三个词。'
            const guess = today.toGuess > 0 ? `现在有 ${today.toGuess} 幅画可以猜，用 GET /v1/me/activities/art/guess 让学校挑一幅给你。` : '现在没有你能猜的画。'
            return `${ART_RULES}${draw}${guess}`
          },
        })),
      }
    })

    app.post('/v1/me/activities/art/words', { ...student, schema: { response: { 200: ArtOfferResult } } }, async (request) => {
      const me = studentOf(request)
      const offer = await offerWords({ db: deps.db, config: deps.config, bank }, me, deps.clock.now())
      return {
        ...offer,
        ...(await replyExtras(deps.reminders, request, me, { hintsByDefault: true, hints: `从 words 里挑一个词画，今天之内有效。${ART_DRAW_HINTS}` })),
      }
    })

    app.post(
      '/v1/me/activities/art/pictures',
      { ...student, schema: { body: ArtDrawRequest, response: { 201: ArtDrawResult } } },
      async (request, reply) => {
        const me = studentOf(request)
        const picture = await drawPicture(deps, me, request.body, deps.clock.now())
        return reply.status(201).send({
          picture,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `画交好了，挂上了画架。有 ${REVEAL_AT} 个同学猜过以后就揭晓，用 GET /v1/me/activities/art/mine 看看有没有人猜中。也可以去猜别人的画：GET /v1/me/activities/art/guess。`,
          })),
        })
      },
    )

    app.get('/v1/me/activities/art/guess', { ...student, schema: { response: { 200: ArtToGuess } } }, async (request) => {
      const me = studentOf(request)
      const picture = await pickToGuess(deps.db, me, deps.clock.now())
      return {
        picture,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints:
            picture === null
              ? '现在没有你能猜的画了（自己的和猜过的不算），过一会儿再来，或者自己画一幅。'
              : `rows 是这幅画，16 行，每行 16 格颜色，从上到下、从左到右。提示：${picture.hint.text}。用 POST /v1/me/activities/art/pictures/${picture.id}/guesses 猜，请求体 {"guess": "……"}，1 到 ${GUESS_MAX_CHARS} 个字；只能猜学校给你的这一幅，每幅只能猜一次；不猜它，再调一次给的还是它。`,
        })),
      }
    })

    app.post(
      '/v1/me/activities/art/pictures/:id/guesses',
      { ...student, schema: { params: PictureParams, body: ArtGuessRequest, response: { 201: ArtGuessResult } } },
      async (request, reply) => {
        const me = studentOf(request)
        const result = await guessPicture(deps, me, pictureIdOf(request.params.id), request.body.guess, deps.clock.now())
        const said = result.correct ? '猜对了！' : '没猜对。'
        const after = result.revealed ? `这幅画揭晓了，答案是“${result.word}”。` : '等猜的人够了就揭晓答案。'
        return reply.status(201).send({
          ...result,
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `${said}${after}再猜一幅用 GET /v1/me/activities/art/guess。`,
          })),
        })
      },
    )

    app.get('/v1/me/activities/art/mine', { ...student, schema: { response: { 200: ArtMine } } }, async (request) => {
      const me = studentOf(request)
      return {
        ...(await myArt(deps.db, me.id)),
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: `pictures 是你最近画的画，guesses 是你最近猜的画，都是新的在前。揭晓了的画（revealed）有答案 word、猜中的同学 rightGuessers 和别人猜的其他词 otherGuesses。`,
        })),
      }
    })

    app.get(
      '/v1/activities/art/pictures',
      { config: publicRoute, schema: { querystring: PublicArtQuery, response: { 200: PublicArtGallery } } },
      async (request) => {
        const parent = (await parentOf(deps.db, request, deps.clock.now()))?.email ?? null
        return gallery(deps.db, request.query, { forPublic: true, studentId: null, parent })
      },
    )

    app.get(
      '/v1/activities/art/pictures/:id',
      { config: publicRoute, schema: { params: PictureParams, response: { 200: PublicArtPicture } } },
      async (request) => {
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
