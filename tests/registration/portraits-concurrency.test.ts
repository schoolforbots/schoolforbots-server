import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as nap } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { dropFromSchool } from '../../src/registration/me.js'
import { clearPortraits, handIn as keep, visiblePortraits, withdraw } from '../../src/registration/portrait-store.js'
import { createDb } from '../../src/shared/db.js'
import type { Database } from '../../src/shared/schema.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { admin, anyPicture, handedIn, handIn, keptOf, outcome, setPortraitsOpen, signIn, statusesOf, went } from '../helpers/portraits.js'

// Two changes of one student's pictures at the same moment, one through each of two instances of the service on one
// database: whichever is first, each is of the picture its page showed, or is refused.

const ROUNDS = 24

let t: Awaited<ReturnType<typeof buildTestApp>>
let otherDb: Kysely<Database>
let other: FastifyInstance

beforeAll(async () => {
  t = await buildTestApp({ pictures: anyPicture(), config: { httpRateLimitPerMinute: 100_000, codeRouteRateLimitPerMinute: 100_000 } })
  otherDb = createDb(t.url)
  other = buildRegistrationApp({ ...t, db: otherDb, moderator: exampleModerator(), trustProxy: false, pictures: anyPicture() })
  await other.ready()
  await setPortraitsOpen(t.db, true)
})
afterAll(async () => {
  await other.close()
  await otherDb.destroy()
  await t.destroy()
})

let n = 0
/** A student of a parent of their own. */
async function newStudent() {
  const email = `parent${++n}@example.com`
  const { id } = await insertStudent(t.db, { email, status: 'active', createdAt: new Date('2026-10-01T12:00:00+08:00') })
  return { id, email }
}
type Student = Awaited<ReturnType<typeof newStudent>>

/** Hands a picture in at the store, through one of the two databases: the page's part without the file's coming. */
async function send(s: Student, db = t.db, p: { key?: string; file?: string } = {}) {
  const sha256 = createHash('sha256').update(p.file ?? randomUUID()).digest('hex')
  const now = t.clock.now()
  const sent = { studentId: s.id, email: s.email, key: p.key ?? randomUUID(), agreed: true, sha256, receivedAt: now, receivedOn: '2026-11-02' }
  const picture = { ratio: 0.5, files: [0, 160, 192, 320].map((size) => ({ size, body: Buffer.from(`${size}`) })) }
  return db.transaction().execute((trx) => keep(trx, sent, picture, now))
}

const here = () => admin(t)
const there = () => admin(t, otherDb)
const back = (id: number, s: Student) => t.db.transaction().execute((trx) => withdraw(trx, id, s.email, t.clock.now()))
const leave = (s: Student) => otherDb.transaction().execute((trx) => dropFromSchool(trx, { id: s.id, slot: 'evening' }))

const waitingOnly = async (s: Student) => ({ old: 0, next: (await send(s)).id })
const shownAndWaiting = async (s: Student) => {
  const old = (await send(s)).id
  await here().approve(old)
  return { old, next: (await send(s)).id }
}

/**
 * Runs the two at once, round after round, one a little before the other, each first in half of them. `check` gets how
 * each went and what is left; whatever happens, a student has one picture of each kind at most, with all its files or none.
 */
async function race(
  setup: (s: Student) => Promise<{ old: number; next: number }>,
  one: (p: { old: number; next: number }, s: Student) => Promise<unknown>,
  two: (p: { old: number; next: number }, s: Student) => Promise<unknown>,
  check: (r: { one: string; two: string; status: (id: number) => string | undefined; s: Student; next: number; old: number }) => void | Promise<void>,
) {
  for (let round = 0; round < ROUNDS; round++) {
    const s = await newStudent()
    const pictures = await setup(s)
    const late = nap(Math.random() * 3)
    const [a, b] = await Promise.all([
      (round % 2 === 0 ? Promise.resolve() : late).then(() => went(one(pictures, s))),
      (round % 2 === 0 ? late : Promise.resolve()).then(() => went(two(pictures, s))),
    ])
    const kept = await keptOf(t.db, s.id)
    for (const status of ['waiting', 'shown']) expect(kept.filter((p) => p.status === status).length).toBeLessThanOrEqual(1)
    for (const p of kept) expect(p.files).toBe(p.status === 'waiting' || p.status === 'shown' ? 4 : 0)
    await check({ one: a, two: b, status: (id) => kept.find((p) => p.id === id)?.status, s, ...pictures })
  }
}

