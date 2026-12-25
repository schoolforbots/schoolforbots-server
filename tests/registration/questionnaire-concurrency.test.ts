import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { createDb } from '../../src/shared/db.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { getQuestionnaire, kept, openPage, outcome, setOpen, signIn } from '../helpers/questionnaire.js'

// The questionnaire for parents, sent in by several requests at once, half to each of two instances of the service on
// one database: clicks on a page whose answer was slow, and two pages open side by side.

const ROUNDS = 15

let t: Awaited<ReturnType<typeof buildTestApp>>
let apps: [FastifyInstance, FastifyInstance]
let stopOther: () => Promise<void>

beforeEach(async () => {
  t = await buildTestApp({ config: { httpRateLimitPerMinute: 100_000, codeRouteRateLimitPerMinute: 100_000 } })
  const db = createDb(t.url)
  const other = buildRegistrationApp({ ...t, db, moderator: exampleModerator(), trustProxy: false })
  await other.ready()
  apps = [t.app, other]
  stopOther = async () => {
    await other.close()
    await db.destroy()
  }
  await setOpen(t.db, true)
})

afterEach(async () => {
  await stopOther()
  await t.destroy()
})

/** The page of a parent who has not sent anything in, a new one each round. */
async function newParent(round: number) {
  const email = `parent${round}@example.com`
  await insertStudent(t.db, { email })
  const cookie = await signIn(t, email)
  return { cookie, page: await openPage(t.app, cookie) }
}

const statuses = (replies: { statusCode: number }[]) => replies.map((r) => r.statusCode).sort()

describe('sent in at once, to two instances', () => {
  test('the same submission five times is kept once, and every answer says it was received', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { page } = await newParent(round)
      const key = randomUUID()
      const replies = await Promise.all([0, 1, 2, 3, 4].map((i) => page.send({ more: '一样的' }, key, apps[i % 2])))
      expect(statuses(replies)).toEqual([200, 200, 200, 200, 201])
      expect(new Set(replies.map((r) => r.body)).size).toBe(1)
      expect(await kept(t.db)).toHaveLength(round + 1)
    }
  })

  test('two different ones are both kept, one after the other, and the later comes back', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { cookie, page } = await newParent(round)
      const replies = await Promise.all([page.send({ more: '左边' }, undefined, apps[0]), page.send({ more: '右边' }, undefined, apps[1])])
      expect(statuses(replies)).toEqual([201, 201])
      const mine = (await kept(t.db)).slice(-2)
      expect(mine.map((s) => s.seq)).toEqual([1, 2])
      expect(mine.map((s) => s.answers.more).sort()).toEqual(['右边', '左边'])
      const { latest } = (await getQuestionnaire(t.app, cookie)).json<{ latest: { answers: { more: string } } }>()
      expect(latest.answers.more).toBe(mine[1]!.answers.more)
    }
  })

  test('with nine sent today, one of two gets in', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { page } = await newParent(round)
      for (let i = 0; i < 9; i++) expect((await page.send()).statusCode).toBe(201)
      const replies = await Promise.all(apps.map((app) => page.send({}, undefined, app)))
      expect(replies.map(outcome).sort()).toEqual([[201], [429, 'questionnaire_daily_limit']])
      expect(await kept(t.db)).toHaveLength((round + 1) * 10)
    }
  })
})
