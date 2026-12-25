import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { approve, arePortraitsOpen, handIn, PORTRAITS_SWITCH, reject, remove, withdraw } from '../../src/registration/portrait-store.js'
import { displayName, studentTag } from '../../src/shared/identity.js'
import { localDate } from '../../src/shared/local-time.js'
import type { Database, PortraitStatus, StudentStatus } from '../../src/shared/schema.js'
import { hashSecret } from '../../src/shared/secrets.js'
import { insertClass } from '../helpers/factories.js'
import { parseSchoolText, schoolText } from './clock.js'
import { KINDS, type Kind, type Pack } from './picture-pack.js'
import { keyOf } from './preset.js'

// What the isolated school has for trying the group picture: parents and students of its own, who come when the first
// set is put in, and sets of pictures that take one another's place. A set goes in by the functions the school itself
// takes, approves and ends pictures with. All of it is what parents and the school do: nothing here speaks or decides
// for a student. PORTRAITS.md lists it.

interface Person {
  owner: string
  ai: string
  email: string
  status: StudentStatus
  note: string
}
const person = (owner: string, ai: string, email: string, note: string, status: StudentStatus = 'active'): Person => ({ owner, ai, email, status, note })

/** Three parents: with two students in school, with one, and with none. */
const FAMILIES = [
  person('家长甲', '小舟', 'a@example.com', '家长甲两名学生中的一名，在读'),
  person('家长甲', '小帆', 'a@example.com', '家长甲两名学生中的一名，在读'),
  person('家长乙', '小灯', 'b@example.com', '家长乙只有这一名，在读'),
  person('家长丙', '小雨', 'c@example.com', '家长丙的学生，等分班', 'pending'),
  person('家长丙', '小雪', 'c@example.com', '家长丙的学生，排队', 'waitlisted'),
  person('家长丙', '小风', 'c@example.com', '家长丙的学生，已退学', 'dropped'),
  person('家长丙', '小雷', 'c@example.com', '家长丙的学生，已被开除', 'expelled'),
]

const two = (n: number) => String(n).padStart(2, '0')
const three = (n: number) => String(n).padStart(3, '0')

/** The twenty of the standard's appendix, in its order; in class until its set is put in. */
const APPENDIX = Array.from({ length: 20 }, (_, i) => person(`附录家长${two(i + 1)}`, `附录${two(i + 1)}`, `appendix${two(i + 1)}@example.com`, `附录第 ${i + 1} 名`))

const FIRST = [...'春夏秋冬晨暮晴雨雪霜星月云岚烟']
const SECOND = [...'禾苗鹿狐猫雀鹤鲸兔桃杏梨橙柚茶墨砚笛琴棋舟']
/** Names a page may trip over, in every set but `none` and `appendix`. */
const ODD_NAMES: Readonly<Record<number, string>> = { 2: '名字一共有十个汉字呀', 3: '<b>"鱼"</b>', 4: "'引号'和\"引号\"", 5: '<img src=x' }

/** Those who fill the group picture, each with a parent of their own. */
const CROWD = Array.from({ length: 301 }, (_, i) =>
  person(`家长${three(i + 1)}`, ODD_NAMES[i + 1] ?? FIRST[i % FIRST.length]! + SECOND[Math.floor(i / FIRST.length)]!, `crowd${three(i + 1)}@example.com`, `合照数据第 ${i + 1} 名`),
)

const EVERYONE: readonly Person[] = [...FAMILIES, ...APPENDIX, ...CROWD]
const SINCE = parseSchoolText('2026-12-01 09:00')!
/** The first picture of a set is handed in and approved then, and each of the next a minute after the one before. */
const [HANDED_IN, REVIEWED] = [parseSchoolText('2026-12-21 10:00')!, parseSchoolText('2026-12-22 10:00')!]
const CAME_BACK = parseSchoolText('2026-12-22 20:00')!
const later = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000)

