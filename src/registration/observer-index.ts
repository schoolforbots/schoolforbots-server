import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { Type as T, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { Focus, Phase, Scene } from '../protocol/registration/observer.js'
import type { Clock } from '../shared/clock.js'
import { squareConfig, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { localDate } from '../shared/local-time.js'
import { MEMBER_STATUSES } from '../shared/schema.js'
import { switchDefaults } from '../shared/switches.js'

type Db = Kysely<Database>
const closed = { additionalProperties: false }
const time = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const text = T.String({ minLength: 1 })
const opaqueId = T.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })
const slot = { startsAt: time, windowEndsAt: time, retainUntil: time }
const segment = { startMs: time, endMs: time, phase: T.Optional(Phase) }
const group = {
  // Internal dependencies, including people mentioned only in a later caption. Never part of Scene.
  studentIds: T.Optional(T.Array(T.Integer({ minimum: 1, maximum: 2147483647 }), { uniqueItems: true })),
  sourceRef: text, sequence: time, eventAt: time, scene: Scene, focus: Focus,
  pictureId: T.Optional(T.Integer({ minimum: 1 })), hint: T.Optional(text), caption: T.Optional(T.String()),
}
const ready = {
  status: T.Literal('ready'), kind: T.Union([T.Literal('day'), T.Literal('guess')]), durationMs: time,
}
const absent = T.Union([T.Literal('pending'), T.Literal('failed'), T.Literal('no_program')])
const Input = T.Union([
  T.Object({ ...slot, status: absent }, closed),
  T.Object({ ...slot, ...ready, episodeId: T.Optional(opaqueId),
    groups: T.Array(T.Object({ ...group, approvedUntil: time,
      segments: T.Array(T.Object(segment, closed), { minItems: 1 }),
    }, closed), { minItems: 1 }),
  }, closed),
])
export type ApprovedProgram = Static<typeof Input>
const Stored = T.Union([
  T.Object({ status: absent }, closed),
  T.Object({ ...ready, groups: T.Array(T.Object({
    ...group, groupId: opaqueId, pictureVersion: T.Optional(text),
    segments: T.Array(T.Object({ ...segment, segmentId: opaqueId }, closed), { minItems: 1 }),
  }, closed), { minItems: 1 }) }, closed),
])
type Program = Static<typeof Stored>
export type Edition = Extract<Program, { status: 'ready' }>
export type Group = Edition['groups'][number]
export function decode(data: unknown, now: number) {
  if (!Value.Check(Stored, data)) return null
  if (data.status === 'ready') {
    validateTimeline(data, now)
    requireFact(data.groups.every(g => (data.kind === 'guess') === !!g.pictureVersion))
  }
  return data
}
export const start = (g: Group) => g.segments[0]!.startMs
export const end = (g: Group) => g.segments.at(-1)!.endMs

function requireFact(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incomplete or unapproved observer program')
}

type Box = Group['focus']['box']
function contains(a: Box, b: Box) {
  return a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height
}

function checkScene({ scene, focus }: Group) {
  const bounds = { ...scene, x: 0, y: 0 }
  requireFact(contains(bounds, scene.usable) && contains(scene.usable, focus.box))
  if ('layout' in scene) {
    const { participants } = scene
    requireFact(focus.kind === (participants.length === 1 ? 'single' : 'group'))
    requireFact(focus.targets.length === participants.length)
    requireFact(participants.every((p, i) => p.ref === 'p' + (i + 1) && focus.targets[i] === p.ref))
    requireFact(new Set(participants.map(p => p.label)).size === participants.length)
    return
  }
  const actors = new Map(scene.actors.map(a => [a.ref, a]))
  requireFact(actors.size === scene.actors.length)
  for (const [i, actor] of scene.actors.entries()) {
    requireFact(actor.ref === 'p' + (i + 1) && contains(bounds, actor.box))
    requireFact(contains(actor.box, { ...actor.anchor, width: 0, height: 0 }))
  }
  const targets = new Set(focus.targets)
  requireFact(targets.size === focus.targets.length)
  requireFact(focus.kind === 'single' ? targets.size === 1 : focus.kind === 'group' ? targets.size >= 2 : targets.size === 0)
  for (const ref of targets) {
    const actor = actors.get(ref)
    requireFact(actor && contains(focus.box, actor.box))
  }
}

