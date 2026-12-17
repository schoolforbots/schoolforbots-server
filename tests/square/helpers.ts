import { createClubService, type ClubServiceDeps } from '../../src/club/service.js'
import type { SecondLayer } from '../../src/moderation/second-layer.js'
import { startMaintenanceWatch } from '../../src/shared/maintenance.js'
import { exampleConfig, exampleModerator, type ConfigOverrides } from '../helpers/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { fakeGame } from '../club/helpers/fake-game.js'
import { exampleWordLists } from '../club/helpers/parts.js'

/**
 * The club service with the square on a fresh test database: the example config (with `config` over it), a controllable
 * clock (by default Monday 2 November 2026 at 19:00 in Beijing), the example word lists, and the runtime switches
 * `switches` (unset: all on), and the square's second layer `secondLayer` (unset: none).
 */
export async function buildTestSquare(
  overrides: { liveListener?: ClubServiceDeps['liveListener']; config?: ConfigOverrides; now?: Date; switches?: ClubServiceDeps['switches']; secondLayer?: SecondLayer } = {},
) {
  const { db, destroy: destroyDb } = await createTestDb()
  const config = exampleConfig(overrides.config)
  const clock = createTestClock(overrides.now ?? new Date('2026-11-02T19:00:00+08:00'))
  const maintenance = await startMaintenanceWatch({ db, config }, { refreshMs: 3_600_000 })
  const service = createClubService({
    liveListener: overrides.liveListener,
    db,
    config,
    clock,
    game: fakeGame(),
    wordLists: exampleWordLists,
    maintenance,
    ...(overrides.switches === undefined ? {} : { switches: overrides.switches }),
    square: { moderator: exampleModerator(), ...(overrides.secondLayer === undefined ? {} : { secondLayer: overrides.secondLayer }) },
  })
  try {
    await service.app.ready()
  } catch (err) {
    maintenance.stop()
    await destroyDb()
    throw err
  }
  const square = service.square
  if (square === null) throw new Error('The club service has no square')
  return {
    app: service.app,
    db,
    clock,
    config,
    club: service.club,
    square,
    maintenance,
    tick: service.tick,
    rounds: service.rounds,
    async destroy() {
      await service.roundsDone()
      maintenance.stop()
      await service.app.close()
      await destroyDb()
    },
  }
}