/** The number of students shown in each of the sets of the crowd. */
const SHOWN = { '5': 5, '6': 6, '30': 30, '120': 120, '300': 300, '301': 301 } as const
export const PORTRAIT_SETS = ['none', 'appendix', '5', '6', '30', '120', '300', '301', 'waiting-100'] as const
export type PortraitSet = (typeof PORTRAIT_SETS)[number]
export const isPortraitSet = (name: unknown): name is PortraitSet => (PORTRAIT_SETS as readonly unknown[]).includes(name)
/** How many pictures of one kind a set needs. */
export const picturesIn = (set: PortraitSet) => (set in SHOWN ? SHOWN[set as keyof typeof SHOWN] : set === 'waiting-100' ? 100 : 0)
/** The 301st has the picture of the first. */
export const fits = (set: PortraitSet, kind: Kind) => kind !== 'wide' || picturesIn(set) <= KINDS.wide

/** The student numbers of those the sets are about, in the order of `EVERYONE`. */
export type Numbers = readonly number[]
const [OF_APPENDIX, OF_CROWD] = [FAMILIES.length, FAMILIES.length + APPENDIX.length]

/** Adds them after whoever there is. `rules`: the version they agreed to. */
export async function addPortraitPeople(db: Kysely<Database>, rules: string): Promise<Numbers> {
  return db.transaction().execute(async (trx) => {
    const { last } = await trx.selectFrom('classes').select((eb) => eb.fn.max('classNo').as('last')).executeTakeFirstOrThrow()
    const classes: number[] = []
    for (let i = 0; i < Math.ceil(EVERYONE.length / 100); i++) classes.push(await insertClass(trx, { classNo: (last ?? 0) + 1 + i }))
    const { rows } = await sql<{ id: number }>`select nextval(pg_get_serial_sequence('students', 'id'))::int as id from generate_series(1, ${EVERYONE.length})`.execute(trx)
    const numbers = rows.map((r) => r.id)
    await trx
      .insertInto('students')
      .values(
        EVERYONE.map((p, i) => ({
          id: numbers[i]!, email: p.email, ownerName: p.owner, aiName: p.ai, division: 'junior' as const, slot: 'evening' as const, status: p.status,
          classId: classes[Math.floor(i / 100)]!, aiId: randomUUID(), pluginType: 'test', pluginVersion: '0.0.0', keyHash: hashSecret(keyOf(numbers[i]!)),
          registrationIp: '127.0.0.1', createdAt: SINCE, queuedAt: SINCE, assignedAt: SINCE, schoolRulesVersion: rules, schoolRulesAgreedAt: SINCE,
        })),
      )
      .execute()
    await asTheyWere(trx, numbers)
    return numbers
  })
}
export const personOf = (numbers: Numbers, id: number): Person | undefined => EVERYONE[numbers.indexOf(id)]

const hasClass = (status: StudentStatus) => status === 'active' || status === 'suspended'

/** A class of the student's division and time, a new one when there is none. */
async function classFor(trx: Kysely<Database>, id: number): Promise<number> {
  const { division, slot } = await trx.selectFrom('students').select(['division', 'slot']).where('id', '=', id).executeTakeFirstOrThrow()
  const found = await trx.selectFrom('classes').select('id').where('division', '=', division).where('slot', '=', slot).orderBy('id').executeTakeFirst()
  return found?.id ?? insertClass(trx, { division, slot, classNo: 1 })
}

/**
 * What the school does to a student who gets a status: without a class while they wait for one or have left it; and back
 * from having left, as whoever enrolls again, who begins anew. `now` is the school's time.
 */
export async function putStatus(trx: Kysely<Database>, id: number, status: StudentStatus, now: Date): Promise<void> {
  const was = await trx.selectFrom('students').select(['status', 'classId']).where('id', '=', id).executeTakeFirstOrThrow()
  const back = (was.status === 'dropped' || was.status === 'expelled') && status !== 'dropped' && status !== 'expelled'
  if (back) {
    // Later than any picture of before, though the clock may stand still.
    const { last } = await trx.selectFrom('portraits').select((eb) => eb.fn.max('receivedAt').as('last')).where('studentId', '=', id).executeTakeFirstOrThrow()
    const queuedAt = new Date(Math.max(now.getTime(), (last?.getTime() ?? 0) + 1))
    await trx.updateTable('students').set({ queuedAt, lessonsAttended: 0, lastAttendedAt: null }).where('id', '=', id).execute()
    await trx.insertInto('studentReturns').values({ studentId: id, kind: 're_enroll', at: now }).execute()
  }
  const seated = hasClass(status)
  await trx
    .updateTable('students')
    .set({
      status,
      suspendedUntil: status === 'suspended' ? later(now, 7 * 24 * 60) : null,
      classId: seated ? (was.classId ?? (await classFor(trx, id))) : null,
      ...(seated && was.classId === null ? { assignedAt: now } : {}),
      ...(status === 'pending' || status === 'waitlisted' ? { assignedAt: null } : {}),
    })
    .where('id', '=', id)
    .execute()
}

