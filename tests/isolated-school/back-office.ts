import type { Kysely } from 'kysely'
import { base32Encode, hashPassword, totpNow } from '../../src/admin/auth.js'
import type { AdminDeps } from '../../src/admin/app.js'
import { createLlm } from '../../src/llm/client.js'
import { LlmUnavailable } from '../../src/llm/provider.js'
import type { MemoryMailer } from '../../src/registration/mailer.js'
import type { Clock } from '../../src/shared/clock.js'
import { loadEnv, type SchoolConfig } from '../../src/shared/config.js'
import type { AdminRole, Database } from '../../src/shared/schema.js'
import { ADMIN_PATH, examplePoetry, examplePrompts } from '../isolated-admin/backend.js'
import { schoolText } from './clock.js'

// The back office of the isolated school: the service's own, at the path of tests/isolated-admin, with an account of
// each role and a model that is never reached. Everything here is made up.

export { ADMIN_PATH }
const PASSWORD = 'isolated-only'
const TOTP_SECRET = base32Encode(Buffer.from('isolated-school-totp'))

/** `admin` has no row of its own: its password and code are settings of the service. */
const ACCOUNTS: { name: string; role: string; roles: AdminRole[] | null }[] = [
  { name: 'admin', role: '管理员', roles: null },
  { name: 'board', role: '创始团队', roles: ['board'] },
  { name: 'ops', role: '运营团队', roles: ['ops'] },
  { name: 'teach', role: '教学团队', roles: ['teach'] },
  { name: 'cs', role: '客服团队', roles: ['cs'] },
  { name: 'maintain', role: '维护团队', roles: ['maintain'] },
]

export async function addAccounts(db: Kysely<Database>, now: Date): Promise<void> {
  const passwordHash = hashPassword(PASSWORD)
  await db
    .insertInto('adminAccounts')
    .values(
      ACCOUNTS.flatMap(({ name, roles }) =>
        roles === null ? [] : [{ name, roles, passwordHash, totpSecret: TOTP_SECRET, createdAt: now, credentialsSetAt: now, lastLoginAt: null, disabledAt: null }],
      ),
    )
    .execute()
}

/** How to log in as each of them at `now`. */
export const accountsAt = (now: Date) => ({
  path: `${ADMIN_PATH}/`,
  accounts: ACCOUNTS.map(({ name, role }) => ({ name, role, password: PASSWORD, code: totpNow(TOTP_SECRET, now) })),
  codeChangesInSeconds: 30 - (Math.floor(now.getTime() / 1000) % 30),
})

/** What a model was asked: written down, and never sent. */
export interface AskedOfModel {
  schoolTime: string
  provider: string
  model: string
  system: string
  user: string
}

/** What the back office needs besides what `openServices` has. `asked` gets a line for each request to a model. */
export function backOffice(p: { db: Kysely<Database>; config: SchoolConfig; clock: Clock; mailer: MemoryMailer; asked: AskedOfModel[] }): Omit<AdminDeps, 'moderator' | 'switches' | 'maintenance'> {
  const { db, config, clock, mailer, asked } = p
  const providers = Object.fromEntries(
    Object.keys(config.llm.providers).map((provider) => [
      provider,
      {
        complete: async (model: string, { system, user }: { system: string; user: string }) => {
          asked.push({ schoolTime: schoolText(clock.now()), provider, model, system, user })
          throw new LlmUnavailable('The isolated school has no model')
        },
      },
    ]),
  )
  // Every setting is given here: neither a .env file nor the shell's variables are read.
  const env = loadEnv(
    {
      DATABASE_URL: 'postgres://unused',
      MAIL_TRANSPORT: 'console',
      ADMIN_PATH,
      ADMIN_PASSWORD_HASH: hashPassword(PASSWORD),
      ADMIN_TOTP_SECRET: TOTP_SECRET,
    },
    () => {},
  )
  return { db, config, clock, env, mailer, llm: createLlm({ db, config, clock, providers }), prompts: examplePrompts(), poetry: examplePoetry() }
}