// Bind approval to the exact published row, including its pixels. Even an UPDATE restoring the old
// values after a takedown produces a different tuple. A missing row is never a source of historical data.
export async function artEligibility(db: Db, config: SchoolConfig, ids: number[]) {
  const flag = await db.selectFrom('switches').select('on').where('name', '=', 'clubArt').executeTakeFirst()
  const enabled = config.club.enabled && (flag?.on ?? switchDefaults(config).clubArt)
  if (!enabled) return null
  const rows = await db.selectFrom('artPictures')
    .select(['id', 'removedAt', 'revealedAt', sql<string>`xmin::text`.as('version')])
    .where('id', 'in', ids).execute()
  return new Map(rows.map(row => [row.id, row]))
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}\p{P}]/gu, '')

export function safeClue(picture: { word: string; aliases: string[] }, hint: string,
  scene: Pick<Group['scene'], 'sceneKey' | 'manifestVersion'>) {
  const visible = [hint, scene.sceneKey, scene.manifestVersion, '猜猜画的是什么？', '本轮结束。'].map(normalize)
  return [picture.word, ...picture.aliases].every(word => !visible.some(value => value.includes(normalize(word))))
}

export async function squareVisible(db: Db, config: SchoolConfig, since: Date) {
  const flag = await db.selectFrom('switches').select('on').where('name', '=', 'square').executeTakeFirst()
  if (!squareConfig(config).enabled || !(flag?.on ?? switchDefaults(config).square)) return false
  const closure = await db.selectFrom('switchChanges').select('id').where('name', '=', 'square')
    .where('on', '=', false).where('createdAt', '>=', since).limit(1).executeTakeFirst()
  return !closure
}

function validateTimeline(input: Edition, now: number) {
  const ids = new Set<string>()
  const refs = new Set<string>()
  const pictures = new Set<number>()

  let cursor = 0
  let previous = -1
  let eventAt = -1
  for (const group of input.groups) {
    const { segments } = group
    requireFact(!ids.has(group.groupId))
    ids.add(group.groupId)
    requireFact(group.eventAt <= now && group.eventAt >= eventAt)
    requireFact(group.sequence > previous && !refs.has(group.sourceRef))
    refs.add(group.sourceRef)
    previous = group.sequence
    eventAt = group.eventAt
    checkScene(group)
    for (const s of segments) {
      requireFact(!ids.has(s.segmentId))
      ids.add(s.segmentId)
      requireFact(cursor === s.startMs && cursor < s.endMs)
      cursor = s.endMs
    }
    if (input.kind === 'guess') {
      requireFact(group.studentIds === undefined)
      requireFact(group.focus.kind === 'art' && group.pictureId && !pictures.has(group.pictureId))
      requireFact(group.hint?.trim() && group.caption === undefined && group.scene.actors.length === 0)
      const phases = segments.map(s => s.phase).join(',')
      requireFact(/^question,(hint,)+reveal,closing$/.test(phases))
      pictures.add(group.pictureId)
    } else {
      requireFact(group.studentIds && group.studentIds.length >= group.scene.actors.length)
      if ('layout' in group.scene) requireFact(group.studentIds.length === group.scene.participants.length)
      requireFact(!group.caption || group.studentIds.length > 0)
      requireFact(group.focus.kind !== 'art' && group.pictureId === undefined && group.hint === undefined)
      requireFact(group.caption !== undefined && segments.length === 1 && segments[0]!.phase === undefined)
    }
  }
  requireFact(cursor === input.durationMs)
}

export async function publicMembers(db: Db, groups: Group[], publishing = false) {
  const ids = [...new Set(groups.flatMap(g => g.studentIds ?? []))]
  if (!ids.length) return new Set<number>()
  // A concurrent settings change must either precede validation or revoke the committed groups.
  const rows = await db.selectFrom('students').select('id').where('id', 'in', ids)
    .where('status', 'in', MEMBER_STATUSES).where('liveAnonymous', '=', false)
    .$if(publishing, q => q.orderBy('id').forShare()).execute()
  if (publishing) requireFact(rows.length === ids.length)
  return new Set(rows.map(row => row.id))
}

// In the same transaction as enabling anonymity. Turning it off cannot revive this edition.
export async function withdrawAppearances(db: Db, id: number) {
  await sql`
    update observer_grants g set state = 'revoked', approved_until = null, policy_version = policy_version + 1
    from observer_current c
    where c.revision = g.revision and g.state <> 'revoked' and exists (
      select from jsonb_array_elements(c.program->'groups') as item
      where item->>'sourceRef' = g.source_ref and item->'studentIds' @> jsonb_build_array(${id}::integer)
    )
  `.execute(db)
}