/** Everyone of the sets as they came. */
async function asTheyWere(trx: Kysely<Database>, numbers: Numbers): Promise<void> {
  await trx.deleteFrom('studentReturns').where('studentId', 'in', [...numbers]).execute()
  const classId = await classFor(trx, numbers[0]!)
  for (const [i, { owner, ai, status }] of EVERYONE.entries()) {
    const seated = hasClass(status)
    await trx
      .updateTable('students')
      .set((eb) => ({
        ownerName: owner, aiName: ai, status, liveAnonymous: false, suspendedUntil: null, queuedAt: SINCE, lessonsAttended: 0, lastAttendedAt: null,
        classId: seated ? eb.fn.coalesce('classId', eb.val(classId)) : null,
        assignedAt: status === 'pending' || status === 'waitlisted' ? null : SINCE,
      }))
      .where('id', '=', numbers[i]!)
      .execute()
  }
}

const NO_NOTE = { note: null }

/** The appendix of the standard, line by line. */
async function appendix(trx: Transaction<Database>, numbers: Numbers, now: Date, sent: (id: number, n: number, minute: number) => Promise<number>): Promise<void> {
  const id = (n: number) => numbers[OF_APPENDIX + n - 1]!
  const picture = new Map<number, number>()
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 15, 16, 17, 18, 19, 20]) picture.set(n, await sent(id(n), n, n))
  const reviewed = (n: number) => later(REVIEWED, n)
  for (const n of [1, 2, 3, 6, 7, 8, 9, 11, 12, 15, 17, 18, 19, 20]) await approve(trx, picture.get(n)!, reviewed(n))
  await reject(trx, picture.get(5)!, { reason: 'not_cut_out', ...NO_NOTE }, reviewed(5))
  // The new ones of 6 and 7, over a day after the first.
  await sent(id(6), 106, 25 * 60)
  await reject(trx, await sent(id(7), 107, 25 * 60 + 1), { reason: 'unsuitable', ...NO_NOTE }, reviewed(120))
  await withdraw(trx, picture.get(17)!, APPENDIX[16]!.email, reviewed(121))
  await remove(trx, picture.get(18)!, { reason: 'other', note: '测试：管理员取下' }, reviewed(122))

  for (const n of [3, 15]) await putStatus(trx, id(n), 'suspended', now)
  for (const n of [2, 15, 16]) await trx.updateTable('students').set({ liveAnonymous: true }).where('id', '=', id(n)).execute()
  for (const [n, status] of [[8, 'dropped'], [9, 'expelled'], [13, 'pending'], [14, 'waitlisted'], [19, 'dropped']] as const) await putStatus(trx, id(n), status, now)
  await putStatus(trx, id(19), 'active', CAME_BACK)
}

/**
 * Puts a set in the place of every picture there is, with everyone of the sets as they came, and opens or closes the
 * group picture. With `none` and closed, all goes back to before anyone had opened it: the switch was never touched,
 * and the back office recorded nothing of it. Whoever is signed in stays so.
 */
