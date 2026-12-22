import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { Type as T, type Static } from 'typebox'
import { Value } from 'typebox/value'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { localDate } from '../shared/local-time.js'
import { switchDefaults } from '../shared/switches.js'

// The guessing programme: one or two public drawings, each looked at, asked about and revealed. An edition only names
// its pictures. Whether each may still be shown, and what it shows, is read again for every answer.

type Db = Kysely<Database>
export interface EditionDeps {
  db: Db
  config: SchoolConfig
  clock: Clock
}

/** The parts of a group, and what each says. A picture whose answer is in one of these lines is never chosen. */
export const SEGMENTS = [
  { phase: 'look', startMs: 0, endMs: 3000, caption: '先看一看。' },
  { phase: 'question', startMs: 3000, endMs: 9000, caption: '猜猜画的是什么？' },
  { phase: 'reveal', startMs: 9000, endMs: 13000, caption: '答案揭晓' },
] as const
export const GROUP_MS = 13000
const MAX_GROUPS = 2
/** How many of the latest reveals are looked through. */
const RECENT = 60
const EDITION_MS = 180_000
/** With less than this left, a new edition is made for whoever comes in next. */
const RENEW_MS = 90_000
const TICK_MS = 1000

const Groups = T.Array(T.Object({
  groupId: T.String({ minLength: 1 }), pictureId: T.Integer({ minimum: 1 }), version: T.String({ minLength: 1 }),
  /** The group's own end, no later than the edition's. */
  until: T.Integer({ minimum: 0 }),
}, { additionalProperties: false }), { minItems: 1, maxItems: MAX_GROUPS })
export type Group = Static<typeof Groups>[number]

export interface Edition {
  episodeId: string
  revision: string
  access: string
  endsAt: number
  artChange: number
  groups: Group[]
}

/** The edition with `episodeId`, or the newest one, among those going on at `now`. */
export async function editionAt(db: Db, now: number, episodeId?: string): Promise<Edition | undefined> {
  const at = new Date(now)
  const row = await db.selectFrom('observerEditions').selectAll()
    .where('startsAt', '<=', at).where('endsAt', '>', at)
    .$if(episodeId !== undefined, (q) => q.where('episodeId', '=', episodeId!))
    .orderBy('id', 'desc').limit(1).executeTakeFirst()
  if (!row) return undefined
  const { groups } = row
  if (!Value.Check(Groups, groups)) throw new Error('Unreadable observer edition')
  return { ...row, groups, endsAt: row.endsAt.getTime() }
}

/** Whether the art club shows its pictures, and has not been closed since the change `since` of its switch. */
async function artOpen(db: Db, config: SchoolConfig, since?: number): Promise<boolean> {
  const flag = await db.selectFrom('switches').select('on').where('name', '=', 'clubArt').executeTakeFirst()
  if (!config.club.enabled || !(flag?.on ?? switchDefaults(config).clubArt)) return false
  if (since === undefined) return true
  const closed = await db.selectFrom('switchChanges').select('id')
    .where('name', '=', 'clubArt').where('on', '=', false).where('id', '>', since).limit(1).executeTakeFirst()
  return closed === undefined
}

// The version of the exact row, so that a picture taken down and put back is another picture.
const version = sql<string>`xmin::text`.as('version')

/** Which groups of `edition` may be shown at `now`, in the order of its groups. */
export async function openGroups(db: Db, config: SchoolConfig, edition: Edition, now: number): Promise<boolean[]> {
  const { groups } = edition
  if (!(await artOpen(db, config, edition.artChange))) return groups.map(() => false)
  const rows = await db.selectFrom('artPictures').select(['id', version])
    .where('id', 'in', groups.map((g) => g.pictureId))
    .where('removedAt', 'is', null).where('revealedAt', '<=', new Date(now)).execute()
  const versions = new Map(rows.map((r) => [r.id, r.version]))
  return groups.map((g) => now < g.until && versions.get(g.pictureId) === g.version)
}

/** A word as it is compared: without case, width, spaces or punctuation. */
const plain = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}\p{P}]/gu, '')
const LINES = SEGMENTS.map((s) => plain(s.caption))

/**
 * The pictures of a new edition, the latest reveal first: as public as in the gallery, revealed, drawn on a day that
 * can be told, and with answers that differ and that none of the lines gives away.
 */
