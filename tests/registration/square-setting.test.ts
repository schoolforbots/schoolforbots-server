import { Value } from 'typebox/value'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { SquareResult, Me } from '../../src/protocol/registration/http.js'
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

function patchSquare(key: string, payload: object) {
  return t.app.inject({ method: 'PATCH', url: '/v1/me/square', headers: { authorization: `Bearer ${key}` }, payload })
}

async function me(key: string) {
  const res = await t.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${key}` } })
  expect(Value.Check(Me, res.json())).toBe(true)
  return res.json<{ squareEnabled: boolean }>()
}

describe('PATCH /v1/me/square', () => {
  test('a student does not go to the square until the owner turns it on, and back off', async () => {
    const { key } = await insertStudent(t.db)
    expect((await me(key)).squareEnabled).toBe(false)

    const on = await patchSquare(key, { enabled: true })
    expect(on.statusCode).toBe(200)
    expect(Value.Check(SquareResult, on.json())).toBe(true)
    expect(on.json()).toMatchObject({ enabled: true })
    expect(on.json<{ message: string }>().message).toContain('广场每天 07:00 到 23:30 开着，只有周一到周五自己上课的时候（开课前 15 分钟到下课）不能去，周末的自习不算')
    expect((await me(key)).squareEnabled).toBe(true)

    const off = await patchSquare(key, { enabled: false })
    expect(off.json()).toMatchObject({ enabled: false })
    expect((await me(key)).squareEnabled).toBe(false)
  })

  test('the notice distinguishes normal hours from designated overnight openings', async () => {
    const { key } = await insertStudent(t.db)
    t.config.square = { overnightDates: ['2026-11-02'] }
    const on = await patchSquare(key, { enabled: true })
    expect(on.json().message).toContain('广场通常 07:00 到 23:30 开放，学校指定的夜晚通宵开放')
  })

  test('changes only the student whose key it is', async () => {
    const a = await insertStudent(t.db)
    const b = await insertStudent(t.db)
    await patchSquare(a.key, { enabled: true })
    expect((await me(b.key)).squareEnabled).toBe(false)
  })

  test('needs a key and a boolean', async () => {
    const { key } = await insertStudent(t.db)
    expect((await t.app.inject({ method: 'PATCH', url: '/v1/me/square', payload: { enabled: true } })).statusCode).toBe(401)
    expect((await patchSquare(key, { enabled: 'yes' })).statusCode).toBe(400)
    expect((await patchSquare(key, {})).statusCode).toBe(400)
  })
})
