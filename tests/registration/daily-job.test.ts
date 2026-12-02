import { setTimeout as sleep } from 'node:timers/promises'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { poemleStatsOf } from '../../src/club/poemle-archive.js'
import { runDailyJob, runHourlyAssignment } from '../../src/registration/daily-job.js'
import { loadSchoolConfig, type Division, type SchoolConfig, type Slot } from '../../src/shared/config.js'
import { lock, slotLockKey } from '../../src/shared/db.js'
import type { Database } from '../../src/shared/schema.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertSession, insertStudent } from '../helpers/factories.js'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const exampleConfig = loadSchoolConfig(new URL('../../config/school.example.json', import.meta.url).pathname)

let db: Kysely<Database>
let destroy: () => Promise<void>
let clock: ReturnType<typeof createTestClock>

beforeEach(async () => {
  ;({ db, destroy } = await createTestDb())
  clock = createTestClock(new Date('2026-11-03T00:00:00+08:00'))
})

afterEach(async () => {
  await destroy()
})

const job = (config: SchoolConfig = exampleConfig) => runDailyJob({ db, config, clock })

/** Member counts of the classes of one division and slot, ordered by class number. */
async function classSizes(division: Division, slot: Slot): Promise<number[]> {
  const rows = await db
    .selectFrom('classes as c')
    .leftJoin('students as s', 's.classId', 'c.id')
    .select(['c.classNo', (eb) => eb.fn.count('s.id').as('size')])
    .where('c.division', '=', division)
    .where('c.slot', '=', slot)
    .groupBy('c.classNo')
    .orderBy('c.classNo')
    .execute()
  return rows.map((r) => Number(r.size))
}

/** An hour before the clock time, which these tests keep at a local midnight: in the queue since yesterday evening. */
const lastEvening = () => new Date(clock.now().getTime() - HOUR)

/** Pending students who registered yesterday evening, so tonight's run places them. */
async function insertPending(n: number, p: { division?: Division; slot?: Slot } = {}) {
  for (let i = 0; i < n; i++) await insertStudent(db, { ...p, status: 'pending', createdAt: lastEvening() })
}

const statusOf = async (id: number) =>
  db.selectFrom('students').select(['status', 'classId', 'assignedAt']).where('id', '=', id).executeTakeFirstOrThrow()

/** Resolves once a query of this database is waiting for a lock that another transaction holds. */
async function waitForBlockedQuery(): Promise<void> {
  for (let i = 0; i < 250; i++) {
    const { rows } = await sql<{ blocked: string }>`
      select count(*) as blocked from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`.execute(db)
    if (Number(rows[0]!.blocked) > 0) return
    await sleep(20)
  }
  throw new Error('no query is waiting for a lock')
}

/**
 * Runs the job while an open transaction holds the changes `change` makes to some students, not yet committed. The job
 * reads those students as they still are, and its write to them has to wait; when the transaction commits, the job
 * goes on, and gives its report. This stages a student whose status changes between the job's read and its write
 * (a penalty from the class service, say), which the job's locks do not keep out.
 */
async function jobWhile(change: (trx: Kysely<Database>) => Promise<void>, config: SchoolConfig = exampleConfig) {
  let running!: ReturnType<typeof job>
  await db.transaction().execute(async (trx) => {
    await change(trx)
    running = job(config)
    await waitForBlockedQuery()
  })
  return running
}

test('spec five-day example through the database', async () => {
  const sizesAfterEachDay: number[][] = []
  for (const n of [120, 70, 10, 150, 40]) {
    await insertPending(n)
    await job()
    sizesAfterEachDay.push(await classSizes('junior', 'evening'))
    clock.advance(DAY)
  }
  expect(sizesAfterEachDay).toEqual([[120], [120, 70], [120, 80], [120, 100, 65, 65], [120, 100, 100, 70]])
})

test('running twice the same day changes nothing', async () => {
  await insertPending(130)
  expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 130, classesCreated: 2, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
  const before = await classSizes('junior', 'evening')

  expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 0, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
  expect(await classSizes('junior', 'evening')).toEqual(before)
})

test('divisions and slots are assigned separately', async () => {
  await insertPending(3, { division: 'junior', slot: 'evening' })
  await insertPending(2, { division: 'primary', slot: 'morning' })
  expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 5, classesCreated: 2, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })

  const classes = await db.selectFrom('classes').select(['division', 'slot', 'classNo']).orderBy('id').execute()
  expect(classes).toHaveLength(2)
  expect(classes).toEqual(
    expect.arrayContaining([
      { division: 'junior', slot: 'evening', classNo: 1 },
      { division: 'primary', slot: 'morning', classNo: 1 },
    ]),
  )
  expect(await classSizes('junior', 'evening')).toEqual([3])
  expect(await classSizes('primary', 'morning')).toEqual([2])
})

