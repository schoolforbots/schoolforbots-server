import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { expect } from 'vitest'
import type { MemoryMailer } from '../../src/registration/mailer.js'
import type { Database } from '../../src/shared/schema.js'

// What a page of the school's website does with the questionnaire for parents, and what an operator does to it.

export const SITE = 'https://www.schoolforbots.org'
const SUBMISSIONS = '/v1/parent/questionnaire/submissions'

/** Opens or closes the questionnaire, as the back office does: a row of `switches`. */
export async function setOpen(db: Kysely<Database>, on: boolean): Promise<void> {
  const updatedAt = new Date()
  await db
    .insertInto('switches')
    .values({ name: 'questionnaire', on, updatedAt })
    .onConflict((oc) => oc.column('name').doUpdateSet({ on, updatedAt }))
    .execute()
}

/** Signs in with the code mailed to `email`, as the parent typed it; the cookie the browser then sends. */
export async function signIn(t: { app: FastifyInstance; mailer: MemoryMailer }, email: string): Promise<string> {
  const headers = { origin: SITE }
  await t.app.inject({ method: 'POST', url: '/v1/parent/login/code', headers, payload: { email } })
  const { code } = t.mailer.sent.at(-1)!
  const res = await t.app.inject({ method: 'POST', url: '/v1/parent/login', headers, payload: { email, code } })
  expect(res.statusCode, res.body).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]!
}

export function getQuestionnaire(app: FastifyInstance, cookie?: string) {
  return app.inject({ method: 'GET', url: '/v1/parent/questionnaire', headers: { origin: SITE, ...(cookie === undefined ? {} : { cookie }) } })
}

export const ANSWERS = { overall: 'satisfied', favorite: null, problems: [] as string[], improve: null, more: null }

/** The parent's page: opened with `cookie`, it sends `answers` under a new key each time unless one is given. */
export async function openPage(app: FastifyInstance, cookie: string) {
  const { account } = (await getQuestionnaire(app, cookie)).json<{ account: string }>()
  const body = (answers: object = {}, key: string = randomUUID()) => ({ account, version: 1, key, answers: { ...ANSWERS, ...answers } })
  return {
    account,
    body,
    send: (answers?: object, key?: string, by: FastifyInstance = app) => sendTo(by, body(answers, key), { cookie }),
  }
}

export function sendTo(app: FastifyInstance, payload: unknown, headers: Record<string, string>) {
  return app.inject({ method: 'POST', url: SUBMISSIONS, headers: { origin: SITE, ...headers }, payload: payload as object })
}

/** The status and, of a refusal, its code. */
export function outcome(res: { statusCode: number; body: string }): [number] | [number, string] {
  const code = res.body === '' ? undefined : (JSON.parse(res.body) as { error?: { code: string } }).error?.code
  return code === undefined ? [res.statusCode] : [res.statusCode, code]
}

/** Every submission kept, by parent and in the order each sent them. */
export function kept(db: Kysely<Database>) {
  return db.selectFrom('questionnaireSubmissions').selectAll().orderBy('parentId').orderBy('seq').execute()
}

/** One submission of a set: whose, and the answers that are not left out. */
type Sent = [email: string, answers: Partial<Record<keyof typeof ANSWERS, unknown>>]

/** Six submissions of three parents, in the order they came; what each way of counting makes of them differs. */
export const THREE_PARENTS: Sent[] = [
  ['jia@example.com', { overall: 'neutral', favorite: 'lessons', problems: ['connection', 'model_cost'], improve: 'connection', more: '第一次写的' }],
  ['yi@example.com', { overall: 'satisfied', favorite: 'art', problems: ['none'] }],
  ['jia@example.com', { overall: 'satisfied', favorite: 'lessons', problems: ['model_cost'], improve: 'model_cost' }],
  ['bing@example.com', { overall: 'very_satisfied' }],
  ['jia@example.com', { overall: 'very_satisfied', favorite: 'football', problems: ['model_cost', 'other'], improve: 'model_cost', more: '第三次写的' }],
  ['yi@example.com', { overall: 'dissatisfied', favorite: 'art', problems: ['settings'], improve: 'setup', more: '乙写的' }],
]

/** Eight parents, seven of a mind and one of another: 87.5% and 12.5%. */
export const EIGHT_PARENTS: Sent[] = Array.from({ length: 8 }, (_, i) => [`parent${i + 1}@example.com`, { overall: i < 7 ? 'satisfied' : 'neutral' }])

/** Sends a set in from the website, each parent signed in once, a minute between two; `t`'s clock moves on. */
export async function sendAll(
  t: { app: FastifyInstance; mailer: MemoryMailer; clock: { advance(ms: number): void } },
  sent: readonly Sent[],
): Promise<void> {
  const pages = new Map<string, Awaited<ReturnType<typeof openPage>>>()
  for (const [email, answers] of sent) {
    const page = pages.get(email) ?? (await openPage(t.app, await signIn(t, email)))
    pages.set(email, page)
    t.clock.advance(60_000)
    expect(outcome(await page.send(answers))).toEqual([201])
  }
}
