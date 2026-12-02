import type { RouteOptions } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import { totpNow } from '../../src/admin/auth.js'
import { ADMIN_ROLES, ROUTE_ROLES } from '../../src/admin/roles.js'
import type { AdminRole } from '../../src/shared/schema.js'
import { buildAdminTestApp, CSRF, TEST_ADMIN_PATH } from '../helpers/admin.js'
import { captureLogs } from '../helpers/logs.js'

// The accounts besides `admin`, and the roles that decide which routes each may use.

const NOW = new Date('2026-12-02T12:00:00+08:00')

let t: Awaited<ReturnType<typeof buildAdminTestApp>> | undefined
afterEach(async () => {
  await t?.destroy()
  t = undefined
})

async function app(opts: Parameters<typeof buildAdminTestApp>[0] = {}) {
  t = await buildAdminTestApp({ now: NOW, ...opts })
  return t
}

const send = (cookie: string, method: string, path: string, payload?: object) =>
  t!.app.inject({ method: method as 'GET', url: t!.url(path), headers: { cookie, ...CSRF }, ...(payload === undefined ? {} : { payload }) })

/** Logs in with credentials as a person would type them: the code from the secret, now. */
async function loginWith(account: string, credentials: { password: string; totpSecret: string }) {
  t!.clock.advance(30_000)
  return t!.login({ account, password: credentials.password, code: totpNow(credentials.totpSecret, t!.clock.now()) })
}

