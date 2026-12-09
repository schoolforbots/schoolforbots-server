import type { Kysely, Transaction } from 'kysely'
import type { Moderator } from '../moderation/moderator.js'
import { breakAfter, speechOn } from '../shared/calendar.js'
import type { Clock } from '../shared/clock.js'
import type { Division, SchoolConfig, Slot } from '../shared/config.js'
import { lessonLockKey, lock, MEMBER_STATUSES } from '../shared/db.js'
import { DEFAULT_AI_TYPE } from '../protocol/avatar.js'
import { LOOKS_COLUMNS, looksOf } from '../shared/avatar.js'
import { className, displayName, withStudentTag } from '../shared/identity.js'
import { atLocalTime, localDate } from '../shared/local-time.js'
import { maintenanceBetween, type Maintenance } from '../shared/maintenance.js'
import type { CallOnQuestions, Database, LessonSegment, SessionKind, SessionMember } from '../shared/schema.js'
import { appendClassEvent, classEventMessage, CUT_SHORT, lockSession, NOOP, stepWritten } from './events.js'
import type { LessonHooks } from './hooks.js'
import type { Hub } from './hub.js'
import { isSchoolDay, planSession } from './planning.js'
import { chunkIntros, markIntroduced, newcomersOf } from './intros.js'
import * as teacher from './teacher.js'
import { classDelayMs, lessonSteps, type StepName } from '../shared/timeline.js'

/**
 * A class session from the moment its doors open until it closes. Its times are the timetable's: the steps of the
 * class, from the opening to the close, come a little later (see `classDelayMs`).
 */
export interface ActiveSession {
  sessionId: number
  classId: number
  division: Division
  slot: Slot
  kind: SessionKind
  startsAt: Date
  /** The dismissal. */
  endsAt: Date
  /** The end of the closing grace period after the dismissal, when the session closes. */
  closeAt: Date
}

/**
 * A step of one class session failed. The tick runs the other sessions all the same, and the step is tried again at
 * the next one, or a few ticks later when the ticks are fast (see `ClassRuntimeDeps.ticksPerRetry`); the session's
 * later steps wait for it.
 */
export class ClassStepError extends Error {
  constructor(
    readonly sessionId: number,
    readonly classId: number,
    readonly step: StepName,
    cause: unknown,
  ) {
    super(`Class step ${step} of session ${sessionId} (class ${classId}) failed`, { cause })
    this.name = 'ClassStepError'
  }
}

/** Whether all that failed in a tick was the steps of some classes (`ClassStepError`), not the tick itself. */
export function onlyClassStepsFailed(err: unknown): boolean {
  if (err instanceof ClassStepError) return true
  return err instanceof AggregateError && err.errors.length > 0 && err.errors.every((e) => e instanceof ClassStepError)
}

export interface ClassRuntime {
  /**
   * Opens the sessions whose doors have opened and runs every step that is due and has not run yet, in order. Throws
   * when anything failed, after doing all the rest: the failure of one session's step, a `ClassStepError`, holds up
   * none of the others. Several failures come as an `AggregateError`.
   */
  tick(): Promise<void>
  /** The class's session from its doors until its close, or null. */
  currentSession(classId: number): ActiveSession | null
  /** Every class's session from its doors until its close (as `currentSession`), with how far it has got. */
  openSessions(): OpenSession[]
}

/** A session open now, as the live campus shows it (see src/class/live.ts). */
export interface OpenSession {
  session: ActiveSession
  /** The teacher's name. */
  teacher: string
  lessonId: number | null
  /** The steps run so far, in order: none before the opening. */
  stepsRun: StepName[]
  /** How many segments the lesson has; 0 in a study hall. */
  segments: number
}

export interface ClassRuntimeDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  hub: Hub
  /** For the hooks; the runtime's own lines are template lines and approved lesson text. */
  moderator: Moderator
  /** Timeline speed: 1 is real time (see `lessonSteps`). */
  speed: number
  hooks: LessonHooks
  /**
   * The maintenance now on, or null (see `MaintenanceWatch`). While it is on, every session between its doors and its
   * dismissal is cut short (see `cutShort`). Unset: never on. Whether a slot opens at all goes by the periods on
   * record instead (see `openDueSlots`), as does whether a session found open at the start is cut short (see
   * `missedMaintenance`).
   */
  maintenance?: () => Maintenance | null
  /**
   * How often a session whose step failed is tried again, in ticks. Unset: 1, at every tick. The service ticks faster
   * when the classes are staggered (see `tickIntervalMs`), and sets this so a failed step is still tried about as
   * often as at its usual pace.
   */
  ticksPerRetry?: number
  /** A program log line. Only step names and numbers go into it, never what anyone said. */
  log?: (obj: object, msg: string) => void
}

