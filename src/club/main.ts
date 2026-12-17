import { createLiveListener } from '../shared/live-source.js'
import { setTimeout as delay } from 'node:timers/promises'
import type { FastifyBaseLogger } from 'fastify'
import { buildProviders, createLlm } from '../llm/client.js'
import { loadPrompts } from '../llm/prompts.js'
import { loadModerationData } from '../moderation/load.js'
import { startLiveModerator } from '../moderation/rules.js'
import { createSecondLayer } from '../moderation/second-layer.js'
import { recordOpsEvent, recordStart } from '../ops/events.js'
import { systemClock } from '../shared/clock.js'
import { loadClubEnv, loadSchoolConfig } from '../shared/config.js'
import { assertMigrationsUpToDate, createDb } from '../shared/db.js'
import { startMaintenanceWatch } from '../shared/maintenance.js'
import { startSwitches } from '../shared/switches.js'
import { loadPoetryBank } from './poetry-bank.js'
import { loadArtWords, type ArtBank } from './art-words.js'
import { createShutdown, SHUTDOWN_DEADLINE_MS } from '../shared/shutdown.js'
import { doudizhuGame } from './doudizhu-game.js'
import { createRecorder, nextGameId, storedDoudizhuOptions } from './recorder.js'
import { createClubService, startClubService } from './service.js'
import { loadWordLists } from './word-lists.js'

async function main(): Promise<void> {
  // Only what this service uses: no mail. The word lists check the poetry club's chain lines and the message walls'
  // notes; the model is only for the second check of the square's lines.
  const env = loadClubEnv(process.env)
  const config = loadSchoolConfig(env.configPath)
  // The model's prompts and providers are read before anything starts, as in the class service: a missing prompt file
  // or key stops the start.
  const prompts = loadPrompts(env.promptsDir)
  const providers = env.llmFake ? {} : buildProviders(config, process.env)
  if (env.llmFake) console.warn('[club] LLM_FAKE=1：大模型的每次调用都只拿写死的回复，不联网也不花钱（仅限本地开发使用）')
  // The word lists are read before anything starts: a missing or malformed list stops the start.
  const wordLists = loadWordLists(config.club.wordLists)
  const poetry = loadPoetryBank(env.poetryDir)
  // The art club's words: one that cannot be read stops nothing but new drawings (see art-words.ts).
  let artBank: ArtBank | null = null
  try {
    artBank = loadArtWords(env.artDir, (message) => console.warn(message))
  } catch (err) {
    console.error(`[art] 读不了美术社的词库，现在不能画新画，猜画照常：${err instanceof Error ? err.message : '未知错误'}`)
  }

  // The registration service migrates the database; this one only checks that it has, and does not start otherwise.
  const db = createDb(env.databaseUrl, env.databaseTimeouts)
  await assertMigrationsUpToDate(db)
  // Counted for the alert about a service that keeps restarting. Failing to note it does not stop the start.
  await recordStart(db, 'club', systemClock.now()).catch((err: unknown) =>
    console.error('Could not record the start', err instanceof Error ? err.name : 'unknown'),
  )

  // What starts before the service logs through the service's logger, made with the service below.
  let logger: FastifyBaseLogger | undefined
  const log = {
    info: (obj: unknown, msg?: string) => logger?.info(obj, msg),
    warn: (obj: unknown, msg?: string) => logger?.warn(obj, msg),
    error: (obj: unknown, msg?: string) => logger?.error(obj, msg),
  }

  // The moderation rules less the ones dropped in the admin, read again every few seconds, as in the other services.
  const moderator = await startLiveModerator(
    { db, data: loadModerationData(env.moderationDataDir), log },
    { refreshMs: config.switchRefreshSeconds * 1000 },
  )

  // Read before the first tick: a service started while it is on lets nobody in.
  const maintenance = await startMaintenanceWatch({ db, config, log })
  // Each club's runtime switch, read every `switchRefreshSeconds` as in the other services; also before the first tick.
  const switches = await startSwitches({ db, config, clock: systemClock, log })

  // The model, with the cost of every call recorded, for the second check of the square's lines (the
  // `secondLayerSquare` switch). The monthly budget is watched by the registration service, as for the class service.
  const llm = createLlm({ db, config, clock: systemClock, providers, fake: env.llmFake, log })
  const secondLayer = createSecondLayer({ config, llm, switches, prompts, log })

  // What the alert mails count: a failed tick or round, a room that failed, an unexpected error in a connection.
  // Noted without holding anything up; a failed write is only logged.
  const noteInternalError = () => recordOpsEvent(db, { service: 'club', kind: 'internal_error', at: systemClock.now() }, log)

  // The games are stored in the background; their numbers go on from the largest stored.
  const recorder = createRecorder({ db, clock: systemClock, log })
  const firstGameId = await nextGameId(db)

  const service = createClubService({
    liveListener: createLiveListener('club', process.env),
    db,
    config,
    clock: systemClock,
    game: doudizhuGame({
      timeBankSeconds: config.club.timeBankSeconds,
      trusteeDelaySeconds: config.club.trusteeDelaySeconds,
      botThinkMillis: config.club.botThinkMillis,
      ...storedDoudizhuOptions({ db, clock: systemClock, timeZone: config.timezone, recorder, firstGameId, log }),
    }),
    wordLists,
    maintenance,
    switches,
    poetry: { poetry, moderator },
    activities: { moderator, artBank },
    square: { moderator, secondLayer },
    trustProxy: env.trustProxy,
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    onInternalError: noteInternalError,
  })
  const { app } = service
  logger = app.log
  if (!config.club.enabled) app.log.warn({}, 'club.enabled is false: the club service runs, and lets nobody in')

  // Ticks once before it listens, then on every interval.
  const ticker = await startClubService(service, { port: env.clubPort, onTickFailure: noteInternalError })

  const drainMs = config.club.recordDrainSeconds * 1000
  const shutdown = createShutdown(
    async (signal) => {
      app.log.info({ signal }, 'shutting down')
      maintenance.stop()
      switches.stop()
      moderator.stop()
      await ticker.stop() // waits for a tick still running
      // A round of the students online still going gets half the usual time to stop; past it the stop goes on (a round
      // that ends after it sends nobody out).
      await Promise.race([service.roundsDone(), delay(SHUTDOWN_DEADLINE_MS / 2)])
      // Nobody comes in from now on; the games being played are played out, their records stored (at most drainMs),
      // and then everyone is disconnected.
      await service.stop(drainMs)
      await app.close()
      await db.destroy()
    },
    // The wait for the records comes on top of the usual time to stop.
    { deadlineMs: SHUTDOWN_DEADLINE_MS + drainMs },
  )
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  console.error('Club service failed to start', err)
  process.exit(1)
})
