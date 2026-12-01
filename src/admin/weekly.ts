import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { excludeRule } from '../discipline/revoke.js'
import { ApiError } from '../registration/errors.js'
import type { Database } from '../shared/schema.js'
import type { StoredSuggestions, WeeklySuggestions } from '../weekly/review.js'
import { currentWeek, isWeekStart, lastCompletedWeek, weeklyStats, type StoredStats, type WeeklyStats } from '../weekly/stats.js'
import type { AdminDeps } from './app.js'

// The weekly review page: a week's numbers and the model's suggestions, the rules dropped so far, and dropping one.
// The week going on can be read too: its numbers so far, counted at most every `CURRENT_WEEK_MS` and kept in memory
// in between, with no suggestions (the model reviews a week on the Monday after it). A reviewed week is read as stored.
// A stored review names students' lines by id: they are read with it, and a line purged since (past the messages'
// retention) is left out. The log names the kind of a dropped rule and what dropping it took back, never the rule.

/** A line of a student's, as the page shows it. */
export interface ShownLine {
  messageId: number
  /** Who said it: the page links the line to the student. */
  senderId: number
  text: string
  at: string
}

/** A suggested rule as the page shows it: its examples are the lines themselves. */
export interface ShownRule extends Omit<WeeklySuggestions['removeRules'][number], 'examples'> {
  examples: ShownLine[]
}

/** How long the numbers of the week going on are kept before they are counted again. */
export const CURRENT_WEEK_MS = 30 * 60_000

export interface WeeklyPage {
  stats: WeeklyStats
  /** Whether the week is the one going on: its numbers are so far. */
  current: boolean
  /** When the numbers were counted, for a week not reviewed (the week going on, or a review that did not happen); null for a reviewed week, whose numbers are the ones stored then. */
  countedAt: string | null
  /** Null when the week has no review yet: its numbers are then counted as they stand. */
  suggestions: {
    removeRules: ShownRule[] | null
    directions: string[] | null
    failures: StoredSuggestions['failures']
  } | null
  /** Every rule dropped, the latest first. */
  exclusions: { kind: 'word' | 'pattern'; value: string; createdAt: string }[]
}

/** A stored review with the lines it names, the ones still kept. */
async function shown(
  db: Kysely<Database>,
  stats: StoredStats,
  s: StoredSuggestions,
): Promise<Pick<WeeklyPage, 'stats' | 'suggestions'>> {
  const named = [...stats.moderation.secondLayerChat, ...(s.removeRules ?? []).flatMap((r) => r.examples)]
  const ids = [...new Set(named)]
  const rows =
    ids.length === 0
      ? []
      : await db.selectFrom('messages').select(['id', 'senderId', 'text', 'createdAt']).where('id', 'in', ids).execute()
  const byId = new Map<number, ShownLine>()
  for (const l of rows) byId.set(l.id, { messageId: l.id, senderId: l.senderId, text: l.text, at: l.createdAt.toISOString() })
  const lines = (of: number[]) => of.flatMap((id) => byId.get(id) ?? [])
  return {
    stats: { ...stats, moderation: { ...stats.moderation, secondLayerChat: lines(stats.moderation.secondLayerChat) } },
    suggestions: {
      removeRules: s.removeRules?.map((r) => ({ ...r, examples: lines(r.examples) })) ?? null,
      directions: s.directions,
      failures: s.failures,
    },
  }
}

const NOT_A_MONDAY = '要看的一周从星期一算起，日期写成这一天，例如 2026-11-02。'
const EMPTY_RULE = '要停用的词或规则不能是空的。'

const WeeklyQuery = Type.Object({ weekStart: Type.Optional(Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' })) })
const ExclusionBody = Type.Object(
  {
    kind: Type.Union([Type.Literal('word'), Type.Literal('pattern')]),
    value: Type.String({ maxLength: 1000 }),
  },
  { additionalProperties: false },
)

export function weeklyRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock, moderator } = deps

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    // The numbers of the week going on, as last counted.
    let thisWeek: { weekStart: string; countedAt: Date; stats: Promise<WeeklyStats> } | null = null
    const thisWeeksStats = (weekStart: string, now: Date) => {
      if (thisWeek === null || thisWeek.weekStart !== weekStart || now.getTime() - thisWeek.countedAt.getTime() >= CURRENT_WEEK_MS) {
        const entry = { weekStart, countedAt: now, stats: weeklyStats(db, config, weekStart) }
        thisWeek = entry
        // A count that failed is not kept.
        entry.stats.catch(() => {
          if (thisWeek === entry) thisWeek = null
        })
      }
      return thisWeek
    }

    app.get('/weekly', { schema: { querystring: WeeklyQuery } }, async (request): Promise<WeeklyPage> => {
      const now = clock.now()
      const weekStart = request.query.weekStart ?? lastCompletedWeek(now, config.timezone)
      if (!isWeekStart(weekStart)) throw new ApiError(400, 'invalid_request', {}, NOT_A_MONDAY)
      const review = await db
        .selectFrom('weeklyReviews')
        .select(['stats', 'suggestions'])
        .where('weekStart', '=', weekStart)
        .executeTakeFirst()
      const exclusions = await db
        .selectFrom('moderationExclusions')
        .select(['kind', 'value', 'createdAt'])
        .orderBy('createdAt', 'desc')
        .orderBy('id', 'desc')
        .execute()
      const current = weekStart === currentWeek(now, config.timezone)
      let page: Pick<WeeklyPage, 'stats' | 'suggestions' | 'countedAt'>
      if (review !== undefined) page = { ...(await shown(db, review.stats, review.suggestions)), countedAt: null }
      else if (current) {
        const counted = thisWeeksStats(weekStart, now)
        page = { stats: await counted.stats, suggestions: null, countedAt: counted.countedAt.toISOString() }
      } else page = { stats: await weeklyStats(db, config, weekStart), suggestions: null, countedAt: now.toISOString() }
      return {
        ...page,
        current,
        exclusions: exclusions.map((e) => ({ kind: e.kind, value: e.value, createdAt: e.createdAt.toISOString() })),
      }
    })

    app.get('/weekly/weeks', async () => {
      const rows = await db.selectFrom('weeklyReviews').select('weekStart').orderBy('weekStart', 'desc').execute()
      return { weeks: rows.map((r) => r.weekStart), current: currentWeek(clock.now(), config.timezone) }
    })

    app.post('/exclusions', { schema: { body: ExclusionBody } }, async (request) => {
      const { kind } = request.body
      const value = request.body.value.trim()
      if (value === '') throw new ApiError(400, 'invalid_request', {}, EMPTY_RULE)
      const { revoked, lifted } = await excludeRule({ db, config, clock, moderator }, kind, value)
      request.log.info({ kind, revoked, lifted: lifted.length }, 'rule excluded')
      return { revoked, lifted }
    })
  }
}