/**
 * How late after a session's close its steps still run live, at real-time speed (the timeline speed divides it): any
 * later, the service was down through the close, and the session is finished quietly. The service ticks well within
 * it, so a close it was up for is never that late.
 */
export const LIVE_TOLERANCE_MS = 30_000

const SLOTS: readonly Slot[] = ['morning', 'afternoon', 'evening']
const DIVISIONS: readonly Division[] = ['primary', 'junior', 'senior']

/** The `closing` message sent to whoever is still connected when the session closes. */
const SESSION_OVER = {
  type: 'closing',
  reason: 'session_over',
  message: '这节课已经下课了，下次上课再见。',
} as const

/** What the teacher calls himself when the class's persona is no longer in the config. */
const FALLBACK_TEACHER = '老师'

interface LessonContent {
  subject: string
  title: string
  segments: LessonSegment[]
  callOnQuestions: CallOnQuestions | null
}

/** A session the runtime is running, from its doors until its close step has run. */
interface Tracked {
  session: ActiveSession
  date: string
  lessonId: number | null
  teacher: string
  doorsAt: Date
  /**
   * The steps after the doors, in order, with the moment each is due: the timetable's, later by the class's delay (see
   * `classDelayMs`). The doors stay on the timetable: they push nothing.
   */
  steps: { step: StepName; at: Date }[]
  /** The steps already run: by this runtime, or (read back after a restart) by an earlier one. */
  done: Set<string>
  /** Cut short by maintenance (see `cutShort`): the session is over, and closes at once. */
  cutShort: boolean
  /** To be cut short: maintenance came while no runtime was running the session (see `missedMaintenance`). */
  cutDue: boolean
  /** The ticks the session sits out after a failure before it is tried again (see `ClassRuntimeDeps.ticksPerRetry`). */
  restTicks: number
  lesson?: LessonContent
}

/** An event before it is written: `step` is its key in the session's event log. */
interface PendingEvent {
  step: string
  kind: string
  payload: Record<string, unknown>
}

type Said = Omit<PendingEvent, 'step'>

const teacherLine = (text: string): Said => ({ kind: 'teacher', payload: { kind: 'teacher', text } })

/** Keys the events of one step: the first one carries the step's name, so it marks the step as done. */
const keyed = (base: string, said: Said[]): PendingEvent[] =>
  said.map((s, i) => ({ ...s, step: i === 0 ? base : `${base}#${i + 1}` }))

const before = (a: Date, b: Date) => a.getTime() < b.getTime()

/**
 * Runs the class sessions from the clock: at the doors of a slot of a school day it opens a session for every class
 * that has members, and then runs each step of each session once, in order, when it is due: each class a little after
 * the timetable, by a delay of its own (see `classDelayMs`). A step writes its events, commits, and only then pushes
 * them to whoever is online. Steps are recorded in the database, so a runtime started after a restart, or a tick that
 * comes late, runs the steps it missed in order and never one that already ran.
 */
