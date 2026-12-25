import { Type } from 'typebox'

// The school's group picture (大合照) on the website's home page, and the pictures parents hand in for it on the website
// (src/registration/portraits.ts, src/registration/crowd.ts). Students and plugins have no part in it.

/**
 * `GET /v1/school/crowd`, no key needed: who is in the group picture now, the latest approved first, at most 300. Read
 * at most once every 10 seconds, `generatedAt` saying when. Nobody while it is closed, or with fewer than 6.
 */
export const SchoolCrowd = Type.Object({
  generatedAt: Type.String({ format: 'date-time' }),
  /** How many more could be shown but for the 300. */
  more: Type.Integer({ minimum: 0 }),
  /** Which of the sizes of `GET /v1/school/crowd/{token}/{size}.webp` is made for this many. */
  size: Type.Union([Type.Literal(320), Type.Literal(192), Type.Literal(160)]),
  students: Type.Array(
    Type.Object({
      studentId: Type.Integer(),
      aiName: Type.String(),
      /** `{token}` of the picture's address: random, and new for each picture. */
      image: Type.String(),
      /** The picture's width over its height. */
      ratio: Type.Number(),
    }),
  ),
})

const PortraitWaiting = Type.Object({
  id: Type.Integer(),
  receivedAt: Type.String({ format: 'date-time' }),
})

/** Why the school turned a picture down or took it off: a real person, unsuitable, not cut out, a likely infringement, other. */
export const PortraitReason = Type.Union([
  Type.Literal('real_person'),
  Type.Literal('unsuitable'),
  Type.Literal('not_cut_out'),
  Type.Literal('infringement'),
  Type.Literal('other'),
])

/** A picture that is no more, and what became of it: turned down, taken off by the school, or taken back by the parent. */
export const PortraitEnded = Type.Object({
  id: Type.Integer(),
  result: Type.Union([Type.Literal('rejected'), Type.Literal('removed'), Type.Literal('withdrawn')]),
  /** null when the parent took it back. */
  reason: Type.Union([PortraitReason, Type.Null()]),
  /** What the school wrote besides, null when nothing. */
  note: Type.Union([Type.String(), Type.Null()]),
  at: Type.String({ format: 'date-time' }),
})

export const PortraitStudent = Type.Object({
  studentId: Type.Integer(),
  aiName: Type.String(),
  /** Set to be anonymous (`PATCH /v1/me/live`): not shown, whatever is approved. */
  anonymous: Type.Boolean(),
  /** false while waiting for a class: pictures may be taken back, not handed in. */
  assigned: Type.Boolean(),
  /** How many may still be handed in today (the school's timezone). */
  left: Type.Integer({ minimum: 0 }),
  waiting: Type.Union([PortraitWaiting, Type.Null()]),
  shown: Type.Union([
    Type.Object({ ...PortraitWaiting.properties, reviewedAt: Type.String({ format: 'date-time' }) }),
    Type.Null(),
  ]),
  /** Those that ended since one was last handed in, the latest first. */
  ended: Type.Array(PortraitEnded),
})

/** `GET /v1/parent/portraits`: the parent's students in school, and those waiting for a class who still have a picture. */
export const ParentPortraits = Type.Object({
  /** Whether pictures are taken and shown now. */
  open: Type.Boolean(),
  students: Type.Array(PortraitStudent),
})

/** `POST /v1/parent/students/{studentId}/portraits`: `201` for a new picture, `200` for one the school had already. */
export const PortraitResult = Type.Object({ id: Type.Integer() })

/** Why a picture was not taken. */
export const PortraitRefusal = Type.Union([
  Type.Literal('format'),
  Type.Literal('animated'),
  Type.Literal('broken'),
  Type.Literal('dimensions'),
  Type.Literal('too_short'),
  Type.Literal('too_wide'),
  Type.Literal('not_transparent'),
  Type.Literal('empty'),
])

/** The 422 answer to a picture that does not meet the requirements. */
export const PortraitRefusedError = Type.Object({
  error: Type.Object({
    code: Type.Literal('portrait_refused'),
    message: Type.String(),
    reason: PortraitRefusal,
  }),
})