describe('two at once', () => {
  test('the parent takes the waiting one back, the school approves it: it is gone, and the old one stays gone', () =>
    race(shownAndWaiting, (p, s) => back(p.next, s), (p) => there().approve(p.next), ({ one, two, status, old, next }) => {
      expect(one).toBe('ok')
      expect(status(next)).toBe('withdrawn')
      expect(two === 'ok' ? status(old) : [two, status(old)]).toEqual(two === 'ok' ? 'replaced' : ['portrait_changed', 'shown'])
    }))

  test('the parent takes the shown one back, the school approves a new one: the new one is shown', () =>
    race(shownAndWaiting, (p, s) => back(p.old, s), (p) => there().approve(p.next), ({ one, two, status, old, next }) => {
      expect([two, status(next)]).toEqual(['ok', 'shown'])
      expect([one, status(old)]).toEqual(one === 'ok' ? ['ok', 'withdrawn'] : ['portrait_changed', 'replaced'])
    }))

  test('one admin takes the shown one off, another approves a new one: the new one is shown', () =>
    race(shownAndWaiting, (p) => here().remove(p.old), (p) => there().approve(p.next), ({ one, two, status, old, next }) => {
      expect([two, status(next)]).toEqual(['ok', 'shown'])
      expect([one, status(old)]).toEqual(one === 'ok' ? ['ok', 'removed'] : ['portrait_changed', 'replaced'])
    }))

  test('the school approves, the parent hands in another: the one nobody looked at waits', () =>
    race(waitingOnly, (p) => there().approve(p.next), (_p, s) => send(s), async ({ one, two, status, next, s }) => {
      expect(two).toBe('ok')
      expect((await statusesOf(t.db, s.id)).at(-1)).toBe('waiting')
      expect([one, status(next)]).toEqual(one === 'ok' ? ['ok', 'shown'] : ['portrait_changed', 'replaced'])
    }))

  test('the school approves, the parent takes it back: it is gone', () =>
    race(waitingOnly, (p) => there().approve(p.next), (p, s) => back(p.next, s), ({ one, two, status, next }) => {
      expect(two).toBe('ok')
      expect(['ok', 'portrait_changed']).toContain(one)
      expect(status(next)).toBe('withdrawn')
    }))

  test('one admin approves, another turns it down: the first one counts', () =>
    race(waitingOnly, (p) => here().approve(p.next), (p) => there().reject(p.next), ({ one, two, status, next }) => {
      expect([one, two].sort()).toEqual(['ok', 'portrait_handled'])
      expect(status(next)).toBe(one === 'ok' ? 'shown' : 'rejected')
    }))

  test('the school approves, the student leaves: nothing of them is shown', () =>
    race(waitingOnly, (p) => here().approve(p.next), (_p, s) => leave(s), async ({ one, two, s }) => {
      expect(two).toBe('ok')
      expect(['ok', 'student_left']).toContain(one)
      expect(await visiblePortraits(t.db).select('p.id').where('s.id', '=', s.id).execute()).toEqual([])
    }))

  test('the parent hands one in, the student leaves: nothing is left of it once cleared', () =>
    race(async () => ({ old: 0, next: 0 }), (_p, s) => send(s), (_p, s) => leave(s), async ({ one, two, s }) => {
      expect(two).toBe('ok')
      expect(['ok', 'portrait_student']).toContain(one)
      await clearPortraits(otherDb, t.clock.now)
      expect(await statusesOf(t.db, s.id)).toEqual(one === 'ok' ? ['left'] : [])
    }))
})

