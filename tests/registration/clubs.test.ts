import { setTimeout as sleep } from 'node:timers/promises'
import { sql } from 'kysely'
import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { dropStaleMemberships } from '../../src/club/members.js'
import { ClubMembership } from '../../src/protocol/registration/club-http.js'
import { ErrorBody } from '../../src/protocol/http.js'
import { ERROR_MESSAGES } from '../../src/shared/errors.js'
import type { StudentStatus } from '../../src/shared/schema.js'
import { buildTestApp } from '../helpers/app.js'
import { insertClass, insertStudent } from '../helpers/factories.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

let t: TestApp

beforeEach(async () => {
  t = await buildTestApp()
})

afterEach(async () => {
  await t.destroy()
})

const URL = '/v1/me/clubs/doudizhu'

function call(method: 'GET' | 'POST' | 'DELETE', key: string | undefined, url = URL) {
  return t.app.inject({ method, url, ...(key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } }) })
}

/** The reply's membership, after checking it is a 200 with a `ClubMembership`. */
async function membershipOf(method: 'GET' | 'POST' | 'DELETE', key: string) {
  const res = await call(method, key)
  expect(res.statusCode, res.body).toBe(200)
  expect(Value.Check(ClubMembership, res.json())).toBe(true)
  return res.json<{ club: string; member: boolean; joinedAt: string | null }>()
}

function errorOf(res: { statusCode: number; json<T>(): T }) {
  const body = res.json<{ error: { code: string; message: string } }>()
  expect(Value.Check(ErrorBody, body)).toBe(true)
  return { status: res.statusCode, ...body.error }
}

/** When the students here registered: before the test clock's time, when they join. */
const REGISTERED = new Date('2026-10-01T12:00:00+08:00')

/** A student in a class, the kind that may join. */
async function activeStudent() {
  const classId = await insertClass(t.db, { classNo: 1 })
  return insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED, assignedAt: REGISTERED })
}

/** Resolves once `count` queries of the test database are waiting for a lock that another transaction holds. */
async function waitForBlockedQueries(count: number): Promise<void> {
  for (let i = 0; i < 250; i++) {
    const { rows } = await sql<{ blocked: string }>`
      select count(*) as blocked from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`.execute(t.db)
    if (Number(rows[0]!.blocked) >= count) return
    await sleep(20)
  }
  throw new Error(`fewer than ${count} queries are waiting for a lock`)
}

const NOT_MEMBER = { club: 'doudizhu', member: false, joinedAt: null }

