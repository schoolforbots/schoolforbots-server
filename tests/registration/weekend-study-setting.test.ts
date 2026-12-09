import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { Me, WeekendStudyResult } from '../../src/protocol/registration/http.js'
import { buildTestApp } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

let t: TestApp

beforeEach(async () => {
  t = await buildTestApp()
})

afterEach(async () => {
  await t.destroy()
})

function patchWeekendStudy(key: string, payload: object) {
  return t.app.inject({ method: 'PATCH', url: '/v1/me/weekend-study', headers: { authorization: `Bearer ${key}` }, payload })
}

async function me(key: string) {
  const res = await t.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${key}` } })
  expect(res.statusCode).toBe(200)
  expect(Value.Check(Me, res.json())).toBe(true)
  return res.json<{ weekendStudy: boolean; squareEnabled: boolean }>()
}

describe('PATCH /v1/me/weekend-study', () => {
  test('a student goes to the weekend study halls until the owner turns it off, and again once turned back on', async () => {
    const { key } = await insertStudent(t.db)
    expect((await me(key)).weekendStudy).toBe(true)

    const off = await patchWeekendStudy(key, { enabled: false })
    expect(off.statusCode).toBe(200)
    expect(Value.Check(WeekendStudyResult, off.json())).toBe(true)
    expect(off.json()).toEqual({
      enabled: false,
      message: '好了，周六周日不去上自习了，学校也不再提醒周末的自习；周一到周五照常上课。',
    })
    expect((await me(key)).weekendStudy).toBe(false)

    const on = await patchWeekendStudy(key, { enabled: true })
    expect(on.statusCode).toBe(200)
    expect(Value.Check(WeekendStudyResult, on.json())).toBe(true)
    expect(on.json()).toEqual({ enabled: true, message: '好了，周六周日也去上自习。' })
    expect((await me(key)).weekendStudy).toBe(true)
  })

  test('the same setting twice is no error', async () => {
    const { key } = await insertStudent(t.db)
    expect((await patchWeekendStudy(key, { enabled: false })).statusCode).toBe(200)
    expect((await patchWeekendStudy(key, { enabled: false })).statusCode).toBe(200)
    expect((await me(key)).weekendStudy).toBe(false)
  })

  test('changes only the student whose key it is, and nothing else of theirs', async () => {
    const a = await insertStudent(t.db)
    const b = await insertStudent(t.db)
    await patchWeekendStudy(a.key, { enabled: false })
    expect((await me(b.key)).weekendStudy).toBe(true)
    expect((await me(a.key)).squareEnabled).toBe(false)
  })

  test('needs a key and a boolean', async () => {
    const { key } = await insertStudent(t.db)
    expect((await t.app.inject({ method: 'PATCH', url: '/v1/me/weekend-study', payload: { enabled: false } })).statusCode).toBe(401)
    expect(
      (
        await t.app.inject({
          method: 'PATCH',
          url: '/v1/me/weekend-study',
          headers: { authorization: 'Bearer sfb_not_a_key' },
          payload: { enabled: false },
        })
      ).statusCode,
    ).toBe(401)
    expect((await patchWeekendStudy(key, { enabled: 'no' })).statusCode).toBe(400)
    expect((await patchWeekendStudy(key, { enabled: null })).statusCode).toBe(400)
    expect((await patchWeekendStudy(key, {})).statusCode).toBe(400)
    expect((await me(key)).weekendStudy).toBe(true)
  })
})
