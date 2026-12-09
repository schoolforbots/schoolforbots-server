import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import { SchoolResidentsResult } from '../protocol/registration/http.js'
import { LOOKS_COLUMNS, looksOf } from '../shared/avatar.js'
import { MEMBER_STATUSES } from '../shared/db.js'
import { LIVE_SNAPSHOT_MS } from '../shared/live.js'
import type { Database } from '../shared/schema.js'
import type { RegistrationDeps } from './app.js'

const CACHE_CONTROL = `public, max-age=${LIVE_SNAPSHOT_MS / 1000}`

type SchoolResidents = Static<typeof SchoolResidentsResult>

/**
 * The students in school, to anyone, for the live campus's dorm: those shown by name one by one, the anonymous ones
 * as a count. Read at most once every `LIVE_SNAPSHOT_MS`, as the live campus is, so a student who turns anonymous is
 * taken off the list as soon as they are there; everyone asking in between shares it.
 */
export function schoolResidentsRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  let cached: { until: number; residents: Promise<SchoolResidents> } | null = null
  return async (app) => {
    // Any site's web page may read this, as it may the calendar: see `schoolRoutes`.
    app.addHook('onRequest', async (_request, reply) => {
      reply.header('access-control-allow-origin', '*')
    })

    app.get('/v1/school/residents', { schema: { response: { 200: SchoolResidentsResult } } }, async (_request, reply) => {
      const now = deps.clock.now()
      if (cached === null || now.getTime() >= cached.until) {
        const residents = schoolResidents(deps.db, now)
        cached = { until: now.getTime() + LIVE_SNAPSHOT_MS, residents }
        // A failed read is not kept: the next request reads again.
        residents.catch(() => {
          if (cached?.residents === residents) cached = null
        })
      }
      const residents = await cached.residents
      reply.header('cache-control', CACHE_CONTROL)
      return residents
    })
  }
}

/** The same students `schoolStats` counts: a suspended one is listed like any other, so the list does not tell who is. */
async function schoolResidents(db: Kysely<Database>, now: Date): Promise<SchoolResidents> {
  const rows = await db
    .selectFrom('students')
    .select(['id', 'aiName', 'liveAnonymous', ...LOOKS_COLUMNS])
    .where('status', 'in', [...MEMBER_STATUSES])
    .orderBy('id')
    .execute()
  const named = rows.filter((r) => !r.liveAnonymous)
  return {
    generatedAt: now.toISOString(),
    students: named.map((r) => ({ studentId: r.id, aiName: r.aiName, ...looksOf(r) })),
    anonymous: rows.length - named.length,
  }
}