describe('accounts', () => {
  test('admin makes an account, whose password and code are shown once and log it in with its roles', async () => {
    await app()
    const admin = await t!.session()
    const made = await send(admin, 'POST', 'api/accounts', { name: ' Ops1 ', roles: ['ops', 'teach', 'ops'] })
    expect(made.statusCode, made.body).toBe(200)
    const { account, credentials } = made.json()
    expect(account).toMatchObject({ name: 'ops1', roles: ['ops', 'teach'], lastLoginAt: null, disabledAt: null })
    expect(credentials.password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/)
    expect(credentials.totpSecret).toMatch(/^[A-Z2-7]{32}$/)
    expect(credentials.otpauthUri).toBe(
      `otpauth://totp/SchoolForBots%3Aops1?secret=${credentials.totpSecret}&issuer=SchoolForBots&algorithm=SHA1&digits=6&period=30`,
    )
    // Only the hash is kept.
    const row = await t!.db.selectFrom('adminAccounts').selectAll().where('name', '=', 'ops1').executeTakeFirstOrThrow()
    expect(row.passwordHash).not.toContain(credentials.password)

    const login = await loginWith('OPS1', credentials)
    expect(login.statusCode, login.body).toBe(200)
    expect(login.json().account).toEqual({ name: 'ops1', roles: ['ops', 'teach'] })
    const cookie = `sfb_admin=${login.cookies[0]?.value}`
    expect((await send(cookie, 'GET', 'api/session')).json().account).toEqual({ name: 'ops1', roles: ['ops', 'teach'] })

    const list = (await send(admin, 'GET', 'api/accounts')).json().accounts
    expect(list).toEqual([expect.objectContaining({ name: 'ops1', lastLoginAt: t!.clock.now().toISOString() })])
  })

  test('turns away a bad name, a name taken or admin, and roles there are not', async () => {
    await app()
    const admin = await t!.session()
    for (const body of [
      { name: 'a', roles: ['ops'] },
      { name: '1ops', roles: ['ops'] },
      { name: 'ops-1', roles: ['ops'] },
      { name: 'admin', roles: ['ops'] },
      { name: 'ops1', roles: [] },
      { name: 'ops1', roles: ['admin'] },
      { name: 'ops1', roles: 'ops' },
    ]) {
      const res = await send(admin, 'POST', 'api/accounts', body)
      expect([res.statusCode, res.json().error.code], JSON.stringify(body)).toEqual([422, 'invalid_request'])
    }
    expect((await send(admin, 'POST', 'api/accounts', { name: 'cs1', roles: ['cs'] })).statusCode).toBe(200)
    const again = await send(admin, 'POST', 'api/accounts', { name: 'cs1', roles: ['ops'] })
    expect([again.statusCode, again.json().error.message]).toEqual([409, '已经有叫 cs1 的账号了。'])
  })

  test('a role taken away holds at once; a disabled account is logged out and cannot log in until enabled', async () => {
    await app()
    const admin = await t!.session()
    const { account, credentials } = (await send(admin, 'POST', 'api/accounts', { name: 'ops1', roles: ['ops', 'cs'] })).json()
    const cookie = `sfb_admin=${(await loginWith('ops1', credentials)).cookies[0]?.value}`
    expect((await send(cookie, 'GET', 'api/weekly/weeks')).statusCode).toBe(200)

    const changed = await send(admin, 'PUT', `api/accounts/${account.id}`, { roles: ['cs'] })
    expect(changed.json().roles).toEqual(['cs'])
    const refused = await send(cookie, 'GET', 'api/weekly/weeks')
    expect([refused.statusCode, refused.json().error.code]).toEqual([403, 'admin_forbidden'])

    const disabled = await send(admin, 'PUT', `api/accounts/${account.id}`, { disabled: true })
    expect(disabled.json().disabledAt).toBe(t!.clock.now().toISOString())
    expect((await send(cookie, 'GET', 'api/session')).statusCode).toBe(401)
    expect((await loginWith('ops1', credentials)).statusCode).toBe(401)

    await send(admin, 'PUT', `api/accounts/${account.id}`, { disabled: false })
    expect((await loginWith('ops1', credentials)).statusCode).toBe(200)
  })

  test('new credentials end the old ones and the sessions', async () => {
    await app()
    const admin = await t!.session()
    const { account, credentials } = (await send(admin, 'POST', 'api/accounts', { name: 'cs1', roles: ['cs'] })).json()
    const cookie = `sfb_admin=${(await loginWith('cs1', credentials)).cookies[0]?.value}`

    const reset = await send(admin, 'POST', `api/accounts/${account.id}/credentials`)
    const fresh = reset.json().credentials
    expect(fresh.password).not.toBe(credentials.password)
    expect((await send(cookie, 'GET', 'api/session')).statusCode).toBe(401)
    expect((await loginWith('cs1', credentials)).statusCode).toBe(401)
    expect((await loginWith('cs1', fresh)).statusCode).toBe(200)
    expect((await send(admin, 'POST', 'api/accounts/999/credentials')).statusCode).toBe(404)
  })

  test('an unknown name fails as a wrong password does; one account locked out does not lock out another', async () => {
    await app()
    const unknown = await t!.login({ account: 'nobody' })
    expect([unknown.statusCode, unknown.json().error.code]).toEqual([401, 'admin_login_failed'])

    await t!.sessionAs(['cs'], 'cs1')
    const fromA = t!.loginsFrom('10.0.0.1')
    for (let i = 0; i < 10; i++) await fromA({ account: 'cs1', password: 'wrong' })
    expect((await fromA({ account: 'cs1' })).json().error?.code).toBe('admin_locked')
    // admin, from the same address, without an account name as a page from before the accounts sends it, is not locked.
    expect((await fromA()).statusCode).toBe(200)
  })

  test('logs the account and the action, never a password', async () => {
    const logs = captureLogs()
    await app({ logger: { level: 'info', stream: logs.stream } })
    const admin = await t!.session()
    const { credentials } = (await send(admin, 'POST', 'api/accounts', { name: 'board1', roles: ['board'] })).json()
    const text = JSON.stringify(logs.entries())
    expect(text).toContain('create_account')
    expect(text).not.toContain(credentials.password)
    expect(text).not.toContain(credentials.totpSecret)
  })
})

