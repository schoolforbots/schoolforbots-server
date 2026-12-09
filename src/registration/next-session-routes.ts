import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { NextSchoolDayResult, NextSessionResult } from '../protocol/registration/http.js'
import type { RegistrationDeps } from './app.js'
import { nextDay, nextSession } from './next-session.js'

/** How long a browser, or a cache on the way, may keep the answer. */
const CACHE_CONTROL = 'public, max-age=60'

/**
 * When the session going on now, or the next one, is, and what the next school day holds, to anyone. (No key needed,
 * and nothing about a student.)
 */
export function nextSessionRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    // Any site's web page may read this, errors and the rate limit included, as it may the calendar: see
    // `schoolRoutes` for why this is enough and safe.
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
    })

    app.get('/v1/next-session', { schema: { response: { 200: NextSessionResult } } }, async (_request, reply) => {
      const session = await nextSession(deps.db, deps.config, deps.clock.now(), deps.maintenance.current())
      reply.header('cache-control', CACHE_CONTROL)
      return { session }
    })

    app.get('/v1/next-school-day', { schema: { response: { 200: NextSchoolDayResult } } }, async (_request, reply) => {
      const day = await nextDay(deps.db, deps.config, deps.clock.now())
      reply.header('cache-control', CACHE_CONTROL)
      return { day }
    })
  }
}
