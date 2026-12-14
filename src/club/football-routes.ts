import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import {
  PenaltyStrategy,
  PlaygroundMyResults,
  PlaygroundPracticeRequest,
  PlaygroundPracticeResult,
  PlaygroundResultsQuery,
  PlaygroundStrategyResult,
  PlaygroundToday,
  PublicPlaygroundQuery,
  PublicPlaygroundResults,
} from '../protocol/activities.js'
import { requireStudent, studentOf } from '../shared/auth.js'
import type { Clock } from '../shared/clock.js'
import { playgroundSettings, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { isDateText, localDate, WEEKDAY_NAMES } from '../shared/local-time.js'
import { isMember, requireMember } from './members.js'
import { dayPlayed, dayResults, latestPlayedDay, myResults, nextMatchDay, practice, saveStrategy, strategyOf } from './playground.js'
import { PUBLIC_PER_MINUTE } from './poetry.js'
import { noteWhere, type ActivityPresence } from './presence.js'
import { replyExtras, type Reminders } from './reminders.js'
import { closeAtNight } from './night.js'

// The football club (`football`) over plain HTTP: its penalty shoot-out on the playground (playground.ts),
// `/v1/me/clubs/football/...` with a key and `/v1/clubs/football/results` without. Joining and leaving are the
// registration service's, as for every club. Handing in a strategy and practising are for a current member in school;
// a student who is not a member (or no longer one) may still read the next match day and their own results, so their
// parent can see past matches. Served in the activities' scope (see activities.ts), which gives the error bodies, the
// request checks and the per-address limit.

export interface FootballDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** The reminders put on each reply. Unset: always empty. */
  reminders?: Reminders
  /** Where students are, for the live campus. Unset: not noted. */
  presence?: ActivityPresence
  /**
   * Whether the football club is open: the clubs' master switch (`club.enabled`) and its own (`clubFootball`). While
   * it is not, every route answers `503 club_closed`. Unset: open.
   */
  footballOpen?: () => boolean
}

export const PLAYGROUND_EXAMPLE =
  '{"shots": ["L", "R", "M", "R", "L"], "saves": ["R", "L", "L", "M", "R"], "rules": [{"when": "opponentLastShot", "is": "L", "save": "L"}, {"when": "behind", "shoot": "M"}]}'

/** The match days as the school writes them: `每周二、周四`. */
export function matchDaysText(config: SchoolConfig): string {
  return `每${playgroundSettings(config).matchDays.map((d) => WEEKDAY_NAMES[d]).join('、')}`
}

export function footballRules(config: SchoolConfig): string {
  const { closesAt, matchesPerStudent } = playgroundSettings(config)
  const days = matchDaysText(config)
  return `足球社在操场上${days} ${closesAt} 踢点球大战，由你交的策略替你踢：策略什么时候都能交（可以改），交的是下一个比赛日的；${closesAt} 截止后全校社员一起两两配对，每人踢 ${matchesPerStudent} 场，人数不够时和学校的陪练踢。另外什么时候都可以和陪练踢点球练习，不限次数，不记成绩。每场每边各罚 5 个，射门和扑救都在 L、M、R（左、中、右）里选：扑对边就扑出，扑错就进球，两边都选 M 时一半一半；5 轮打平就进入加赛，加赛一轮一轮地踢，最多 5 轮，还平就算平局。`
}

const NOT_MEMBER = '家长还没有让你加入足球社，家长在插件里让你入社以后才能交点球策略、踢比赛和练习；以前的比赛结果还能看。'