describe('the local day', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)

  test('a second run later the same local day drops nobody more, and places only the students who registered since', async () => {
    clock.set(beijing('2026-11-03T00:00:05'))
    const classId = await insertClass(db, { classNo: 1 })
    // Last came 30 days ago at 05:00: kept today whatever the time of the run, dropped tomorrow.
    const fading = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: beijing('2026-09-01T00:00:00'),
      lastAttendedAt: beijing('2026-10-04T05:00:00'),
    })
    for (let i = 0; i < 3; i++) await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-02T20:00:00') })
    expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 3, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    const sizes = await classSizes('junior', 'evening')

    clock.set(beijing('2026-11-03T09:00:00'))
    const morning: { id: number }[] = []
    for (let i = 0; i < 2; i++) morning.push(await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-03T08:00:00') }))
    expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 2, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect((await classSizes('junior', 'evening')).reduce((a, b) => a + b)).toBe(sizes.reduce((a, b) => a + b) + 2)
    expect(await statusOf(fading.id)).toMatchObject({ status: 'active', classId })
    for (const { id } of morning) expect(await statusOf(id)).toMatchObject({ status: 'active', assignedAt: clock.now() })

    // The next night drops the one who stopped coming.
    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toEqual({ dropped: 1, promoted: 0, assigned: 0, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect(await statusOf(fading.id)).toMatchObject({ status: 'dropped', classId: null })
  })

  test('a run places every student pending at the time of the run, the ones who registered seconds before it too', async () => {
    const lastMinute = await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-02T23:59:59') })
    const justAfter = await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-03T00:00:01') })

    clock.set(beijing('2026-11-03T00:00:05'))
    expect(await job()).toMatchObject({ assigned: 2 })
    expect(await statusOf(lastMinute.id)).toMatchObject({ status: 'active', assignedAt: clock.now() })
    expect(await statusOf(justAfter.id)).toMatchObject({ status: 'active', assignedAt: clock.now() })
  })

  test('dropping goes by local calendar date, not by the time of day of the run', async () => {
    const classId = await insertClass(db, { classNo: 1 })
    const neverCame = (assignedAt: Date) => insertStudent(db, { status: 'active', classId, assignedAt, lastAttendedAt: null })
    // Today is 3 November; 30 days before it is 4 October.
    const before = await neverCame(beijing('2026-10-03T23:59:59.999'))
    const startOfDay = await neverCame(beijing('2026-10-04T00:00:00'))
    const endOfDay = await neverCame(beijing('2026-10-04T23:59:00'))

    clock.set(beijing('2026-11-03T00:00:05'))
    expect(await job()).toMatchObject({ dropped: 1 })
    expect(await statusOf(before.id)).toMatchObject({ status: 'dropped' })

    // A rerun just before the day ends keeps the same cutoff.
    clock.set(beijing('2026-11-03T23:59:30'))
    expect(await job()).toMatchObject({ dropped: 0 })
    expect(await statusOf(startOfDay.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(endOfDay.id)).toMatchObject({ status: 'active' })

    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toMatchObject({ dropped: 2 })
    expect(await statusOf(startOfDay.id)).toMatchObject({ status: 'dropped' })
    expect(await statusOf(endOfDay.id)).toMatchObject({ status: 'dropped' })
  })

  test('the day is the configured timezone\'s, and 30 days are 30 calendar days there', async () => {
    const config = { ...exampleConfig, timezone: 'America/New_York' }
    // New York is on EST (UTC-5) in November and was on EDT (UTC-4) in October.
    // 23:30 on 2 November in New York is already 3 November in Beijing.
    const yesterday = await insertStudent(db, { status: 'pending', createdAt: new Date('2026-11-02T23:30:00-05:00') })
    const today = await insertStudent(db, { status: 'pending', createdAt: new Date('2026-11-03T00:00:01-05:00') })
    const classId = await insertClass(db, { classNo: 1, slot: 'morning' })
    const member = (assignedAt: Date) => insertStudent(db, { status: 'active', slot: 'morning', classId, assignedAt })
    // 30 days before 3 November is 4 October, whose midnight was 04:00 UTC. Counting 30 times 24 hours back
    // from this midnight (05:00 UTC) would end an hour later and drop `kept` too.
    const stale = await member(new Date('2026-10-03T23:00:00-04:00'))
    const kept = await member(new Date('2026-10-04T00:00:00-04:00'))

    clock.set(new Date('2026-11-03T08:00:00-05:00'))
    expect(await job(config)).toMatchObject({ dropped: 1, assigned: 2 })
    expect(await statusOf(yesterday.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(today.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(stale.id)).toMatchObject({ status: 'dropped' })
    expect(await statusOf(kept.id)).toMatchObject({ status: 'active' })
  })
})

describe('the hourly assignment', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)
  const hourly = (config: SchoolConfig = exampleConfig) => runHourlyAssignment({ db, config, clock })

  test('places the students who registered since the last run, into the classes that have room first', async () => {
    const config = { ...exampleConfig, classSize: { standard: 3, max: 4 } }
    clock.set(beijing('2026-11-03T14:00:00'))
    const classId = await insertClass(db, { classNo: 1 })
    await insertStudent(db, { status: 'active', classId, assignedAt: beijing('2026-11-02T00:00:00') })
    const first = await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-03T13:59:00') })
    const second = await insertStudent(db, { status: 'pending', createdAt: beijing('2026-11-03T13:59:30') })

    expect(await hourly(config)).toEqual({ promoted: 0, assigned: 2, classesCreated: 0 })
    expect(await statusOf(first.id)).toMatchObject({ status: 'active', classId, assignedAt: clock.now() })
    expect(await statusOf(second.id)).toMatchObject({ status: 'active', classId, assignedAt: clock.now() })

    // Nobody new: the next hour has nothing to do.
    clock.set(beijing('2026-11-03T15:00:00'))
    expect(await hourly(config)).toEqual({ promoted: 0, assigned: 0, classesCreated: 0 })
  })

  test('promotes the waitlist into seats freed during the day and places them at once', async () => {
    const config = { ...exampleConfig, slotCapacity: 1 }
    clock.set(beijing('2026-11-03T14:00:00'))
    const classId = await insertClass(db, { classNo: 1 })
    const leaving = await insertStudent(db, { status: 'active', classId, assignedAt: beijing('2026-11-02T00:00:00') })
    const waiting = await insertStudent(db, { status: 'waitlisted', createdAt: beijing('2026-11-03T09:00:00') })

    expect(await hourly(config)).toEqual({ promoted: 0, assigned: 0, classesCreated: 0 })
    await db.updateTable('students').set({ status: 'dropped', classId: null }).where('id', '=', leaving.id).execute()

    clock.set(beijing('2026-11-03T15:00:00'))
    expect(await hourly(config)).toEqual({ promoted: 1, assigned: 1, classesCreated: 0 })
    expect(await statusOf(waiting.id)).toMatchObject({ status: 'active', classId })
  })

  test('leaves dropping and reinstating to the nightly job', async () => {
    clock.set(beijing('2026-11-03T14:00:00'))
    const classId = await insertClass(db, { classNo: 1 })
    const gone = await insertStudent(db, { status: 'active', classId, assignedAt: beijing('2026-09-01T00:00:00'), lastAttendedAt: null })
    const over = await insertStudent(db, {
      status: 'suspended',
      classId,
      assignedAt: beijing('2026-11-01T00:00:00'),
      suspendedUntil: beijing('2026-11-03T00:00:00'),
    })

    expect(await hourly()).toEqual({ promoted: 0, assigned: 0, classesCreated: 0 })
    expect(await statusOf(gone.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(over.id)).toMatchObject({ status: 'suspended' })
  })
})

describe('dropping inactive students', () => {
  test('a day under maintenance does not count: one more day is needed before dropping', async () => {
    const classId = await insertClass(db, { classNo: 1 })
    // Last came at noon on 3 October. Tonight (3 November 00:00) the cutoff is 4 October, so he would be dropped.
    const student = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date('2026-09-01T00:00:00+08:00'),
      lastAttendedAt: new Date('2026-10-03T12:00:00+08:00'),
    })
    // The evening class of 10 October was under maintenance, and has long been over.
    await db
      .insertInto('maintenancePeriods')
      .values({
        message: '升级',
        expectedBackAt: null,
        startedAt: new Date('2026-10-10T19:00:00+08:00'),
        endedAt: new Date('2026-10-10T22:00:00+08:00'),
      })
      .execute()

    expect(await job()).toMatchObject({ dropped: 0 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'active', classId })

    // Without the maintenance day, the same student is dropped.
    await db.deleteFrom('maintenancePeriods').execute()
    expect(await job()).toMatchObject({ dropped: 1 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'dropped' })
  })

  test('inactive for 31 days is dropped, 29 days is kept', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const member = (p: { lastAttendedAt: Date | null; assignedAt: Date }) =>
      insertStudent(db, { status: 'active', classId, createdAt: new Date(now.getTime() - 60 * DAY), ...p })

    const ago = (days: number) => new Date(now.getTime() - days * DAY)

    const stale = await member({ lastAttendedAt: ago(31), assignedAt: ago(40) })
    const fresh = await member({ lastAttendedAt: ago(29), assignedAt: ago(40) })
    const neverCame = await member({ lastAttendedAt: null, assignedAt: ago(31) })
    const newlyAssigned = await member({ lastAttendedAt: null, assignedAt: ago(29) })

    const report = await job()
    expect(report).toMatchObject({ dropped: 2, promoted: 0, assigned: 0, classesCreated: 0 })

    expect(await statusOf(stale.id)).toMatchObject({ status: 'dropped', classId: null })
    expect(await statusOf(neverCame.id)).toMatchObject({ status: 'dropped', classId: null })
    expect(await statusOf(fresh.id)).toMatchObject({ status: 'active', classId })
    expect(await statusOf(newlyAssigned.id)).toMatchObject({ status: 'active', classId })
  })

  test('the last attendance counts, not the assignment date; exactly 30 days is still kept', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const attendedRecently = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date(now.getTime() - 90 * DAY),
      lastAttendedAt: new Date(now.getTime() - 1 * DAY),
    })
    const onTheLine = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date(now.getTime() - 90 * DAY),
      lastAttendedAt: new Date(now.getTime() - 30 * DAY),
    })

    expect(await job()).toMatchObject({ dropped: 0 })
    expect(await statusOf(attendedRecently.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(onTheLine.id)).toMatchObject({ status: 'active' })
  })

  test('only active students are dropped', async () => {
    const old = new Date(clock.now().getTime() - 90 * DAY)
    const classId = await insertClass(db, { classNo: 1 })
    const suspended = await insertStudent(db, { status: 'suspended', classId, assignedAt: old, lastAttendedAt: old })

    expect((await job()).dropped).toBe(0)
    expect(await statusOf(suspended.id)).toMatchObject({ status: 'suspended', classId })
  })

  test('the cutoff follows inactivityDropDays', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const s = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date(now.getTime() - 10 * DAY),
      lastAttendedAt: new Date(now.getTime() - 8 * DAY),
    })
    expect((await job({ ...exampleConfig, inactivityDropDays: 7 })).dropped).toBe(1)
    expect(await statusOf(s.id)).toMatchObject({ status: 'dropped', classId: null })
  })
})

