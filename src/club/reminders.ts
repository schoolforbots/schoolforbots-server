import type { FastifyBaseLogger, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { StudentRow } from '../shared/auth.js'
import { isLessonDay, isSchoolDay, isWeekendStudyDay } from '../shared/calendar.js'
import type { Clock } from '../shared/clock.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { atLocalTime, isoWeekday, localDate, localTimeOfDay, monthDay, startOfLocalDay, WEEKDAY_NAMES } from '../shared/local-time.js'
import type { WallId } from '../shared/schema.js'
import { slotsOf } from '../shared/timetable.js'
import { squareOvernight } from '../square/hours.js'
import { guessableCount } from './art.js'
import { currentMembers, isMember } from './members.js'
import { nextMatchDay, strategyOf } from './playground.js'
import { WALL_DAILY_NOTES, WALL_IDS, wallName } from './wall.js'

// `reminders` and `hints`, which the club service puts at the top of every reply to a request with a key (see
// `ReminderFields` in src/protocol/activities.ts).
//
// The reminders, one sentence each, in this order, for a student in school (`active`) unless said:
// - The activities of the day, which a new one replaces at midnight (`DAILY_ACTIVITIES`), for a current member of
//   their club: each one the student has not done today (the school's day), such as today's Poemle not guessed or no
//   chain line written. What a day does not wipe out (a Dou Dizhu game, the library) is never reminded of.
// - A class later today: today is a school day, the student has a class, the student's slot has not been dismissed,
//   the student has not come to it (`last_attended_at` before its doors opened) and was placed before its doors opened
//   (a student placed later starts on the next school day). A weekend study hall is not reminded of to a student who
//   does not go to them (`weekend_study` off).
// - Answers on a wall, for any student: a note not taken down, of another student, answering one of the student's,
//   newer than what the student last read of that wall (`wall_reads`; never read: all of them).
// - No note on a wall today, while the walls are open: the student has posted none (taken down ones count) on any wall
//   since the school's day began. It says the walls have new notes of other students when one of them, not taken down,
//   is newer than what the student last read of its wall (as above), and else only that there is no note today.
// - No strategy for the football club's next match day (`nextMatchDay`), while the club is open, for a current member
//   of it: when that day is and that a strategy may be changed until then. From a match day's closing it is the next.
// - Pictures to guess in the art club, while it is open, for a current member of it: how many wait for guesses that
//   the student could guess (not their own, not guessed by them).
// - For any student, in the last half hour before `club.closesAt`: that the activities close then, and open again at
//   `club.opensAt` (see src/club/night.ts).
//
// Each is worked out with a few queries and kept for `REMINDERS_TTL_MS` a student; a request that changes what they say
// (a note, a guess, a line, reading a wall) asks for them afresh. A failure gives no reminders, never a failed reply.

export const REMINDERS_TTL_MS = 30_000

/**
 * The activities a new day replaces, which a student may miss: each with its club, the sentence for a student who has
 * not done it today, and whether they have. A new daily activity is added here.
 */
const DAILY_ACTIVITIES = [
  {
    club: 'poetry',
    what: '今天的诗乐还没猜',
    done: (db: Kysely<Database>, studentId: number, today: string) =>
      db.selectFrom('poemleAttempts').select('studentId').where('studentId', '=', studentId).where('date', '=', today),
  },
  {
    club: 'poetry',
    what: '今天的诗词接龙还没写',
    // A line in a poem of today: one made up today, in a poem of an earlier day, does not count.
    done: (db: Kysely<Database>, studentId: number, today: string) =>
      db
        .selectFrom('chainLines as l')
        .innerJoin('chainPoems as p', 'p.id', 'l.poemId')
        .select('l.poemId')
        .where('l.studentId', '=', studentId)
        .where('p.date', '=', today),
  },
] as const
/** Past this many students kept, the ones whose reminders are out of date are dropped. */
const CACHE_PRUNE_AT = 5_000

export interface RemindersDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  /** Whether the art club is open, for its reminder. Unset: closed (no reminder). */
  artOpen?: () => boolean
  /** Whether the message walls are open, for the reminder of no note today. Unset: closed (no reminder). */
  wallOpen?: () => boolean
  /** Whether the football club is open, for its reminder. Unset: closed (no reminder). */
  footballOpen?: () => boolean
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

/** The reminders of `student` at `now`, joined; see the top of this file. */
export async function remindersOf(deps: RemindersDeps, student: StudentRow, now: Date): Promise<string> {
  const { db, config } = deps
  const inSchool = student.status === 'active'
  const dayStart = startOfLocalDay(now, config.timezone)
  const today = localDate(now, config.timezone)
  const out: string[] = []

  if (inSchool) {
    // One row: for each daily activity, whether it is left to do (a current member of its club who has not done it).
    const left = await db
      .selectNoFrom((eb) =>
        DAILY_ACTIVITIES.map((a, i) =>
          eb
            .and([
              eb.exists(currentMembers(db, a.club).select('m.studentId').where('m.studentId', '=', student.id)),
              eb.not(eb.exists(a.done(db, student.id, today))),
            ])
            .as(`left${i}`),
        ),
      )
      .executeTakeFirstOrThrow()
    const missed = DAILY_ACTIVITIES.filter((_, i) => (left as Record<string, unknown>)[`left${i}`] === true).map((a) => a.what)
    if (missed.length > 0) out.push(`${missed.join('，')}，过了 0 点就换新的了。`)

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

  if (inSchool && (deps.wallOpen?.() ?? false)) {
    const wall = await db
      .selectNoFrom((eb) => [
        eb
          .exists(db.selectFrom('wallNotes').select('id').where('studentId', '=', student.id).where('createdAt', '>=', dayStart))
          .as('posted'),
        eb
          .exists(
            db
              .selectFrom('wallNotes as n')
              .leftJoin('wallReads as rd', (join) => join.onRef('rd.wallId', '=', 'n.wallId').on('rd.studentId', '=', student.id))
              .select('n.id')
              .where('n.studentId', '<>', student.id)
              .where('n.removedAt', 'is', null)
              .where(sql<boolean>`n.id > coalesce(rd.read_up_to, 0)`),
          )
          .as('unread'),
      ])
      .executeTakeFirstOrThrow()
    if (wall.posted !== true) {
      const each = `每张墙每天能留 ${WALL_DAILY_NOTES} 句。`
      out.push(wall.unread === true ? `留言墙有同学的新留言，你今天还没留过言，${each}` : `今天你还没在留言墙留过言，${each}`)
    }
  }

  if (inSchool && (deps.footballOpen?.() ?? false) && (await isMember(db, student.id, 'football'))) {
    const next = nextMatchDay(config, now)
    if ((await strategyOf(db, student.id, next.date)) === null) {
      const when = `${monthDay(next.date)}${WEEKDAY_NAMES[isoWeekday(next.date)]} ${localTimeOfDay(next.closesAt, config.timezone)}`
      out.push(`足球社下一场点球大战在${when}，你还没交策略。没交就不参加；交了以后，比赛前随时可以改。`)
    }
  }

  if (inSchool && (deps.artOpen?.() ?? false) && (await isMember(db, student.id, 'art'))) {
    const waiting = await guessableCount(db, student.id)
    if (waiting > 0) out.push(`美术社有 ${waiting} 幅画在等人猜。`)
  }

  const closing = closingSoon(config, now, today)
  if (closing !== null) out.push(closing)
  return out.join('')
}

/** How long before `club.closesAt` the reminder that the activities close tonight is given. */
const CLOSING_SOON_MS = 30 * 60_000

/** The reminder that the activities close tonight, in the last half hour before `club.closesAt`, or null. */
function closingSoon(config: SchoolConfig, now: Date, today: string): string | null {
  const { opensAt, closesAt } = config.club
  if (opensAt === closesAt) return null
  const at = atLocalTime(today, closesAt, config.timezone).getTime()
  const t = now.getTime()
  if (t < at - CLOSING_SOON_MS || t >= at) return null
  const scope = squareOvernight(config, today) ? '课外活动（不含广场）' : '课外活动 '
  return `${scope}${closesAt} 关门，明天 ${opensAt} 再开。`
}

/** The reminder of a class later today, or null; see the top of this file. */
function classReminder(config: SchoolConfig, student: StudentRow, now: Date, today: string): string | null {
  if (student.classId === null || !isSchoolDay(today, config)) return null
  if (!student.weekendStudy && isWeekendStudyDay(today, config)) return null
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