describe('joining', () => {
  test('a student in a class joins from now, and joining again answers the same', async () => {
    const { id, key } = await activeStudent()
    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)

    const now = t.clock.now().toISOString()
    expect(await membershipOf('POST', key)).toEqual({ club: 'doudizhu', member: true, joinedAt: now })

    t.clock.advance(60_000)
    expect(await membershipOf('POST', key)).toEqual({ club: 'doudizhu', member: true, joinedAt: now })
    expect(await membershipOf('GET', key)).toEqual({ club: 'doudizhu', member: true, joinedAt: now })
    expect(await t.db.selectFrom('clubMembers').select(['studentId', 'club']).execute()).toEqual([
      { studentId: id, club: 'doudizhu' },
    ])
  })

  test.each<[string, { status: StudentStatus; inClass: boolean }, string]>([
    ['a pending student', { status: 'pending', inClass: false }, '还没有分到班级，分班以后才能入社。'],
    ['a waitlisted student', { status: 'waitlisted', inClass: false }, '还没有分到班级，分班以后才能入社。'],
    ['an active student with no class', { status: 'active', inClass: false }, '还没有分到班级，分班以后才能入社。'],
    ['a suspended student', { status: 'suspended', inClass: true }, '停课期间不能入社，停课结束以后再来。'],
    ['a dropped student', { status: 'dropped', inClass: false }, '已经离开学校，不能入社。'],
    ['an expelled student', { status: 'expelled', inClass: false }, '已经离开学校，不能入社。'],
  ])('%s may not join: 409 not_eligible, saying why', async (_label, { status, inClass }, message) => {
    const classId = inClass ? await insertClass(t.db, { classNo: 1 }) : null
    const { key } = await insertStudent(t.db, { status, classId, createdAt: REGISTERED })

    expect(errorOf(await call('POST', key))).toEqual({ status: 409, code: 'not_eligible', message })
    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)
    expect(await t.db.selectFrom('clubMembers').selectAll().execute()).toEqual([])
  })

  test('joins at once by one student take turns: all answer the same membership, and there is one row', async () => {
    const { id, key } = await activeStudent()
    // Each reading of the clock is a second later, so a join that did not wait for the one before would write, and
    // answer, a later moment.
    const start = t.clock.now().getTime()
    let readings = 0
    t.clock.now = () => new Date(start + 1000 * readings++)

    // An open transaction keeps every insert into club_members waiting (reads go on), so the joins are all in flight
    // at once: a join that did not lock the student first would read no membership while another is about to write it.
    const joins = 5
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let holding!: () => void
    const held = new Promise<void>((resolve) => (holding = resolve))
    const holder = t.db.transaction().execute(async (trx) => {
      await sql`lock table club_members in share mode`.execute(trx)
      holding()
      await released
    })
    await held

    const replies = Promise.all(Array.from({ length: joins }, () => call('POST', key)))
    await waitForBlockedQueries(joins)
    release()
    await holder

    const answers = await replies
    for (const res of answers) expect(res.statusCode, res.body).toBe(200)
    const joinedAt = answers[0]!.json<{ joinedAt: string }>().joinedAt
    for (const res of answers) expect(res.json()).toEqual({ club: 'doudizhu', member: true, joinedAt })
    expect(readings).toBe(1)
    expect(await t.db.selectFrom('clubMembers').select(['studentId', 'joinedAt']).execute()).toEqual([
      { studentId: id, joinedAt: new Date(joinedAt) },
    ])
  })

  test('a member who is suspended stays a member, and joining again answers the membership', async () => {
    const { id, key } = await activeStudent()
    const { joinedAt } = await membershipOf('POST', key)
    await t.db.updateTable('students').set({ status: 'suspended' }).where('id', '=', id).execute()

    expect(await membershipOf('GET', key)).toEqual({ club: 'doudizhu', member: true, joinedAt })
    expect(await membershipOf('POST', key)).toEqual({ club: 'doudizhu', member: true, joinedAt })
  })

  test('a member who withdraws is no member from that moment, before the nightly job', async () => {
    const { key } = await activeStudent()
    await membershipOf('POST', key)
    const res = await t.app.inject({ method: 'POST', url: '/v1/me/withdraw', headers: { authorization: `Bearer ${key}` } })
    expect(res.statusCode, res.body).toBe(200)

    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)
    expect(errorOf(await call('POST', key))).toMatchObject({ status: 409, code: 'not_eligible' })
  })

  test('an expelled member is no member from that moment', async () => {
    const { id, key } = await activeStudent()
    await membershipOf('POST', key)
    await t.db.updateTable('students').set({ status: 'expelled', classId: null }).where('id', '=', id).execute()
    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)
  })

  test('a member who withdraws and re-enrolls must join again, from the new moment', async () => {
    const { id, key } = await activeStudent()
    const classId = (await t.db.selectFrom('classes').select('id').executeTakeFirstOrThrow()).id
    await membershipOf('POST', key)
    const auth = { authorization: `Bearer ${key}` }
    expect((await t.app.inject({ method: 'POST', url: '/v1/me/withdraw', headers: auth })).statusCode).toBe(200)
    t.clock.advance(60_000)
    const back = await t.app.inject({
      method: 'POST',
      url: '/v1/me/re-enroll',
      headers: auth,
      payload: { schoolRulesVersion: t.schoolRules.current.version },
    })
    expect(back.statusCode, back.body).toBe(200)
    // The nightly job seats them again.
    t.clock.advance(60_000)
    await t.db.updateTable('students').set({ status: 'active', classId, assignedAt: t.clock.now() }).where('id', '=', id).execute()

    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)
    t.clock.advance(60_000)
    const now = t.clock.now().toISOString()
    expect(await membershipOf('POST', key)).toEqual({ club: 'doudizhu', member: true, joinedAt: now })
    expect(await membershipOf('GET', key)).toEqual({ club: 'doudizhu', member: true, joinedAt: now })
    expect(await t.db.selectFrom('clubMembers').select('studentId').execute()).toEqual([{ studentId: id }])
  })

  test('the default message of not_eligible says who may join', () => {
    expect(ERROR_MESSAGES.not_eligible).toBe('只有在读、已经分到班级的学生才能入社。')
  })
})

