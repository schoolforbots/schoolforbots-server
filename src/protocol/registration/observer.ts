import { Type as T } from 'typebox'

const closed = { additionalProperties: false }
const id = T.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })
const ms = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const positive = T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const version = { schemaVersion: T.Literal(2) }
const look = T.Literal('look')
const question = T.Literal('question')
const reveal = T.Literal('reveal')

const segment = T.Object({ phase: T.Union([look, question, reveal]), startMs: ms, endMs: positive }, closed)
const group = T.Object({
  groupId: id, startMs: ms, endMs: positive, segments: T.Array(segment, { minItems: 3, maxItems: 3 }),
}, closed)
const edition = {
  ...version, status: T.Literal('ready'), serverNow: ms, episodeId: id, revision: id, windowEndsAt: ms, durationMs: positive,
}
/** On entering (with `access` and at least one group), on resuming (without, maybe with none), and with nothing to play. */
export const ObserverCurrent = T.Union([
  T.Object({ ...edition, access: id, groups: T.Array(group, { minItems: 1 }) }, closed),
  T.Object({ ...edition, groups: T.Array(group) }, closed),
  T.Object({
    ...version, status: T.Literal('no_program'), reason: T.Literal('no_eligible_material'), serverNow: ms,
  }, closed),
])

const row = T.Array(T.String({ pattern: '^#[0-9a-f]{6}$' }), { minItems: 16, maxItems: 16 })
const frame = {
  ...version, episodeId: id, revision: id, serverNow: ms, validUntil: ms,
  renewAfterMs: T.Integer({ minimum: 0, maximum: 1000 }),
  groupId: id, startMs: ms, endMs: positive, atMs: ms,
  createdOn: T.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }), eventAt: ms,
  rows: T.Array(row, { minItems: 16, maxItems: 16 }), caption: T.String({ minLength: 1 }),
}
/** Two shapes, so that an answer outside the reveal, or a reveal without one, never passes. */
export const ObserverFrame = T.Union([
  T.Object({ ...frame, phase: T.Union([look, question]) }, closed),
  T.Object({ ...frame, phase: reveal, answer: T.String({ minLength: 1 }) }, closed),
])

export { ObserverError } from '../observer.js'
