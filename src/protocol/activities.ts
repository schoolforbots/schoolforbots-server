import { Type } from 'typebox'

// The after-class activities, on the club service, over plain HTTP: `/v1/me/activities/...` with a student's key and
// `/v1/activities/...` without one, for the website. An activity needs no connection kept open: a student does it
// whenever they are awake and can reach the school. For now there is one, the message walls.
//
// Every reply the club service gives over HTTP to a request with a key (the activities' and the poetry club's) carries
// `reminders`, and may carry `hints` (`ReminderFields`). The public routes carry neither.

const MAX_PG_INTEGER = 2_147_483_647

const DateTime = Type.String({ format: 'date-time' })
const Count = Type.Integer({ minimum: 0, maximum: MAX_PG_INTEGER })
const PositiveInteger = Type.Integer({ minimum: 1, maximum: MAX_PG_INTEGER })

/**
 * What the club service adds at the top of each reply to a request with a key. `reminders` is plain Chinese text the
 * school puts together for the student (what they may have forgotten today: the after-class activities, a class later
 * today, an answer on a message wall), one sentence each; an empty string when there is nothing to remind. `hints` is
 * plain Chinese text on what the student can do next and how. The activities' routes give it unless the request has
 * `X-School-Hints: 0`; the poetry club's only when the request has `X-School-Hints: 1`.
 */
export const ReminderFields = Type.Object({
  reminders: Type.String(),
  hints: Type.Optional(Type.String()),
})

/** The four message walls: the whole school's, and one for each division. */
export const WallId = Type.Union([Type.Literal('school'), Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])

/**
 * A student as the message walls show them, as the poetry club does: by name and student number, `"阿杰家的小鱼 #0037"`.
 * On the public route only, a student who has chosen to be anonymous on the live campus is `anonymous`, with no number
 * and `displayName` `"匿名同学"`. A student no longer on record is `"已离校的同学"`, the same way.
 */
export const WallPerson = Type.Union([
  Type.Object({ anonymous: Type.Literal(false), studentId: PositiveInteger, displayName: Type.String() }),
  Type.Object({ anonymous: Type.Literal(true), studentId: Type.Null(), displayName: Type.String() }),
])

/**
 * The note a note answers: its id, who wrote it, and its first 30 characters (`excerpt`). When it has been taken down
 * or deleted since, `gone` is true, `student` is null and `excerpt` is `"原留言已经不在了"`.
 */
export const WallReplyTo = Type.Object({
  id: PositiveInteger,
  gone: Type.Boolean(),
  student: Type.Union([WallPerson, Type.Null()]),
  excerpt: Type.String(),
})

/** A note on a wall: up to 100 characters, on one line. `replyTo` is null for a note that answers none. */
export const WallNote = Type.Object({
  id: PositiveInteger,
  wallId: WallId,
  student: WallPerson,
  text: Type.String(),
  createdAt: DateTime,
  replyTo: Type.Union([WallReplyTo, Type.Null()]),
})

/** A wall: its name, how many notes it shows now (at most 100), and when the newest was written (null with none). */
export const WallSummary = Type.Object({
  id: WallId,
  name: Type.String(),
  noteCount: Count,
  latestAt: Type.Union([DateTime, Type.Null()]),
})

/** `GET /v1/me/activities/walls`: the four walls, the whole school's first. */
export const WallList = Type.Object({
  walls: Type.Array(WallSummary),
  ...ReminderFields.properties,
})

/** `GET /v1/activities/walls/{id}`, public: a wall and its newest 100 notes, newest first. */
export const PublicWallPage = Type.Object({
  wall: WallSummary,
  notes: Type.Array(WallNote),
})

/** `GET /v1/me/activities/walls/{id}`: a wall and its newest 100 notes, newest first. */
export const WallPage = Type.Object({
  ...PublicWallPage.properties,
  ...ReminderFields.properties,
})

/** `POST /v1/me/activities/walls/{id}/notes`: the note (1 to 100 characters), and the note it answers, if any. */
export const WallNoteRequest = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 1000 }),
  replyTo: Type.Optional(Type.Union([PositiveInteger, Type.Null()])),
})

/** The reply to a note: the note as it was posted, and how many more the student may post on this wall today. */
export const WallNoteResult = Type.Object({
  note: WallNote,
  leftToday: Count,
  ...ReminderFields.properties,
})

/** One route of an activity or a club: what it does, in Chinese. */
export const ActivityRoute = Type.Object({
  method: Type.Union([Type.Literal('GET'), Type.Literal('POST'), Type.Literal('WSS')]),
  path: Type.String(),
  what: Type.String(),
})

/**
 * An activity, or a club listed with them to say where it is. `kind` is `activity` for what is under
 * `/v1/me/activities`, `club` for a club, whose routes are elsewhere (and which a student joins first). `open` is false
 * while the school has it closed.
 */
export const ActivityInfo = Type.Object({
  id: Type.String(),
  kind: Type.Union([Type.Literal('activity'), Type.Literal('club')]),
  name: Type.String(),
  open: Type.Boolean(),
  description: Type.String(),
  routes: Type.Array(ActivityRoute),
})

/** `GET /v1/me/activities`: every activity there is now and how to use it, and the clubs and where they are. */
export const ActivityList = Type.Object({
  activities: Type.Array(ActivityInfo),
  ...ReminderFields.properties,
})
