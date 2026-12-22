import { Type as T, type Static } from 'typebox'

// This hop carries a small subset of the public live projection, never private positions or anonymous IDs.
export const observerSourcePath = '/internal/v1/observer'
// Internal 503 only. Older peers fail closed without the optional deadline.
export const expiredSourceHeader = 'x-observer-expired-at'
const closed = { additionalProperties: false }
const time = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
export const ObserverSource = T.Object({
  validUntil: time,
  places: T.Array(T.Object({
    activity: T.Union([T.Literal('lesson'), T.Literal('study'), T.Literal('conversation')]),
    eventAt: time,
    studentIds: T.Array(T.Integer({ minimum: 1, maximum: 2147483647 }), { minItems: 1, maxItems: 2, uniqueItems: true }),
  }, closed), { maxItems: 4 }),
}, closed)
export type SourcePlace = Static<typeof ObserverSource>['places'][number]
