import { randomBytes } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { MEMBER_STATUSES, type Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import type { PortraitReason, PortraitStatus, StudentStatus } from '../shared/schema.js'
import type { Picture } from './portrait-reader.js'

// The pictures parents hand in for the group picture (大合照), and every change of them.
//
// - Each change is of the picture its caller saw, named by its number. It takes the student's row first (`for no key
//   update`, which holds up nothing that only refers to the student), then looks at the picture as it is by then: two
//   changes of one student's pictures come one after the other, and the later one finds what the first left. Locking the
//   pictures would not do: a first one has none to lock.
// - A picture handed in before the student's present enrolment (`students.queued_at`, which coming back sets and
//   changing division or slot does not) is not theirs any more: everything here takes it for gone, cleaned up or not.
// - The files of a picture go with its end, in the same transaction; the row stays, with what became of it and why.
//
// The functions that take a `trx` are for a transaction of the caller's, who may record more in it.

/** The row of `switches` that opens it: taking pictures and showing them. Not one of `SWITCH_NAMES`: it is for the admin alone. */
export const PORTRAITS_SWITCH = 'portraits'

/** How many a parent may hand in for one student on one day of the school's. */
export const PORTRAIT_DAILY_LIMIT = 5

/** Whether pictures are taken and shown, read from the database each time. Closed until it is first opened. */
export async function arePortraitsOpen(db: Kysely<Database>): Promise<boolean> {
  const row = await db.selectFrom('switches').select('on').where('name', '=', PORTRAITS_SWITCH).executeTakeFirst()
  return row?.on ?? false
}

const LIVE = ['waiting', 'shown'] as const satisfies readonly PortraitStatus[]
const isLive = (status: PortraitStatus) => (LIVE as readonly PortraitStatus[]).includes(status)
const isMember = (status: StudentStatus) => (MEMBER_STATUSES as readonly StudentStatus[]).includes(status)
const hasLeft = (status: StudentStatus) => status === 'dropped' || status === 'expelled'

/** Pictures with the students they are of, less those from before the student's present enrolment. */
export const portraitsOfStudents = (db: Kysely<Database>) =>
  db.selectFrom('portraits as p').innerJoin('students as s', 's.id', 'p.studentId').whereRef('p.receivedAt', '>=', 's.queuedAt')

const ownedBy = (email: string) => sql<boolean>`lower(s.email) = ${email.toLowerCase()}`

// ---- Handing in ----

/** A picture as a parent sends it, before the file has come. */
export interface Sending {
  studentId: number
  /** The parent signed in. */
  email: string
  /** Made by the page for this picture, and sent again with it when the answer was lost. In lower case. */
  key: string
  agreed: boolean
}

/** And after. */
export interface Sent extends Sending {
  /** Of the file, in hex. */
  sha256: string
  /** When all of it had come, and the school's day of that. */
  receivedAt: Date
  receivedOn: string
}

async function handingIn(db: Kysely<Database>, sending: Sending, held: boolean) {
  const student = await db
    .selectFrom('students as s')
    .select(['s.status', 's.queuedAt'])
    .where('s.id', '=', sending.studentId)
    .where(ownedBy(sending.email))
    .$if(held, (qb) => qb.forNoKeyUpdate())
    .executeTakeFirst()
  if (student === undefined || !isMember(student.status)) throw new ApiError(409, 'portrait_student')
  const all = await db
    .selectFrom('portraits')
    .select(['id', 'status', 'submitKey', 'sha256', 'receivedAt', 'receivedOn'])
    .where('studentId', '=', sending.studentId)
    .execute()
  return { student, all, known: all.find((p) => p.submitKey === sending.key) }
}

/** What a new picture needs, besides being a good one. */
async function checkOpen(db: Kysely<Database>, sending: Sending): Promise<void> {
  if (!(await arePortraitsOpen(db))) throw new ApiError(409, 'portrait_closed')
  if (!sending.agreed) throw new ApiError(400, 'portrait_agree')
}

/** Throws when the picture would be refused whatever is in the file. One sent before may always be sent again. */
export async function checkSending(db: Kysely<Database>, sending: Sending): Promise<void> {
  const { known } = await handingIn(db, sending, false)
  if (known === undefined) await checkOpen(db, sending)
}

type Mine = Awaited<ReturnType<typeof handingIn>>

/**
 * The number of the picture this one repeats, or null for a new one that may be taken. Asking again after a lost answer
 * is always told that the school has it, closed since or the day full: the same key is; and so is the same file picked
 * again under a new key, when it is the one waiting, or the one shown with none waiting. With another one waiting, the
 * file of the one shown is a new picture, handed in to replace that.
 */
async function repeated(db: Kysely<Database>, sent: Sent, { student, all, known }: Mine): Promise<number | null> {
  const theirs = all.filter((p) => p.receivedAt >= student.queuedAt)
  if (known !== undefined) {
    if (known.sha256 !== sent.sha256 || !theirs.includes(known)) throw new ApiError(409, 'portrait_key_reused')
    return known.id
  }
  await checkOpen(db, sent)
  const latest = theirs.find((p) => p.status === 'waiting') ?? theirs.find((p) => p.status === 'shown')
  if (latest?.sha256 === sent.sha256) return latest.id
  // Every one the school took that day, whatever became of it.
  if (all.filter((p) => p.receivedOn === sent.receivedOn).length >= PORTRAIT_DAILY_LIMIT) throw new ApiError(429, 'portrait_daily_limit')
  return null
}

/** `repeated`, before the picture is looked at: what need not be, or would be refused all the same. */
export async function findRepeated(db: Kysely<Database>, sent: Sent): Promise<number | null> {
  return repeated(db, sent, await handingIn(db, sent, false))
}

/** Keeps a picture, in place of the one waiting; or finds the one it repeats. */
export async function handIn(trx: Kysely<Database>, sent: Sent, picture: Picture, now: Date): Promise<{ added: boolean; id: number }> {
  const mine = await handingIn(trx, sent, true)
  // They left and came back while the picture was looked at.
  if (sent.receivedAt < mine.student.queuedAt) throw new ApiError(409, 'portrait_student')
  const known = await repeated(trx, sent, mine)
  if (known !== null) return { added: false, id: known }

  for (const p of mine.all) {
    if (!isLive(p.status)) continue
    if (p.receivedAt < mine.student.queuedAt) await end(trx, p.id, 'left', now)
    else if (p.status === 'waiting') await end(trx, p.id, 'replaced', now)
  }
  const { id } = await trx
    .insertInto('portraits')
    .values({
      studentId: sent.studentId,
      status: 'waiting',
      submitKey: sent.key,
      sha256: sent.sha256,
      ratio: picture.ratio,
      receivedAt: sent.receivedAt,
      receivedOn: sent.receivedOn,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await trx
    .insertInto('portraitFiles')
    .values(picture.files.map((f) => ({ portraitId: id, size: f.size, body: f.body })))
    .execute()
  return { added: true, id }
}

// ---- What becomes of one ----

async function end(
  trx: Kysely<Database>,
  id: number,
  status: Exclude<PortraitStatus, 'waiting' | 'shown'>,
  now: Date,
  why: { reviewedAt?: Date; reason?: PortraitReason; note?: string | null } = {},
): Promise<void> {
  await trx.updateTable('portraits').set({ status, endedAt: now, token: null, ...why }).where('id', '=', id).execute()
  await trx.deleteFrom('portraitFiles').where('portraitId', '=', id).execute()
}

/** The picture and its student, the student's row held. Null when there is no such picture. */
async function hold(trx: Kysely<Database>, id: number) {
  const row = await trx.selectFrom('portraits').select('studentId').where('id', '=', id).executeTakeFirst()
  if (row === undefined) return null
  const student = await trx
    .selectFrom('students')
    .select(['id', 'status', 'email', 'queuedAt'])
    .where('id', '=', row.studentId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
  const portrait = await trx
    .selectFrom('portraits')
    .select(['id', 'studentId', 'status', 'receivedAt', 'reviewedAt'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  return { student, portrait, gone: portrait.receivedAt < student.queuedAt }
}

/** The parent takes a picture back, waiting or shown. What it had replaced does not come back. */
export async function withdraw(trx: Kysely<Database>, id: number, email: string, now: Date): Promise<void> {
  const held = await hold(trx, id)
  if (held === null || held.student.email.toLowerCase() !== email.toLowerCase()) throw new ApiError(404, 'not_found')
  if (held.gone || !isLive(held.portrait.status)) throw new ApiError(409, 'portrait_changed')
  await end(trx, id, 'withdrawn', now)
}

/** The picture an admin looked at and now decides on, still waiting; the student, still in a class. */
async function holdWaiting(trx: Kysely<Database>, id: number) {
  const held = await hold(trx, id)
  if (held === null) throw new ApiError(404, 'not_found')
  const { portrait, student } = held
  if (held.gone || hasLeft(student.status)) throw new ApiError(409, 'student_left')
  if (!isMember(student.status)) throw new ApiError(409, 'student_unassigned')
  if (portrait.status !== 'waiting') throw new ApiError(409, portrait.reviewedAt === null ? 'portrait_changed' : 'portrait_handled')
  return portrait
}

/** The school lets a waiting picture be shown, in place of the one shown. Returns whose it is. */
export async function approve(trx: Kysely<Database>, id: number, now: Date): Promise<{ studentId: number }> {
  const { studentId } = await holdWaiting(trx, id)
  const old = await trx
    .selectFrom('portraits')
    .select('id')
    .where('studentId', '=', studentId)
    .where('status', '=', 'shown')
    .executeTakeFirst()
  if (old !== undefined) await end(trx, old.id, 'replaced', now)
  // A new name each time, which tells nothing of the student.
  const token = randomBytes(16).toString('base64url')
  await trx.updateTable('portraits').set({ status: 'shown', reviewedAt: now, token }).where('id', '=', id).execute()
  return { studentId }
}

/** What the parent is told of a picture turned down or taken off. */
export interface Verdict {
  reason: PortraitReason
  note: string | null
}

/** The school turns a waiting picture down; the one shown stays. Returns whose it is. */
export async function reject(trx: Kysely<Database>, id: number, verdict: Verdict, now: Date): Promise<{ studentId: number }> {
  const { studentId } = await holdWaiting(trx, id)
  await end(trx, id, 'rejected', now, { reviewedAt: now, ...verdict })
  return { studentId }
}

/** The school takes a shown picture off; one waiting stays. Returns whose it is. */
export async function remove(trx: Kysely<Database>, id: number, verdict: Verdict, now: Date): Promise<{ studentId: number }> {
  const held = await hold(trx, id)
  if (held === null) throw new ApiError(404, 'not_found')
  if (held.gone || held.portrait.status !== 'shown') throw new ApiError(409, 'portrait_changed')
  await end(trx, id, 'removed', now, verdict)
  return { studentId: held.portrait.studentId }
}

/**
 * Deletes the pictures of students who have left, and those from before the present enrolment of one who came back.
 * Nothing shows them by then; this takes them out of the school's storage. Returns how many there were.
 */
export async function clearPortraits(db: Kysely<Database>, now: () => Date): Promise<number> {
  const rows = await db
    .selectFrom('portraits as p')
    .innerJoin('students as s', 's.id', 'p.studentId')
    .select('p.id')
    .where('p.status', 'in', LIVE)
    .where((eb) => eb.or([eb('s.status', 'in', ['dropped', 'expelled']), eb('p.receivedAt', '<', eb.ref('s.queuedAt'))]))
    .orderBy('p.id')
    .execute()
  let cleared = 0
  for (const { id } of rows) {
    await db.transaction().execute(async (trx) => {
      const held = await hold(trx, id)
      if (held === null || !isLive(held.portrait.status) || !(held.gone || hasLeft(held.student.status))) return
      await end(trx, id, 'left', now())
      cleared++
    })
  }
  return cleared
}

// ---- What a parent sees ----

/** The students of a parent's who have, or may have, a picture: those in school, and those waiting for a class with one. */
export async function portraitsOfParent(db: Kysely<Database>, email: string, today: string) {
  const students = await db
    .selectFrom('students as s')
    .select(['s.id', 's.aiName', 's.status', 's.liveAnonymous'])
    .where(ownedBy(email))
    .where('s.status', 'in', [...MEMBER_STATUSES, 'pending', 'waitlisted'])
    .orderBy('s.id')
    .execute()
  const portraits = await portraitsOfStudents(db)
    .select(['p.id', 'p.studentId', 'p.status', 'p.receivedAt', 'p.reviewedAt', 'p.endedAt', 'p.reason', 'p.note'])
    .where(ownedBy(email))
    .orderBy('p.receivedAt', 'desc')
    .orderBy('p.id', 'desc')
    .execute()
  const taken = await db
    .selectFrom('portraits as p')
    .innerJoin('students as s', 's.id', 'p.studentId')
    .select((eb) => ['p.studentId', eb.fn.countAll().as('n')])
    .where(ownedBy(email))
    .where('p.receivedOn', '=', today)
    .groupBy('p.studentId')
    .execute()

  return students.flatMap((s) => {
    const mine = portraits.filter((p) => p.studentId === s.id)
    const [latest] = mine
    const waiting = mine.find((p) => p.status === 'waiting') ?? null
    const shown = mine.find((p) => p.status === 'shown') ?? null
    const assigned = isMember(s.status)
    if (!assigned && waiting === null && shown === null) return []
    // What has ended since a picture was last handed in, for the parent to read: that picture itself, or an older one.
    const ended = mine.flatMap(({ id, status, endedAt, reason, note }) =>
      endedAt !== null &&
      (status === 'rejected' || status === 'withdrawn' || status === 'removed') &&
      (id === latest!.id || endedAt > latest!.receivedAt)
        ? [{ id, result: status, reason, note, at: endedAt }]
        : [],
    )
    const count = Number(taken.find((t) => t.studentId === s.id)?.n ?? 0)
    return [
      {
        studentId: s.id,
        aiName: s.aiName,
        anonymous: s.liveAnonymous,
        assigned,
        left: Math.max(0, PORTRAIT_DAILY_LIMIT - count),
        waiting,
        shown,
        ended: ended.sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id),
      },
    ]
  })
}

/** Whether the parent has a picture waiting or shown, which they may take back though it is closed. */
export async function keepsPortraits(db: Kysely<Database>, email: string): Promise<boolean> {
  const row = await portraitsOfStudents(db)
    .select('p.id')
    .where(ownedBy(email))
    .where('p.status', 'in', LIVE)
    .where('s.status', 'not in', ['dropped', 'expelled'])
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

/** The large file of a picture waiting or shown, of a student of the parent's; undefined for any other. */
export async function largeFileOfParent(db: Kysely<Database>, id: number, email: string): Promise<Buffer | undefined> {
  const row = await portraitsOfStudents(db)
    .innerJoin('portraitFiles as f', 'f.portraitId', 'p.id')
    .select('f.body')
    .where('p.id', '=', id)
    .where('f.size', '=', 0)
    .where(ownedBy(email))
    .where('s.status', 'not in', ['dropped', 'expelled'])
    .executeTakeFirst()
  return row?.body
}

/** Those who may be shown now: in school, not anonymous, with a picture the school approved. */
export const visiblePortraits = (db: Kysely<Database>) =>
  portraitsOfStudents(db)
    .where('p.status', '=', 'shown')
    .where('s.status', 'in', [...MEMBER_STATUSES])
    .where('s.liveAnonymous', '=', false)