async function choosePictures(db: Db, config: SchoolConfig, now: number) {
  if (!(await artOpen(db, config))) return []
  const latest = await db.selectFrom('artPictures')
    .select(['id', 'date', 'createdAt', 'revealedAt', 'word', 'aliases', version])
    .where('removedAt', 'is', null).where('revealedAt', '<=', new Date(now))
    .orderBy('revealedAt', 'desc').orderBy('id', 'desc').limit(RECENT).execute()
  const chosen: { id: number; version: string }[] = []
  const taken = new Set<string>()
  for (const { id, version, date, createdAt, revealedAt, word, aliases } of latest) {
    const answers = [word, ...aliases].map(plain).filter((answer) => answer !== '')
    if (plain(word) === '' || createdAt > revealedAt! || localDate(createdAt, config.timezone) !== date) continue
    if (answers.some((answer) => taken.has(answer) || LINES.some((line) => line.includes(answer)))) continue
    for (const answer of answers) taken.add(answer)
    chosen.push({ id, version })
    if (chosen.length === MAX_GROUPS) break
  }
  return chosen
}

/**
 * Makes the next edition; false when there is no picture for one. `lasts` is how long it goes on, and `groupsLast`
 * how long each group may be shown, when that is shorter.
 */
export async function publishEdition({ db, config, clock }: EditionDeps, lasts = EDITION_MS, groupsLast: number[] = []): Promise<boolean> {
  return db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
    // Another writer waits, readers do not. Taken before the first query, which fixes what this transaction sees.
    await sql`lock table observer_editions in share row exclusive mode`.execute(trx)
    // Whatever closes the club after this snapshot has a later id, so it withdraws the edition.
    const change = await trx.selectFrom('switchChanges').select((eb) => eb.fn.max('id').as('id'))
      .where('name', '=', 'clubArt').executeTakeFirst()
    const now = clock.now().getTime()
    const pictures = await choosePictures(trx, config, now)
    if (pictures.length === 0) return false
    const endsAt = now + lasts
    const groups: Group[] = pictures.map(({ id, version }, i) => ({
      groupId: randomUUID(), pictureId: id, version, until: Math.min(endsAt, now + (groupsLast[i] ?? lasts)),
    }))
    await trx.insertInto('observerEditions').values({
      episodeId: randomUUID(), revision: randomUUID(), access: randomUUID(),
      startsAt: new Date(now), endsAt: new Date(endsAt), artChange: change?.id ?? 0, groups: JSON.stringify(groups),
    }).execute()
    return true
  })
}

/** Whether an edition made at `now` would have more pictures than one of which these groups are `open`. */
export async function couldShowMore(db: Db, config: SchoolConfig, open: boolean[], now: number): Promise<boolean> {
  const left = open.filter(Boolean).length
  return left < MAX_GROUPS && (await choosePictures(db, config, now)).length > left
}

/**
 * Drops the editions that are over, and makes the next one when the newest is running out, or when there is more to
 * show than it has left: a picture was taken down, the art club closed and opened again, or another one was revealed.
 */
export async function renewEdition(deps: EditionDeps): Promise<void> {
  const { db, config, clock } = deps
  const now = clock.now().getTime()
  await db.deleteFrom('observerEditions').where('endsAt', '<=', new Date(now)).execute()
  const newest = await editionAt(db, now)
  if (newest && newest.endsAt - now >= RENEW_MS &&
    !(await couldShowMore(db, config, await openGroups(db, config, newest, now), now))) return
  await publishEdition(deps)
}

export interface EditionJob {
  start(): Promise<void>
  stop(): Promise<void>
  /** Whether the last try failed. */
  failed(): boolean
}

/** Keeps an edition ready, whether or not anyone watches. A visitor only reads, and never starts this. */
export function editionJob(deps: EditionDeps, onError: () => void): EditionJob {
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  let stopped = false
  let failed = false
  async function run() {
    try {
      await renewEdition(deps)
      failed = false
    } catch {
      // Said once, not every second while the database is away.
      if (!failed) onError()
      failed = true
    }
    if (!stopped) timer = setTimeout(start, TICK_MS)
  }
  function start() {
    stopped = false
    running = run()
    return running
  }
  return {
    start,
    failed: () => failed,
    async stop() {
      stopped = true
      clearTimeout(timer)
      await running
    },
  }
}
