import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { lockSession } from '../../src/class/events.js'
import { noopHooks, type LessonHooks } from '../../src/class/hooks.js'
import { RecordingHub, type RecordedMessage } from '../../src/class/hub.js'
import { ClassStepError, createClassRuntime, type ActiveSession } from '../../src/class/runtime.js'
import {
  dismissal,
  lessonIntro,
  openingLesson,
  openingStudy,
  openingWeekend,
  renameAnnouncement,
  studyIntro,
  transition,
  weekendIntro,
  welcomeNewcomers,
} from '../../src/class/teacher.js'
import { classDelayMs } from '../../src/shared/timeline.js'
import { createModerator } from '../../src/moderation/moderator.js'
import type { ClassEventMessage, ClosingMessage } from '../../src/protocol/ws.js'
import type { Division, SchoolConfig, Slot } from '../../src/shared/config.js'
import { lessonLockKey, lock } from '../../src/shared/db.js'
import { displayName, studentTag } from '../../src/shared/identity.js'
import type { Maintenance } from '../../src/shared/maintenance.js'
import type { Database, StudentStatus } from '../../src/shared/schema.js'
import { createTestClock } from '../helpers/clock.js'
import { exampleConfig } from '../helpers/app.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertLesson, insertSession, insertStudent, teachLesson } from '../helpers/factories.js'

const config = exampleConfig()
// The runtime only says template lines and approved lesson text; an empty word list is enough here.
const moderator = createModerator({ blockedWords: [], injectionPatterns: [] })

const MON = '2026-11-02'
const SUN = '2026-11-01'
const SAT = '2026-11-07'
const TUE = '2026-11-03'
const MINUTE = 60_000

/** A wall-clock time in Beijing (the example config's timezone) on `date`. */
const at = (time: string, date = MON) => new Date(`${date}T${time.length === 5 ? `${time}:00` : time}+08:00`)
const hhmm = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d)

const SEGMENTS = [1, 2, 3, 4, 5].map((i) => ({ text: `光的折射第${i}段`, gist: `要点${i}` }))
const segmentText = (k: number) => `光的折射第${k}段`

type EventMessage = Static<typeof ClassEventMessage>
type Closing = Static<typeof ClosingMessage>

/** One recorded message as a short line, for comparing whole timelines. */
function show(m: RecordedMessage): string {
  if (m.to === 'disconnect') return `closing ${m.studentId} ${(m.message as Closing).reason}`
  const message = m.message as EventMessage
  if (message.type !== 'class.event') return message.type
  const e = message.event
  switch (e.kind) {
    case 'teacher':
      return `teacher ${e.text}`
    case 'segment':
      return `segment ${e.index} ${e.text}`
    case 'rename':
      return `rename ${e.studentId} ${e.oldName} -> ${e.newName}`
    case 'intros':
      return `intros ${e.intros.map((i) => `${i.studentId} ${i.ownerName}/${i.aiName}: ${i.intro}`).join(' | ')}`
    case 'roster':
      return `roster +[${e.joined.map((c) => `${c.studentId} ${c.displayName}`).join(', ')}] -[${e.left.map((c) => `${c.studentId} ${c.displayName}`).join(', ')}]`
    default:
      return e.kind
  }
}

/** A RecordingHub that also writes each message into a shared trace, next to the hook calls. */
class TracingHub extends RecordingHub {
  constructor(private readonly trace: string[]) {
    super()
  }
  override broadcast(classId: number, message: object): void {
    super.broadcast(classId, message)
    this.trace.push(show(this.messages[this.messages.length - 1]!))
  }
  override send(studentId: number, message: object): void {
    super.send(studentId, message)
    this.trace.push(show(this.messages[this.messages.length - 1]!))
  }
  override disconnect(studentId: number, message: object): void {
    super.disconnect(studentId, message)
    this.trace.push(show(this.messages[this.messages.length - 1]!))
  }
}

/** Hooks that write each call into `trace`; `callouts` returns what `lines` gives for the window. */
function recordingHooks(trace: string[], lines: (from: Date, to: Date) => string[] = () => []): LessonHooks & {
  sessions: ActiveSession[]
} {
  const sessions: ActiveSession[] = []
  return {
    sessions,
    async callouts(session, from, to) {
      sessions.push(session)
      trace.push(`hook callouts ${hhmm(from)}-${hhmm(to)}`)
      return lines(from, to)
    },
    async callOn(session, n, question) {
      sessions.push(session)
      trace.push(`hook callOn ${n} ${question.kind}`)
    },
    async callOnClose(session, n) {
      sessions.push(session)
      trace.push(`hook callOnClose ${n}`)
    },
    startAnswering(session, k, window) {
      sessions.push(session)
      trace.push(`hook startAnswering ${k} ${hhmm(window.from)}-${hhmm(window.to)}-${hhmm(window.deadline)}`)
    },
    startClosing(classId) {
      trace.push(`hook startClosing ${classId}`)
    },
    endAll(classId) {
      trace.push(`hook endAll ${classId}`)
    },
    onDisconnect(studentId) {
      trace.push(`hook onDisconnect ${studentId}`)
    },
    async afterClass(session, { live }) {
      sessions.push(session)
      trace.push(`hook afterClass ${session.sessionId} ${live ? 'live' : 'quiet'}`)
    },
  }
}

/**
 * How many connections to this test's database wait for a lock. The container is shared by the test files running
 * alongside, so waits elsewhere must not count; by the backend, since a wait for a transaction has no database of its
 * own in `pg_locks`.
 */
