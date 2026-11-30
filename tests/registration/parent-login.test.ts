import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { PARENT_COOKIE } from '../../src/shared/parent-site.js'
import { buildTestApp } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'

type TestApp = Awaited<ReturnType<typeof buildTestApp>>

const SITE = 'https://www.schoolforbots.org'
let t: TestApp

beforeEach(async () => {
  t = await buildTestApp()
})

afterEach(async () => {
  await t.destroy()
})

function post(url: string, payload?: object, headers: Record<string, string> = { origin: SITE }) {
  return t.app.inject({ method: 'POST', url, headers, ...(payload === undefined ? {} : { payload }) })
}

const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code

/** The cookie a reply sets, as `name=value`, and the whole Set-Cookie line. */
function cookieOf(res: { headers: Record<string, unknown> }): { pair: string; line: string } {
  const line = String(res.headers['set-cookie'])
  return { pair: line.split(';')[0]!, line }
}

async function signIn(email: string) {
  expect((await post('/v1/parent/login/code', { email })).statusCode).toBe(200)
  const code = t.mailer.sent.at(-1)!.code
  const res = await post('/v1/parent/login', { email, code })
  expect(res.statusCode, res.body).toBe(200)
  return cookieOf(res)
}

describe('parents signing in on the website', () => {
  test('a registered email gets a code, signs in for 30 days, is known by its cookie, and signs out', async () => {
    await insertStudent(t.db, { email: 'mum@example.com' })
    const sent = await post('/v1/parent/login/code', { email: ' Mum@Example.com ' })
    expect([sent.statusCode, sent.json()]).toEqual([200, { sent: true }])
    expect(t.mailer.sent).toEqual([{ to: 'mum@example.com', purpose: 'parent_login', code: expect.stringMatching(/^\d{6}$/) }])

    const login = await post('/v1/parent/login', { email: 'mum@example.com', code: t.mailer.sent[0]!.code })
    expect(login.statusCode, login.body).toBe(200)
    const expiresAt = new Date(t.clock.now().getTime() + 30 * 24 * 3_600_000).toISOString()
    expect(login.json()).toEqual({ email: 'mum@example.com', expiresAt })
    const { pair, line } = cookieOf(login)
    expect(line).toMatch(new RegExp(`^${PARENT_COOKIE}=[A-Za-z0-9_-]{40,}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax$`))
    expect(line).not.toMatch(/Domain/i)

    const me = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { cookie: pair } })
    expect([me.statusCode, me.json()]).toEqual([200, { email: 'mum@example.com', expiresAt }])

    // The code is used up.
    expect(codeOf(await post('/v1/parent/login', { email: 'mum@example.com', code: t.mailer.sent[0]!.code }))).toBe('code_invalid')

    const out = await post('/v1/parent/logout', undefined, { origin: SITE, cookie: pair })
    expect(out.statusCode).toBe(204)
    expect(String(out.headers['set-cookie'])).toMatch(new RegExp(`^${PARENT_COOKIE}=; Max-Age=0;`))
    const gone = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { cookie: pair } })
    expect([gone.statusCode, codeOf(gone)]).toEqual([401, 'not_logged_in'])
  })

  test('an unknown email is answered alike but mailed nothing, and no code signs it in', async () => {
    const sent = await post('/v1/parent/login/code', { email: 'nobody@example.com' })
    expect([sent.statusCode, sent.json()]).toEqual([200, { sent: true }])
    expect(t.mailer.sent).toEqual([])
    const res = await post('/v1/parent/login', { email: 'nobody@example.com', code: '123456' })
    expect([res.statusCode, codeOf(res)]).toEqual([400, 'code_invalid'])
    // The resend window holds for it as for a real one.
    expect(codeOf(await post('/v1/parent/login/code', { email: 'nobody@example.com' }))).toBe('resend_too_soon')
  })

  test('a wrong code counts; too many end the code; an old code has expired', async () => {
    await insertStudent(t.db, { email: 'dad@example.com' })
    await post('/v1/parent/login/code', { email: 'dad@example.com' })
    const right = t.mailer.sent[0]!.code
    const wrong = right === '000000' ? '111111' : '000000'
    // The route's own per-address limit counts in real time, so this test makes few requests.
    for (let i = 0; i < 2; i++) expect(codeOf(await post('/v1/parent/login', { email: 'dad@example.com', code: wrong }))).toBe('code_invalid')
    const rows = await t.db.selectFrom('parentLoginCodes').select('attempts').execute()
    expect(rows[0]!.attempts).toBe(2)

    await t.db.updateTable('parentLoginCodes').set({ attempts: 5 }).execute()
    const tooMany = await post('/v1/parent/login', { email: 'dad@example.com', code: right })
    expect([tooMany.statusCode, codeOf(tooMany)]).toEqual([429, 'code_attempts_exceeded'])

    await t.db.updateTable('parentLoginCodes').set({ attempts: 0 }).execute()
    t.clock.advance(10 * 60_000)
    const late = await post('/v1/parent/login', { email: 'dad@example.com', code: right })
    expect([late.statusCode, codeOf(late)]).toEqual([410, 'code_expired'])
  })

  test('a sign-in ends after 30 days', async () => {
    await insertStudent(t.db, { email: 'mum@example.com' })
    const { pair } = await signIn('mum@example.com')
    t.clock.advance(30 * 24 * 3_600_000)
    const res = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { cookie: pair } })
    expect([res.statusCode, codeOf(res)]).toEqual([401, 'not_logged_in'])
    expect(await t.db.selectFrom('parentSessions').selectAll().execute()).toEqual([])
  })

  test('only the website may ask; CORS names the website with credentials, and no other site', async () => {
    await insertStudent(t.db, { email: 'mum@example.com' })
    for (const headers of [{}, { origin: 'https://evil.example' }] as Record<string, string>[]) {
      const res = await post('/v1/parent/login/code', { email: 'mum@example.com' }, headers)
      expect([res.statusCode, codeOf(res)]).toEqual([403, 'forbidden_origin'])
    }
    expect(t.mailer.sent).toEqual([])

    const fromSite = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { origin: SITE } })
    expect(fromSite.headers['access-control-allow-origin']).toBe(SITE)
    expect(fromSite.headers['access-control-allow-credentials']).toBe('true')
    expect(fromSite.headers.vary).toMatch(/Origin/)
    const fromElsewhere = await t.app.inject({ method: 'GET', url: '/v1/parent/me', headers: { origin: 'https://evil.example' } })
    expect(Object.keys(fromElsewhere.headers).filter((h) => h.startsWith('access-control-'))).toEqual([])
    const preflightElsewhere = await t.app.inject({ method: 'OPTIONS', url: '/v1/parent/login', headers: { origin: 'https://evil.example' } })
    expect([preflightElsewhere.statusCode, codeOf(preflightElsewhere)]).toEqual([403, 'forbidden_origin'])

    const preflight = await t.app.inject({ method: 'OPTIONS', url: '/v1/parent/login', headers: { origin: SITE } })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, POST, PUT, DELETE')
    expect(preflight.headers['access-control-allow-headers']).toBe('Content-Type')
    expect(preflight.headers['access-control-allow-origin']).toBe(SITE)
  })
})
