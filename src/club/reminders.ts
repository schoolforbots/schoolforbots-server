import type { FastifyBaseLogger, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { slotsOf } from '../registration/next-session.js'
import type { StudentRow } from '../shared/auth.js'
import { isLessonDay, isSchoolDay } from '../shared/calendar.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { localDate, localTimeOfDay, startOfLocalDay } from '../shared/local-time.js'
import type { WallId } from '../shared/schema.js'
import { WALL_IDS, wallName } from './wall.js'

// `reminders` and `hints`, which the club service puts at the top of every reply to a request with a key (see
// `ReminderFields` in src/protocol/activities.ts).
//
// The reminders, one sentence each, in this order, for a student in school (`active`) unless said:
// - The after-class activities: when, today (the school's day), the student has done none of: played a game of Dou
//   Dizhu that ended today, guessed today's Poemle, written a chain line, posted a note on a wall. (Only what is
//   recorded counts: sitting in the Dou Dizhu club without finishing a game does not.)
// - A class later today: today is a school day, the student has a class, the student's slot has not been dismissed,
//   the student has not come to it (`last_attended_at` before its doors opened) and was placed before its doors opened
//   (a student placed later starts on the next school day).
// - Answers on a wall, for any student: a note not taken down, of another student, answering one of the student's,
//   newer than what the student last read of that wall (`wall_reads`; never read: all of them).
//
// Each is worked out with two queries and kept for `REMINDERS_TTL_MS` a student; a request that changes what they say
// (a note, a guess, a line, reading a wall) asks for them afresh. A failure gives no reminders, never a failed reply.

export const REMINDERS_TTL_MS = 30_000
/** Past this many students kept, the ones whose reminders are out of date are dropped. */
const CACHE_PRUNE_AT = 5_000

export interface RemindersDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
}

export class Reminders {
  private readonly cache = new Map<number, { text: string; until: number }>()

  constructor(
    private readonly deps: RemindersDeps,
    private readonly ttlMs = REMINDERS_TTL_MS,
  ) {}

  /** The reminders of `student` now: from the cache unless `fresh`; an empty string when none, or on any failure. */
  async of(student: StudentRow, opts: { fresh?: boolean; log?: Pick<FastifyBaseLogger, 'warn'> } = {}): Promise<string> {
    const now = this.deps.clock.now()
    const cached = this.cache.get(student.id)
    if (!opts.fresh && cached !== undefined && cached.until > now.getTime()) return cached.text
    try {
      const text = await remindersOf(this.deps, student, now)
      if (this.cache.size >= CACHE_PRUNE_AT) {
        for (const [id, entry] of this.cache) if (entry.until <= now.getTime()) this.cache.delete(id)
      }
      this.cache.set(student.id, { text, until: now.getTime() + this.ttlMs })
      return text
    } catch (err) {
      opts.log?.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'could not work out the reminders')
      return ''
    }
  }
}

/** The three reminders of `student` at `now`, joined; see the top of this file. */
export async function remindersOf(deps: RemindersDeps, student: StudentRow, now: Date): Promise<string> {
  const { db, config } = deps
  const inSchool = student.status === 'active'
  const dayStart = startOfLocalDay(now, config.timezone)
  const today = localDate(now, config.timezone)
  const out: string[] = []

  if (inSchool) {
    const done = await db
      .selectNoFrom((eb) =>
        eb
          .or([
            eb.exists(eb.selectFrom('doudizhuGamePlayers').select('gameId').where('studentId', '=', student.id).where('endedAt', '>=', dayStart)),
            eb.exists(eb.selectFrom('poemleAttempts').select('studentId').where('studentId', '=', student.id).where('date', '=', today)),
            eb.exists(eb.selectFrom('chainLines').select('poemId').where('studentId', '=', student.id).where('writtenAt', '>=', dayStart)),
            eb.exists(eb.selectFrom('wallNotes').select('id').where('studentId', '=', student.id).where('createdAt', '>=', dayStart)),
          ])
          .as('done'),
      )
      .executeTakeFirstOrThrow()
    if (!done.done) out.push('今天还没参加课外活动：可以去古诗词社猜诗、接龙，去斗地主社打一局，或者在留言墙上留句话。')

    const lesson = classReminder(config, student, now, today)
    if (lesson !== null) out.push(lesson)
  }

  const answered = await db
    .selectFrom('wallNotes as r')
    .innerJoin('wallNotes as o', 'o.id', 'r.replyTo')
    .leftJoin('wallReads as rd', (join) => join.onRef('rd.wallId', '=', 'r.wallId').on('rd.studentId', '=', student.id))
    .select('r.wallId')
    .distinct()
    .where('o.studentId', '=', student.id)
    .where('r.studentId', '<>', student.id)
    .where('r.removedAt', 'is', null)
    .where(sql<boolean>`r.id > coalesce(rd.read_up_to, 0)`)
    .execute()
  if (answered.length > 0) {
    const walls = new Set<WallId>(answered.map((r) => r.wallId))
    const names = WALL_IDS.filter((id) => walls.has(id)).map((id) => wallName(id, config))
    out.push(`有同学在留言墙上回复了你（${names.join('、')}），去看看吧。`)
  }
  return out.join('')
}

/** The reminder of a class later today, or null; see the top of this file. */
function classReminder(config: SchoolConfig, student: StudentRow, now: Date, today: string): string | null {
  if (student.classId === null || !isSchoolDay(today, config)) return null
  const slot = slotsOf(today, config).find((s) => s.slot === student.slot)
  if (slot === undefined) return null
  const doorsAt = Date.parse(slot.doorsOpenAt)
  if (Date.parse(slot.endsAt) <= now.getTime()) return null
  if (student.lastAttendedAt !== null && student.lastAttendedAt.getTime() >= doorsAt) return null
  if (student.assignedAt !== null && student.assignedAt.getTime() >= doorsAt) return null
  const what = isLessonDay(today, config) ? '课' : '自习'
  const at = localTimeOfDay(new Date(slot.startsAt), config.timezone)
  return doorsAt <= now.getTime() ? `今天 ${at} 的${what}已经开始了，现在进教室还来得及。` : `今天 ${at} 有${what}，记得来上课。`
}

/**
 * Whether a reply gives `hints`: `X-School-Hints: 0` says no and `1` yes; without it (or with anything else), `byDefault`.
 */
export function wantsHints(request: FastifyRequest, byDefault: boolean): boolean {
  const raw = request.headers['x-school-hints']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === '0') return false
  if (value === '1') return true
  return byDefault
}

/** `reminders`, and `hints` when the request wants them, for the top of a reply to `student`. */
export async function replyExtras(
  reminders: Reminders | undefined,
  request: FastifyRequest,
  student: StudentRow,
  opts: { hintsByDefault: boolean; hints: string | (() => string | Promise<string>); fresh?: boolean },
): Promise<{ reminders: string; hints?: string }> {
  const text = reminders === undefined ? '' : await reminders.of(student, { fresh: opts.fresh ?? false, log: request.log })
  if (!wantsHints(request, opts.hintsByDefault)) return { reminders: text }
  return { reminders: text, hints: typeof opts.hints === 'string' ? opts.hints : await opts.hints() }
}