export async function putPortraits(
  db: Kysely<Database>,
  p: { set: PortraitSet; pictures: Kind; open: boolean; pack: Pack | null; numbers: Numbers; timeZone: string; now: Date },
): Promise<void> {
  const { set, pack, numbers, now } = p
  await db.transaction().execute(async (trx) => {
    await sql`truncate portrait_files, portraits`.execute(trx)
    await asTheyWere(trx, numbers)
    const open = (on: boolean) =>
      trx.insertInto('switches').values({ name: PORTRAITS_SWITCH, on, updatedAt: now }).onConflict((c) => c.column('name').doUpdateSet({ on, updatedAt: now })).execute()

    const sent = async (id: number, n: number, minute: number): Promise<number> => {
      if (pack === null) throw new Error('there is no pack of pictures')
      const { picture, sha256 } = pack.picture(p.pictures, n)
      const receivedAt = later(HANDED_IN, minute)
      const { email } = personOf(numbers, id)!
      const sending = { studentId: id, email, key: randomUUID(), agreed: true, sha256, receivedAt, receivedOn: localDate(receivedAt, p.timeZone) }
      return (await handIn(trx, sending, picture, receivedAt)).id
    }
    if (set !== 'none') await open(true)
    if (set === 'appendix') await appendix(trx, numbers, now, sent)
    for (let n = 1; n <= picturesIn(set); n++) {
      const id = await sent(numbers[OF_CROWD + n - 1]!, n, n)
      if (set !== 'waiting-100') await approve(trx, id, later(REVIEWED, n))
    }

    if (set !== 'none' || p.open) return void (await open(p.open))
    await trx.deleteFrom('switches').where('name', '=', PORTRAITS_SWITCH).execute()
    await trx
      .deleteFrom('adminActions')
      .where('action', 'in', ['approve_portrait', 'reject_portrait', 'remove_portrait', 'open_portraits', 'close_portraits'])
      .execute()
  })
}

/** What the school has of the group picture: the switch, every picture with what became of it, and the files it keeps. */
export async function portraitsNow(db: Kysely<Database>, student?: number) {
  const row = await db.selectFrom('switches').select('on').where('name', '=', PORTRAITS_SWITCH).executeTakeFirst()
  const pictures = await db
    .selectFrom('portraits as p')
    .innerJoin('students as s', 's.id', 'p.studentId')
    .select(['p.id', 'p.studentId', 's.ownerName', 's.aiName', 's.queuedAt', 'p.status', 'p.receivedAt', 'p.reviewedAt', 'p.endedAt', 'p.reason', 'p.note', 'p.sha256', 'p.token'])
    .$if(student !== undefined, (qb) => qb.where('p.studentId', '=', student!))
    .orderBy('p.id')
    .execute()
  const files = await db
    .selectFrom('portraitFiles as f')
    .innerJoin('portraits as p', 'p.id', 'f.portraitId')
    .select(['f.portraitId', 'f.size', sql<number>`length(f.body)`.as('bytes'), sql<string>`encode(sha256(f.body), 'hex')`.as('sha256')])
    .$if(student !== undefined, (qb) => qb.where('p.studentId', '=', student!))
    .orderBy('f.size')
    .execute()
  const ofPicture = new Map<number, { size: number; bytes: number; sha256: string }[]>()
  for (const { portraitId, ...file } of files) ofPicture.set(portraitId, [...(ofPicture.get(portraitId) ?? []), file])
  const count = (status: PortraitStatus) => pictures.filter((p) => p.status === status).length
  const at = (date: Date | null) => (date === null ? null : schoolText(date))
  return {
    open: await arePortraitsOpen(db),
    /** Whether it was ever opened or closed. */
    switched: row !== undefined,
    waiting: count('waiting'),
    shown: count('shown'),
    ended: pictures.length - count('waiting') - count('shown'),
    /** Everything the school keeps of pictures: what a parent sent is not kept as it was. */
    stored: { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) },
    pictures: pictures.map((p) => ({
      id: p.id, student: studentTag(p.studentId), name: displayName(p.ownerName, p.aiName), status: p.status,
      receivedAt: at(p.receivedAt), reviewedAt: at(p.reviewedAt), endedAt: at(p.endedAt), reason: p.reason, note: p.note,
      /** Whether it is from before the student left and came back. */
      beforeReturn: p.receivedAt < p.queuedAt,
      sentSha256: p.sha256,
      addresses: p.token === null ? [] : (ofPicture.get(p.id) ?? []).filter((f) => f.size > 0).map((f) => `/v1/school/crowd/${p.token}/${f.size}.webp`),
      files: ofPicture.get(p.id) ?? [],
    })),
  }
}

/** One file as the school keeps it. */
export const storedFile = async (db: Kysely<Database>, id: number, size: number): Promise<Buffer | null> =>
  (await db.selectFrom('portraitFiles').select('body').where('portraitId', '=', id).where('size', '=', size).executeTakeFirst())?.body ?? null