describe('handed in at once', () => {
  test('the same picture five times is kept once, and every one is told it is there', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const s = await newStudent()
      const p = { key: randomUUID(), file: 'same' }
      const all = await Promise.all([0, 1, 2, 3, 4].map((i) => send(s, i % 2 ? otherDb : t.db, p)))
      expect(all.filter((r) => r.added)).toHaveLength(1)
      expect(new Set(all.map((r) => r.id)).size).toBe(1)
      expect(await keptOf(t.db, s.id)).toEqual([{ id: all[0]!.id, status: 'waiting', files: 4 }])
    }
  })

  test('with four handed in today, one of two gets in', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const s = await newStudent()
      for (let i = 0; i < 4; i++) await send(s)
      const both = await Promise.all([went(send(s)), went(send(s, otherDb))])
      expect(both.sort()).toEqual(['ok', 'portrait_daily_limit'])
      expect(await keptOf(t.db, s.id)).toHaveLength(5)
    }
  })

  test('five clicks, to both instances: one picture, counted once, and the others say so or that the school is busy', async () => {
    for (let round = 0; round < ROUNDS / 3; round++) {
      const s = await newStudent()
      const cookie = await signIn(t, s.email)
      const p = { key: randomUUID(), file: Buffer.from(`click ${round}`) }
      const answers = await Promise.all([0, 1, 2, 3, 4].map((i) => handIn(i % 2 ? other : t.app, cookie, s.id, p)))
      const said = answers.map((r) => JSON.stringify(outcome(r)))
      expect(said.filter((r) => r === '[201]')).toHaveLength(1)
      for (const r of said) expect(['[201]', '[200]', '[503,"portrait_busy"]']).toContain(r)
      expect(await keptOf(t.db, s.id)).toHaveLength(1)
      // And once more, when the page asks again.
      expect(outcome(await handIn(other, cookie, s.id, p))).toEqual([200])
    }
  })
})

test('one picture at a time from a parent, four at a time from all, and the turn is given back however it ends', async () => {
  const held: (() => void)[] = []
  let failing = false
  const slow = {
    read: async (file: Buffer) => {
      await new Promise<void>((resolve) => held.push(resolve))
      if (failing) throw new Error('made up')
      return anyPicture().read(file)
    },
    close: () => undefined,
  }
  const app = buildRegistrationApp({ ...t, moderator: exampleModerator(), trustProxy: false, pictures: slow })
  await app.ready()
  try {
    const students = await Promise.all(Array.from({ length: 5 }, newStudent))
    const cookies: string[] = []
    for (const s of students) cookies.push(await signIn(t, s.email))
    const first = students.slice(0, 4).map((s, i) => handIn(app, cookies[i]!, s.id))
    await expect.poll(() => held.length).toBe(4)
    const sister = await insertStudent(t.db, { email: students[0]!.email, status: 'active', createdAt: new Date('2026-10-01T12:00:00+08:00') })
    expect(outcome(await handIn(app, cookies[0]!, sister.id))).toEqual([503, 'portrait_busy'])
    expect(outcome(await handIn(app, cookies[4]!, students[4]!.id))).toEqual([503, 'portrait_busy'])
    for (const go of held.splice(0)) go()
    expect((await Promise.all(first)).map((r) => r.statusCode)).toEqual([201, 201, 201, 201])

    // One that fails gives its turn back too.
    failing = true
    const fails = handIn(app, cookies[0]!, sister.id)
    await expect.poll(() => held.length).toBe(1)
    held.splice(0).forEach((go) => go())
    expect(outcome(await fails)).toEqual([500, 'internal_error'])
    failing = false
    const works = handedIn(app, cookies[0]!, sister.id)
    await expect.poll(() => held.length).toBe(1)
    held.splice(0).forEach((go) => go())
    await works
  } finally {
    await app.close()
  }
})
