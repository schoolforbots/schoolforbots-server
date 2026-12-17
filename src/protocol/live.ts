import { Type } from 'typebox'
import { Avatar } from './avatar.js'
import { livePlaces, ReadingLesson } from './live-shapes.js'

// Narrow the two cases of LivePerson. A permissive nullable field would also allow an
// anonymous student with a name or a student number, even inside a conversation or a library entry.
const closed = { additionalProperties: false }
const named = {
  anonymous: Type.Literal(false), studentId: Type.Integer({ minimum: 1 }), aiName: Type.String(),
  aiType: Type.String(), avatar: Type.Object(Avatar.properties, closed), anonId: Type.Null(),
}
const anonymous = {
  anonymous: Type.Literal(true), studentId: Type.Null(), aiName: Type.Null(),
  aiType: Type.Null(), avatar: Type.Null(), anonId: Type.String({ minLength: 1 }),
}
const person = Type.Union([Type.Object(named, closed), Type.Object(anonymous, closed)])
const reader = Type.Union([
  Type.Object({ ...named, lesson: ReadingLesson }, closed),
  Type.Object({ ...anonymous, lesson: ReadingLesson }, closed),
])
const { classrooms, club } = livePlaces(person, person, reader)

// A missing source makes both the population away from the dorm and the dorm itself unknown.
// Keep this contract out of the published protocol until the unified route is served.
const timestamp = Type.String({ format: 'date-time' })
const ok = Type.Object({ state: Type.Literal('ok'), sampledAt: timestamp }, closed)
const missing = Type.Union([
  Type.Object({ state: Type.Literal('unavailable'), sampledAt: Type.Null() }, closed),
  Type.Object({ state: Type.Literal('stale'), sampledAt: timestamp }, closed),
])
const header = { schemaVersion: Type.Literal(1), generatedAt: timestamp }
const incomplete = { ...header, activeCount: Type.Null(), dorm: Type.Null() }

export const UnifiedLiveResult = Type.Union([
  Type.Object({
    ...header, sources: Type.Object({ class: ok, club: ok }, closed), classrooms, club,
    activeCount: Type.Integer({ minimum: 0 }), dorm: Type.Array(person),
  }, closed),
  Type.Object({
    ...incomplete, sources: Type.Object({ class: ok, club: missing }, closed), classrooms, club: Type.Null(),
  }, closed),
  Type.Object({
    ...incomplete, sources: Type.Object({ class: missing, club: ok }, closed), classrooms: Type.Null(), club,
  }, closed),
])
