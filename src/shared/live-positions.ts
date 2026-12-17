import { Type } from 'typebox'
import { livePlaces, ReadingLesson } from '../protocol/live-shapes.js'

// Service-to-service only. No student names, avatars or public anonymous identifiers cross this boundary.
const closed = { additionalProperties: false }
const timestamp = Type.String({ format: 'date-time' })
const header = { version: Type.Literal(1), sampledAt: timestamp }
const studentId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const student = Type.Object({ studentId }, closed)
const visit = { studentId, expiresAt: timestamp }
const { classrooms, club } = livePlaces(student, Type.Object(visit, closed), Type.Object({ ...visit, lesson: ReadingLesson }, closed))

export const ClassPositions = Type.Object({
  ...header, source: Type.Literal('class'), payload: Type.Object({ classrooms }, closed),
}, closed)

export const ClubPositions = Type.Object({ ...header, source: Type.Literal('club'), payload: club }, closed)

export const SquareCount = Type.Object({ ...header, count: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) }, closed)