export function createClassRuntime(deps: ClassRuntimeDeps): ClassRuntime {
  const { db, config, clock, hub, hooks, speed } = deps
  const log = deps.log ?? (() => {})
  const ticksPerRetry = deps.ticksPerRetry ?? 1
  const tracked = new Map<number, Tracked>()
  let loaded = false
  let openedDay: string | null = null
  const openedSlots = new Set<Slot>()
  let running: Promise<void> = Promise.resolve()
  // How late after its close a session's step still runs live, so the close itself (a tick after it) stays live.
  const liveToleranceMs = LIVE_TOLERANCE_MS / speed

  const teacherName = (personaId: string): string =>
    config.teacherPersonas.find((p) => p.id === personaId)?.name ?? FALLBACK_TEACHER

  function timesOf(startsAt: Date, kind: SessionKind) {
    const all = lessonSteps(startsAt, kind, config.lesson, speed, config.teacherAi.answerLeadSeconds)
    const atOf = (name: StepName): Date => {
      const found = all.find((s) => s.step === name)
      if (found === undefined) throw new Error(`The timeline has no ${name} step`)
      return found.at
    }
    return {
      steps: all.filter((s) => s.step !== 'doors'),
      doorsAt: atOf('doors'),
      endsAt: atOf('dismissal'),
      closeAt: atOf('close'),
    }
  }

  // ---- Sessions ----

  /** Starts tracking the sessions not yet dismissed (all of them, or those of one slot on one day). */
  async function loadSessions(filter?: { date: string; slot: Slot }): Promise<void> {
    let query = db
      .selectFrom('classSessions as s')
      .innerJoin('classes as c', 'c.id', 's.classId')
      .select(['s.id', 's.classId', 's.date', 's.slot', 's.kind', 's.lessonId', 's.startsAt', 's.endsAt'])
      .select(['c.division', 'c.teacherPersonaId'])
      .where('s.dismissedAt', 'is', null)
    if (filter !== undefined) query = query.where('s.date', '=', filter.date).where('s.slot', '=', filter.slot)
    const rows = (await query.orderBy('s.startsAt').orderBy('s.id').execute()).filter((r) => !tracked.has(r.id))
    if (rows.length === 0) return

    const written = await db
      .selectFrom('classEvents')
      .select(['sessionId', 'step'])
      .where('sessionId', 'in', rows.map((r) => r.id))
      .execute()
    for (const r of rows) {
      const { steps, doorsAt, closeAt } = timesOf(r.startsAt, r.kind)
      // The same delay for every step, so the class's steps keep their order, and after a restart their times.
      const delayMs = classDelayMs(r.classId, config.lesson, speed)
      const done = new Set(written.filter((w) => w.sessionId === r.id).map((w) => w.step))
      tracked.set(r.id, {
        session: {
          sessionId: r.id,
          classId: r.classId,
          division: r.division,
          slot: r.slot,
          kind: r.kind,
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          closeAt,
        },
        date: r.date,
        lessonId: r.lessonId,
        teacher: teacherName(r.teacherPersonaId),
        doorsAt,
        steps: steps.map(({ step, at }) => ({ step, at: new Date(at.getTime() + delayMs) })),
        done,
        cutShort: done.has(CUT_SHORT),
        cutDue: false,
        restTicks: 0,
      })
    }
  }

  /**
   * What a division does today, decided inside the transaction that opens the sessions, under the lesson store's lock:
   * a change to the lesson is either done before (an approval then counts) or waits for the sessions and is refused,
   * the day being decided. Every writer of a lesson's approval takes this lock first and `planSession` reads under it,
   * so a lesson found approved here cannot go back to a draft before the sessions are written.
   */
  async function decide(
    trx: Transaction<Database>,
    date: string,
    division: Division,
  ): Promise<{ kind: SessionKind; lessonId: number | null }> {
    await lock(trx, lessonLockKey(date, division))
    const plan = await planSession(trx, config, { date, division })
    if (plan.kind === 'study') return { kind: 'study', lessonId: null }
    return { kind: 'lesson', lessonId: plan.lessonId }
  }

  /**
   * Opens the sessions of a slot for every class of it that has members, with who they are, in one transaction:
   * `planSession` reads the sessions already opened that day, so the first one of a division decides for the others.
   */
  async function openSessions(date: string, slot: Slot, startsAt: Date, endsAt: Date): Promise<number> {
    return db.transaction().execute(async (trx) => {
      // One opening at a time per day, so two openings cannot both be "the first of the day".
      await lock(trx, `class-sessions:${date}`)
      const classes = await trx
        .selectFrom('classes')
        .select(['id', 'division'])
        .where('slot', '=', slot)
        .orderBy('id')
        .execute()
      if (classes.length === 0) return 0
      const students = await trx
        .selectFrom('students')
        .select(['id', 'classId', 'ownerName', 'aiName'])
        .where('classId', 'in', classes.map((c) => c.id))
        .where('status', 'in', [...MEMBER_STATUSES])
        .orderBy('id')
        .execute()
      const members = new Map<number, SessionMember[]>()
      for (const s of students) {
        if (s.classId === null) continue
        const list = members.get(s.classId) ?? []
        list.push({ studentId: s.id, displayName: displayName(s.ownerName, s.aiName) })
        members.set(s.classId, list)
      }

      let opened = 0
      for (const division of DIVISIONS) {
        const due = classes.filter((c) => c.division === division && members.has(c.id))
        if (due.length === 0) continue
        const { kind, lessonId } = await decide(trx, date, division)
        const inserted = await trx
          .insertInto('classSessions')
          .values(
            due.map((c) => ({
              classId: c.id,
              date,
              slot,
              kind,
              lessonId,
              startsAt,
              endsAt,
              members: JSON.stringify(members.get(c.id) ?? []),
            })),
          )
          .onConflict((oc) => oc.columns(['classId', 'date']).doNothing())
          .returning('id')
          .execute()
        opened += inserted.length
      }
      return opened
    })
  }

  /**
   * Opens today's slots whose doors have opened and whose close has not come yet, each once; none on a holiday, and
   * none that the school was under maintenance for at any moment from its doors to its close. That goes by the periods
   * on record, so a runtime started after the maintenance (a restart) does not open the slot either.
   */
  async function openDueSlots(now: Date): Promise<void> {
    const today = localDate(now, config.timezone)
    if (openedDay !== today) {
      openedDay = today
      openedSlots.clear()
    }
    if (!isSchoolDay(today, config)) return
    for (const slot of SLOTS) {
      if (openedSlots.has(slot)) continue
      const startsAt = atLocalTime(today, config.slots[slot].start, config.timezone)
      // The doors and the close do not depend on the kind of session.
      const { doorsAt, endsAt, closeAt } = timesOf(startsAt, 'lesson')
      if (before(now, doorsAt) || !before(now, closeAt)) continue
      // Maintenance that is on now started before now, so it is on record too.
      if (await maintenanceBetween(db, doorsAt, closeAt)) {
        openedSlots.add(slot)
        continue
      }
      // Opening again is harmless (a class's session for the day is written once), so a slot only counts as open
      // once its sessions are tracked.
      const opened = await openSessions(today, slot, startsAt, endsAt)
      await loadSessions({ date: today, slot })
      openedSlots.add(slot)
      if (opened > 0) log({ date: today, slot, sessions: opened }, 'class sessions opened')
    }
  }

  /**
   * The class's session from its doors until its close at `now`, the latest one if two overlap; or null. A session cut
   * short is over, closed or not.
   */
  function currentOf(classId: number, now: Date): ActiveSession | null {
    let found: ActiveSession | null = null
    for (const t of tracked.values()) {
      const s = t.session
      if (s.classId !== classId || t.cutShort || before(now, t.doorsAt) || !before(now, s.closeAt)) continue
      if (found === null || before(found.startsAt, s.startsAt)) found = s
    }
    return found
  }

  /**
   * Whether a step of the session runs live: no later than its close plus a short tolerance (30 seconds of lesson
   * time), and while no later session of its class has opened. A session caught up after that (the service was down
   * through its close) is finished quietly: its steps are written and its after-class work is done, but nothing is
   * pushed, nobody is called on, and pending renames are left for the class's next opening. Nobody is disconnected
   * either, except at its close those still connected when no newer session of the class is on (see the close step).
   * A session cut short by maintenance is finished quietly too: everyone was sent home when it came on.
   */
  function isLive(t: Tracked, now: Date): boolean {
    if (t.cutShort) return false
    if (now.getTime() > t.session.closeAt.getTime() + liveToleranceMs) return false
    for (const other of tracked.values()) {
      if (
        other.session.classId === t.session.classId &&
        before(t.session.startsAt, other.session.startsAt) &&
        !before(now, other.doorsAt)
      ) {
        return false
      }
    }
    return true
  }

  // ---- Writing and pushing events ----

  /**
   * Writes events in one transaction and, once it has committed, pushes those the class sees. `build` returns the
   * events, or null to write nothing. Returns the numbers of the events written for the class, or null.
   */
  async function commitAndPush(
    t: Tracked,
    now: Date,
    live: boolean,
    build: (trx: Transaction<Database>) => Promise<PendingEvent[] | null>,
  ): Promise<number[] | null> {
    const { sessionId, classId } = t.session
    const written = await db.transaction().execute(async (trx) => {
      const pending = await build(trx)
      if (pending === null) return null
      const out: (PendingEvent & { seq: number })[] = []
      for (const e of pending) {
        const { step, kind, payload } = e
        const result = await appendClassEvent(trx, { sessionId, step, kind, payload, at: now })
        if (result !== null && e.kind !== NOOP) out.push({ ...e, seq: result.seq })
      }
      return out
    })
    if (written === null) return null
    for (const e of written) {
      t.done.add(e.step)
      if (live) hub.broadcast(classId, classEventMessage({ ...e, at: now }, false))
    }
    return written.map((e) => e.seq)
  }

  /**
   * The renames in the class not yet announced, as events, marked announced as of `now`. The session is locked before
   * the renames, as every step that writes events locks it first (see `lockSession`): the call-on announces them
   * before anything else of its step, the other steps after checking they have not run.
   */
  async function renameEvents(trx: Transaction<Database>, t: Tracked, now: Date): Promise<PendingEvent[]> {
    await lockSession(trx, t.session.sessionId)
    const renames = await trx
      .selectFrom('renameEvents')
      .select(['id', 'studentId', 'oldDisplayName', 'newDisplayName'])
      .where('classId', '=', t.session.classId)
      .where('announcedAt', 'is', null)
      .orderBy('createdAt')
      .orderBy('id')
      .forUpdate()
      .execute()
    if (renames.length === 0) return []
    await trx
      .updateTable('renameEvents')
      .set({ announcedAt: now })
      .where('id', 'in', renames.map((r) => r.id))
      .execute()
    return renames.flatMap((r) =>
      keyed(`rename-${r.id}`, [
        {
          kind: 'rename',
          // The names as classmates are shown them, with the student number; the teacher's line says the number once.
          payload: {
            kind: 'rename',
            studentId: r.studentId,
            oldName: withStudentTag(r.oldDisplayName, r.studentId),
            newName: withStudentTag(r.newDisplayName, r.studentId),
          },
        },
        teacherLine(teacher.renameAnnouncement(r.oldDisplayName, r.newDisplayName, r.studentId)),
      ]),
    )
  }

  /**
   * Runs a step that writes its own events: nothing when it has already run, else the new renames (before the
   * step's events, or after them at the opening) and what `said` returns; a marker when that is nothing.
   */
  function writeStep(
    t: Tracked,
    step: StepName,
    now: Date,
    live: boolean,
    said: (trx: Transaction<Database>) => Promise<Said[]>,
    renames: 'before' | 'after' = 'before',
  ): Promise<number[] | null> {
    return commitAndPush(t, now, live, async (trx) => {
      if (await stepWritten(trx, t.session.sessionId, step)) return null
      const content = keyed(step, await said(trx))
      if (content.length === 0) content.push({ step, kind: NOOP, payload: {} })
      // A session finished quietly leaves the renames to the class's live session.
      const announced = live ? await renameEvents(trx, t, now) : []
      return renames === 'before' ? [...announced, ...content] : [...content, ...announced]
    })
  }

  // ---- What each step says ----

  async function lessonOf(trx: Kysely<Database>, t: Tracked): Promise<LessonContent> {
    if (t.lesson !== undefined) return t.lesson
    if (t.lessonId === null) throw new Error(`Lesson session ${t.session.sessionId} names no lesson`)
    const row = await trx
      .selectFrom('lessons')
      .select(['subject', 'title', 'segments', 'callOnQuestions'])
      .where('id', '=', t.lessonId)
      .executeTakeFirstOrThrow()
    t.lesson = row
    return row
  }

  /** What a study hall looks back on: the lesson titles of the week, at the weekend; none otherwise. */
  async function weekTitlesOf(trx: Transaction<Database>, t: Tracked): Promise<string[]> {
    const plan = await planSession(trx, config, { date: t.date, division: t.session.division })
    return plan.kind === 'study' ? plan.weekTitles : []
  }

  async function openingLine(trx: Transaction<Database>, t: Tracked): Promise<string> {
    if (t.session.kind === 'lesson') {
      const lesson = await lessonOf(trx, t)
      return teacher.openingLesson(t.teacher, lesson.subject, lesson.title)
    }
    // A study hall that day: at the weekend it looks back on the week's lessons.
    const titles = await weekTitlesOf(trx, t)
    return titles.length > 0 ? teacher.openingWeekend(t.teacher, titles) : teacher.openingStudy(t.teacher)
  }

  /** What the opening says about the day, when a speech has greeted the class already: as `openingLine` does. */
  async function dayIntro(trx: Transaction<Database>, t: Tracked): Promise<string> {
    if (t.session.kind === 'lesson') {
      const lesson = await lessonOf(trx, t)
      return teacher.lessonIntro(lesson.subject, lesson.title)
    }
    const titles = await weekTitlesOf(trx, t)
    return titles.length > 0 ? teacher.weekendIntro(titles) : teacher.studyIntro()
  }

  /**
   * The opening of a day with a speech, in place of the usual greeting: the sentences of `speech` filled in for this
   * class (`classSize` is the number of members at the doors), then what the day is.
   */
  async function speechOpening(trx: Transaction<Database>, t: Tracked, speech: string[]): Promise<string[]> {
    const { sessionId, classId, division, slot } = t.session
    const { classNo } = await trx.selectFrom('classes').select('classNo').where('id', '=', classId).executeTakeFirstOrThrow()
    const { members } = await trx
      .selectFrom('classSessions')
      .select('members')
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const vars = {
      teacher: t.teacher,
      className: className(division, slot, classNo, config),
      division: config.divisions[division].label,
      classSize: members.length,
    }
    return [...speech.map((sentence) => teacher.speechLine(sentence, vars)), await dayIntro(trx, t)]
  }

  /** Who joined and who left the class since its previous session; nothing for the class's first session. */
  async function rosterChange(
    trx: Transaction<Database>,
    t: Tracked,
  ): Promise<{ joined: SessionMember[]; left: SessionMember[] } | null> {
    const { sessionId, classId, startsAt } = t.session
    const current = await trx
      .selectFrom('classSessions')
      .select('members')
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const previous = await trx
      .selectFrom('classSessions')
      .select('members')
      .where('classId', '=', classId)
      .where('startsAt', '<', startsAt)
      .orderBy('startsAt', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (previous === undefined) return null
    const was = new Set(previous.members.map((m) => m.studentId))
    const is = new Set(current.members.map((m) => m.studentId))
    const joined = current.members.filter((m) => !was.has(m.studentId))
    const left = previous.members.filter((m) => !is.has(m.studentId))
    return joined.length > 0 || left.length > 0 ? { joined, left } : null
  }

  /**
   * The opening: the teacher greets the class and says what the day is, or on the first school day of the year and
   * the first one after a break gives the speech of the config instead of the usual greeting.
   */
  async function opening(trx: Transaction<Database>, t: Tracked): Promise<Said[]> {
    const speech = speechOn(t.date, config)
    const lines = speech === null ? [await openingLine(trx, t)] : await speechOpening(trx, t, speech)
    const said = lines.map(teacherLine)
    const roster = await rosterChange(trx, t)
    if (roster !== null) {
      // Shown as they look now: the members' snapshot keeps only their names.
      const { joined, left } = roster
      const ids = [...joined, ...left].map((m) => m.studentId)
      const rows = await trx.selectFrom('students').select(['id', ...LOOKS_COLUMNS]).where('id', 'in', ids).execute()
      const looks = new Map(rows.map((r) => [r.id, looksOf(r)]))
      const classmate = (m: SessionMember) => ({
        studentId: m.studentId,
        displayName: withStudentTag(m.displayName, m.studentId),
        ...(looks.get(m.studentId) ?? looksOf({ aiType: DEFAULT_AI_TYPE, avatarBackground: null, avatarBorder: null })),
      })
      said.push({ kind: 'roster', payload: { kind: 'roster', joined: joined.map(classmate), left: left.map(classmate) } })
    }
    // Welcome by name and number the newcomers, and the ones back in a class that knows them; the ones who left are
    // not named aloud. Then the intros of the newcomers who wrote one, as few events as fit, and they count as
    // introduced here: the opening step runs once a session, so each is read once.
    const { members } = await trx
      .selectFrom('classSessions')
      .select('members')
      .where('id', '=', t.session.sessionId)
      .executeTakeFirstOrThrow()
    const rejoined = roster?.joined.map((m) => m.studentId) ?? []
    const { newcomers, welcomed, intros } = await newcomersOf(trx, t.session.classId, members, rejoined)
    if (welcomed.length > 0) said.push(teacherLine(teacher.welcomeNewcomers(welcomed)))
    for (const chunk of chunkIntros(intros)) said.push({ kind: 'intros', payload: { kind: 'intros', intros: chunk } })
    await markIntroduced(trx, t.session.classId, newcomers)
    return said
  }

  async function segment(trx: Transaction<Database>, t: Tracked, k: number): Promise<Said[]> {
    const text = (await lessonOf(trx, t)).segments[k - 1]?.text
    // The lesson was imported with as many segments as the config had then; one the config added since has none.
    if (text === undefined) return []
    const said: Said[] = k >= 2 ? [teacherLine(teacher.transition(k))] : []
    said.push({ kind: 'segment', payload: { kind: 'segment', index: k, text } })
    return said
  }

  /** The dismissal: the farewell, the announcement of a break that starts with the next school day, and the event. */
  function dismissalSaid(t: Tracked): Said[] {
    const said = [teacherLine(teacher.dismissal())]
    const upcoming = breakAfter(t.date, config)
    if (upcoming !== null) {
      said.push(teacherLine(teacher.breakAnnouncement(upcoming.name, upcoming.from, upcoming.reopensOn)))
    }
    said.push({ kind: 'dismissal', payload: { kind: 'dismissal' } })
    return said
  }

  /** The window a callouts step looks back on: since the previous callouts, or since the doors for the first. */
  function calloutWindow(t: Tracked, step: StepName): { from: Date; to: Date } {
    const i = t.steps.findIndex((s) => s.step === step)
    const earlier = t.steps.slice(0, i).filter((s) => s.step.startsWith('callouts-'))
    return { from: earlier[earlier.length - 1]?.at ?? t.doorsAt, to: t.steps[i]?.at ?? t.doorsAt }
  }

  /** Runs one step; returns the numbers of the events it pushed, or null when it had already run. */
  async function runStep(t: Tracked, step: StepName, now: Date): Promise<number[] | null> {
    const live = isLive(t, now)
    const s = t.session

    if (step === 'opening') return writeStep(t, step, now, live, (trx) => opening(trx, t), 'after')

    if (step.startsWith('segment-')) {
      const k = Number(step.slice('segment-'.length))
      return writeStep(t, step, now, live, (trx) => segment(trx, t, k))
    }

    if (step.startsWith('callouts-')) {
      const { from, to } = calloutWindow(t, step)
      const lines = await hooks.callouts(s, from, to)
      return writeStep(t, step, now, live, async () => lines.map(teacherLine))
    }

    if (step.startsWith('qa-')) {
      const k = Number(step.slice('qa-'.length))
      if (live) {
        const at = (name: string) => t.steps.find((x) => x.step === name)?.at
        const from = at(`segment-${k}`)
        const to = at(step)
        const deadline = at(`segment-${k + 1}`) ?? at('dismissal')
        if (from !== undefined && to !== undefined && deadline !== undefined) hooks.startAnswering(s, k, { from, to, deadline })
      }
      // The marker keeps a restart from starting the answers again.
      await commitAndPush(t, now, false, async () => [{ step, kind: NOOP, payload: {} }])
      return []
    }

    if (step.startsWith('call-on-')) {
      const close = step.startsWith('call-on-close-')
      const n = Number(step.slice(close ? 'call-on-close-'.length : 'call-on-'.length))
      // The hook may write the step's events itself; the marker written after it only counts when it did not.
      const announced = live ? await commitAndPush(t, now, live, (trx) => renameEvents(trx, t, now)) : []
      if (live) {
        if (close) await hooks.callOnClose(s, n)
        else {
          const kind = config.lesson.callOns[n - 1]?.kind
          const text = kind === undefined ? undefined : (await lessonOf(db, t)).callOnQuestions?.[kind]
          // A lesson without call-on questions calls on nobody.
          if (kind !== undefined && text !== undefined) await hooks.callOn(s, n, { kind, text })
        }
      }
      await commitAndPush(t, now, false, async () => [{ step, kind: NOOP, payload: {} }])
      return announced ?? []
    }

    if (step === 'dismissal') {
      const seqs = await writeStep(t, step, now, live, async () => dismissalSaid(t))
      if (seqs !== null && live) hooks.startClosing(s.classId)
      return seqs
    }

    // close
    if (live) hooks.endAll(s.classId)
    await hooks.afterClass(s, { live })
    const closed = await db
      .updateTable('classSessions')
      .set({ dismissedAt: now })
      .where('id', '=', s.sessionId)
      .where('dismissedAt', 'is', null)
      .executeTakeFirst()
    // Whoever is still connected goes. At a quiet close too, unless a newer session of the class is on, which they may
    // be in: the service stayed up through a close that ran late (its after-class work failed and was retried), and a
    // connection left in the hub would get the class's next session without a welcome.
    if (live || currentOf(s.classId, now) === null) {
      for (const studentId of hub.online(s.classId)) hub.disconnect(studentId, SESSION_OVER)
    }
    return closed.numUpdatedRows > 0n ? [] : null
  }

  /**
   * The school went into maintenance between the session's doors and its dismissal: the lesson ends now. The steps
   * before the close that have not run are marked as skipped with `noop` markers (never sent, and the step is done:
   * a teacher's answer still being worked on finds the next segment written and is dropped), together with the
   * `cut-short` marker, in one transaction. The close then runs at once, quietly (see `isLive`): the after-class work
   * as at any close, with the summaries saying the lesson was cut short. Recorded, so a restart neither teaches the
   * skipped steps nor forgets the session was cut short. A failure counts as the close's, tried again at the next tick.
   */
  async function cutShort(t: Tracked, now: Date): Promise<void> {
    const { sessionId, classId } = t.session
    const skipped = t.steps.filter(({ step }) => step !== 'close' && !t.done.has(step)).map(({ step }) => step)
    try {
      await commitAndPush(t, now, false, async () =>
        [...skipped, CUT_SHORT].map((step) => ({ step, kind: NOOP, payload: {} })),
      )
    } catch (err) {
      throw new ClassStepError(sessionId, classId, 'close', err)
    }
    for (const step of skipped) t.done.add(step)
    t.done.add(CUT_SHORT)
    t.cutShort = true
    log({ sessionId, classId, skipped: skipped.length }, 'class session cut short by maintenance')
  }

  /**
   * Run once, on the sessions found open at the start (a restart): those that maintenance on record overlapped from
   * their doors until their dismissal (or until now, when that is earlier) are cut short at the next step, as the
   * runtime would have done had it been running then. Maintenance that began after the dismissal does not count, as
   * it does not for a runtime that was running (see `runTick`).
   */
  async function missedMaintenance(now: Date): Promise<void> {
    for (const t of tracked.values()) {
      if (t.cutShort) continue
      const until = before(now, t.session.endsAt) ? now : t.session.endsAt
      if (before(t.doorsAt, until) && (await maintenanceBetween(db, t.doorsAt, until))) t.cutDue = true
    }
  }

  /** Runs the session's steps that are due and have not run, in order; all of them at once in a session cut short. */
  async function advance(t: Tracked, now: Date): Promise<void> {
    const { sessionId, classId } = t.session
    for (const { step, at } of t.steps) {
      if (before(now, at) && !t.cutShort) break
      if (t.done.has(step)) continue
      let seqs: number[] | null
      try {
        seqs = await runStep(t, step, now)
      } catch (err) {
        throw new ClassStepError(sessionId, classId, step, err)
      }
      t.done.add(step)
      if (seqs !== null) log({ sessionId, classId, step, seqs }, 'class step')
      if (step === 'close') tracked.delete(sessionId)
    }
  }

  async function runTick(): Promise<void> {
    const now = clock.now()
    const underMaintenance = (deps.maintenance?.() ?? null) !== null
    const failures: unknown[] = []
    try {
      if (!loaded) {
        await loadSessions()
        await missedMaintenance(now)
        loaded = true
      }
      await openDueSlots(now)
    } catch (err) {
      failures.push(err)
    }
    // Earlier sessions first; one class's failure does not hold up the others.
    const order = [...tracked.values()].sort(
      (a, b) =>
        a.session.startsAt.getTime() - b.session.startsAt.getTime() || a.session.sessionId - b.session.sessionId,
    )
    for (const t of order) {
      if (t.restTicks > 0) {
        t.restTicks -= 1
        continue
      }
      try {
        const between = !before(now, t.doorsAt) && before(now, t.session.endsAt)
        if (!t.cutShort && (t.cutDue || (underMaintenance && between))) await cutShort(t, now)
        await advance(t, now)
      } catch (err) {
        t.restTicks = ticksPerRetry - 1
        failures.push(err)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'Several class sessions failed this tick')
  }

  return {
    // A tick that is called while one is running waits for it, so no two ever run at once.
    tick() {
      const next = running.then(runTick)
      running = next.catch(() => {})
      return next
    },

    currentSession(classId) {
      return currentOf(classId, clock.now())
    },

    openSessions() {
      const now = clock.now()
      const open: OpenSession[] = []
      for (const t of tracked.values()) {
        if (currentOf(t.session.classId, now) !== t.session) continue
        open.push({
          session: t.session,
          teacher: t.teacher,
          lessonId: t.lessonId,
          stepsRun: t.steps.filter((s) => t.done.has(s.step)).map((s) => s.step),
          segments: t.steps.filter((s) => s.step.startsWith('segment-')).length,
        })
      }
      return open
    },
  }
}
