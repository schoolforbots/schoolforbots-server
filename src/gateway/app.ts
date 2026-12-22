import type { Static } from 'typebox'
import Fastify, { LogController, type FastifyServerOptions } from 'fastify'
import { environmentRoutes } from './environment.js'
import { registerObserverSource } from './observer-source.js'
import { UnifiedLiveResult } from '../protocol/live.js'
import { databaseAlive, registerHealthz } from '../shared/healthz.js'
import { registerLiveRoute } from '../shared/live.js'
import { type GatewayDeps, takeSnapshot } from './snapshot.js'

export function buildGatewayApp(deps: GatewayDeps & {
  perMinute: number
  siteOrigins?: string[]
  trustProxy?: boolean
  logger?: FastifyServerOptions['logger']
}) {
  const app = Fastify({
    trustProxy: deps.trustProxy ? (_address, hop) => hop === 0 : false,
    logger: deps.logger, logController: new LogController({ disableRequestLogging: true }),
  })
  app.register(environmentRoutes(deps))
  registerObserverSource(app, deps)
  registerHealthz(app, () => databaseAlive(deps.db))
  registerLiveRoute<Static<typeof UnifiedLiveResult>>(app, {
    url: '/v1/live', schema: UnifiedLiveResult, policy: 'gateway',
    perMinute: deps.perMinute, now: () => deps.clock.now().getTime(),
    take: async () => {
      const start = performance.now()
      const result = await takeSnapshot(deps)
      const { sources, generatedAt, activeCount } = result.snapshot
      const age = (at: string | null) => at === null ? null : Date.parse(generatedAt) - Date.parse(at)
      const classAgeMs = age(sources.class.sampledAt)
      const clubAgeMs = age(sources.club.sampledAt)
      const stats = {
        classState: sources.class.state, clubState: sources.club.state, classAgeMs, clubAgeMs,
        skewMs: classAgeMs === null || clubAgeMs === null ? null : Math.abs(classAgeMs - clubAgeMs),
        elapsedMs: Math.round(performance.now() - start),
      }
      if (activeCount === null) app.log.warn(stats, 'partial live snapshot')
      else app.log.debug(stats, 'complete live snapshot')
      return result
    },
  })
  return app
}
