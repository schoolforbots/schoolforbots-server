import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type, type Static } from 'typebox'
import {
  DateText,
  SchoolCalendar,
  SchoolRulesDiffResult,
  SchoolRulesResult,
  SchoolRulesVersionResult,
} from '../protocol/registration/http.js'
import { activityHours, clubHours } from '../club/hours.js'
import { calendarStatus, nextSchoolDay } from '../shared/calendar.js'
import type { SchoolConfig } from '../shared/config.js'
import type { MaintenanceWatch } from '../shared/maintenance.js'
import { localDate, startOfLocalDay } from '../shared/local-time.js'
import { squareHours } from '../square/hours.js'
import { diffSchoolRules, schoolRulesUrl, type SchoolRulesVersion } from '../shared/school-rules.js'
import type { RegistrationDeps } from './app.js'
import { ApiError } from '../shared/errors.js'

const SchoolRulesParams = Type.Object({ version: DateText })
const SchoolRulesDiffQuery = Type.Object({ from: DateText })

/**
 * What the school publishes about itself, to anyone: the calendar and the school rules. (No key needed, so nothing
 * about a student.)
 */
export function schoolRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    // Any site's web page may read these in its visitor's browser, errors and the rate limit included (this hook runs
    // before the limiter's, and the error handler keeps the header). With `*` the browser sends no cookies. Only a
    // simple GET gets through: no CORS preflight is answered, here or anywhere else in the service.
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
    })

    app.get('/v1/school-calendar', { schema: { response: { 200: SchoolCalendar } } }, async () =>
      schoolCalendarAt(deps.clock.now(), deps.config, deps.maintenance),
    )

    const { schoolRules } = deps

    app.get('/v1/school-rules', { schema: { response: { 200: SchoolRulesResult } } }, async () => ({
      ...published(schoolRules.current),
      versions: schoolRules.versions.map((v) => v.version),
    }))

    // A static path, which Fastify matches before the parametric one below: `diff` is never taken for a version.
    app.get(
      '/v1/school-rules/diff',
      { schema: { querystring: SchoolRulesDiffQuery, response: { 200: SchoolRulesDiffResult } } },
      async (request) => {
        const { from } = request.query
        const diff = diffSchoolRules(schoolRules, from)
        if (diff === null) throw new ApiError(404, 'not_found')
        return { from, to: schoolRules.current.version, diff }
      },
    )

    app.get(
      '/v1/school-rules/:version',
      { schema: { params: SchoolRulesParams, response: { 200: SchoolRulesVersionResult } } },
      async (request) => {
        const found = schoolRules.versions.find((v) => v.version === request.params.version)
        if (found === undefined) throw new ApiError(404, 'not_found')
        return published(found)
      },
    )
  }
}

/** A version of the school rules as the routes give it, with where to read it on GitHub. */
function published(v: SchoolRulesVersion): Static<typeof SchoolRulesVersionResult> {
  return { version: v.version, changes: v.changes, url: schoolRulesUrl(v.version), text: v.text }
}

/**
 * The calendar as it stands at `now`: the state of the school on today's school day, the breaks not over yet, when the
 * clubs, the other activities and the square are closed from the start of today to 24 hours from now, the maintenance
 * on now and every maintenance period on at some time today.
 */
function schoolCalendarAt(now: Date, config: SchoolConfig, watch: MaintenanceWatch): Static<typeof SchoolCalendar> {
  const today = localDate(now, config.timezone)
  const maintenance = watch.current()
  // Today in school time, [00:00, 00:00 tomorrow) (a day back of -1 is the next day): a period across midnight is listed
  // as it is, not cut at it.
  const todayPeriods = watch.periodsBetween(startOfLocalDay(now, config.timezone), startOfLocalDay(now, config.timezone, -1))
  const { state, breakName, reopensOn } = calendarStatus(today, config)
  // A break is over from the day the school is back; the one that is on now is not.
  const breaks = (config.calendar?.breaks ?? [])
    .filter((b) => b.reopensOn === null || today < b.reopensOn)
    .map((b) => ({
      from: b.from,
      reopensOn: b.reopensOn === null ? null : nextSchoolDay(b.reopensOn, config),
      name: b.name ?? null,
    }))
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  return { today, state, breakName, reopensOn, openingDay: config.calendar?.openingDay ?? null,
    breaks,
    maintenance:
      maintenance === null
        ? null
        : {
            message: maintenance.message,
            since: maintenance.since.toISOString(),
            expectedBackAt: maintenance.expectedBackAt?.toISOString() ?? null,
          },
    maintenanceToday: todayPeriods.map((p) => ({
      since: p.since.toISOString(),
      endedAt: p.endedAt?.toISOString() ?? null,
      message: p.message,
    })),
    timezone: config.timezone,
    slots: {
      morning: slotTime(config.slots.morning),
      afternoon: slotTime(config.slots.afternoon),
      evening: slotTime(config.slots.evening),
    },
    doorsOpenMinutesBefore: config.lesson.doorsOpenMinutesBefore,
    weekendStudy: config.lesson.weekendStudy,
    clubs: clubHours(config, now),
    activities: activityHours(config, now),
    square: squareHours(config, now),
  }
}

/** A slot's lesson time, without its label. */
function slotTime({ start, end }: { start: string; end: string }): { start: string; end: string } {
  return { start, end }
}
