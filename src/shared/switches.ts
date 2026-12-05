import type { Kysely } from 'kysely'
import type { FastifyBaseLogger } from 'fastify'
import type { Clock } from './clock.js'
import type { SchoolConfig } from './config.js'
import type { Database } from './schema.js'

export type SwitchName =
  | 'teacherLlm'
  | 'secondLayerTeacher'
  | 'secondLayerChat'
  | 'secondLayerSquare'
  | 'square'
  | 'clubDoudizhu'
  | 'clubPoetry'
  | 'activityWall'
  | 'activityPlayground'
  | 'activityArt'

/**
 * The runtime switches. The class service reads the first three; the club service reads `square` (the after-class
 * square), `secondLayerSquare` (the second layer on the square's lines), and `clubDoudizhu` and `clubPoetry`, one for
 * each club. A club is open only while both its own switch and
 * the clubs' master switch (`club.enabled` of the config, which covers every club) are on; the square only while both
 * `square` and `square.enabled` of the config are. The club service also reads `activityWall`, the message walls (an
 * after-class activity, not a club: `club.enabled` does not cover it), `activityPlayground`, the playground, and
 * `activityArt`, the art club (activities too, whatever the name).
 */
export const SWITCH_NAMES: readonly SwitchName[] = [
  'teacherLlm',
  'secondLayerTeacher',
  'secondLayerChat',
  'secondLayerSquare',
  'square',
  'clubDoudizhu',
  'clubPoetry',
  'activityWall',
  'activityPlayground',
  'activityArt',
]

/** The switches a config may leave out of `switchDefaults`, and their value then. */
const UNLESS_SET = { secondLayerSquare: false, square: true, clubDoudizhu: true, clubPoetry: true, activityWall: true, activityPlayground: true, activityArt: true } as const

/** Each switch's value until it is first changed: the config's `switchDefaults`, with the ones it left out as `UNLESS_SET`. */
export function switchDefaults(config: Pick<SchoolConfig, 'switchDefaults'>): Record<SwitchName, boolean> {
  const out: Record<SwitchName, boolean> = { ...UNLESS_SET, ...config.switchDefaults }
  // A value given as undefined is a value left out.
  for (const name of Object.keys(UNLESS_SET) as (keyof typeof UNLESS_SET)[]) {
    if (typeof out[name] !== 'boolean') out[name] = UNLESS_SET[name]
  }
  return out
}

export interface Switches {
  isOn(name: SwitchName): boolean
  /** Reads the database now. Never rejects: a failed read keeps the values from the last good one. */
  refresh(): Promise<void>
  /** Ends the periodic refresh. */
  stop(): void
}

export interface SwitchesDeps {
  db: Kysely<Database>
  config: Pick<SchoolConfig, 'switchDefaults' | 'switchRefreshSeconds'>
  clock: Clock
  log?: Pick<FastifyBaseLogger, 'error'>
}

export function isSwitchName(name: string): name is SwitchName {
  return (SWITCH_NAMES as readonly string[]).includes(name)
}

/**
 * The runtime switches both services read and an operator changes through the database. A switch with no row has
 * the value from the config. Reads once before it returns, then every `refreshMs`; the timer is unref'd, so it never
 * keeps the process alive.
 */
export async function startSwitches(deps: SwitchesDeps, opts: { refreshMs?: number } = {}): Promise<Switches> {
  const { db, config, log } = deps
  const refreshMs = opts.refreshMs ?? config.switchRefreshSeconds * 1000
  let values: Record<SwitchName, boolean> = switchDefaults(config)
  let running: Promise<void> | null = null

  async function read(): Promise<void> {
    try {
      const rows = await db.selectFrom('switches').select(['name', 'on']).execute()
      const next = switchDefaults(config)
      for (const row of rows) if (isSwitchName(row.name)) next[row.name] = row.on
      values = next
    } catch (err) {
      // Only the error's name: its message can carry connection details.
      log?.error({ err: err instanceof Error ? err.name : 'unknown' }, 'switch refresh failed, keeping the last values')
    }
  }

  // A refresh still running when the next one is asked for is the one that answers it.
  function refresh(): Promise<void> {
    running ??= read().finally(() => {
      running = null
    })
    return running
  }

  await refresh()
  const timer = setInterval(() => void refresh(), refreshMs)
  timer.unref()

  return {
    isOn: (name) => values[name],
    refresh,
    stop: () => clearInterval(timer),
  }
}

/** Sets a switch and records the change, together or not at all. */
export async function setSwitch(db: Kysely<Database>, name: SwitchName, on: boolean, at: Date): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('switches')
      .values({ name, on, updatedAt: at })
      .onConflict((oc) => oc.column('name').doUpdateSet({ on, updatedAt: at }))
      .execute()
    await trx.insertInto('switchChanges').values({ name, on, createdAt: at }).execute()
  })
}

/** The changes made from `from` (included) up to `to` (excluded), oldest first. */
export async function switchChanges(
  db: Kysely<Database>,
  from: Date,
  to: Date,
): Promise<{ name: SwitchName; on: boolean; at: Date }[]> {
  const rows = await db
    .selectFrom('switchChanges')
    .select(['name', 'on', 'createdAt'])
    .where('createdAt', '>=', from)
    .where('createdAt', '<', to)
    .orderBy('createdAt')
    .orderBy('id')
    .execute()
  return rows.filter((r) => isSwitchName(r.name)).map((r) => ({ name: r.name as SwitchName, on: r.on, at: r.createdAt }))
}
