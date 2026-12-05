import type { Kysely } from 'kysely'
import { MAX_SUBJECT_CHARS, type Division, type SchoolConfig } from '../shared/config.js'
import { isoWeekday } from '../shared/local-time.js'
import type { Database } from '../shared/schema.js'

// What subject a day's lesson is made for. The subjects are the school's to say: each weekday has one in the config
// (`lesson.weekdaySubjects`), and the admin can set another for one day and division (`lesson_subjects`). `subjectOfDay`
// is the one rule every caller goes by: the prompt, the lesson stored for the day, the import tool.

/**
 * The subject of a lesson on a topic given for its day (a topic lesson), when the admin set no subject for the day.
 * The lesson stores it like any subject, so the session and the opening read it from the lesson.
 */
export const SPECIAL_SUBJECT = '专题'

/** A subject the admin set was refused: blank or too long. The message says why, in Chinese. */
export class SubjectRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SubjectRefused'
  }
}

/** A subject as it is stored: trimmed, not blank, at most `MAX_SUBJECT_CHARS` characters; else `SubjectRefused`. */
export function subjectText(subject: string): string {
  const text = subject.trim()
  if (text === '') throw new SubjectRefused('科目不能为空')
  const chars = [...text].length
  if (chars > MAX_SUBJECT_CHARS) {
    throw new SubjectRefused(`科目不能超过 ${MAX_SUBJECT_CHARS} 个字，现在有 ${chars} 个字`)
  }
  return text
}

/**
 * The configured subject of a weekday (`lesson.weekdaySubjects`), nothing at the weekend. A date names the same weekday
 * in every time zone, so the school's zone does not change the answer.
 */
export function weekdaySubject(config: Pick<SchoolConfig, 'lesson'>, date: string): string | null {
  return config.lesson.weekdaySubjects[isoWeekday(date) - 1] ?? null
}

/** The subject the admin set for a day and division, or null. */
export async function setSubjectOf(db: Kysely<Database>, date: string, division: Division): Promise<string | null> {
  const row = await db
    .selectFrom('lessonSubjects')
    .select('subject')
    .where('date', '=', date)
    .where('division', '=', division)
    .executeTakeFirst()
  return row?.subject ?? null
}

/**
 * The subject of a day's lesson, given what the admin set for the day (`set`) and the topic it is made with: the set
 * subject if there is one; else `SPECIAL_SUBJECT` for a topic; else the weekday's configured subject (null at the
 * weekend).
 */
export function decideSubject(
  config: Pick<SchoolConfig, 'lesson'>,
  p: { date: string; set: string | null; topic: string | null },
): string | null {
  if (p.set !== null) return p.set
  if (p.topic !== null) return SPECIAL_SUBJECT
  return weekdaySubject(config, p.date)
}

/** `decideSubject` for a day and division, with the subject set for it read now. */
export async function subjectOfDay(
  deps: { db: Kysely<Database>; config: Pick<SchoolConfig, 'lesson'> },
  date: string,
  division: Division,
  topic: string | null,
): Promise<string | null> {
  return decideSubject(deps.config, { date, set: await setSubjectOf(deps.db, date, division), topic })
}
