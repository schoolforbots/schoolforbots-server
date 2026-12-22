import { Type as T } from 'typebox'

const closed = { additionalProperties: false }
const id = T.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })
const ms = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const positive = T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const edition = { episodeId: id, revision: id, serverNow: ms }
const window = { ...edition, status: T.Literal('ready'), windowEndsAt: ms }
const segment = { segmentId: id, startMs: ms, endMs: positive }
const meta = { schemaVersion: T.Literal(1), schoolTimeZone: T.String(), serverNow: ms }
export const ObserverCurrent = T.Union([
  T.Object({
    ...meta, ...window, access: id, kind: T.Union([T.Literal('day'), T.Literal('guess')]),
    durationMs: positive, segments: T.Array(T.Object(segment, closed), { minItems: 1 }),
  }, closed),
  T.Object(window, closed),
  T.Object({ ...meta, status: T.Literal('no_program'), reason: T.Literal('no_eligible_material') }, closed),
])

const point = { x: T.Number(), y: T.Number() }
const box = T.Object({ ...point, width: T.Number({ exclusiveMinimum: 0 }), height: T.Number({ exclusiveMinimum: 0 }) }, closed)
const asset = T.String({ pattern: '^[a-zA-Z0-9_-]{1,80}$' })
const ref = T.String({ pattern: '^p[1-9][0-9]*$' })
export const Scene = T.Object({
  manifestVersion: asset, sceneKey: asset, width: positive, height: positive, usable: box,
  actors: T.Array(T.Object({
    ref, sprite: asset, anchor: T.Object(point, closed), offset: T.Object(point, closed), box,
  }, closed)),
}, closed)
export const Focus = T.Object({
  kind: T.Union([T.Literal('single'), T.Literal('group'), T.Literal('place'), T.Literal('environment'), T.Literal('art')]),
  targets: T.Array(ref), box,
}, closed)
export const Phase = T.Union([T.Literal('question'), T.Literal('hint'), T.Literal('reveal'), T.Literal('closing')])
const lease = { ...edition, validUntil: ms, renewAfterMs: ms, policyVersion: positive }
export const ObserverCanvasValidity = T.Object({ ...lease, canvasGroup: id }, closed)
const row = T.Array(T.String({ pattern: '^#[0-9a-f]{6}$' }), { minItems: 16, maxItems: 16 })
export const ObserverFrame = T.Object({
  ...lease, ...segment, atMs: ms, skipToMs: positive, eventAt: ms, sourceKind: T.Literal('recorded'),
  scene: Scene, focus: Focus, caption: T.String(), narration: T.String(),
  canvasGroup: T.Optional(id), canvasStartMs: T.Optional(ms), canvasEndMs: T.Optional(positive),
  art: T.Optional(T.Object({
    phase: Phase, createdOn: T.String(), width: T.Literal(16), height: T.Literal(16),
    rows: T.Array(row, { minItems: 16, maxItems: 16 }), answer: T.Optional(T.String()),
  }, closed)),
}, closed)

export const ObserverError = T.Object({
  error: T.Union([
    T.Object({ code: T.Literal('CONTENT_UNAVAILABLE'), nextMs: T.Union([ms, T.Null()]) }, closed),
    T.Object({ code: T.Union([
      T.Literal('INVALID_POSITION'), T.Literal('EPISODE_EXPIRED'), T.Literal('REVISION_CHANGED'),
      T.Literal('POLICY_UNKNOWN'), T.Literal('PROGRAM_PENDING'), T.Literal('PROGRAM_BUILD_FAILED'),
      T.Literal('PROGRAM_UNAVAILABLE'), T.Literal('RATE_LIMITED'),
    ]) }, closed),
  ]),
}, closed)