describe('roles', () => {
  /** A path for a route's pattern, with something in each parameter. */
  const pathOf = (pattern: string) =>
    pattern
      .replace(':date', '2026-12-03')
      .replace(':division', 'primary')
      .replace(':name', 'teacherLlm')
      .replace(/:[a-z]+/g, '1')
      .slice(1)

  test('every route behind the login is open to its roles and admin, and a 403 for every other role', async () => {
    const routes: { method: string; path: string }[] = []
    const prefix = `${TEST_ADMIN_PATH}/api`
    await app({
      onRoute: (route: RouteOptions) => {
        const methods = Array.isArray(route.method) ? route.method : [route.method]
        const path = route.url.startsWith(prefix) ? route.url.slice(prefix.length) : null
        if (path === null || path === '/*' || path === '/login') return
        // Logging out would end the session the next requests are made with; it is open to anyone logged in.
        if (path === '/logout') return
        for (const method of methods) if (method !== 'HEAD') routes.push({ method, path })
      },
    })
    // Every route is in the table, and every route of the table is a route.
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(Object.keys(ROUTE_ROLES).filter((key) => key !== 'POST /logout').sort())

    const cookies = new Map<AdminRole, string>()
    for (const role of ADMIN_ROLES) {
      // A minute apart: the logins from one address are limited.
      t!.clock.advance(61_000)
      cookies.set(role, await t!.sessionAs([role], `${role}1`))
    }
    for (const { method, path } of routes) {
      const allowed = ROUTE_ROLES[`${method} ${path}`]!
      for (const role of ADMIN_ROLES) {
        const res = await send(cookies.get(role)!, method, `api/${pathOf(path)}`, method === 'GET' ? undefined : {})
        const open = allowed === 'any' || allowed.includes(role)
        if (open) expect(res.statusCode, `${role} ${method} ${path}: ${res.body}`).not.toBe(403)
        else expect([res.statusCode, res.json().error?.code], `${role} ${method} ${path}`).toEqual([403, 'admin_forbidden'])
      }
    }
  }, 120_000)

  test('the lessons to review are left out of the daily numbers for an account that may not review them', async () => {
    await app()
    const board = await t!.sessionAs(['board'], 'board1')
    const both = await t!.sessionAs(['board', 'teach'], 'board2')
    const reminders = async (cookie: string) => (await send(cookie, 'GET', 'api/stats/daily?days=7')).json().reminders
    expect(await reminders(board)).toMatchObject({ unreviewed: [], generationFailed: [] })
    expect(await reminders(both)).toHaveProperty('unreviewed')
  })
})

describe('what the login and the accounts give away', () => {
  test('a name that is no account is locked out after ten tries from one address as an account is, and only there', async () => {
    await app()
    const fromA = t!.loginsFrom('10.0.2.1')
    for (let i = 0; i < 10; i++) await fromA({ account: 'nobody', password: 'wrong' })
    const locked = await fromA({ account: 'nobody' })
    expect([locked.statusCode, locked.json().error.code]).toEqual([429, 'admin_locked'])
    const elsewhere = await t!.login({ account: 'nobody', remoteAddress: '10.0.3.1' })
    expect([elsewhere.statusCode, elsewhere.json().error.code]).toEqual([401, 'admin_login_failed'])
  })

  test('a change with nothing asked records nothing; roles and disabling asked at once are both recorded', async () => {
    await app()
    const admin = await t!.session()
    const { account } = (await send(admin, 'POST', 'api/accounts', { name: 'ops1', roles: ['ops'] })).json()
    const records = async () => (await t!.db.selectFrom('adminActions').select('action').orderBy('id').execute()).map((r) => r.action)
    expect(await records()).toEqual(['create_account'])
    expect((await send(admin, 'PUT', `api/accounts/${account.id}`, {})).statusCode).toBe(200)
    expect(await records()).toEqual(['create_account'])
    await send(admin, 'PUT', `api/accounts/${account.id}`, { roles: ['cs'], disabled: true })
    expect(await records()).toEqual(['create_account', 'change_roles', 'disable_account'])
  })
})