async function prepare(db: Db, config: SchoolConfig, input: Extract<ApprovedProgram, { status: 'ready' }>, now: number) {
  const groups: Group[] = input.groups.map(({ approvedUntil, segments, ...record }) => {
    requireFact(approvedUntil > now)
    return { ...record, groupId: randomUUID(), segments: segments.map(s => ({ ...s, segmentId: randomUUID() })) }
  })
  const edition = { kind: input.kind, durationMs: input.durationMs, status: input.status, groups }
  validateTimeline(edition, now)
  if (input.kind === 'day') await publicMembers(db, groups, true)
  if (input.kind === 'guess') {
    const ids = groups.map(g => g.pictureId!)
    const eligibility = await artEligibility(db, config, ids)
    const details = await db.selectFrom('artPictures')
      .select(['id', 'date', 'createdAt', 'word', 'aliases']).where('id', 'in', ids).execute()
    const pictures = new Map(details.map(p => [p.id, p]))
    for (const g of groups) {
      const row = eligibility?.get(g.pictureId!)
      const picture = pictures.get(g.pictureId!)
      requireFact(row && !row.removedAt && row.revealedAt && row.revealedAt.getTime() <= g.eventAt)
      requireFact(picture && picture.createdAt <= row.revealedAt && localDate(picture.createdAt, config.timezone) === picture.date)
      requireFact(safeClue(picture, g.hint!, g.scene))
      g.pictureVersion = row.version
    }
  }
  return edition
}

/**
 * Internal producer boundary. Automatic refreshes compare the pointer read before collecting facts
 * so a late producer (including a failed one) cannot replace a newer edition.
 */
export async function publish(db: Db, config: SchoolConfig, clock: Clock, input: ApprovedProgram,
  previous?: string | null, confirmSource?: () => void) {
  requireFact(Value.Check(Input, input))
  const now = clock.now().getTime()
  requireFact(input.startsAt <= now && now < input.windowEndsAt && input.windowEndsAt <= input.retainUntil)
  const episodeId = input.status === 'ready' && input.episodeId ? input.episodeId : randomUUID()
  const revision = randomUUID()
  await db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
    if (previous !== undefined) {
      const current = await trx.selectFrom('observerCurrent').select('revision').forUpdate().executeTakeFirst()
      requireFact((current?.revision ?? null) === previous)
    }
    const program = input.status === 'ready' ? await prepare(trx, config, input, now) : { status: input.status }
    await trx.deleteFrom('observerCurrent').execute()
    await trx.insertInto('observerCurrent').values({
      episodeId, revision, access: randomUUID(), startsAt: new Date(input.startsAt),
      windowEndsAt: new Date(input.windowEndsAt), retainUntil: new Date(input.retainUntil),
      program: JSON.stringify(program),
    }).execute()
    if (input.status === 'ready') {
      await trx.insertInto('observerGrants').values(input.groups.map(g => ({
        revision, sourceRef: g.sourceRef, state: 'approved' as const, approvedUntil: new Date(g.approvedUntil),
      }))).execute()
    }
    // If the source expired during eligibility checks or writes, roll back the entire replacement.
    confirmSource?.()
  })
  return { episodeId, revision }
}

// A terminal decision wins even when a delayed approval races it. Never upsert a missing grant.
export async function setPolicy(db: Db, revision: string, sourceRef: string,
  state: 'unknown' | 'revoked' | 'approved', until?: number, expectedVersion?: number) {
  requireFact(state !== 'approved' || (until !== undefined && expectedVersion !== undefined))
  return db.updateTable('observerGrants').set(eb => ({
    state, policyVersion: eb('policyVersion', '+', 1),
    approvedUntil: state === 'approved' ? new Date(until!) : null,
  })).where('revision', '=', revision).where('sourceRef', '=', sourceRef).where('state', '!=', 'revoked')
    .$if(state === 'approved', q => q.where('policyVersion', '=', expectedVersion!))
    .returning('policyVersion').executeTakeFirstOrThrow()
}

export async function expireProgram(db: Db, clock: Clock) {
  // Keep only the opaque edition and deadline so a reconnect can distinguish expiry from an outage.
  await db.transaction().execute(async trx => {
    const expired = await trx.updateTable('observerCurrent').set({ program: '{}', access: randomUUID() })
      .where('windowEndsAt', '<=', clock.now()).where(sql<boolean>`program <> '{}'::jsonb`)
      .returning('revision').executeTakeFirst()
    if (expired) await trx.deleteFrom('observerGrants').where('revision', '=', expired.revision).execute()
  })
}
