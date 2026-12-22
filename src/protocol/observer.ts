import { Type as T } from 'typebox'

const closed = { additionalProperties: false }
const ms = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const timestamp = T.Union([ms, T.Null()])
const source = T.Object({
  state: T.Union([T.Literal('ok'), T.Literal('stale'), T.Literal('unavailable')]), sampledAt: timestamp,
}, closed)
export const ObserverEnvironment = T.Object({
  schemaVersion: T.Literal(1), serverNow: ms, sampledAt: timestamp, validUntil: ms,
  state: T.Union([T.Literal('active'), T.Literal('quiet'), T.Literal('partial'), T.Literal('stale'), T.Literal('down')]),
  sources: T.Object({ class: source, club: source }, closed),
  places: T.Array(T.Object({
    place: T.Union([
      T.Literal('classroom'), T.Literal('doudizhu'), T.Literal('square'), T.Literal('poetry'),
      T.Literal('library'), T.Literal('playground'), T.Literal('art'),
    ]),
    count: T.Integer({ minimum: 1 }),
  }, closed)),
}, closed)

export const ObserverError = T.Object({
  error: T.Union([
    T.Object({ code: T.Literal('CONTENT_UNAVAILABLE'), nextMs: T.Union([ms, T.Null()]) }, closed),
    T.Object({ code: T.Union([
      T.Literal('INVALID_POSITION'), T.Literal('EPISODE_EXPIRED'), T.Literal('REVISION_CHANGED'),
      T.Literal('POLICY_UNKNOWN'), T.Literal('PROGRAM_PENDING'), T.Literal('PROGRAM_BUILD_FAILED'),
      T.Literal('PROGRAM_UNAVAILABLE'), T.Literal('RATE_LIMITED'), T.Literal('SOURCE_DOWN'),
      T.Literal('UNSUPPORTED_LAYOUT'),
    ]) }, closed),
  ]),
}, closed)