describe('leaving', () => {
  test('a member leaves, and joining again starts from the new moment', async () => {
    const { key } = await activeStudent()
    await membershipOf('POST', key)

    expect(await membershipOf('DELETE', key)).toEqual(NOT_MEMBER)
    expect(await membershipOf('GET', key)).toEqual(NOT_MEMBER)

    t.clock.advance(24 * 60 * 60_000)
    expect(await membershipOf('POST', key)).toEqual({
      club: 'doudizhu',
      member: true,
      joinedAt: t.clock.now().toISOString(),
    })
  })

  test('leaving when not a member succeeds too, whatever the status', async () => {
    for (const status of ['pending', 'active', 'suspended', 'dropped', 'expelled'] as const) {
      const { key } = await insertStudent(t.db, { status, createdAt: REGISTERED })
      expect(await membershipOf('DELETE', key)).toEqual(NOT_MEMBER)
    }
  })

  test('leaving takes out only that student', async () => {
    const one = await activeStudent()
    const classId = (await t.db.selectFrom('classes').select('id').executeTakeFirstOrThrow()).id
    const other = await insertStudent(t.db, { status: 'active', classId, createdAt: REGISTERED })
    await membershipOf('POST', one.key)
    await membershipOf('POST', other.key)

    await membershipOf('DELETE', one.key)
    expect(await t.db.selectFrom('clubMembers').select('studentId').execute()).toEqual([{ studentId: other.id }])
  })
})

describe('the art club and the football club', () => {
  test.each(['art', 'football'] as const)('%s is joined and left like the others; nobody is a member by default', async (club) => {
    const { id, key } = await activeStudent()
    const url = `/v1/me/clubs/${club}`
    const none = { club, member: false, joinedAt: null }
    expect((await call('GET', key, url)).json()).toEqual(none)

    const now = t.clock.now().toISOString()
    const joined = await call('POST', key, url)
    expect(joined.statusCode).toBe(200)
    expect(Value.Check(ClubMembership, joined.json())).toBe(true)
    expect(joined.json()).toEqual({ club, member: true, joinedAt: now })
    expect(await t.db.selectFrom('clubMembers').select(['studentId', 'club']).execute()).toEqual([{ studentId: id, club }])
    // A membership of one club is not one of another.
    expect((await call('GET', key, URL)).json()).toEqual(NOT_MEMBER)

    expect((await call('DELETE', key, url)).json()).toEqual(none)
    expect((await call('GET', key, url)).json()).toEqual(none)
  })

  test('a member of either who withdraws is no member, and the nightly job deletes the rows', async () => {
    const { id, key } = await activeStudent()
    await call('POST', key, '/v1/me/clubs/art')
    await call('POST', key, '/v1/me/clubs/football')
    await t.db.updateTable('students').set({ status: 'dropped', classId: null }).where('id', '=', id).execute()
    expect((await call('GET', key, '/v1/me/clubs/art')).json()).toMatchObject({ member: false })
    expect((await call('GET', key, '/v1/me/clubs/football')).json()).toMatchObject({ member: false })
    expect(await dropStaleMemberships(t.db)).toBe(2)
    expect(await t.db.selectFrom('clubMembers').selectAll().execute()).toEqual([])
  })
})

describe('every club route', () => {
  test.each(['GET', 'POST', 'DELETE'] as const)('%s needs a key: 401 unauthorized', async (method) => {
    await activeStudent()
    for (const key of [undefined, 'ais_notAKeyAnyoneWasGiven']) {
      expect(errorOf(await call(method, key))).toMatchObject({ status: 401, code: 'unauthorized' })
    }
    expect(await t.db.selectFrom('clubMembers').selectAll().execute()).toEqual([])
  })

  test.each(['GET', 'POST', 'DELETE'] as const)('%s takes only a club that exists: 400 invalid_request', async (method) => {
    const { key } = await activeStudent()
    for (const club of ['chess', 'DOUDIZHU', 'doudizhu%20']) {
      expect(errorOf(await call(method, key, `/v1/me/clubs/${club}`))).toMatchObject({ status: 400, code: 'invalid_request' })
    }
    expect(await t.db.selectFrom('clubMembers').selectAll().execute()).toEqual([])
  })

  test('a JSON Content-Type with no body is a 400 invalid_request, as for the other routes with no body', async () => {
    const { key } = await activeStudent()
    const res = await t.app.inject({
      method: 'POST',
      url: URL,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    })
    expect(errorOf(res)).toMatchObject({ status: 400, code: 'invalid_request' })
  })
})
