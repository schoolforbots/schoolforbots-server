import { Value } from 'typebox/value'
import { afterEach, describe, expect, test } from 'vitest'
import { SchoolResidentsResult } from '../../src/protocol/registration/http.js'
import { buildTestApp } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

let t: TestApp

afterEach(async () => {
  await t.destroy()
})

async function residents() {
  const res = await t.app.inject({ method: 'GET', url: '/v1/school/residents' })
  expect(res.statusCode).toBe(200)
  const body = res.json()
  expect(Value.Check(SchoolResidentsResult, body)).toBe(true)
  return { body, text: res.body, headers: res.headers }
}

async function setAnonymous(id: number, liveAnonymous: boolean): Promise<void> {
  await t.db.updateTable('students').set({ liveAnonymous }).where('id', '=', id).execute()
}

describe('GET /v1/school/residents', () => {
  test('lists the students in school by number, the suspended ones alike, and only counts the anonymous ones', async () => {
    t = await buildTestApp()
    t.clock.set(new Date('2026-11-29T12:00:00+08:00'))
    const a = await insertStudent(t.db, { aiName: '小甲', ownerName: '主人甲', email: 'a@example.com', status: 'active' })
    const b = await insertStudent(t.db, { aiName: '小乙', status: 'suspended' })
    const hidden = await insertStudent(t.db, { aiName: '藏起来的', status: 'active' })
    const hiddenToo = await insertStudent(t.db, { aiName: '也藏起来的', status: 'suspended' })
    await setAnonymous(hidden.id, true)
    await setAnonymous(hiddenToo.id, true)
    // An update moves a row in the table: the order must come from the student number.
    await t.db
      .updateTable('students')
      .set({ aiType: 'claude', avatarBackground: 'blue', avatarBorder: 'white' })
      .where('id', '=', a.id)
      .execute()
    // Not in school, anonymous or not: neither listed nor counted.
    for (const status of ['pending', 'waitlisted', 'dropped', 'expelled'] as const) {
      await insertStudent(t.db, { aiName: `不在校${status}`, status })
      await setAnonymous((await insertStudent(t.db, { status })).id, true)
    }

    const { body, text, headers } = await residents()

    expect(body).toEqual({
      generatedAt: '2026-11-29T04:00:00.000Z',
      students: [
        { studentId: a.id, aiName: '小甲', aiType: 'claude', avatar: { background: 'blue', border: 'white' } },
        { studentId: b.id, aiName: '小乙', aiType: 'deepseek', avatar: { background: null, border: null } },
      ],
      anonymous: 2,
    })
    for (const kept of ['藏起来的', '主人甲', 'a@example.com', 'suspended']) expect(text).not.toContain(kept)
    expect(headers['cache-control']).toBe('public, max-age=5')
  })

  test('an empty school has nobody', async () => {
    t = await buildTestApp()
    const { body } = await residents()
    expect(body.students).toEqual([])
    expect(body.anonymous).toBe(0)
  })

  test('the list is read every five seconds, so turning anonymous shows at the next one', async () => {
    t = await buildTestApp()
    t.clock.set(new Date('2026-11-29T12:00:00+08:00'))
    const { id } = await insertStudent(t.db, { status: 'active' })
    const first = await residents()
    expect(first.body.students).toHaveLength(1)
    await setAnonymous(id, true)

    t.clock.set(new Date('2026-11-29T12:00:04+08:00'))
    expect((await residents()).body).toEqual(first.body)

    t.clock.set(new Date('2026-11-29T12:00:05+08:00'))
    const later = await residents()
    expect(later.body.students).toEqual([])
    expect(later.body.anonymous).toBe(1)
  })
})
