import { randomBytes, randomInt } from 'node:crypto'
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { ApiError } from '../registration/errors.js'
import type { AdminRole, Database } from '../shared/schema.js'
import { ADMIN_NAME, type AdminDeps } from './app.js'
import { base32Encode, hashPassword } from './auth.js'
import { recordAction, type ActionName } from './actions.js'
import { ADMIN_ROLES } from './roles.js'

// The accounts besides `admin`, for `admin` alone: list them, make one, change its roles, disable or enable it, and
// give it a new password and code. The password and the code's secret are made here and shown once, in the answer
// that made them: `admin` passes them on, and the database keeps only the password's hash. Disabling an account, or
// giving it new credentials, ends its sessions at once. The log names the account and the action, never a password.

export interface AccountView {
  id: number
  name: string
  roles: AdminRole[]
  createdAt: string
  credentialsSetAt: string
  lastLoginAt: string | null
  disabledAt: string | null
}

/** What a new account, or one given new credentials, logs in with: shown once. */
export interface Credentials {
  password: string
  /** The TOTP secret, for an authenticator app to be set up by hand. */
  totpSecret: string
  /** The same as a link an authenticator app reads (from a QR code made of it). */
  otpauthUri: string
}

const NAME = /^[a-z][a-z0-9]{1,31}$/
/** No look-alikes (0 o, 1 l i): the password is read off a screen and typed. */
const PASSWORD_LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'
const ISSUER = 'SchoolForBots'

const bad = (message: string) => new ApiError(422, 'invalid_request', {}, message)
const NOT_FOUND = new ApiError(404, 'not_found')

/** Four groups of four: about 79 bits, typed without confusion. */
function newPassword(): string {
  const group = () => Array.from({ length: 4 }, () => PASSWORD_LETTERS[randomInt(PASSWORD_LETTERS.length)]).join('')
  return [group(), group(), group(), group()].join('-')
}

function newCredentials(name: string): Credentials & { passwordHash: string } {
  const password = newPassword()
  const totpSecret = base32Encode(randomBytes(20))
  const label = encodeURIComponent(`${ISSUER}:${name}`)
  return {
    password,
    passwordHash: hashPassword(password),
    totpSecret,
    otpauthUri: `otpauth://totp/${label}?secret=${totpSecret}&issuer=${ISSUER}&algorithm=SHA1&digits=6&period=30`,
  }
}

/** The roles asked for: at least one, each a role there is, each once. */
function rolesOf(value: unknown): AdminRole[] {
  if (!Array.isArray(value) || value.length === 0) throw bad('至少要选一个角色。')
  const roles = [...new Set(value)]
  if (!roles.every((role): role is AdminRole => typeof role === 'string' && (ADMIN_ROLES as readonly string[]).includes(role))) {
    throw bad('角色只能是创始团队、运营团队、教学团队、客服团队、维护团队。')
  }
  // In the order of the roles, whatever the order asked.
  return ADMIN_ROLES.filter((role) => roles.includes(role))
}

const view = (row: {
  id: number
  name: string
  roles: AdminRole[]
  createdAt: Date
  credentialsSetAt: Date
  lastLoginAt: Date | null
  disabledAt: Date | null
}): AccountView => ({
  id: row.id,
  name: row.name,
  roles: row.roles,
  createdAt: row.createdAt.toISOString(),
  credentialsSetAt: row.credentialsSetAt.toISOString(),
  lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
  disabledAt: row.disabledAt?.toISOString() ?? null,
})

const COLUMNS = ['id', 'name', 'roles', 'createdAt', 'credentialsSetAt', 'lastLoginAt', 'disabledAt'] as const

function idOf(params: unknown): number {
  const { id } = params as { id: string }
  if (!/^[0-9]{1,9}$/.test(id)) throw NOT_FOUND
  return Number(id)
}

async function endSessions(db: Kysely<Database>, accountId: number): Promise<void> {
  await db.deleteFrom('adminSessions').where('accountId', '=', accountId).execute()
}

