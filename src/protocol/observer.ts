import { Type as T } from 'typebox'

// The campus observer is read by website visitors only. A page stops at anything it does not know, so every object
// is closed: a field added, renamed or left out is a new format.
const closed = { additionalProperties: false }
const ms = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const timestamp = T.Union([ms, T.Null()])
const source = T.Object({
  state: T.Union([T.Literal('ok'), T.Literal('stale'), T.Literal('unavailable')]), sampledAt: timestamp,
}, closed)

// Only people proven to take part, as totals. Nothing here tells one student from another.
const classActivity = T.Object({
  place: T.Literal('classroom'),
  division: T.Union([T.Literal('primary'), T.Literal('junior'), T.Literal('senior')]),
  kind: T.Union([T.Literal('lesson'), T.Literal('study')]),
  count: T.Integer({ minimum: 1 }),
}, closed)
const squareActivity = T.Object({
  place: T.Literal('square'), division: T.Null(), kind: T.Literal('conversation'), count: T.Integer({ minimum: 2 }),
}, closed)

export const ObserverEnvironment = T.Object({
  schemaVersion: T.Literal(2), serverNow: ms, sampledAt: timestamp, validUntil: ms,
  state: T.Union([T.Literal('active'), T.Literal('quiet'), T.Literal('partial'), T.Literal('stale'), T.Literal('down')]),
  sources: T.Object({ class: source, club: source }, closed),
  places: T.Array(T.Object({
    place: T.Union([
      T.Literal('classroom'), T.Literal('doudizhu'), T.Literal('square'), T.Literal('poetry'),
      T.Literal('library'), T.Literal('playground'), T.Literal('art'),
    ]),
    count: T.Integer({ minimum: 1 }),
  }, closed)),
  calendar: T.Object({
    phase: T.Union([T.Literal('day'), T.Literal('night')]),
    reason: T.Union([T.Literal('in_session'), T.Literal('after_hours'), T.Literal('no_school')]),
    nextSchoolDay: T.Union([T.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }), T.Null()]),
  }, closed),
  activities: T.Array(T.Union([classActivity, squareActivity]), { maxItems: 4 }),
}, closed)

export const ObserverError = T.Object({
  error: T.Union([
    T.Object({
      code: T.Literal('CONTENT_UNAVAILABLE'), startMs: ms, endMs: ms, nextMs: T.Union([ms, T.Null()]),
    }, closed),
    T.Object({ code: T.Union([
      T.Literal('UNSUPPORTED_FORMAT'), T.Literal('INVALID_POSITION'), T.Literal('EPISODE_EXPIRED'),
      T.Literal('REVISION_CHANGED'), T.Literal('POLICY_UNKNOWN'), T.Literal('PROGRAM_PENDING'),
      T.Literal('PROGRAM_BUILD_FAILED'), T.Literal('PROGRAM_UNAVAILABLE'), T.Literal('SOURCE_DOWN'),
      T.Literal('RATE_LIMITED'),
    ]) }, closed),
  ]),
}, closed)