describe('dropping inactive students on a school calendar', () => {
  const withCalendar = (calendar: NonNullable<SchoolConfig['calendar']>): SchoolConfig => ({ ...exampleConfig, calendar })
  // The clock reads 3 November, so a student last seen `n` days ago was last seen at that day's midnight.
  const ago = (days: number) => new Date(clock.now().getTime() - days * DAY)

  test('the days of a break do not count: 35 days away through a 14-day break is kept, 45 days away is dropped', async () => {
    // 10 to 23 October are on break. Since then there have been 10 school days, and 20 more before the break back to
    // 20 September: the 30th school day back from today starts on 20 September.
    const config = withCalendar({ breaks: [{ from: '2026-10-10', reopensOn: '2026-10-24', name: '国庆假期' }] })
    const classId = await insertClass(db, { classNo: 1 })
    const member = (daysAgo: number) =>
      insertStudent(db, { status: 'active', classId, assignedAt: ago(90), lastAttendedAt: ago(daysAgo) })
    const keptThroughBreak = await member(35)
    const gone = await member(45)

    expect(await job(config)).toMatchObject({ dropped: 1 })
    expect(await statusOf(keptThroughBreak.id)).toMatchObject({ status: 'active', classId })
    expect(await statusOf(gone.id)).toMatchObject({ status: 'dropped', classId: null })

    // Without the break the same 35 days away are over the limit.
    expect(await job()).toMatchObject({ dropped: 1 })
    expect(await statusOf(keptThroughBreak.id)).toMatchObject({ status: 'dropped', classId: null })
  })

  test('before the school opens nobody is dropped, however long ago they were assigned', async () => {
    const config = withCalendar({ openingDay: '2026-12-01', breaks: [] })
    const classId = await insertClass(db, { classNo: 1 })
    const neverCame = await insertStudent(db, { status: 'active', classId, assignedAt: ago(60), lastAttendedAt: null })

    expect(await job(config)).toMatchObject({ dropped: 0 })
    expect(await statusOf(neverCame.id)).toMatchObject({ status: 'active', classId })
  })

  test('ten school days after the opening, a student assigned before it who never came is kept', async () => {
    // Opened on 24 October: 10 school days up to today, not yet the 30 that count.
    const config = withCalendar({ openingDay: '2026-10-24', breaks: [] })
    const classId = await insertClass(db, { classNo: 1 })
    const neverCame = await insertStudent(db, { status: 'active', classId, assignedAt: ago(40), lastAttendedAt: null })

    expect(await job(config)).toMatchObject({ dropped: 0 })
    expect(await statusOf(neverCame.id)).toMatchObject({ status: 'active', classId })

    // Thirty-one school days in, the same student is dropped.
    clock.set(new Date('2026-11-24T00:00:00+08:00'))
    expect(await job(config)).toMatchObject({ dropped: 1 })
    expect(await statusOf(neverCame.id)).toMatchObject({ status: 'dropped', classId: null })
  })
})

describe('promoting the waitlist', () => {
  test('waitlist is promoted into freed seats and assigned the same night', async () => {
    const now = clock.now()
    const config = { ...exampleConfig, slotCapacity: 3 }
    const classId = await insertClass(db, { classNo: 1 })
    const recent = new Date(now.getTime() - 1 * DAY)
    await insertStudent(db, { status: 'active', classId, assignedAt: recent, lastAttendedAt: recent })
    await insertStudent(db, { status: 'active', classId, assignedAt: recent, lastAttendedAt: recent })
    await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date(now.getTime() - 60 * DAY),
      lastAttendedAt: new Date(now.getTime() - 31 * DAY),
    })
    // Inserted latest-first, and with created_at the other way round: the order is by when each joined the queue
    // (queued_at), not by student number and not by when the student first registered.
    const second = await insertStudent(db, {
      status: 'waitlisted',
      createdAt: new Date(now.getTime() - 5 * DAY),
      queuedAt: new Date(now.getTime() - 1 * DAY),
    })
    const first = await insertStudent(db, {
      status: 'waitlisted',
      createdAt: new Date(now.getTime() - 4 * DAY),
      queuedAt: new Date(now.getTime() - 2 * DAY),
    })

    expect(await job(config)).toEqual({ dropped: 1, promoted: 1, assigned: 1, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })

    expect(await statusOf(first.id)).toMatchObject({ status: 'active', classId, assignedAt: now })
    expect(await statusOf(second.id)).toMatchObject({ status: 'waitlisted', classId: null, assignedAt: null })
  })

  test('seats are counted per slot and pending, active and suspended all occupy one', async () => {
    const config = { ...exampleConfig, slotCapacity: 3 }
    await insertStudent(db, { slot: 'evening', status: 'pending', createdAt: clock.now() })
    const classId = await insertClass(db, { classNo: 1 })
    await insertStudent(db, { slot: 'evening', status: 'suspended', classId, assignedAt: clock.now() })
    await insertStudent(db, { slot: 'evening', status: 'dropped', createdAt: clock.now() })
    const at = (ms: number) => new Date(lastEvening().getTime() + ms)
    const evening = await insertStudent(db, { slot: 'evening', status: 'waitlisted', createdAt: at(0) })
    const eveningLate = await insertStudent(db, { slot: 'evening', status: 'waitlisted', createdAt: at(1) })
    // The morning slot is empty, so its waitlist is promoted up to its own capacity.
    const morning: { id: number }[] = []
    for (let i = 0; i < 4; i++) {
      morning.push(await insertStudent(db, { slot: 'morning', status: 'waitlisted', createdAt: at(i) }))
    }

    // Evening has 2 seats taken of 3, so one is promoted; morning has 3 free seats.
    expect(await job(config)).toMatchObject({ dropped: 0, promoted: 4 })
    expect(await statusOf(evening.id)).toMatchObject({ status: 'active' })
    expect(await statusOf(eveningLate.id)).toMatchObject({ status: 'waitlisted' })
    const morningStatuses = await Promise.all(morning.map(async (s) => (await statusOf(s.id)).status))
    expect(morningStatuses).toEqual(['active', 'active', 'active', 'waitlisted'])
  })

  test('a waitlisted student who is no longer waiting when the job writes is not promoted', async () => {
    const waiting = await insertStudent(db, { status: 'waitlisted', createdAt: lastEvening() })

    // The class service expels them, say, just as the job promotes the waitlist.
    const report = await jobWhile(async (trx) => {
      await trx.updateTable('students').set({ status: 'expelled' }).where('id', '=', waiting.id).execute()
    })

    expect(report).toEqual({ dropped: 0, promoted: 0, assigned: 0, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect(await statusOf(waiting.id)).toMatchObject({ status: 'expelled', classId: null, assignedAt: null })
  })

  test('a full slot promotes nobody', async () => {
    const config = { ...exampleConfig, slotCapacity: 2 }
    await insertPending(2)
    const waiting = await insertStudent(db, { status: 'waitlisted', createdAt: clock.now() })

    expect(await job(config)).toMatchObject({ promoted: 0, assigned: 2 })
    expect(await statusOf(waiting.id)).toMatchObject({ status: 'waitlisted', classId: null })
  })
})