export function accountRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, clock } = deps
  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    app.get('/accounts', async (): Promise<{ accounts: AccountView[] }> => {
      const rows = await db.selectFrom('adminAccounts').select(COLUMNS).orderBy('name').execute()
      return { accounts: rows.map(view) }
    })

    app.post(
      '/accounts',
      { schema: { body: Type.Object({ name: Type.Unknown(), roles: Type.Unknown() }, { additionalProperties: false }) } },
      async (request): Promise<{ account: AccountView; credentials: Credentials }> => {
        const name = typeof request.body.name === 'string' ? request.body.name.trim().toLowerCase() : ''
        if (!NAME.test(name) || name === ADMIN_NAME) {
          throw bad('账号名用 2 到 32 个小写字母和数字，字母开头，比如 ops1；不能叫 admin。')
        }
        const roles = rolesOf(request.body.roles)
        const now = clock.now()
        const { passwordHash, ...credentials } = newCredentials(name)
        const row = await db.transaction().execute(async (trx) => {
          const made = await trx
            .insertInto('adminAccounts')
            .values({ name, roles, passwordHash, totpSecret: credentials.totpSecret, createdAt: now, credentialsSetAt: now, lastLoginAt: null, disabledAt: null })
            .onConflict((oc) => oc.column('name').doNothing())
            .returning(COLUMNS)
            .executeTakeFirst()
          if (made === undefined) throw new ApiError(409, 'invalid_request', {}, `已经有叫 ${name} 的账号了。`)
          await recordAction(trx, request, now, 'create_account', { kind: 'account', id: made.id }, { name, roles })
          return made
        })
        request.log.info({ account: name, roles, action: 'create_account' }, 'admin accounts')
        return { account: view(row), credentials }
      },
    )

    app.put(
      '/accounts/:id',
      {
        schema: {
          body: Type.Object({ roles: Type.Optional(Type.Unknown()), disabled: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
        },
      },
      async (request): Promise<AccountView> => {
        const id = idOf(request.params)
        const roles = request.body.roles === undefined ? undefined : rolesOf(request.body.roles)
        const { disabled } = request.body
        const now = clock.now()
        const done: ActionName[] = []
        const row = await db.transaction().execute(async (trx) => {
          const before = await trx.selectFrom('adminAccounts').select(['disabledAt']).where('id', '=', id).forUpdate().executeTakeFirst()
          if (before === undefined) throw NOT_FOUND
          const changes = {
            ...(roles === undefined ? {} : { roles }),
            // Disabling again keeps when it was first disabled.
            ...(disabled === undefined ? {} : { disabledAt: disabled ? (before.disabledAt ?? now) : null }),
          }
          if (Object.keys(changes).length > 0) await trx.updateTable('adminAccounts').set(changes).where('id', '=', id).execute()
          if (disabled === true) await endSessions(trx, id)
          const after = await trx.selectFrom('adminAccounts').select(COLUMNS).where('id', '=', id).executeTakeFirstOrThrow()
          if (roles !== undefined) done.push('change_roles')
          if (disabled !== undefined) done.push(disabled ? 'disable_account' : 'enable_account')
          for (const action of done) await recordAction(trx, request, now, action, { kind: 'account', id }, { name: after.name, roles: after.roles })
          return after
        })
        for (const action of done) request.log.info({ account: row.name, roles: row.roles, action }, 'admin accounts')
        return view(row)
      },
    )

    // New credentials, for a password lost or a phone replaced: the old ones stop working, and so do its sessions.
    app.post('/accounts/:id/credentials', async (request): Promise<{ account: AccountView; credentials: Credentials }> => {
      const id = idOf(request.params)
      const now = clock.now()
      const result = await db.transaction().execute(async (trx) => {
        const account = await trx.selectFrom('adminAccounts').select(['name']).where('id', '=', id).forUpdate().executeTakeFirst()
        if (account === undefined) throw NOT_FOUND
        const { passwordHash, ...credentials } = newCredentials(account.name)
        await trx
          .updateTable('adminAccounts')
          .set({ passwordHash, totpSecret: credentials.totpSecret, credentialsSetAt: now })
          .where('id', '=', id)
          .execute()
        await endSessions(trx, id)
        await recordAction(trx, request, now, 'reset_credentials', { kind: 'account', id }, { name: account.name })
        const row = await trx.selectFrom('adminAccounts').select(COLUMNS).where('id', '=', id).executeTakeFirstOrThrow()
        return { account: view(row), credentials }
      })
      request.log.info({ account: result.account.name, action: 'reset_credentials' }, 'admin accounts')
      return result
    })
  }
}