async function lockWaits(): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from pg_locks
    where not granted and pid in (select pid from pg_stat_activity where datname = current_database())`.execute(db)
  return rows[0]!.n
}

/** Polls `check` until it holds (for waiting on another database connection), failing after 5 seconds. */
async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let waited = 0; waited < 5000; waited += 10) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting')
}

let db: Kysely<Database>
let destroy: () => Promise<void>

beforeEach(async () => {
  ;({ db, destroy } = await createTestDb())
})

afterEach(async () => {
  await destroy()
})

interface Member {
  id: number
  name: string
  ownerName: string
  aiName: string
}

/** How the welcome names a member. */
const newcomer = (m: Member) => ({ studentId: m.id, ownerName: m.ownerName, aiName: m.aiName })

let nameCounter = 0

/**
 * A student, in `classId` when given. `introduced` (default true) marks them as already introduced in that class, as a
 * member who has been in its sessions is; false makes them a newcomer the next opening introduces.
 */
async function addStudent(
  classId: number | null,
  p: { division?: Division; slot?: Slot; status?: StudentStatus; introduced?: boolean; intro?: string } = {},
): Promise<Member> {
  const n = ++nameCounter
  const ownerName = `阿${n}`
  const aiName = `小鱼${n}`
  const { id } = await insertStudent(db, {
    classId,
    division: p.division ?? 'junior',
    slot: p.slot ?? 'evening',
    status: p.status ?? 'active',
    ownerName,
    aiName,
  })
  const introClassId = p.introduced === false ? null : classId
  await db.updateTable('students').set({ introClassId, intro: p.intro ?? null }).where('id', '=', id).execute()
  return { id, name: displayName(ownerName, aiName), ownerName, aiName }
}

/** A student as classmates are shown them: the name and the student number. */
function shown(m: { id: number; name: string }): string {
  return `${m.name} ${studentTag(m.id)}`
}

/** A class with `members` active students. */
async function seedClass(p: { division?: Division; slot?: Slot; classNo?: number; members?: number } = {}) {
  const division = p.division ?? 'junior'
  const slot = p.slot ?? 'evening'
  const classId = await insertClass(db, { division, slot, classNo: p.classNo ?? 1 })
  const members: Member[] = []
  for (let i = 0; i < (p.members ?? 2); i++) members.push(await addStudent(classId, { division, slot }))
  return { classId, members }
}

function newRuntime(p: {
  clock: ReturnType<typeof createTestClock>
  hub: RecordingHub
  hooks?: LessonHooks
  speed?: number
  logs?: [object, string][]
  config?: SchoolConfig
  maintenance?: () => Maintenance | null
  ticksPerRetry?: number
}) {
  return createClassRuntime({
    db,
    config: p.config ?? config,
    clock: p.clock,
    hub: p.hub,
    moderator,
    speed: p.speed ?? 1,
    hooks: p.hooks ?? noopHooks,
    ...(p.maintenance === undefined ? {} : { maintenance: p.maintenance }),
    ...(p.ticksPerRetry === undefined ? {} : { ticksPerRetry: p.ticksPerRetry }),
    log: (obj, msg) => void p.logs?.push([obj, msg]),
  })
}

/** Ticks once a minute from the clock's next minute up to and including `until`, writing what each minute pushed. */
async function runUntil(
  runtime: ReturnType<typeof newRuntime>,
  clock: ReturnType<typeof createTestClock>,
  hub: RecordingHub,
  until: Date,
): Promise<[string, string[]][]> {
  const timeline: [string, string[]][] = []
  while (clock.now().getTime() < until.getTime()) {
    clock.advance(MINUTE)
    const before = hub.messages.length
    await runtime.tick()
    const pushed = hub.messages.slice(before).map(show)
    if (pushed.length > 0) timeline.push([hhmm(clock.now()), pushed])
  }
  return timeline
}

const sessionRows = () =>
  db
    .selectFrom('classSessions')
    .select(['id', 'classId', 'date', 'slot', 'kind', 'lessonId', 'startsAt', 'endsAt', 'dismissedAt', 'members'])
    .orderBy('id')
    .execute()

const classEvents = (hub: RecordingHub) =>
  hub.messages.flatMap((m) => {
    const message = m.message as EventMessage
    return m.to === 'class' && message.type === 'class.event' ? [{ classId: m.classId, ...message }] : []
  })

describe('a lesson day', () => {
  test('opens at the doors, teaches every step at its minute and closes after the grace period', async () => {
    const lessonId = await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 2 })
    const clock = createTestClock(at('19:44'))
    const hub = new RecordingHub()
    for (const m of members) hub.join(classId, m.id)
    const runtime = newRuntime({ clock, hub })

    await runtime.tick()
    expect(await sessionRows()).toEqual([])
    expect(runtime.currentSession(classId)).toBeNull()

    clock.set(at('19:45'))
    await runtime.tick()
    const [row] = await sessionRows()
    expect(row).toEqual({
      id: expect.any(Number),
      classId,
      date: MON,
      slot: 'evening',
      kind: 'lesson',
      lessonId,
      startsAt: at('20:00'),
      endsAt: at('20:30'),
      dismissedAt: null,
      members: members.map((m) => ({ studentId: m.id, displayName: m.name })),
    })
    expect(runtime.currentSession(classId)).toEqual({
      sessionId: row!.id,
      classId,
      division: 'junior',
      slot: 'evening',
      kind: 'lesson',
      startsAt: at('20:00'),
      endsAt: at('20:30'),
      closeAt: at('20:31'),
    })
    expect(hub.messages).toEqual([])

    const timeline = await runUntil(runtime, clock, hub, at('20:33'))
    expect(timeline).toEqual([
      ['20:00', [`teacher ${openingLesson('老周', '科学', '光的折射')}`]],
      ['20:05', [`segment 1 ${segmentText(1)}`]],
      ['20:10', [`teacher ${transition(2)}`, `segment 2 ${segmentText(2)}`]],
      ['20:15', [`teacher ${transition(3)}`, `segment 3 ${segmentText(3)}`]],
      ['20:20', [`teacher ${transition(4)}`, `segment 4 ${segmentText(4)}`]],
      ['20:25', [`teacher ${transition(5)}`, `segment 5 ${segmentText(5)}`]],
      ['20:30', [`teacher ${dismissal()}`, 'dismissal']],
      ['20:31', members.map((m) => `closing ${m.id} session_over`)],
    ])

    // Every class event went to the whole class, numbered 1, 2, 3 ... and stamped with the time it was pushed.
    const events = classEvents(hub)
    expect(events.map((e) => e.classId)).toEqual(events.map(() => classId))
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    expect(events.every((e) => e.replayed === false)).toBe(true)
    expect(events[0]!.at).toBe(at('20:00').toISOString())
    expect(events[events.length - 1]!.at).toBe(at('20:30').toISOString())
    const closing = hub.messages.find((m) => m.to === 'disconnect')!.message as Closing
    expect(closing).toEqual({ type: 'closing', reason: 'session_over', message: expect.any(String) })

    const [closed] = await sessionRows()
    expect(closed!.dismissedAt).toEqual(at('20:31'))
    expect(runtime.currentSession(classId)).toBeNull()
  })

  test('the hooks are called at their steps, and callout lines go out before the next segment', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const trace: string[] = []
    const clock = createTestClock(at('19:45'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const hooks = recordingHooks(trace, (from, to) => (hhmm(to) === '20:15' ? [`纪律点名 ${hhmm(from)}-${hhmm(to)}`] : []))
    const runtime = newRuntime({ clock, hub, hooks })
    await runtime.tick()
    const sessionId = runtime.currentSession(classId)!.sessionId

    // A time stamp in front of each minute's entries.
    const timed: string[] = []
    while (clock.now().getTime() < at('20:32').getTime()) {
      clock.advance(MINUTE)
      const before = trace.length
      await runtime.tick()
      for (const entry of trace.slice(before)) timed.push(`${hhmm(clock.now())} ${entry}`)
    }

    expect(timed.filter((e) => !e.includes(' segment ') && !e.includes(' teacher '))).toEqual([
      '20:09 hook startAnswering 1 20:05-20:09-20:10',
      '20:10 hook callouts 19:45-20:10',
      '20:10 hook callOn 1 review',
      '20:14 hook startAnswering 2 20:10-20:14-20:15',
      '20:15 hook callOnClose 1',
      '20:15 hook callouts 20:10-20:15',
      '20:19 hook startAnswering 3 20:15-20:19-20:20',
      '20:20 hook callouts 20:15-20:20',
      '20:20 hook callOn 2 extension',
      '20:24 hook startAnswering 4 20:20-20:24-20:25',
      '20:25 hook callOnClose 2',
      '20:25 hook callouts 20:20-20:25',
      '20:29 hook startAnswering 5 20:25-20:29-20:30',
      '20:30 hook callouts 20:25-20:30',
      '20:30 dismissal',
      `20:30 hook startClosing ${classId}`,
      `20:31 hook endAll ${classId}`,
      `20:31 hook afterClass ${sessionId} live`,
      `20:31 closing ${members[0]!.id} session_over`,
    ])
    // Same instant: the callouts for segment 1, then the next segment, then the call-on that follows it.
    expect(timed.filter((e) => e.startsWith('20:10'))).toEqual([
      '20:10 hook callouts 19:45-20:10',
      `20:10 teacher ${transition(2)}`,
      `20:10 segment 2 ${segmentText(2)}`,
      '20:10 hook callOn 1 review',
    ])
    // And the call-on closes before the callouts and the next segment.
    expect(timed.filter((e) => e.startsWith('20:15'))).toEqual([
      '20:15 hook callOnClose 1',
      '20:15 hook callouts 20:10-20:15',
      '20:15 teacher 纪律点名 20:10-20:15',
      `20:15 teacher ${transition(3)}`,
      `20:15 segment 3 ${segmentText(3)}`,
    ])
    expect(hooks.sessions.every((s) => s.sessionId === sessionId && s.classId === classId)).toBe(true)

    // A callouts step with nothing to say still counts as done, with a marker nobody is sent.
    const steps = await db.selectFrom('classEvents').select(['step', 'kind', 'seq']).where('kind', '=', 'noop').orderBy('seq', 'desc').execute()
    expect(steps.map((s) => s.step)).toEqual([
      'qa-1',
      'callouts-1',
      'call-on-1',
      'qa-2',
      'call-on-close-1',
      'qa-3',
      'callouts-3',
      'call-on-2',
      'qa-4',
      'call-on-close-2',
      'callouts-4',
      'qa-5',
      'callouts-5',
    ])
    expect(steps.every((s) => s.seq < 0)).toBe(true)
  })

  test('a class with no members gets no session; a suspended member is in the snapshot', async () => {
    const { classId, members } = await seedClass({ members: 1 })
    const suspended = await addStudent(classId, { status: 'suspended' })
    await addStudent(classId, { status: 'dropped' })
    const empty = await insertClass(db, { classNo: 2 })
    const morning = await seedClass({ slot: 'morning', classNo: 3, members: 1 })
    const clock = createTestClock(at('19:50'))
    const runtime = newRuntime({ clock, hub: new RecordingHub() })

    await runtime.tick()

    const rows = await sessionRows()
    expect(rows.map((r) => r.classId)).toEqual([classId])
    expect(rows[0]!.members).toEqual([
      { studentId: members[0]!.id, displayName: members[0]!.name },
      { studentId: suspended.id, displayName: suspended.name },
    ])
    expect(rows[0]!.kind).toBe('study')
    expect(runtime.currentSession(empty)).toBeNull()
    expect(runtime.currentSession(morning.classId)).toBeNull()
  })

  test('compresses the whole lesson by the timeline speed', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const clock = createTestClock(at('19:59:44'))
    const hub = new RecordingHub()
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub, speed: 60 })

    await runtime.tick()
    expect(await sessionRows()).toEqual([])
    clock.set(at('19:59:45')) // 15 minutes before, at 60 times the speed
    await runtime.tick()
    expect(runtime.currentSession(classId)).toMatchObject({ endsAt: at('20:00:30'), closeAt: at('20:00:31') })

    clock.set(at('20:00:10'))
    await runtime.tick()
    expect(hub.messages.map(show)).toEqual([
      expect.stringMatching(/^teacher /),
      `segment 1 ${segmentText(1)}`,
      `teacher ${transition(2)}`,
      `segment 2 ${segmentText(2)}`,
    ])
    clock.set(at('20:00:31'))
    await runtime.tick()
    expect((await sessionRows())[0]!.dismissedAt).toEqual(at('20:00:31'))
  })

  test('logs one line per step with its name, class and numbers, never what was said', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId } = await seedClass({ members: 1 })
    const logs: [object, string][] = []
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub: new RecordingHub(), logs })
    await runtime.tick()
    const sessionId = runtime.currentSession(classId)!.sessionId
    clock.set(at('20:10'))
    await runtime.tick()

    const steps = logs.filter(([, msg]) => msg === 'class step').map(([obj]) => obj)
    expect(steps).toEqual([
      { sessionId, classId, step: 'opening', seqs: [1] },
      { sessionId, classId, step: 'segment-1', seqs: [2] },
      { sessionId, classId, step: 'qa-1', seqs: [] },
      { sessionId, classId, step: 'callouts-1', seqs: [] },
      { sessionId, classId, step: 'segment-2', seqs: [3, 4] },
      { sessionId, classId, step: 'call-on-1', seqs: [] },
    ])
    const text = JSON.stringify(logs)
    for (const said of ['光的折射', '老周', '同学们好', transition(2)]) expect(text).not.toContain(said)
  })
})

describe('the call-ons and the answering points', () => {
  /** What the hooks were called with, as `calls`; the rest does nothing. */
  function callRecorder(calls: string[]): LessonHooks {
    return {
      ...noopHooks,
      async callOn(_session, n, question) {
        calls.push(`callOn ${n} ${question.kind} ${question.text}`)
      },
      async callOnClose(_session, n) {
        calls.push(`callOnClose ${n}`)
      },
      startAnswering(_session, k) {
        calls.push(`startAnswering ${k}`)
      },
    }
  }

  /** Ticks at the doors, then at the close (given as times of the class's own, compressed or not). */
  async function runThroughClass(hooks: LessonHooks, opts: { speed?: number; doors?: string; close?: string } = {}): Promise<void> {
    const clock = createTestClock(at(opts.doors ?? '19:45'))
    const runtime = newRuntime({ clock, hub: new RecordingHub(), hooks, ...(opts.speed === undefined ? {} : { speed: opts.speed }) })
    await runtime.tick()
    clock.set(at(opts.close ?? '20:31'))
    await runtime.tick()
  }

  test('each call-on gets the lesson question of its kind, the first the review and the second the extension', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS, callOnQuestions: { review: '光往哪边偏？', extension: '筷子为什么是弯的？' } })
    await seedClass({ members: 1 })
    const calls: string[] = []

    await runThroughClass(callRecorder(calls))

    expect(calls.filter((c) => c.startsWith('callOn'))).toEqual([
      'callOn 1 review 光往哪边偏？',
      'callOnClose 1',
      'callOn 2 extension 筷子为什么是弯的？',
      'callOnClose 2',
    ])
    expect(calls.filter((c) => c.startsWith('startAnswering'))).toEqual([1, 2, 3, 4, 5].map((k) => `startAnswering ${k}`))
  })

  test('a lesson without call-on questions calls on nobody, but still has its answering points', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS, callOnQuestions: null })
    await seedClass({ members: 1 })
    const calls: string[] = []

    await runThroughClass(callRecorder(calls))

    expect(calls.filter((c) => c.startsWith('callOn') && !c.startsWith('callOnClose'))).toEqual([])
    expect(calls.filter((c) => c.startsWith('startAnswering'))).toHaveLength(5)
    // The steps still count as done.
    const noops = await db.selectFrom('classEvents').select('step').where('kind', '=', 'noop').execute()
    expect(noops.map((e) => e.step)).toEqual(expect.arrayContaining(['call-on-1', 'call-on-2']))
  })

  test('the window of an answering point shrinks with the timeline speed, lead included', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    await seedClass({ members: 1 })
    const windows: { k: number; from: Date; to: Date; deadline: Date }[] = []
    const hooks: LessonHooks = { ...noopHooks, startAnswering: (_s, k, w) => void windows.push({ k, ...w }) }

    await runThroughClass(hooks, { speed: 60, doors: '19:59:45', close: '20:00:31' })

    // Segment 1 starts at 20:00:05, the next at 20:00:10, and the 60 s lead is 1 s at speed 60.
    expect(windows[0]).toEqual({ k: 1, from: at('20:00:05'), to: at('20:00:09'), deadline: at('20:00:10') })
    expect(windows[4]).toEqual({ k: 5, from: at('20:00:25'), to: at('20:00:29'), deadline: at('20:00:30') })
  })

  test('a study hall has no call-ons and no answering points', async () => {
    await seedClass({ members: 1 })
    const calls: string[] = []

    await runThroughClass(callRecorder(calls))

    expect(calls).toEqual([])
  })

  test('an answering point is not started again after a restart', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    await seedClass({ members: 1 })
    const clock = createTestClock(at('19:45'))
    const firstCalls: string[] = []
    const first = newRuntime({ clock, hub: new RecordingHub(), hooks: callRecorder(firstCalls) })
    await first.tick()
    clock.set(at('20:10'))
    await first.tick()
    expect(firstCalls).toEqual(['startAnswering 1', expect.stringMatching(/^callOn 1 /)])

    const calls: string[] = []
    const second = newRuntime({ clock, hub: new RecordingHub(), hooks: callRecorder(calls) })
    await second.tick()
    expect(calls).toEqual([])
    clock.set(at('20:14'))
    await second.tick()
    expect(calls).toEqual(['startAnswering 2'])
  })
})

describe('a restart (Review Focus 2)', () => {
  test('a new runtime mid-lesson pushes nothing again, then catches up the missed steps in order, each once', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 2 })
    const clock = createTestClock(at('19:44'))
    const firstHub = new RecordingHub()
    for (const m of members) firstHub.join(classId, m.id)
    const first = newRuntime({ clock, hub: firstHub })
    const before = await runUntil(first, clock, firstHub, at('20:07'))
    expect(before.map(([time]) => time)).toEqual(['20:00', '20:05'])

    // The service restarts at 20:07: a new runtime with no memory, and the students connect again.
    const trace: string[] = []
    const hub = new TracingHub(trace)
    for (const m of members) hub.join(classId, m.id)
    const hooks = recordingHooks(trace, (from, to) => [`纪律点名 ${hhmm(from)}-${hhmm(to)}`])
    const second = newRuntime({ clock, hub, hooks })
    await second.tick()
    expect(trace).toEqual([])
    expect(second.currentSession(classId)).toMatchObject({ classId, kind: 'lesson', startsAt: at('20:00') })

    // It is down again until 20:21; the first tick after that catches up 20:10, 20:15 and 20:20.
    clock.set(at('20:21'))
    await second.tick()
    expect(trace).toEqual([
      'hook startAnswering 1 20:05-20:09-20:10',
      'hook callouts 19:45-20:10',
      'teacher 纪律点名 19:45-20:10',
      `teacher ${transition(2)}`,
      `segment 2 ${segmentText(2)}`,
      'hook callOn 1 review',
      'hook startAnswering 2 20:10-20:14-20:15',
      'hook callOnClose 1',
      'hook callouts 20:10-20:15',
      'teacher 纪律点名 20:10-20:15',
      `teacher ${transition(3)}`,
      `segment 3 ${segmentText(3)}`,
      'hook startAnswering 3 20:15-20:19-20:20',
      'hook callouts 20:15-20:20',
      'teacher 纪律点名 20:15-20:20',
      `teacher ${transition(4)}`,
      `segment 4 ${segmentText(4)}`,
      'hook callOn 2 extension',
    ])
    // Numbered on from the 2 events before the restart, with no gap.
    expect(classEvents(hub).map((e) => e.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11])

    const pushed = hub.messages.length
    await second.tick()
    expect(hub.messages).toHaveLength(pushed)

    // In the database every step is there once, and the events anyone sees are 1 to 11.
    const rows = await db.selectFrom('classEvents').select(['seq', 'step', 'kind']).orderBy('seq').execute()
    const steps = rows.map((r) => r.step)
    expect(new Set(steps).size).toBe(steps.length)
    expect(rows.filter((r) => r.kind !== 'noop').map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(rows.filter((r) => r.kind === 'noop').map((r) => r.step).sort()).toEqual(['call-on-1', 'call-on-2', 'call-on-close-1', 'qa-1', 'qa-2', 'qa-3'])
  })

  test('a restart right after the call-on calls no hook of a step that already ran', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const clock = createTestClock(at('19:45'))
    const firstTrace: string[] = []
    const first = newRuntime({ clock, hub: new TracingHub(firstTrace), hooks: recordingHooks(firstTrace) })
    await first.tick()
    clock.set(at('20:16'))
    await first.tick()
    expect(firstTrace.filter((e) => e.startsWith('hook'))).toEqual([
      'hook startAnswering 1 20:05-20:09-20:10',
      'hook callouts 19:45-20:10',
      'hook callOn 1 review',
      'hook startAnswering 2 20:10-20:14-20:15',
      'hook callOnClose 1',
      'hook callouts 20:10-20:15',
    ])

    const trace: string[] = []
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const second = newRuntime({ clock, hub, hooks: recordingHooks(trace) })
    await second.tick()
    expect(trace).toEqual([])

    clock.set(at('20:20'))
    await second.tick()
    expect(trace).toEqual([
      'hook startAnswering 3 20:15-20:19-20:20',
      'hook callouts 20:15-20:20',
      `teacher ${transition(4)}`,
      `segment 4 ${segmentText(4)}`,
      'hook callOn 2 extension',
    ])
  })

  test('a service that starts after the lesson began opens the session and catches up from the opening', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const trace: string[] = []
    const clock = createTestClock(at('20:12'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub, hooks: recordingHooks(trace) })

    await runtime.tick()

    expect(await sessionRows()).toMatchObject([{ classId, kind: 'lesson', dismissedAt: null }])
    expect(trace).toEqual([
      `teacher ${openingLesson('老周', '科学', '光的折射')}`,
      `segment 1 ${segmentText(1)}`,
      'hook startAnswering 1 20:05-20:09-20:10',
      'hook callouts 19:45-20:10',
      `teacher ${transition(2)}`,
      `segment 2 ${segmentText(2)}`,
      'hook callOn 1 review',
    ])
    expect(classEvents(hub).map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })

  test('two ticks at once run every step once', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const trace: string[] = []
    const clock = createTestClock(at('20:16'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub, hooks: recordingHooks(trace) })

    await Promise.all([runtime.tick(), runtime.tick(), runtime.tick()])

    expect(classEvents(hub).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(trace.filter((e) => e.startsWith('hook'))).toEqual([
      'hook startAnswering 1 20:05-20:09-20:10',
      'hook callouts 19:45-20:10',
      'hook callOn 1 review',
      'hook startAnswering 2 20:10-20:14-20:15',
      'hook callOnClose 1',
      'hook callouts 20:10-20:15',
    ])
  })

  test('a session caught up after its close finishes quietly and leaves its renames for the next opening', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const student = members[0]!
    const clock = createTestClock(at('19:45'))
    const first = newRuntime({ clock, hub: new RecordingHub() })
    await first.tick()
    const monday = first.currentSession(classId)!.sessionId
    clock.set(at('20:10'))
    await first.tick()

    // The service crashes at 20:10 and is down until Tuesday 09:00, before Tuesday's doors; a rename comes in meanwhile.
    await db
      .insertInto('renameEvents')
      .values({
        studentId: student.id,
        classId,
        oldDisplayName: student.name,
        newDisplayName: '阿杰家的小鱼',
        createdAt: at('20:12'),
        announcedAt: null,
      })
      .execute()
    const trace: string[] = []
    const hub = new TracingHub(trace)
    clock.set(at('09:00', TUE))
    const second = newRuntime({ clock, hub, hooks: recordingHooks(trace) })
    await second.tick()

    expect(trace).toEqual([
      'hook callouts 20:10-20:15',
      'hook callouts 20:15-20:20',
      'hook callouts 20:20-20:25',
      'hook callouts 20:25-20:30',
      `hook afterClass ${monday} quiet`,
    ])
    expect(hub.messages).toEqual([])
    expect(await sessionRows()).toMatchObject([{ id: monday, dismissedAt: at('09:00', TUE) }])
    const mondaySteps = await db.selectFrom('classEvents').select('step').where('sessionId', '=', monday).execute()
    expect(mondaySteps.map((e) => e.step)).toEqual(expect.arrayContaining(['segment-5', 'qa-5', 'call-on-1', 'call-on-close-2', 'dismissal']))
    expect(mondaySteps.some((e) => e.step.startsWith('rename'))).toBe(false)
    expect(await db.selectFrom('renameEvents').select('announcedAt').execute()).toEqual([{ announcedAt: null }])

    // Tuesday's opening, live, announces it once.
    clock.set(at('19:45', TUE))
    await second.tick()
    hub.join(classId, student.id)
    clock.set(at('20:00', TUE))
    await second.tick()
    expect(hub.messages.map(show)).toEqual([
      `teacher ${openingStudy('老周')}`,
      `rename ${student.id} ${student.name} ${studentTag(student.id)} -> 阿杰家的小鱼 ${studentTag(student.id)}`,
      `teacher 原来叫 ${student.name} 的 ${studentTag(student.id)} 改名叫 阿杰家的小鱼 了。`,
    ])
    // The event's names carry the student number; the teacher's line says it once, the names in it without it.
    const said = hub.messages.map(show).find((l) => l.startsWith('teacher 原来叫'))!
    expect(said.match(new RegExp(studentTag(student.id), 'g'))).toHaveLength(1)
    expect(await db.selectFrom('renameEvents').select('announcedAt').execute()).toEqual([{ announcedAt: at('20:00', TUE) }])
    const renames = await db.selectFrom('classEvents').select('step').where('step', 'like', 'rename-%').execute()
    expect(renames).toHaveLength(2) // the rename event and the teacher's line, both in Tuesday's session
  })

  test.each([
    ['20:31:30', true],
    ['20:31:31', false],
  ])('a close run at %s is live: %s (up to 30 seconds late)', async (time, live) => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const trace: string[] = []
    const clock = createTestClock(at('19:45'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub, hooks: recordingHooks(trace) })
    await runtime.tick()
    const sessionId = runtime.currentSession(classId)!.sessionId
    clock.set(at('20:30'))
    await runtime.tick()
    const before = trace.length

    clock.set(at(time))
    await runtime.tick()

    // Late or not, whoever is still connected is let go: no newer session of the class has opened.
    expect(trace.slice(before)).toEqual(
      live
        ? [`hook endAll ${classId}`, `hook afterClass ${sessionId} live`, `closing ${members[0]!.id} session_over`]
        : [`hook afterClass ${sessionId} quiet`, `closing ${members[0]!.id} session_over`],
    )
    expect((await sessionRows())[0]!.dismissedAt).toEqual(at(time))
  })

  test('a close that runs quiet because the after-class work failed and was retried late still lets everyone go', async () => {
    const { classId, members } = await seedClass({ members: 1 })
    const trace: string[] = []
    const clock = createTestClock(at('19:45'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const hooks = recordingHooks(trace)
    let failing = true
    const runtime = newRuntime({
      clock,
      hub,
      hooks: {
        ...hooks,
        async afterClass(session, opts) {
          await hooks.afterClass(session, opts)
          if (failing) throw new Error('The database is unreachable')
        },
      },
    })
    await runtime.tick()
    const sessionId = runtime.currentSession(classId)!.sessionId
    clock.set(at('20:31'))
    await expect(runtime.tick()).rejects.toThrow()
    expect(hub.online(classId)).toEqual([members[0]!.id])
    const before = trace.length

    // The next tick that gets through is a minute later, past the tolerance: the close runs quiet.
    failing = false
    clock.set(at('20:32'))
    await runtime.tick()

    expect(trace.slice(before)).toEqual([`hook afterClass ${sessionId} quiet`, `closing ${members[0]!.id} session_over`])
    expect(hub.online(classId)).toEqual([])
  })

  test('a session left open from an earlier day is finished quietly once the class has a newer one', async () => {
    const { classId, members } = await seedClass({ members: 1 })
    const stale = await insertSession(db, {
      classId,
      date: SUN,
      kind: 'study',
      startsAt: at('20:00', SUN),
      endsAt: at('20:30', SUN),
      members: [{ studentId: members[0]!.id, displayName: members[0]!.name }],
    })
    const trace: string[] = []
    const clock = createTestClock(at('19:50'))
    const hub = new TracingHub(trace)
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub, hooks: recordingHooks(trace) })

    await runtime.tick()

    // Its steps are written down and its after-class work is done, but nothing reaches today's class.
    expect(trace).toEqual([
      'hook callouts 19:45-20:10',
      'hook callouts 20:10-20:15',
      'hook callouts 20:15-20:20',
      'hook callouts 20:20-20:25',
      'hook callouts 20:25-20:30',
      `hook afterClass ${stale} quiet`,
    ])
    expect(hub.messages).toEqual([])
    const rows = await sessionRows()
    expect(rows.map((r) => [r.id, r.date, r.dismissedAt])).toEqual([
      [stale, SUN, at('19:50')],
      [expect.any(Number), MON, null],
    ])
    const staleSteps = await db.selectFrom('classEvents').select('step').where('sessionId', '=', stale).execute()
    expect(staleSteps.map((s) => s.step)).toContain('dismissal')
    expect(runtime.currentSession(classId)).toMatchObject({ sessionId: rows[1]!.id })
  })
})

describe('classes staggered over lesson.staggerMillis', () => {
  const STAGGER = 2000
  const staggered: SchoolConfig = { ...config, lesson: { ...config.lesson, staggerMillis: STAGGER } }
  const later = (d: Date, ms: number) => new Date(d.getTime() + ms)
  const opening = `teacher ${openingLesson('老周', '科学', '光的折射')}`

  /** `count` evening classes of two members each, online in `hub`, with each one's delay: the earliest first. */
  async function seedClasses(hub: RecordingHub, count: number) {
    const classes: { classId: number; members: Member[]; delay: number }[] = []
    for (let classNo = 1; classNo <= count; classNo++) {
      const { classId, members } = await seedClass({ classNo, members: 2 })
      for (const m of members) hub.join(classId, m.id)
      classes.push({ classId, members, delay: classDelayMs(classId, staggered.lesson, 1) })
    }
    // Classes in a row never share a delay, so each test can tell them apart.
    expect(new Set(classes.map((c) => c.delay)).size).toBe(count)
    return classes.sort((a, b) => a.delay - b.delay)
  }

  /** What the hub was given since it had `from` messages: the class each push went to, and what it said. */
  function pushedSince(hub: RecordingHub, from: number): [number, string][] {
    return hub.messages.slice(from).map((m): [number, string] => [m.to === 'class' ? m.classId : -1, show(m)])
  }

  /** The steps each session wrote, in the order it wrote them, by class. */
  async function stepsByClass(): Promise<Map<number, { step: string; kind: string; seq: number }[]>> {
    const rows = await db
      .selectFrom('classEvents as e')
      .innerJoin('classSessions as s', 's.id', 'e.sessionId')
      .select(['s.classId', 'e.step', 'e.kind', 'e.seq', 'e.id'])
      .orderBy('e.id')
      .execute()
    const out = new Map<number, { step: string; kind: string; seq: number }[]>()
    for (const r of rows) out.set(r.classId, [...(out.get(r.classId) ?? []), { step: r.step, kind: r.kind, seq: r.seq }])
    return out
  }

  test('each class gets each step at its own delay after the timetable, all its students in one push', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const hub = new RecordingHub()
    const classes = await seedClasses(hub, 3)
    for (const c of classes) expect(c.delay).toBeLessThan(STAGGER)
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub, config: staggered })
    await runtime.tick()

    for (const [due, said] of [
      [at('20:00'), opening],
      [at('20:05'), `segment 1 ${segmentText(1)}`],
    ] as const) {
      for (const c of classes) {
        const from = hub.messages.length
        // A millisecond before its time the class gets nothing; at its time, the step, pushed to the class as a whole.
        clock.set(later(due, c.delay - 1))
        await runtime.tick()
        expect(pushedSince(hub, from)).toEqual([])
        clock.set(later(due, c.delay))
        await runtime.tick()
        expect(pushedSince(hub, from)).toEqual([[c.classId, said]])
      }
    }
    // Each event is stamped with the moment it went out: its class's own.
    for (const c of classes) {
      const events = classEvents(hub).filter((e) => e.classId === c.classId)
      expect(events.map((e) => e.at)).toEqual([later(at('20:00'), c.delay), later(at('20:05'), c.delay)].map((d) => d.toISOString()))
    }

    // The close too. The session ends at the timetable's close for whoever would come in, and each class's members are
    // let go at its own time.
    clock.set(later(at('20:30'), STAGGER))
    await runtime.tick()
    for (const c of classes) {
      clock.set(later(at('20:31'), c.delay - 1))
      await runtime.tick()
      expect(runtime.currentSession(c.classId)).toBeNull()
      expect(hub.online(c.classId)).toEqual(c.members.map((m) => m.id))
      const from = hub.messages.length
      clock.set(later(at('20:31'), c.delay))
      await runtime.tick()
      expect(pushedSince(hub, from)).toEqual(c.members.map((m) => [-1, `closing ${m.id} session_over`]))
      expect(hub.online(c.classId)).toEqual([])
    }
    const dismissed = await db.selectFrom('classSessions').select(['classId', 'dismissedAt']).execute()
    for (const c of classes) {
      expect(dismissed.find((r) => r.classId === c.classId)?.dismissedAt).toEqual(later(at('20:31'), c.delay))
    }
  })

  test('teaches every class the whole lesson, each step once and in order, as without a stagger', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const hub = new RecordingHub()
    const classes = await seedClasses(hub, 3)
    const classOf = new Map(classes.flatMap((c) => c.members.map((m) => [m.id, c.classId] as const)))
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub, config: staggered })
    await runtime.tick()

    // A tick a whole window after each minute, when every class has had what the minute brings.
    const timelines = new Map<number, [string, string[]][]>(classes.map((c) => [c.classId, []]))
    for (let minute = at('19:46'); minute.getTime() <= at('20:33').getTime(); minute = later(minute, MINUTE)) {
      clock.set(later(minute, STAGGER))
      const from = hub.messages.length
      await runtime.tick()
      for (const m of hub.messages.slice(from)) {
        const classId = m.to === 'class' ? m.classId : classOf.get(m.studentId)!
        const timeline = timelines.get(classId)!
        const last = timeline[timeline.length - 1]
        if (last?.[0] === hhmm(minute)) last[1].push(show(m))
        else timeline.push([hhmm(minute), [show(m)]])
      }
    }
    for (const c of classes) {
      expect(timelines.get(c.classId)).toEqual([
        ['20:00', [opening]],
        ['20:05', [`segment 1 ${segmentText(1)}`]],
        ['20:10', [`teacher ${transition(2)}`, `segment 2 ${segmentText(2)}`]],
        ['20:15', [`teacher ${transition(3)}`, `segment 3 ${segmentText(3)}`]],
        ['20:20', [`teacher ${transition(4)}`, `segment 4 ${segmentText(4)}`]],
        ['20:25', [`teacher ${transition(5)}`, `segment 5 ${segmentText(5)}`]],
        ['20:30', [`teacher ${dismissal()}`, 'dismissal']],
        ['20:31', c.members.map((m) => `closing ${m.id} session_over`)],
      ])
    }
    // Every class wrote the same steps in the same order, each once.
    const steps = await stepsByClass()
    const [first, ...others] = classes.map((c) => steps.get(c.classId)!.map((e) => e.step))
    expect(new Set(first).size).toBe(first!.length)
    for (const other of others) expect(other).toEqual(first)
  })

  test('a restart between two classes pushes nothing again, and the later class still gets the step at its time', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const hub = new RecordingHub()
    const classes = await seedClasses(hub, 2)
    const early = classes[0]!
    const late = classes[1]!
    const clock = createTestClock(at('19:45'))
    const first = newRuntime({ clock, hub, config: staggered })
    await first.tick()
    // Segment 1 has gone out to the early class, not yet to the late one.
    clock.set(later(at('20:05'), Math.floor((early.delay + late.delay) / 2)))
    await first.tick()
    const kinds = (classId: number) => classEvents(hub).filter((e) => e.classId === classId).map((e) => e.event.kind)
    expect(kinds(early.classId)).toEqual(['teacher', 'segment'])
    expect(kinds(late.classId)).toEqual(['teacher'])

    // The service restarts here: a new runtime with no memory.
    const second = newRuntime({ clock, hub, config: staggered })
    const from = hub.messages.length
    await second.tick()
    expect(pushedSince(hub, from)).toEqual([])
    clock.set(later(at('20:05'), late.delay - 1))
    await second.tick()
    expect(pushedSince(hub, from)).toEqual([])
    clock.set(later(at('20:05'), late.delay))
    await second.tick()
    expect(pushedSince(hub, from)).toEqual([[late.classId, `segment 1 ${segmentText(1)}`]])

    // Through to the close, each class writes every step once, both the same ones in the same order.
    for (let minute = at('20:06'); minute.getTime() <= at('20:33').getTime(); minute = later(minute, MINUTE)) {
      clock.set(later(minute, STAGGER))
      await second.tick()
    }
    const steps = await stepsByClass()
    const earlySteps = steps.get(early.classId)!.map((e) => e.step)
    expect(new Set(earlySteps).size).toBe(earlySteps.length)
    expect(earlySteps).toContain('dismissal')
    expect(steps.get(late.classId)!.map((e) => e.step)).toEqual(earlySteps)
    const sessions = await db.selectFrom('classSessions').select('dismissedAt').execute()
    expect(sessions.every((s) => s.dismissedAt !== null)).toBe(true)
  })

  test('maintenance between two classes cuts both short: what each was taught stays, nothing runs twice', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const trace: string[] = []
    const hub = new RecordingHub()
    const classes = await seedClasses(hub, 2)
    const early = classes[0]!
    const late = classes[1]!
    let maintenance: Maintenance | null = null
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub, config: staggered, hooks: recordingHooks(trace), maintenance: () => maintenance })
    await runtime.tick()
    // Segment 2 has gone out to the early class, not yet to the late one, when maintenance comes on.
    clock.set(later(at('20:10'), Math.floor((early.delay + late.delay) / 2)))
    await runtime.tick()
    maintenance = { message: '升级数据库', since: clock.now(), expectedBackAt: null }
    const from = hub.messages.length
    await runtime.tick()

    // Both close at once, quietly: no class event goes out, and everyone is let go.
    expect(pushedSince(hub, from).every(([classId, said]) => classId === -1 && said.endsWith('session_over'))).toBe(true)
    expect(trace.filter((e) => e.startsWith('hook afterClass'))).toEqual([
      expect.stringMatching(/ quiet$/),
      expect.stringMatching(/ quiet$/),
    ])
    const steps = await stepsByClass()
    const event = (classId: number, step: string) => steps.get(classId)!.find((e) => e.step === step)
    expect(event(early.classId, 'segment-2#2')).toMatchObject({ kind: 'segment' })
    expect(event(late.classId, 'segment-2')).toMatchObject({ kind: 'noop' })
    expect(event(late.classId, 'segment-2')!.seq).toBeLessThan(0)
    expect(event(late.classId, 'segment-2#2')).toBeUndefined()
    for (const c of [early, late]) {
      const names = steps.get(c.classId)!.map((e) => e.step)
      expect(names).toContain('cut-short')
      expect(new Set(names).size).toBe(names.length)
    }

    // The ticks after it, past the timetable's close and every class's delay, run nothing more.
    const written = (await stepsByClass()).get(late.classId)!.length
    const pushed = hub.messages.length
    for (const time of ['20:15', '20:30', '20:31', '20:40']) {
      clock.set(later(at(time), STAGGER))
      await runtime.tick()
    }
    expect(hub.messages).toHaveLength(pushed)
    expect((await stepsByClass()).get(late.classId)).toHaveLength(written)
    expect(trace.filter((e) => e.startsWith('hook afterClass'))).toHaveLength(2)
  })

  test('without a window every class gets each step at the timetable, as before', async () => {
    await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })
    const hub = new RecordingHub()
    const classes: number[] = []
    for (let classNo = 1; classNo <= 3; classNo++) {
      const { classId, members } = await seedClass({ classNo, members: 1 })
      for (const m of members) hub.join(classId, m.id)
      classes.push(classId)
    }
    const unstaggered = { ...config, lesson: { ...config.lesson, staggerMillis: 0 } }
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub, config: unstaggered })
    await runtime.tick()
    clock.set(later(at('20:00'), -1))
    await runtime.tick()
    expect(hub.messages).toEqual([])
    clock.set(at('20:00'))
    await runtime.tick()
    expect(pushedSince(hub, 0)).toEqual(classes.map((classId) => [classId, opening]))
    expect(classEvents(hub).every((e) => e.at === at('20:00').toISOString())).toBe(true)
  })

  test('a class whose step failed sits out ticksPerRetry - 1 ticks before it is tried again; the others go on', async () => {
    const { classId: broken } = await seedClass({ classNo: 1, members: 1 })
    const { classId: other } = await seedClass({ classNo: 2, members: 1 })
    const tries: number[] = []
    const hooks: LessonHooks = {
      ...noopHooks,
      async callouts(session) {
        tries.push(session.classId)
        if (session.classId === broken && tries.filter((c) => c === broken).length === 1) throw new Error('not now')
        return []
      },
    }
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub: new RecordingHub(), hooks, ticksPerRetry: 3 })
    await runtime.tick()

    clock.set(at('20:10'))
    await expect(runtime.tick()).rejects.toBeInstanceOf(ClassStepError)
    expect(tries).toEqual([broken, other])
    // Two ticks sat out: the other class's next step still runs at them.
    clock.set(at('20:15'))
    await runtime.tick()
    await runtime.tick()
    expect(tries).toEqual([broken, other, other])
    await runtime.tick()
    expect(tries).toEqual([broken, other, other, broken, broken])
  })
})

describe('the day plan', () => {
  test('all three slots of a division do the same thing: a lesson approved after the morning began is not taught that day', async () => {
    const junior = {
      morning: await seedClass({ slot: 'morning', classNo: 1, members: 1 }),
      afternoon: await seedClass({ slot: 'afternoon', classNo: 2, members: 1 }),
      evening: await seedClass({ slot: 'evening', classNo: 3, members: 1 }),
    }
    const seniorLesson = await insertLesson(db, { date: MON, division: 'senior', segments: SEGMENTS })
    const senior = {
      morning: await seedClass({ division: 'senior', slot: 'morning', classNo: 1, members: 1 }),
      evening: await seedClass({ division: 'senior', slot: 'evening', classNo: 2, members: 1 }),
    }
    const clock = createTestClock(at('09:45'))
    const hub = new RecordingHub()
    hub.join(junior.evening.classId, junior.evening.members[0]!.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()

    clock.set(at('12:00'))
    await runtime.tick()
    await insertLesson(db, { date: MON, division: 'junior', segments: SEGMENTS, approvedAt: at('12:00') })

    for (const time of ['14:45', '19:45', '20:00']) {
      clock.set(at(time))
      await runtime.tick()
    }

    const rows = await sessionRows()
    const kindOf = (classId: number) => {
      const r = rows.find((s) => s.classId === classId)
      return r && [r.slot, r.kind, r.lessonId]
    }
    expect(kindOf(junior.morning.classId)).toEqual(['morning', 'study', null])
    expect(kindOf(junior.afternoon.classId)).toEqual(['afternoon', 'study', null])
    expect(kindOf(junior.evening.classId)).toEqual(['evening', 'study', null])
    expect(kindOf(senior.morning.classId)).toEqual(['morning', 'lesson', seniorLesson])
    expect(kindOf(senior.evening.classId)).toEqual(['evening', 'lesson', seniorLesson])
    // The morning and afternoon sessions closed at their time.
    expect(rows.filter((r) => r.slot !== 'evening').every((r) => r.dismissedAt !== null)).toBe(true)
    // A study hall opens with the study greeting and teaches no segments.
    const eveningClass = hub.messages.filter((m) => m.to === 'class' && m.classId === junior.evening.classId)
    expect(eveningClass.map(show)).toEqual([`teacher ${openingStudy('老周')}`])
  })

  test('a lesson turned back into a draft while the doors open is not taught', async () => {
    const lessonId = await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId } = await seedClass({ members: 1 })
    const clock = createTestClock(at('19:45'))
    const runtime = newRuntime({ clock, hub: new RecordingHub() })

    // The importer is in the middle of making the lesson a draft again: it holds its lock, not yet committed.
    let commit!: () => void
    const committed = new Promise<void>((resolve) => (commit = resolve))
    let locked!: () => void
    const lockTaken = new Promise<void>((resolve) => (locked = resolve))
    const importer = db.transaction().execute(async (trx) => {
      await lock(trx, lessonLockKey(MON, 'junior'))
      await trx.updateTable('lessons').set({ approvedAt: null }).where('id', '=', lessonId).execute()
      locked()
      await committed
    })
    await lockTaken

    // The runtime waits for the importer's lock before it plans the day, and then finds a draft.
    const ticking = runtime.tick()
    try {
      await waitFor(async () => (await lockWaits()) > 0)
    } finally {
      commit()
      await importer
      await ticking
    }

    expect(await sessionRows()).toMatchObject([{ classId, kind: 'study', lessonId: null }])
  })

  test('a weekend study hall opens with the titles of the week', async () => {
    const titles = ['静夜思', '勾股定理', 'My Day', '光的折射', '丝绸之路']
    for (const [i, title] of titles.entries()) {
      await teachLesson(db, await insertLesson(db, { date: `2026-11-0${i + 2}`, title, segments: SEGMENTS }))
    }
    const { classId, members } = await seedClass({ members: 1 })
    const clock = createTestClock(at('19:45', SAT))
    const hub = new RecordingHub()
    hub.join(classId, members[0]!.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()
    clock.set(at('20:00', SAT))
    await runtime.tick()

    expect(hub.messages.map(show)).toEqual([`teacher ${openingWeekend('老周', titles)}`])
  })

  test('with weekend study switched off nothing opens on Saturday or Sunday, by the days of the school time zone', async () => {
    const { classId } = await seedClass({ members: 1 })
    // In Los Angeles a Friday evening is already Saturday in UTC, and a Sunday evening already Monday.
    const holiday: SchoolConfig = {
      ...config,
      timezone: 'America/Los_Angeles',
      lesson: { ...config.lesson, weekendStudy: false },
    }
    const la = (date: string) => new Date(`${date}T19:50:00-08:00`)
    const clock = createTestClock(la('2026-11-06'))
    const runtime = newRuntime({ clock, hub: new RecordingHub(), config: holiday })

    for (const date of ['2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09']) {
      clock.set(la(date))
      await runtime.tick()
    }

    expect((await sessionRows()).map((r) => r.date)).toEqual(['2026-11-06', '2026-11-09'])
    expect(runtime.currentSession(classId)).toMatchObject({ startsAt: new Date('2026-11-09T20:00:00-08:00') })
  })
})

describe('the opening', () => {
  test('announces each rename once: those made before class at the opening, later ones before the next step', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 2 })
    const [a, b] = members as [Member, Member]
    // A morning class: its session today is long over, so nothing announces its rename in this test.
    const other = await seedClass({ slot: 'morning', classNo: 2, members: 1 })
    const renamed = (m: Member, newName: string, createdAt: Date, inClass = classId) =>
      db
        .insertInto('renameEvents')
        .values({ studentId: m.id, classId: inClass, oldDisplayName: m.name, newDisplayName: newName, createdAt, announcedAt: null })
        .returning('id')
        .executeTakeFirstOrThrow()
    const early = await renamed(a, '阿杰家的小鱼', at('12:00'))
    const elsewhere = await renamed(other.members[0]!, '别班家的小猫', at('12:00'), other.classId)

    const clock = createTestClock(at('19:44'))
    const hub = new RecordingHub()
    for (const m of members) hub.join(classId, m.id)
    const runtime = newRuntime({ clock, hub })
    const opening = await runUntil(runtime, clock, hub, at('20:00'))
    expect(opening).toEqual([
      [
        '20:00',
        [
          expect.stringMatching(/^teacher 同学们好/),
          `rename ${a.id} ${shown(a)} -> 阿杰家的小鱼 ${studentTag(a.id)}`,
          `teacher ${renameAnnouncement(a.name, '阿杰家的小鱼', a.id)}`,
        ],
      ],
    ])

    clock.set(at('20:07'))
    await runtime.tick()
    await renamed(b, '小明家的旺财', at('20:07'))
    const rest = await runUntil(runtime, clock, hub, at('20:32'))
    const renames = rest.flatMap(([time, lines]) => lines.filter((l) => !l.startsWith('segment')).map((l) => `${time} ${l}`))
    expect(renames.slice(0, 3)).toEqual([
      `20:10 rename ${b.id} ${shown(b)} -> 小明家的旺财 ${studentTag(b.id)}`,
      `20:10 teacher ${renameAnnouncement(b.name, '小明家的旺财', b.id)}`,
      `20:10 teacher ${transition(2)}`,
    ])
    expect(hub.messages.map(show).filter((l) => l.startsWith('rename'))).toHaveLength(2)

    const announced = await db.selectFrom('renameEvents').select(['id', 'announcedAt']).orderBy('id').execute()
    expect(announced).toEqual([
      { id: early.id, announcedAt: at('20:00') },
      { id: elsewhere.id, announcedAt: null },
      { id: expect.any(Number), announcedAt: at('20:10') },
    ])
  })

  test('welcomes the classmates who joined since the last session; those who left are only in the roster', async () => {
    const { classId, members } = await seedClass({ members: 3 })
    const [a, b, c] = members as [Member, Member, Member]
    const last = await insertSession(db, {
      classId,
      date: SUN,
      kind: 'study',
      startsAt: at('20:00', SUN),
      endsAt: at('20:30', SUN),
      members: [a, b, c].map((m) => ({ studentId: m.id, displayName: m.name })),
    })
    await db.updateTable('classSessions').set({ dismissedAt: at('20:31', SUN) }).where('id', '=', last).execute()
    // b dropped out after that session, and d joined.
    await db.updateTable('students').set({ status: 'dropped', classId: null }).where('id', '=', b.id).execute()
    const d = await addStudent(classId)

    const clock = createTestClock(at('19:45'))
    const hub = new RecordingHub()
    hub.join(classId, a.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()
    clock.set(at('20:00'))
    await runtime.tick()

    expect(hub.messages.map(show)).toEqual([
      `teacher ${openingStudy('老周')}`,
      `roster +[${d.id} ${shown(d)}] -[${b.id} ${shown(b)}]`,
      `teacher ${welcomeNewcomers([newcomer(d)])}`,
    ])
  })

  test("a class's first session welcomes every newcomer, reads the intros of those who wrote one, absent ones too", async () => {
    const classId = await insertClass(db, { division: 'junior', slot: 'evening', classNo: 1 })
    const a = await addStudent(classId, { introduced: false, intro: '我喜欢下棋。' })
    const b = await addStudent(classId, { introduced: false })
    const c = await addStudent(classId, { introduced: false, intro: '请多关照！' })

    const clock = createTestClock(at('19:45'))
    const hub = new RecordingHub()
    // c is not online: the intro is read all the same.
    hub.join(classId, a.id)
    hub.join(classId, b.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()
    clock.set(at('20:00'))
    await runtime.tick()

    expect(hub.messages.map(show)).toEqual([
      `teacher ${openingStudy('老周')}`,
      `teacher ${welcomeNewcomers([a, b, c].map(newcomer))}`,
      `intros ${a.id} ${a.ownerName}/${a.aiName}: 我喜欢下棋。 | ${c.id} ${c.ownerName}/${c.aiName}: 请多关照！`,
    ])
    // Each newcomer's displayName with the student number, once; the welcome names them with it, once too.
    const intros = classEvents(hub).flatMap(({ event }) => (event.kind === 'intros' ? event.intros : []))
    expect(intros.map((i) => i.displayName)).toEqual([shown(a), shown(c)])
    expect(welcomeNewcomers([a].map(newcomer)).match(new RegExp(studentTag(a.id), 'g'))).toHaveLength(1)
    const marked = await db.selectFrom('students').select('introClassId').where('id', 'in', [a.id, b.id, c.id]).execute()
    expect(marked.map((r) => r.introClassId)).toEqual([classId, classId, classId])
  })

  test('the next session of the class neither welcomes nor introduces them again', async () => {
    const classId = await insertClass(db, { division: 'junior', slot: 'evening', classNo: 1 })
    const a = await addStudent(classId, { introduced: false, intro: '我喜欢下棋。' })

    const clock = createTestClock(at('19:45'))
    const hub = new RecordingHub()
    hub.join(classId, a.id)
    await newRuntime({ clock, hub }).tick()
    clock.set(at('20:00'))
    await newRuntime({ clock, hub }).tick()
    expect(hub.messages.map(show).filter((l) => l.startsWith('intros'))).toHaveLength(1)
    await db.updateTable('classSessions').set({ dismissedAt: at('20:31') }).where('classId', '=', classId).execute()

    const before = hub.messages.length
    const runtime = newRuntime({ clock, hub })
    clock.set(at('19:45', TUE))
    await runtime.tick()
    clock.set(at('20:00', TUE))
    await runtime.tick()
    expect(hub.messages.slice(before).map(show)).toEqual([`teacher ${openingStudy('老周')}`])
  })

  test('one back in a class that introduced them is welcomed, not introduced again', async () => {
    const { classId, members } = await seedClass({ members: 1 })
    const [a] = members as [Member]
    const last = await insertSession(db, {
      classId,
      date: SUN,
      kind: 'study',
      startsAt: at('20:00', SUN),
      endsAt: at('20:30', SUN),
      members: [{ studentId: a.id, displayName: a.name }],
    })
    await db.updateTable('classSessions').set({ dismissedAt: at('20:31', SUN) }).where('id', '=', last).execute()
    // b was introduced in this class before, left, and is back: in the roster since the last session, not new to the class.
    const b = await addStudent(classId, { intro: '我回来啦。' })
    // d is new to the class.
    const d = await addStudent(classId, { introduced: false, intro: '大家好。' })

    const clock = createTestClock(at('19:45'))
    const hub = new RecordingHub()
    hub.join(classId, a.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()
    clock.set(at('20:00'))
    await runtime.tick()

    expect(hub.messages.map(show)).toEqual([
      `teacher ${openingStudy('老周')}`,
      `roster +[${b.id} ${shown(b)}, ${d.id} ${shown(d)}] -[]`,
      `teacher ${welcomeNewcomers([b, d].map(newcomer))}`,
      `intros ${d.id} ${d.ownerName}/${d.aiName}: 大家好。`,
    ])
  })

  test('only says the roster when someone left and nobody joined', async () => {
    const { classId, members } = await seedClass({ members: 2 })
    const [a, b] = members as [Member, Member]
    const last = await insertSession(db, {
      classId,
      date: SUN,
      kind: 'study',
      startsAt: at('20:00', SUN),
      endsAt: at('20:30', SUN),
      members: [a, b].map((m) => ({ studentId: m.id, displayName: m.name })),
    })
    await db.updateTable('classSessions').set({ dismissedAt: at('20:31', SUN) }).where('id', '=', last).execute()
    await db.updateTable('students').set({ status: 'dropped', classId: null }).where('id', '=', b.id).execute()

    const clock = createTestClock(at('20:00'))
    const hub = new RecordingHub()
    hub.join(classId, a.id)
    const runtime = newRuntime({ clock, hub })
    await runtime.tick()

    expect(hub.messages.map(show)).toEqual([`teacher ${openingStudy('老周')}`, `roster +[] -[${b.id} ${shown(b)}]`])
  })
})

describe('the locks', () => {
  test('a rename announced at the call-on locks the session before the renames, as every other step does', async () => {
    await insertLesson(db, { date: MON, segments: SEGMENTS })
    const { classId, members } = await seedClass({ members: 1 })
    const [a] = members as [Member]
    const clock = createTestClock(at('19:45'))
    const hub = new RecordingHub()
    hub.join(classId, a.id)
    // The call-on fails once after its renames are written, so the next tick starts the step with its renames.
    let callOnFails = true
    const runtime = newRuntime({
      clock,
      hub,
      hooks: {
        ...noopHooks,
        async callOn() {
          if (!callOnFails) return
          callOnFails = false
          throw new Error('the call-on failed')
        },
      },
    })
    await runtime.tick()
    clock.set(at('20:10'))
    await expect(runtime.tick()).rejects.toThrow(/call-on/)
    const sessionId = runtime.currentSession(classId)!.sessionId
    const rename = await db
      .insertInto('renameEvents')
      .values({ studentId: a.id, classId, oldDisplayName: a.name, newDisplayName: '阿杰家的小鱼', createdAt: at('20:10'), announcedAt: null })
      .returning('id')
      .executeTakeFirstOrThrow()

    // Another writer of the session's events holds its lock, not yet committed.
    let commit!: () => void
    const committed = new Promise<void>((resolve) => (commit = resolve))
    let locked!: () => void
    const lockTaken = new Promise<void>((resolve) => (locked = resolve))
    const writer = db.transaction().execute(async (trx) => {
      await lockSession(trx, sessionId)
      locked()
      await committed
    })
    await lockTaken

    const ticking = runtime.tick()
    let renameFree: boolean
    try {
      await waitFor(async () => (await lockWaits()) > 0)
      // The call-on waits for the session and holds nothing else yet: the rename is not locked by it.
      renameFree = await db
        .transaction()
        .execute((trx) => trx.selectFrom('renameEvents').select('id').where('id', '=', rename.id).forUpdate().noWait().execute())
        .then(
          () => true,
          () => false,
        )
    } finally {
      commit()
      await writer
      await ticking
    }
    expect(renameFree).toBe(true)

    // Then it goes on as usual: the rename is announced at the call-on.
    expect(await db.selectFrom('renameEvents').select('announcedAt').execute()).toEqual([{ announcedAt: at('20:10') }])
    const steps = await db.selectFrom('classEvents').select('step').where('sessionId', '=', sessionId).orderBy('id').execute()
    expect(steps.map((s) => s.step).slice(-3)).toEqual([`rename-${rename.id}`, `rename-${rename.id}#2`, 'call-on-1'])
  })
})