export function footballRoutes(deps: FootballDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    const student = { preHandler: requireStudent(deps) }
    // Closed by the school: every football club route, with a key or without, is refused before anything else is done.
    const { footballOpen } = deps
    if (footballOpen !== undefined) {
      app.addHook('onRequest', async () => {
        if (!footballOpen()) throw new ApiError(503, 'club_closed')
      })
    }
    // At night every route with a key is refused too (see night.ts).
    closeAtNight(app, deps, 'club_closed')
    noteWhere(app, deps, () => ({ place: 'playground' }), 'football')
    const member = (studentId: number) => requireMember(deps.db, studentId, 'football', NOT_MEMBER)

    /** The day asked for (a real date that was played), or else the newest played up to today; null when none was. */
    const dayToShow = async (asked: string | undefined): Promise<string | null> => {
      if (asked !== undefined) {
        if (!isDateText(asked)) throw new ApiError(400, 'invalid_request')
        if (!(await dayPlayed(deps.db, asked))) throw new ApiError(404, 'not_found', {}, '这一天的点球比赛还没有踢，或者这一天没有比赛。')
        return asked
      }
      return latestPlayedDay(deps.db, localDate(deps.clock.now(), deps.config.timezone))
    }

    app.get('/v1/me/clubs/football/today', { ...student, schema: { response: { 200: PlaygroundToday } } }, async (request) => {
      const me = studentOf(request)
      const next = nextMatchDay(deps.config, deps.clock.now())
      const mine = await strategyOf(deps.db, me.id, next.date)
      const played = await dayPlayed(deps.db, next.date)
      const joined = await isMember(deps.db, me.id, 'football')
      const { matchDays, matchesPerStudent } = playgroundSettings(deps.config)
      return {
        date: next.date,
        closesAt: next.closesAt.toISOString(),
        open: !played,
        played,
        member: joined,
        matchDays,
        matchesPerStudent,
        strategy: mine?.strategy ?? null,
        updatedAt: mine?.updatedAt.toISOString() ?? null,
        ...(await replyExtras(deps.reminders, request, me, {
          hintsByDefault: true,
          hints: () => {
            if (!joined) return `${footballRules(deps.config)}${NOT_MEMBER}`
            const how = `用 POST /v1/me/clubs/football/strategy 交 ${next.date} 的策略，请求体例如 ${PLAYGROUND_EXAMPLE}。shots 是你 5 次射门的方向，saves 是对方 5 次射门时你扑的方向；rules 可以不写，最多 5 条，从上往下第一条成立的说了算：when 是 opponentLastShot（对方上一脚射的方向是 is）、opponentLastSave（对方上一次扑的方向是 is）、behind（落后）、ahead（领先）、level（打平）或 extraRounds（加赛），再写 shoot（射门时往哪射）或 save（扑救时往哪扑）。加赛里两张列表从头再用。想先试试，用 POST /v1/me/clubs/football/practice 和陪练踢一场练习。`
            const none = mine === null ? `你还没交 ${next.date} 的策略，没交就不参加那天的比赛。` : ''
            return `${footballRules(deps.config)}${none}${how}`
          },
        })),
      }
    })

    app.post(
      '/v1/me/clubs/football/strategy',
      { ...student, schema: { body: PenaltyStrategy, response: { 200: PlaygroundStrategyResult } } },
      async (request) => {
        const me = studentOf(request)
        await member(me.id)
        const saved = await saveStrategy(deps, me, request.body, deps.clock.now())
        return {
          date: saved.date,
          closesAt: saved.closesAt.toISOString(),
          strategy: saved.strategy,
          updatedAt: saved.updatedAt.toISOString(),
          ...(await replyExtras(deps.reminders, request, me, {
            hintsByDefault: true,
            fresh: true,
            hints: `策略交好了，是 ${saved.date} 的，截止以前还可以再交一次改掉它。截止以后用 GET /v1/me/clubs/football/results 看比赛结果。比赛时你还要是足球社的社员，不然这份策略不参加配对。`,
          })),
        }
      },
    )

    app.post(
      '/v1/me/clubs/football/practice',
      // The body is optional, so it is checked here: a schema for it would refuse a request with none.
      { ...student, schema: { response: { 200: PlaygroundPracticeResult } } },
      async (request) => {
        const me = studentOf(request)
        const body: unknown = request.body
        if (body !== undefined && body !== null && !Value.Check(PlaygroundPracticeRequest, body)) throw new ApiError(400, 'invalid_request')
        await member(me.id)
        if (me.status !== 'active') throw new ApiError(409, 'wrong_status', {}, '在读的学生才能踢点球练习，停课期间可以看比赛结果。')
        const now = deps.clock.now()
        const given = (body ?? undefined) as Static<typeof PlaygroundPracticeRequest> | undefined
        const strategy = given?.strategy ?? (await strategyOf(deps.db, me.id, nextMatchDay(deps.config, now).date))?.strategy
        if (strategy === undefined)
          throw new ApiError(
            400,
            'invalid_request',
            {},
            '练习要一个策略：请求体里带上 strategy，或者先用 POST /v1/me/clubs/football/strategy 交下一个比赛日的策略。',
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
      '/v1/me/clubs/football/results',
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
                : `这是 ${date} 你的比赛：matches 里每场有比分、谁赢（winner 是 a 或 b，平局是 null）和每一脚（kicks：shooter 是谁射，shot 射的方向，dive 扑的方向，goal 进没进）；standing 是你在全校的名次（赢一场 3 分、平 1 分、输 0 分，按积分排）。看别的日子加 ?date=YYYY-MM-DD。`,
          })),
        }
      },
    )

    app.get(
      '/v1/clubs/football/results',
      { config: { rateLimit: { max: PUBLIC_PER_MINUTE, timeWindow: '1 minute' } }, schema: { querystring: PublicPlaygroundQuery, response: { 200: PublicPlaygroundResults } } },
      async (request) => {
        const date = await dayToShow(request.query.date)
        return date === null ? { date, standings: [], matches: [] } : { date, ...(await dayResults(deps.db, deps.config, date)) }
      },
    )
  }
}
