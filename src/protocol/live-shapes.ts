import { Type, type TSchema } from 'typebox'
import { LibraryEntry } from './activities.js'
import { ClassLiveResult, ClubLiveResult } from './http.js'

const closed = { additionalProperties: false }
const classroom = ClassLiveResult.properties.classrooms.items
const table = ClubLiveResult.properties.tables.items
const seat = table.properties.seats.items
export const ReadingLesson = Type.Union([Type.Object(LibraryEntry.properties, closed), Type.Null()])

/** The same rooms, roles and groups carry internal IDs on one hop and public identities on the next. */
export function livePlaces<P extends TSchema, V extends TSchema, R extends TSchema>(person: P, visit: V, reader: R) {
  const students = Type.Array(person)
  const visits = Type.Array(visit)
  const classrooms = Type.Array(Type.Object({
    ...classroom.properties,
    teacher: Type.Object(classroom.properties.teacher.properties, closed),
    step: Type.Object(classroom.properties.step.properties, closed),
    students,
  }, closed))
  const club = Type.Object({
    open: Type.Boolean(),
    lobby: students,
    tables: Type.Array(Type.Object({
      ...table.properties,
      seats: Type.Array(Type.Object({
        ...seat.properties,
        player: Type.Union([
          Type.Null(),
          Type.Object({ bot: Type.Literal(false), person }, closed),
          Type.Object({ bot: Type.Literal(true), name: Type.String() }, closed),
        ]),
      }, closed)),
      waiting: students,
      spectators: students,
    }, closed)),
    square: Type.Object({
      open: Type.Boolean(), students,
      conversations: Type.Array(Type.Object({ conversationId: Type.String(), members: students }, closed)),
    }, closed),
    poetry: Type.Object({ jielong: visits, poemle: visits }, closed),
    library: Type.Object({
      reading: Type.Array(reader),
      wall: visits,
    }, closed),
    playground: Type.Object({ students: visits }, closed),
    art: Type.Object({ students: visits }, closed),
  }, closed)
  return { classrooms, club }
}