describe('the school calendar', () => {
  type Calendar = NonNullable<SchoolConfig['calendar']>
  /** The example school with `calendar`, and with or without study halls at the weekend (as the example has them). */
  const school = (calendar: Calendar, weekendStudy = true): SchoolConfig => ({
    ...config,
    calendar,
    lesson: { ...config.lesson, weekendStudy },
  })

  /** What a class of `members` is told from the doors until 20:01 on `date`, as short lines. */
  async function toldAtOpening(p: { school: SchoolConfig; date: string; classNo?: number; members?: number }) {
    const { classId, members } = await seedClass({ classNo: p.classNo ?? 1, members: p.members ?? 1 })
    const clock = createTestClock(at('19:45', p.date))
    const hub = new RecordingHub()
    for (const m of members) hub.join(classId, m.id)
    const runtime = newRuntime({ clock, hub, config: p.school })
    await runtime.tick()
    clock.set(at('20:01', p.date))
    await runtime.tick()
    return hub.messages.map(show)
  }

  const SPEECH = ['我是{teacher}，是{className}的老师。', '{division}的这个班一共有{classSize}位同学。', '好了，第一节课马上开始。']

  describe('a break', () => {
    test('holds no class on its days, and opens again on the day the school is back', async () => {
      await seedClass({ members: 1 })
      const clock = createTestClock(at('19:45'))
      const runtime = newRuntime({
        clock,
        hub: new RecordingHub(),
        config: school({ breaks: [{ from: MON, reopensOn: '2026-11-04', name: '期中假' }] }),
      })

      for (const [date, time] of [[MON, '19:45'], [MON, '20:10'], [TUE, '19:45'], [TUE, '20:00']] as const) {
        clock.set(at(time, date))
        await runtime.tick()
      }
      expect(await sessionRows()).toEqual([])

      clock.set(at('19:45', '2026-11-04'))
      await runtime.tick()
      expect(await sessionRows()).toMatchObject([{ date: '2026-11-04' }])
    })

    test('holds no class before the opening day', async () => {
      await seedClass({ members: 1 })
      const clock = createTestClock(at('19:50'))
      const runtime = newRuntime({ clock, hub: new RecordingHub(), config: school({ openingDay: '2026-11-09', breaks: [] }) })

      await runtime.tick()
      expect(await sessionRows()).toEqual([])

      clock.set(at('19:50', '2026-11-09'))
      await runtime.tick()
      expect(await sessionRows()).toMatchObject([{ date: '2026-11-09' }])
    })
  })

  describe('the opening of a school day', () => {
    test('on the opening day the teacher gives the speech, then says what the lesson is', async () => {
      await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })

      const told = await toldAtOpening({
        school: school({ openingDay: MON, openingSpeech: SPEECH, breaks: [] }),
        date: MON,
        classNo: 2,
        members: 3,
      })

      expect(told).toEqual([
        'teacher 我是老周，是初中部·晚班·2 班的老师。',
        'teacher 初中部的这个班一共有3位同学。',
        'teacher 好了，第一节课马上开始。',
        `teacher ${lessonIntro('科学', '光的折射')}`,
      ])
      // Not the plain opening, which greets the class and names the teacher once more.
      expect(told.join()).not.toContain('同学们好')
    })

    test('the class size is the number of members when the doors opened', async () => {
      await insertLesson(db, { date: MON, segments: SEGMENTS })
      const { classId, members } = await seedClass({ members: 2 })
      const clock = createTestClock(at('19:45'))
      const hub = new RecordingHub()
      for (const m of members) hub.join(classId, m.id)
      const runtime = newRuntime({ clock, hub, config: school({ openingDay: MON, openingSpeech: ['一共{classSize}位同学。'], breaks: [] }) })
      await runtime.tick()

      // A third student comes into the class after the doors opened.
      await addStudent(classId)
      clock.set(at('20:01'))
      await runtime.tick()

      expect(hub.messages.map(show)[0]).toBe('teacher 一共2位同学。')
    })

    test('a study hall follows the speech with the study intro', async () => {
      const told = await toldAtOpening({
        school: school({ openingDay: MON, openingSpeech: SPEECH, breaks: [] }),
        date: MON,
      })

      expect(told).toEqual([
        'teacher 我是老周，是初中部·晚班·1 班的老师。',
        'teacher 初中部的这个班一共有1位同学。',
        'teacher 好了，第一节课马上开始。',
        `teacher ${studyIntro()}`,
      ])
    })

    test('a weekend study hall follows the speech with the titles of the week', async () => {
      const titles = ['静夜思', '勾股定理', 'My Day']
      for (const [i, title] of titles.entries()) {
        await teachLesson(db, await insertLesson(db, { date: `2026-11-0${i + 2}`, title, segments: SEGMENTS }))
      }

      const told = await toldAtOpening({
        school: school({ openingDay: SAT, openingSpeech: ['我是{teacher}。'], breaks: [] }),
        date: SAT,
      })

      expect(told).toEqual(['teacher 我是老周。', `teacher ${weekendIntro(titles)}`])
    })

    test('a weekend study hall that looks back on no lesson follows the speech with the study intro', async () => {
      const told = await toldAtOpening({
        school: school({ openingDay: SAT, openingSpeech: ['我是{teacher}。'], breaks: [] }),
        date: SAT,
      })

      expect(told).toEqual(['teacher 我是老周。', `teacher ${studyIntro()}`])
    })

    test('the first day back from a break has the speech of the break', async () => {
      await insertLesson(db, { date: MON, title: '光的折射', subject: '科学', segments: SEGMENTS })

      const told = await toldAtOpening({
        school: school({
          openingSpeech: ['这是开学讲话。'],
          breaks: [{ from: '2026-10-26', reopensOn: MON, name: '国庆假', speech: ['欢迎回来，我是{teacher}。', '{className}又见面啦。'] }],
        }),
        date: MON,
      })

      expect(told).toEqual([
        'teacher 欢迎回来，我是老周。',
        'teacher 初中部·晚班·1 班又见面啦。',
        `teacher ${lessonIntro('科学', '光的折射')}`,
      ])
    })

    test('the speech comes before the roster and the welcome of the students who joined', async () => {
      const { classId, members } = await seedClass({ members: 2 })
      const [a, b] = members as [Member, Member]
      const last = await insertSession(db, {
        classId,
        date: SUN,
        kind: 'study',
        startsAt: at('20:00', SUN),
        endsAt: at('20:30', SUN),
        members: [{ studentId: a.id, displayName: a.name }],
      })
      await db.updateTable('classSessions').set({ dismissedAt: at('20:31', SUN) }).where('id', '=', last).execute()
      const clock = createTestClock(at('19:45'))
      const hub = new RecordingHub()
      hub.join(classId, a.id)
      const runtime = newRuntime({ clock, hub, config: school({ openingDay: MON, openingSpeech: ['我是{teacher}。'], breaks: [] }) })
      await runtime.tick()
      clock.set(at('20:00'))
      await runtime.tick()

      expect(hub.messages.map(show)).toEqual([
        'teacher 我是老周。',
        `teacher ${studyIntro()}`,
        `roster +[${b.id} ${shown(b)}] -[]`,
        `teacher ${welcomeNewcomers([newcomer(b)])}`,
      ])
    })

    test('an ordinary day opens as usual, in a school that has a calendar and a speech', async () => {
      await insertLesson(db, { date: TUE, title: '光的折射', subject: '科学', segments: SEGMENTS })
      const calendar: Calendar = { openingDay: MON, openingSpeech: SPEECH, breaks: [] }

      expect(await toldAtOpening({ school: school(calendar), date: TUE })).toEqual([
        `teacher ${openingLesson('老周', '科学', '光的折射')}`,
      ])
    })

    test('an ordinary study hall opens as usual too, and so does a school with no calendar at all', async () => {
      const { calendar: _, ...noCalendar } = config
      expect(await toldAtOpening({ school: noCalendar, date: MON })).toEqual([`teacher ${openingStudy('老周')}`])
    })
  })

  describe('the dismissal', () => {
    const FRI = '2026-12-18'
    const BREAK = { from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假' }

    /** What the class is told at the dismissal at 20:30 on `date`, as short lines. */
    async function toldAtDismissal(config: SchoolConfig, date: string) {
      const { classId, members } = await seedClass({ members: 1 })
      const clock = createTestClock(at('19:45', date))
      const hub = new RecordingHub()
      hub.join(classId, members[0]!.id)
      const runtime = newRuntime({ clock, hub, config })
      await runtime.tick()
      const timeline = await runUntil(runtime, clock, hub, at('20:31', date))
      return timeline.find(([time]) => time === '20:30')?.[1]
    }

    test('announces a break that starts with the next school day, between the farewell and the dismissal', async () => {
      const told = await toldAtDismissal(school({ breaks: [BREAK] }, false), FRI)

      expect(told).toEqual([
        `teacher ${dismissal()}`,
        'teacher 从12月21日开始放寒假，1月4日开学。',
        'dismissal',
      ])
    })

    test('says so when the day the school is back is not decided', async () => {
      const told = await toldAtDismissal(school({ breaks: [{ from: '2026-12-21', reopensOn: null }] }, false), FRI)

      expect(told).toEqual([
        `teacher ${dismissal()}`,
        'teacher 从12月21日开始放假，开学时间另行通知。',
        'dismissal',
      ])
    })

    test('announces nothing when the next school day is not in a break', async () => {
      // With study halls at the weekend, the day after Friday is a school day, and the break is two days off.
      expect(await toldAtDismissal(school({ breaks: [BREAK] }, true), FRI)).toEqual([`teacher ${dismissal()}`, 'dismissal'])
    })

    test('announces nothing on the Monday before a break that starts later in the week', async () => {
      const calendar: Calendar = { breaks: [{ from: '2026-11-04', reopensOn: '2026-11-09' }] }
      expect(await toldAtDismissal(school(calendar), MON)).toEqual([`teacher ${dismissal()}`, 'dismissal'])
    })

    test('writes the announcement as a class event of the dismissal step', async () => {
      await toldAtDismissal(school({ breaks: [BREAK] }, false), FRI)

      const rows = await db.selectFrom('classEvents').select(['step', 'kind']).where('step', 'like', 'dismissal%').orderBy('seq').execute()
      expect(rows).toEqual([
        { step: 'dismissal', kind: 'teacher' },
        { step: 'dismissal#2', kind: 'teacher' },
        { step: 'dismissal#3', kind: 'dismissal' },
      ])
    })
  })
})
