import { systemClock } from '../shared/clock.js'
import { loadSchoolConfig } from '../shared/config.js'
import { assertMigrationsUpToDate, createDb } from '../shared/db.js'
import { createShutdown } from '../shared/shutdown.js'
import { buildGatewayApp } from './app.js'
import { loadGatewayEnv } from './config.js'

async function main() {
  const env = loadGatewayEnv(process.env)
  const config = loadSchoolConfig(env.configPath)
  const db = createDb(env.databaseUrl, { statementMs: 1200, lockMs: 600 }, 1200)
  await assertMigrationsUpToDate(db)
  const app = buildGatewayApp({
    db, clock: systemClock, perMinute: config.httpRateLimitPerMinute, siteOrigins: config.siteOrigins, sources: env.sources,
    trustProxy: env.trustProxy, logger: { level: process.env.LOG_LEVEL ?? 'info' },
  })
  app.addHook('onClose', async () => { await db.destroy() })
  const shutdown = createShutdown(async () => { await app.close() })
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  await app.listen({ host: env.host, port: env.port })
}

main().catch((error: unknown) => {
  console.error('Gateway failed to start', error instanceof Error ? error.name : 'unknown')
  process.exit(1)
})
