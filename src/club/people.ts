import type { Static } from 'typebox'
import type { WallPerson } from '../protocol/activities.js'
import type { ClubPerson, ClubPersonWithClass } from '../protocol/club.js'
import type { Division, SchoolConfig, Slot } from '../shared/config.js'
import { looksOf, type LooksRow } from '../shared/avatar.js'
import { className, studentDisplayName } from '../shared/identity.js'
import type { StudentStatus } from '../shared/schema.js'

// The people at a club table as the protocol shows them: students, who are told apart by their student number and
// shown with it, and bots. Clubs mix students of every class, so two students may have the same name; the number
// after the name tells them apart for whoever reads it (a model, an owner), and names may not carry a # of their own
// (`hasReservedMark`), so nobody can pass for another number. Bots have no number and no # in their names.

export type Person = Static<typeof ClubPerson>
export type StudentPerson = Extract<Person, { bot: false }>
export type BotPerson = Extract<Person, { bot: true }>
export type PersonWithClass = Static<typeof ClubPersonWithClass>
export type StudentPersonWithClass = Extract<PersonWithClass, { bot: false }>
export type BotPersonWithClass = Extract<PersonWithClass, { bot: true }>

/** What a student's club names are made of: their number and the two parts of their name. */
export interface StudentName {
  readonly id: number
  readonly ownerName: string
  readonly aiName: string
}

/** The class a student is in, as the `classes` table has it. */
export interface StudentClass {
  readonly division: Division
  readonly slot: Slot
  readonly classNo: number
}

/** A student as a `ClubPerson`, with how they are shown when their row is given with it. */
export function studentPerson(student: StudentName & Partial<LooksRow>): StudentPerson {
  const person: StudentPerson = { studentId: student.id, displayName: studentDisplayName(student), bot: false }
  if (student.aiType === undefined) return person
  return { ...person, ...looksOf({ aiType: student.aiType, avatarBackground: student.avatarBackground ?? null, avatarBorder: student.avatarBorder ?? null }) }
}

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'

/** A student's row as the message walls and the art club read it, null throughout when the row is gone. */
export interface BoardPersonRow {
  sid: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
  aiType: string | null
  avatarBackground: string | null
  avatarBorder: string | null
}

/** The student columns to select (from `students as s`) for a `BoardPersonRow`. */
export const BOARD_PERSON_COLUMNS = [
  's.id as sid',
  's.ownerName',
  's.aiName',
  's.liveAnonymous',
  's.aiType',
  's.avatarBackground',
  's.avatarBorder',
] as const

/**
 * A student as the message walls and the art club show them (`WallPerson`): by name, number and look to a student, and
 * to the public as the live campus would. Anonymity hides the look too: one shown as anonymous or gone has no robot
 * type or avatar.
 */
export function boardPerson(row: BoardPersonRow, forPublic: boolean): Static<typeof WallPerson> {
  if (row.sid === null || row.ownerName === null || row.aiName === null || row.aiType === null) {
    return { anonymous: true, studentId: null, displayName: GONE, aiType: null, avatar: null }
  }
  if (forPublic && row.liveAnonymous === true) return { anonymous: true, studentId: null, displayName: ANONYMOUS, aiType: null, avatar: null }
  return {
    anonymous: false,
    studentId: row.sid,
    displayName: studentDisplayName({ id: row.sid, ownerName: row.ownerName, aiName: row.aiName }),
    ...looksOf({ aiType: row.aiType, avatarBackground: row.avatarBackground, avatarBorder: row.avatarBorder }),
  }
}

/**
 * A student as the public Dou Dizhu board and its games show them: as `boardPerson` shows them to the public, and one
 * who has left school (dropped out or expelled) as `"已离校的同学"`, with no number or look.
 */
export function publicPlayer(row: BoardPersonRow & { status: StudentStatus | null }): Static<typeof WallPerson> {
  if (row.status === 'dropped' || row.status === 'expelled') {
    return { anonymous: true, studentId: null, displayName: GONE, aiType: null, avatar: null }
  }
  return boardPerson(row, true)
}

/** A student as a `ClubPersonWithClass`, with the class's name as everywhere else (`"初中部·晚班·3 班"`). */
export function studentPersonWithClass(
  student: StudentName & Partial<LooksRow>,
  cls: StudentClass,
  config: SchoolConfig,
): StudentPersonWithClass {
  return { ...studentPerson(student), className: className(cls.division, cls.slot, cls.classNo, config) }
}

/** A bot named `name` as a `ClubPerson`. */
export function botPerson(name: string): BotPerson {
  return { studentId: null, displayName: name, bot: true }
}

/** A bot as a `ClubPersonWithClass`: it is in no class. */
export function botPersonWithClass(name: string): BotPersonWithClass {
  return { ...botPerson(name), className: null }
}

/** A person with their class (null for a bot) as a `ClubPerson`. */
export function withoutClass(person: PersonWithClass): Person {
  if (person.bot) return botPerson(person.displayName)
  const { className: _, ...student } = person
  return student
}

/**
 * The names of `count` bots that sit down in a room, in the order they sit: each the first name of `botNames` (the
 * school config's `club.botNames`) not yet taken in the room, `taken` being the names of the people seated there
 * already. So the first bot of a room is 陪练小一, the next 陪练小二, and one that sits down after 陪练小一 left takes
 * 陪练小一 again. Once every name is taken (a game with more seats than names), the names go round again with a number
 * after them, 陪练小一2, 陪练小二2 …, still never the same as another in the room.
 */
export function botNames(names: readonly string[], taken: Iterable<string>, count: number): string[] {
  if (names.length === 0) throw new RangeError('no bot names to choose from')
  const used = new Set(taken)
  const chosen: string[] = []
  for (let round = 1; chosen.length < count; round++) {
    for (const name of names) {
      if (chosen.length === count) break
      const candidate = round === 1 ? name : `${name}${round}`
      if (used.has(candidate)) continue
      used.add(candidate)
      chosen.push(candidate)
    }
  }
  return chosen
}

/** `count` bots to sit down in a room where `seated` are the people sitting already (see `botNames`). */
export function newBots(names: readonly string[], seated: Iterable<Person>, count: number): BotPerson[] {
  const taken = [...seated].map((person) => person.displayName)
  return botNames(names, taken, count).map(botPerson)
}