describe('placing pending students', () => {
  test('pending students are placed in queue order, not by student number or first registration', async () => {
    const now = clock.now()
    const config = { ...exampleConfig, classSize: { standard: 2, max: 2 } }
    const classId = await insertClass(db, { classNo: 1 })
    const recent = new Date(now.getTime() - 1 * DAY)
    await insertStudent(db, { status: 'active', classId, assignedAt: recent, lastAttendedAt: recent })
    // One seat is left in class 1. The student who joined the queue first takes it, though the other has the lower
    // student number and registered first.
    const later = await insertStudent(db, {
      status: 'pending',
      createdAt: new Date(now.getTime() - 9 * DAY),
      queuedAt: new Date(now.getTime() - 1 * DAY),
    })
    const earlier = await insertStudent(db, {
      status: 'pending',
      createdAt: new Date(now.getTime() - 8 * DAY),
      queuedAt: new Date(now.getTime() - 3 * DAY),
    })

    expect(await job(config)).toMatchObject({ assigned: 2, classesCreated: 1 })
    expect((await statusOf(earlier.id)).classId).toBe(classId)
    expect((await statusOf(later.id)).classId).not.toBe(classId)
  })
})

describe('placing pending students who change under the job', () => {
  test('a student who is no longer pending when the job writes is not seated, and no empty class is left', async () => {
    const gone = await insertStudent(db, { status: 'pending', createdAt: lastEvening() })

    // The class service suspends them back to dropped, say, just as the job places the pending students.
    const report = await jobWhile(async (trx) => {
      await trx.updateTable('students').set({ status: 'dropped' }).where('id', '=', gone.id).execute()
    })

    expect(report).toEqual({ dropped: 0, promoted: 0, assigned: 0, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect(await statusOf(gone.id)).toMatchObject({ status: 'dropped', classId: null, assignedAt: null })
    expect(await db.selectFrom('classes').select('id').execute()).toEqual([])
  })

  test('a class opened only for students who were skipped is taken back: numbers and teachers go on as if it had not been', async () => {
    const personas = exampleConfig.teacherPersonas.map((p) => p.id)
    // One student to a class: the first in the queue gets the first new class, the second the second.
    const config = { ...exampleConfig, classSize: { standard: 1, max: 1 } }
    const gone = await insertStudent(db, { status: 'pending', createdAt: new Date(lastEvening().getTime() - HOUR) })
    const stays = await insertStudent(db, { status: 'pending', createdAt: lastEvening() })

    const report = await jobWhile(async (trx) => {
      await trx.updateTable('students').set({ status: 'dropped' }).where('id', '=', gone.id).execute()
    }, config)

    expect(report).toMatchObject({ assigned: 1, classesCreated: 1 })
    expect(await statusOf(gone.id)).toMatchObject({ status: 'dropped', classId: null })
    const classes = await db.selectFrom('classes').select(['id', 'classNo', 'teacherPersonaId']).execute()
    expect(classes).toEqual([{ id: expect.any(Number), classNo: 1, teacherPersonaId: personas[0] }])
    expect(await statusOf(stays.id)).toMatchObject({ status: 'active', classId: classes[0]!.id, assignedAt: clock.now() })
  })

  test('a class that still gets someone keeps its place: only the skipped student is left out', async () => {
    const gone = await insertStudent(db, { status: 'pending', createdAt: new Date(lastEvening().getTime() - HOUR) })
    const stays = await insertStudent(db, { status: 'pending', createdAt: lastEvening() })

    const report = await jobWhile(async (trx) => {
      await trx.updateTable('students').set({ status: 'dropped' }).where('id', '=', gone.id).execute()
    })

    expect(report).toEqual({ dropped: 0, promoted: 0, assigned: 1, classesCreated: 1, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect(await classSizes('junior', 'evening')).toEqual([1])
    expect(await statusOf(gone.id)).toMatchObject({ status: 'dropped', classId: null })
    expect(await statusOf(stays.id)).toMatchObject({ status: 'active' })
  })
})

describe('creating classes', () => {
  test('new classes cycle through teacher personas in creation order', async () => {
    const personas = exampleConfig.teacherPersonas.map((p) => p.id)
    // One student per class, so three students open three classes.
    const config = { ...exampleConfig, classSize: { standard: 1, max: 1 } }
    await insertPending(3)
    expect(await job(config)).toMatchObject({ assigned: 3, classesCreated: 3 })

    const classes = await db.selectFrom('classes').select(['classNo', 'teacherPersonaId']).orderBy('classNo').execute()
    expect(classes).toEqual([
      { classNo: 1, teacherPersonaId: personas[0] },
      { classNo: 2, teacherPersonaId: personas[1] },
      { classNo: 3, teacherPersonaId: personas[2] },
    ])
  })

  test('the persona rotation continues from the number of classes in the whole school', async () => {
    const personas = exampleConfig.teacherPersonas.map((p) => p.id)
    expect(personas.length).toBe(6)
    // 4 classes already exist, in other groups and in other nights.
    for (let no = 1; no <= 4; no++) await insertClass(db, { division: 'senior', slot: 'morning', classNo: no })
    const config = { ...exampleConfig, classSize: { standard: 1, max: 1 } }
    await insertPending(3)

    await job(config)
    const classes = await db
      .selectFrom('classes')
      .select(['classNo', 'teacherPersonaId'])
      .where('division', '=', 'junior')
      .orderBy('classNo')
      .execute()
    expect(classes.map((c) => c.teacherPersonaId)).toEqual([personas[4], personas[5], personas[0]])
  })

  test('one rotation runs across all divisions and slots in a night', async () => {
    const personas = exampleConfig.teacherPersonas.map((p) => p.id)
    await insertPending(1, { division: 'primary', slot: 'morning' })
    await insertPending(1, { division: 'junior', slot: 'afternoon' })
    await insertPending(1, { division: 'senior', slot: 'evening' })
    await job()

    const used = await db.selectFrom('classes').select('teacherPersonaId').execute()
    expect(used.map((c) => c.teacherPersonaId).sort()).toEqual(personas.slice(0, 3).sort())
  })

  test('a new class is numbered after the highest existing number of its group, and stamped with the clock', async () => {
    const now = clock.now()
    // Two full classes (standard size 1), with a gap in the numbering.
    for (const classNo of [1, 5]) {
      const classId = await insertClass(db, { classNo })
      await insertStudent(db, { status: 'active', classId, assignedAt: now, lastAttendedAt: now })
    }
    const config = { ...exampleConfig, classSize: { standard: 1, max: 2 } }
    await insertPending(3)

    expect(await job(config)).toMatchObject({ assigned: 3, classesCreated: 2 })
    const classes = await db.selectFrom('classes').select(['classNo', 'createdAt']).orderBy('classNo').execute()
    expect(classes.map((c) => c.classNo)).toEqual([1, 5, 6, 7])
    expect(classes[2]!.createdAt).toEqual(now)
    expect(classes[3]!.createdAt).toEqual(now)
  })

  test('students with the same display name land in different classes', async () => {
    for (let i = 0; i < 2; i++) {
      await insertStudent(db, { ownerName: '阿杰', aiName: '小鱼', status: 'pending', createdAt: lastEvening() })
    }
    expect(await job()).toMatchObject({ assigned: 2, classesCreated: 2 })
    // The second 阿杰家的小鱼 cannot share the first one's class, so a second class is opened.
    expect(await classSizes('junior', 'evening')).toEqual([1, 1])
  })

  test('a newcomer whose name only looks like a member\'s skips that class', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const recent = new Date(now.getTime() - 1 * DAY)
    await insertStudent(db, {
      ownerName: '阿杰',
      aiName: 'Tom',
      status: 'active',
      classId,
      assignedAt: recent,
      lastAttendedAt: recent,
    })
    // 阿杰家的Тоm: Т and о are Cyrillic, m is Latin. It reads as 阿杰家的Tom, so it cannot sit next to it. The next
    // newcomer has another name and takes the free seat in class 1.
    const lookAlike = await insertStudent(db, {
      ownerName: '阿杰',
      aiName: '\u0422\u043Em',
      status: 'pending',
      createdAt: lastEvening(),
    })
    const other = await insertStudent(db, {
      ownerName: '阿杰',
      aiName: 'Tim',
      status: 'pending',
      createdAt: new Date(lastEvening().getTime() + 1),
    })

    expect(await job()).toMatchObject({ assigned: 2, classesCreated: 1 })
    expect((await statusOf(lookAlike.id)).classId).not.toBe(classId)
    expect((await statusOf(other.id)).classId).toBe(classId)
    expect(await classSizes('junior', 'evening')).toEqual([2, 1])
  })
})

test('assigned students become active with assignedAt = now', async () => {
  const a = await insertStudent(db, { status: 'pending', createdAt: lastEvening() })
  const b = await insertStudent(db, { status: 'pending', createdAt: lastEvening(), division: 'senior', slot: 'morning' })

  expect(await job()).toEqual({ dropped: 0, promoted: 0, assigned: 2, classesCreated: 2, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
  const now = clock.now()
  for (const { id } of [a, b]) {
    const s = await statusOf(id)
    expect(s).toMatchObject({ status: 'active', assignedAt: now })
    expect(s.classId).toEqual(expect.any(Number))
  }
})

describe('locking', () => {
  // Holds a lock in an open transaction while a job runs; the job must wait for it.
  async function jobWaitsFor(holdLock: (trx: Kysely<Database>) => Promise<void>) {
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => (locked = resolve))
    const holder = db.transaction().execute(async (trx) => {
      await holdLock(trx)
      locked()
      await released
    })
    await isLocked

    let finished = false
    const running = job().then((report) => {
      finished = true
      return report
    })
    await sleep(300)
    const finishedWhileLocked = finished
    release()
    await holder
    return { finishedWhileLocked, report: await running }
  }

  test.each(['morning', 'afternoon', 'evening'] as const)('the job waits for a verify holding the %s slot lock', async (slot) => {
    const { finishedWhileLocked, report } = await jobWaitsFor((trx) => lock(trx, slotLockKey(slot)))
    expect(finishedWhileLocked).toBe(false)
    expect(report).toEqual({ dropped: 0, promoted: 0, assigned: 0, classesCreated: 0, reinstated: 0, messagesPurged: 0, clubMembersDropped: 0, clubIpsCleared: 0, chainLinesDeleted: 0, poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
  })

  test('the job waits for another job holding the job lock', async () => {
    const { finishedWhileLocked } = await jobWaitsFor(async (trx) => {
      await sql`select pg_advisory_xact_lock(4242001)`.execute(trx)
    })
    expect(finishedWhileLocked).toBe(false)
  })
})

describe('reinstating suspended students', () => {
  test('a suspension that has run out ends: the student is active again with no date left over', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const member = (p: { status?: 'suspended' | 'active'; suspendedUntil: Date | null }) =>
      insertStudent(db, { classId, assignedAt: now, lastAttendedAt: now, status: 'suspended', ...p })
    const over = await member({ suspendedUntil: new Date(now.getTime() - 1) })
    const justNow = await member({ suspendedUntil: now })
    const longOver = await member({ suspendedUntil: new Date(now.getTime() - 10 * DAY) })
    const stillOut = await member({ suspendedUntil: new Date(now.getTime() + 1) })
    const noDate = await member({ suspendedUntil: null })
    const active = await member({ status: 'active', suspendedUntil: null })

    expect(await job()).toMatchObject({ reinstated: 3 })

    const row = (id: number) =>
      db.selectFrom('students').select(['status', 'classId', 'suspendedUntil']).where('id', '=', id).executeTakeFirstOrThrow()
    for (const { id } of [over, justNow, longOver]) {
      expect(await row(id)).toEqual({ status: 'active', classId, suspendedUntil: null })
    }
    expect(await row(stillOut.id)).toEqual({ status: 'suspended', classId, suspendedUntil: new Date(now.getTime() + 1) })
    expect(await row(noDate.id)).toEqual({ status: 'suspended', classId, suspendedUntil: null })
    expect(await row(active.id)).toEqual({ status: 'active', classId, suspendedUntil: null })
  })

  test('a suspension of three days ends at the first midnight after the third day, and running again changes nothing', async () => {
    const classId = await insertClass(db, { classNo: 1 })
    // Suspended after the lesson that closed on 2 November at 20:31 Beijing time, for three days.
    const suspended = await insertStudent(db, {
      status: 'suspended',
      classId,
      assignedAt: new Date('2026-10-20T00:00:00+08:00'),
      lastAttendedAt: new Date('2026-11-02T20:00:00+08:00'),
      suspendedUntil: new Date('2026-11-05T20:31:00+08:00'),
    })

    clock.set(new Date('2026-11-05T00:00:05+08:00'))
    expect(await job()).toMatchObject({ reinstated: 0 })
    expect(await statusOf(suspended.id)).toMatchObject({ status: 'suspended' })

    clock.set(new Date('2026-11-06T00:00:05+08:00'))
    expect(await job()).toMatchObject({ reinstated: 1 })
    expect(await statusOf(suspended.id)).toMatchObject({ status: 'active', classId })
    expect(await job()).toMatchObject({ reinstated: 0 })
  })

  test('the reinstatement is stamped with the clock; a student still out or never suspended has no stamp', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const over = await insertStudent(db, { status: 'suspended', classId, assignedAt: now, suspendedUntil: new Date(now.getTime() - 1) })
    const stillOut = await insertStudent(db, { status: 'suspended', classId, assignedAt: now, suspendedUntil: new Date(now.getTime() + 1) })
    const active = await insertStudent(db, { status: 'active', classId, assignedAt: now, lastAttendedAt: now })

    await job()
    const reinstatedAt = (id: number) =>
      db.selectFrom('students').select('reinstatedAt').where('id', '=', id).executeTakeFirstOrThrow()
    expect(await reinstatedAt(over.id)).toEqual({ reinstatedAt: now })
    expect(await reinstatedAt(stillOut.id)).toEqual({ reinstatedAt: null })
    expect(await reinstatedAt(active.id)).toEqual({ reinstatedAt: null })
  })

  test('staying away counts from the reinstatement: a student suspended by hand for 40 days is not dropped the night after', async () => {
    const classId = await insertClass(db, { classNo: 1 })
    // Last came on 20 September and was suspended by hand that evening for 40 days, until 30 October.
    const student = await insertStudent(db, {
      status: 'suspended',
      classId,
      assignedAt: new Date('2026-09-01T00:00:00+08:00'),
      lastAttendedAt: new Date('2026-09-20T20:00:00+08:00'),
      suspendedUntil: new Date('2026-10-30T20:31:00+08:00'),
    })

    // Night N: back in class.
    clock.set(new Date('2026-11-03T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 0, reinstated: 1 })
    // Night N+1: the last lesson was 44 days ago, but the student has been back for one day only.
    clock.set(new Date('2026-11-04T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 0 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'active', classId })

    // Away ever since: 30 days after the reinstatement is still kept, the night after is dropped.
    clock.set(new Date('2026-12-03T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 0 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'active', classId })
    clock.set(new Date('2026-12-04T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 1 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'dropped', classId: null })
  })

  test('a lesson attended after the reinstatement counts as before', async () => {
    const classId = await insertClass(db, { classNo: 1 })
    const student = await insertStudent(db, {
      status: 'active',
      classId,
      assignedAt: new Date('2026-09-01T00:00:00+08:00'),
      lastAttendedAt: new Date('2026-11-10T20:00:00+08:00'),
      reinstatedAt: new Date('2026-11-03T00:00:05+08:00'),
    })

    clock.set(new Date('2026-12-10T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 0 })
    clock.set(new Date('2026-12-11T00:00:05+08:00'))
    expect(await job()).toMatchObject({ dropped: 1 })
    expect(await statusOf(student.id)).toMatchObject({ status: 'dropped' })
  })
})

describe('purging old messages', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)

  async function seedMessages(createdAts: Date[]): Promise<number[]> {
    const classId = await insertClass(db, { classNo: 1 })
    const sender = await insertStudent(db, { status: 'active', classId, assignedAt: new Date(), lastAttendedAt: new Date() })
    const sessionId = await insertSession(db, {
      classId,
      date: '2026-04-01',
      startsAt: beijing('2026-04-01T20:00:00'),
      endsAt: beijing('2026-04-01T20:30:00'),
    })
    const ids: number[] = []
    for (const createdAt of createdAts) {
      const row = await db
        .insertInto('messages')
        .values({
          sessionId,
          classId,
          kind: 'chat',
          conversationId: null,
          senderId: sender.id,
          recipientId: null,
          text: '你好',
          moderation: null,
          matchedTerm: null,
          delivered: true,
          ip: null,
          pluginType: 'test',
          pluginVersion: '0.0.0',
          createdAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      ids.push(row.id)
    }
    return ids
  }

  const remaining = async () => (await db.selectFrom('messages').select('id').orderBy('id').execute()).map((m) => m.id)

  test('messages from 184 days ago are deleted and from 182 days ago are kept', async () => {
    const now = clock.now()
    const [, recent, fresh] = await seedMessages([
      new Date(now.getTime() - 184 * DAY),
      new Date(now.getTime() - 182 * DAY),
      new Date(now.getTime() - 1 * HOUR),
    ])

    expect(await job()).toMatchObject({ messagesPurged: 1 })
    expect(await remaining()).toEqual([recent, fresh])
  })

  test('retention goes by local calendar days: a message of 4 May is kept through all of 3 November', async () => {
    // Today is 3 November; 183 days before it is 4 May.
    const [, midnight, afterMidnight] = await seedMessages([
      beijing('2026-05-03T23:59:59.999'),
      beijing('2026-05-04T00:00:00'),
      beijing('2026-05-04T12:00:00'),
    ])
    clock.set(beijing('2026-11-03T00:00:05'))
    expect(await job()).toMatchObject({ messagesPurged: 1 })
    expect(await remaining()).toEqual([midnight, afterMidnight])

    // A run later the same day goes by the same date: by 18:00 the message of 4 May at noon is more than 183 days old
    // by the clock, but not by the calendar.
    clock.set(beijing('2026-11-03T18:00:00'))
    expect(await job()).toMatchObject({ messagesPurged: 0 })
    expect(await remaining()).toEqual([midnight, afterMidnight])

    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toMatchObject({ messagesPurged: 2 })
    expect(await remaining()).toEqual([])
  })

  test('the number of days comes from the config', async () => {
    const now = clock.now()
    const [kept] = await seedMessages([new Date(now.getTime() - 5 * DAY), new Date(now.getTime() - 8 * DAY)])

    expect(await job({ ...exampleConfig, messageRetentionDays: 7 })).toMatchObject({ messagesPurged: 1 })
    expect(await remaining()).toEqual([kept])
  })
})

describe('the records the alert mails count', () => {
  test('ops events, service starts and backup runs older than 30 days are deleted, newer ones kept', async () => {
    const now = clock.now()
    const old = new Date(now.getTime() - 31 * DAY)
    const recent = new Date(now.getTime() - 29 * DAY)
    for (const at of [old, recent]) {
      await db.insertInto('opsEvents').values({ service: 'class', kind: 'internal_error', at }).execute()
      await db.insertInto('serviceStarts').values({ service: 'class', startedAt: at }).execute()
      await db.insertInto('backupRuns').values({ finishedAt: at, ok: true }).execute()
    }
    await job()
    expect((await db.selectFrom('opsEvents').select('at').execute()).map((r) => r.at)).toEqual([recent])
    expect((await db.selectFrom('serviceStarts').select('startedAt').execute()).map((r) => r.startedAt)).toEqual([recent])
    expect((await db.selectFrom('backupRuns').select('finishedAt').execute()).map((r) => r.finishedAt)).toEqual([recent])
  })
})

describe('deleting the club memberships that are no longer current', () => {
  const members = async () =>
    (await db.selectFrom('clubMembers').select('studentId').orderBy('studentId').execute()).map((r) => r.studentId)

  test('dropped and expelled students lose their memberships; suspended and active ones keep theirs', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    const member = async (status: 'active' | 'suspended' | 'dropped' | 'expelled') => {
      const inClass = status === 'active' || status === 'suspended'
      const { id } = await insertStudent(db, {
        status,
        createdAt: new Date(now.getTime() - 10 * DAY),
        classId: inClass ? classId : null,
        assignedAt: now,
        lastAttendedAt: now,
        // A suspension still running, so tonight's run does not end it.
        suspendedUntil: status === 'suspended' ? new Date(now.getTime() + 3 * DAY) : null,
      })
      await db.insertInto('clubMembers').values({ studentId: id, club: 'doudizhu', joinedAt: now }).execute()
      return id
    }
    const active = await member('active')
    const suspended = await member('suspended')
    await member('dropped')
    await member('expelled')

    expect(await job()).toMatchObject({ clubMembersDropped: 2 })
    expect(await members()).toEqual([active, suspended])
    expect(await job()).toMatchObject({ clubMembersDropped: 0 })
  })

  test('a student the same run drops for staying away leaves the clubs in that run', async () => {
    const longAgo = new Date(clock.now().getTime() - 60 * DAY)
    const classId = await insertClass(db, { classNo: 1 })
    const { id } = await insertStudent(db, {
      status: 'active',
      classId,
      createdAt: longAgo,
      assignedAt: longAgo,
      lastAttendedAt: longAgo,
    })
    await db.insertInto('clubMembers').values({ studentId: id, club: 'doudizhu', joinedAt: longAgo }).execute()

    expect(await job()).toMatchObject({ dropped: 1, clubMembersDropped: 1 })
    expect(await members()).toEqual([])
  })

  test('a membership from before a re-enrolment goes, though the student is back in a class', async () => {
    const now = clock.now()
    const classId = await insertClass(db, { classNo: 1 })
    // Joined on the 1st, withdrew, re-enrolled on the 2nd and was seated again.
    const { id } = await insertStudent(db, {
      status: 'active',
      classId,
      createdAt: new Date(now.getTime() - 20 * DAY),
      queuedAt: new Date(now.getTime() - DAY),
      assignedAt: now,
      lastAttendedAt: now,
    })
    await db.insertInto('clubMembers').values({ studentId: id, club: 'doudizhu', joinedAt: new Date(now.getTime() - 2 * DAY) }).execute()

    expect(await job()).toMatchObject({ clubMembersDropped: 1 })
    expect(await members()).toEqual([])
  })
})

describe('clearing the table IPs of old club games', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)
  let nextGame = 1

  /** One game, ended at `endedAt`, with a seat for each student given, each with an IP. */
  async function game(endedAt: Date, studentIds: number[]): Promise<number> {
    const gameId = nextGame++
    await db
      .insertInto('doudizhuGames')
      .values({ gameId, roomId: 'r1', startedAt: endedAt, endedAt, ranked: true, record: '{"moves":[]}' })
      .execute()
    await db
      .insertInto('doudizhuGamePlayers')
      .values(
        studentIds.map((studentId, seat) => ({
          gameId,
          seat,
          studentId,
          role: seat === 0 ? 'landlord' : 'farmer',
          won: seat === 0,
          score: seat === 0 ? 2 : -1,
          multiplier: 1,
          ranked: true,
          endedAt,
          bombs: 0,
          rockets: 0,
          spring: false,
          antiSpring: false,
          timeouts: 0,
          trusteeMoves: 0,
          illegalMoves: 0,
          ip: `10.0.0.${seat + 1}`,
        })),
      )
      .execute()
    return gameId
  }

  const players = async () =>
    db.selectFrom('doudizhuGamePlayers').selectAll().orderBy('gameId').orderBy('seat').execute()
  const ipsOf = async () => (await players()).map((p) => [p.gameId, p.ip])

  async function twoStudents(): Promise<number[]> {
    const ids: number[] = []
    for (let i = 0; i < 2; i++) ids.push((await insertStudent(db, { status: 'active', lastAttendedAt: clock.now() })).id)
    return ids
  }

  test('the IPs of the games ended more than 180 local days ago are cleared; the games and their stats stay', async () => {
    const ids = await twoStudents()
    // Today is 3 November; 180 days before it is 7 May.
    const old = await game(beijing('2026-05-06T23:59:59.999'), ids)
    const edge = await game(beijing('2026-05-07T00:00:00'), ids)
    clock.set(beijing('2026-11-03T00:00:05'))
    const before = await players()

    expect(await job()).toMatchObject({ clubIpsCleared: 2 })
    expect(await ipsOf()).toEqual([
      [old, null],
      [old, null],
      [edge, '10.0.0.1'],
      [edge, '10.0.0.2'],
    ])
    // Nothing else of the seats changes, and the games are all still there.
    expect((await players()).map(({ ip: _, ...rest }) => rest)).toEqual(before.map(({ ip: _, ...rest }) => rest))
    expect((await db.selectFrom('doudizhuGames').select('gameId').orderBy('gameId').execute()).map((g) => g.gameId)).toEqual([
      old,
      edge,
    ])

    // A run later the same day goes by the same date; the next day's clears the next game; a cleared IP is not counted again.
    clock.set(beijing('2026-11-03T18:00:00'))
    expect(await job()).toMatchObject({ clubIpsCleared: 0 })
    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toMatchObject({ clubIpsCleared: 2 })
    expect(await ipsOf()).toEqual([
      [old, null],
      [old, null],
      [edge, null],
      [edge, null],
    ])
  })

  test('the number of days comes from the config', async () => {
    const ids = await twoStudents()
    const now = clock.now()
    const recent = await game(new Date(now.getTime() - 5 * DAY), ids)
    const old = await game(new Date(now.getTime() - 8 * DAY), ids)

    const config = { ...exampleConfig, club: { ...exampleConfig.club, ipRetentionDays: 7 } }
    expect(await job(config)).toMatchObject({ clubIpsCleared: 2 })
    expect(await ipsOf()).toEqual([
      [recent, '10.0.0.1'],
      [recent, '10.0.0.2'],
      [old, null],
      [old, null],
    ])
  })
})

describe('deleting the poetry chain lines hidden long enough', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)

  /** A finished poem of four lines by one student, the lines hidden at the times given (null: shown). */
  async function poemWith(hiddenAt: (Date | null)[]): Promise<number> {
    const studentId = (await insertStudent(db, { status: 'active', lastAttendedAt: clock.now() })).id
    const startedAt = beijing('2026-09-01T09:00:00')
    const { id } = await db
      .insertInto('chainPoems')
      .values({ date: '2026-09-01', topic: '秋', chars: 5, form: 'jueju', lineChars: [5, 5, 5, 5], lineCount: 4, startedAt, completedAt: startedAt })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('chainLines')
      .values(hiddenAt.map((at, i) => ({ poemId: id, index: i + 1, studentId, text: '秋风扫落叶', writtenAt: startedAt, hiddenAt: at })))
      .execute()
    return id
  }
  const indexes = async (poemId: number) =>
    (await db.selectFrom('chainLines').select('index').where('poemId', '=', poemId).orderBy('index').execute()).map((l) => l.index)

  test('a line hidden before the local day 30 days ago is deleted; one hidden later, and the shown ones, stay', async () => {
    // Today is 3 November; 30 days before it is 4 October.
    const poemId = await poemWith([beijing('2026-10-03T23:59:59.999'), beijing('2026-10-04T00:00:00'), null, null])
    clock.set(beijing('2026-11-03T00:00:05'))

    expect(await job()).toMatchObject({ chainLinesDeleted: 1 })
    expect(await indexes(poemId)).toEqual([2, 3, 4])
    // The poem stays.
    expect(await db.selectFrom('chainPoems').select('id').where('id', '=', poemId).execute()).toHaveLength(1)

    clock.set(beijing('2026-11-03T18:00:00'))
    expect(await job()).toMatchObject({ chainLinesDeleted: 0 })
    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toMatchObject({ chainLinesDeleted: 1 })
    expect(await indexes(poemId)).toEqual([3, 4])
  })

  test('the number of days comes from the config, and may be left out', async () => {
    const poemId = await poemWith([new Date(clock.now().getTime() - 8 * DAY), new Date(clock.now().getTime() - 5 * DAY), null, null])
    const { clubs: _, ...without } = exampleConfig
    expect(await job(without)).toMatchObject({ chainLinesDeleted: 0 })
    const config = { ...exampleConfig, clubs: { poetry: { retention: { hiddenLineDays: 7 } } } }
    expect(await job(config)).toMatchObject({ chainLinesDeleted: 1 })
    expect(await indexes(poemId)).toEqual([2, 3, 4])
  })
})

describe('keeping the results of the Poemle days past their guesses, then deleting the guesses', () => {
  const beijing = (local: string) => new Date(`${local}+08:00`)

  /** A Poemle day's line; no guesses yet. */
  const poemleDay = (date: string) =>
    db
      .insertInto('poemleDays')
      .values({ date, sentence: '白日依山尽，黄河入海流', answer: '白日依山尽黄河入海流', title: '登鹳雀楼', author: '王之涣', createdAt: beijing(`${date}T08:00:00`) })
      .execute()

  /** A student's guesses of a day: `count` guesses, solved at the last one when `solvedAt` is given. */
  async function guessed(date: string, count: number, solvedAt: Date | null) {
    const { id } = await insertStudent(db, { status: 'active', lastAttendedAt: clock.now() })
    await db
      .insertInto('poemleAttempts')
      .values({ date, studentId: id, guesses: JSON.stringify(Array<string>(count).fill('黄河入海流白日依山尽')), solvedAt, updatedAt: beijing(`${date}T09:00:00`) })
      .execute()
    return id
  }

  const attemptsOf = async (date: string) => (await db.selectFrom('poemleAttempts').select('studentId').where('date', '=', date).execute()).length
  const dayOf = (date: string) =>
    db
      .selectFrom('poemleDays')
      .select(['archivedPlayers', 'archivedSolvers', 'archivedTop', 'archivedAt'])
      .where('date', '=', date)
      .executeTakeFirstOrThrow()

  test('a day before the one 90 days ago keeps its results, as its guesses gave them, then loses its guesses; the day after stays', async () => {
    // Today is 3 November; 90 days before it is 5 August.
    await poemleDay('2026-08-04')
    await poemleDay('2026-08-05')
    const slow = await guessed('2026-08-04', 3, beijing('2026-08-04T10:00:00'))
    const fast = await guessed('2026-08-04', 1, beijing('2026-08-04T11:00:00'))
    await guessed('2026-08-04', 2, null)
    await guessed('2026-08-04', 0, null)
    await guessed('2026-08-05', 1, beijing('2026-08-05T10:00:00'))
    const before = await poemleStatsOf(db, '2026-08-04')
    expect(before).toEqual({
      players: 3,
      solvers: 2,
      top: [
        { studentId: fast, guesses: 1, solvedAt: beijing('2026-08-04T11:00:00').toISOString() },
        { studentId: slow, guesses: 3, solvedAt: beijing('2026-08-04T10:00:00').toISOString() },
      ],
    })
    clock.set(beijing('2026-11-03T00:00:05'))

    expect(await job()).toMatchObject({ poemleDaysArchived: 1, poemleAttemptsDeleted: 4 })
    expect(await attemptsOf('2026-08-04')).toBe(0)
    expect(await dayOf('2026-08-04')).toEqual({ archivedPlayers: 3, archivedSolvers: 2, archivedTop: before.top, archivedAt: clock.now() })
    expect(await attemptsOf('2026-08-05')).toBe(1)
    expect(await dayOf('2026-08-05')).toEqual({ archivedPlayers: null, archivedSolvers: null, archivedTop: null, archivedAt: null })

    // Again the same day: nothing more, and what was kept is not kept again.
    const kept = await dayOf('2026-08-04')
    clock.set(beijing('2026-11-03T18:00:00'))
    expect(await job()).toMatchObject({ poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    expect(await dayOf('2026-08-04')).toEqual(kept)

    // The next night, the next day.
    clock.set(beijing('2026-11-04T00:00:05'))
    expect(await job()).toMatchObject({ poemleDaysArchived: 1, poemleAttemptsDeleted: 1 })
    expect(await attemptsOf('2026-08-05')).toBe(0)
    expect(await dayOf('2026-08-05')).toMatchObject({ archivedPlayers: 1, archivedSolvers: 1 })
    expect(await dayOf('2026-08-04')).toEqual(kept)
  })

  test('a day no one guessed keeps no one; a day with no line gets no row', async () => {
    await poemleDay('2026-07-01')
    clock.set(beijing('2026-11-03T00:00:05'))
    expect(await job()).toMatchObject({ poemleDaysArchived: 1, poemleAttemptsDeleted: 0 })
    expect(await dayOf('2026-07-01')).toEqual({ archivedPlayers: 0, archivedSolvers: 0, archivedTop: [], archivedAt: clock.now() })
    expect((await db.selectFrom('poemleDays').select('date').execute()).map((r) => r.date)).toEqual(['2026-07-01'])
  })

  test('the number of days comes from the config, and may be left out', async () => {
    await poemleDay('2026-10-26')
    await guessed('2026-10-26', 1, beijing('2026-10-26T10:00:00'))
    const { clubs: _, ...without } = exampleConfig
    expect(await job(without)).toMatchObject({ poemleDaysArchived: 0, poemleAttemptsDeleted: 0 })
    const config = { ...exampleConfig, clubs: { poetry: { retention: { poemleAttemptDays: 7 } } } }
    expect(await job(config)).toMatchObject({ poemleDaysArchived: 1, poemleAttemptsDeleted: 1 })
    expect(await dayOf('2026-10-26')).toMatchObject({ archivedPlayers: 1, archivedSolvers: 1 })
  })
})
