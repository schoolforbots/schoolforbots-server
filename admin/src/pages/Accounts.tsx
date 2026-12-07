import { useId, useState } from 'react'
import {
  ACCOUNTS_PATH,
  createAccount,
  resetCredentials,
  updateAccount,
  useLoad,
  type AdminAccountView,
  type Credentials,
  type Role,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { CELL, DataTable } from '../components/Tables.js'
import { moment } from '../labels.js'
import { ROLE_NAMES } from '../pages.js'
import { Badge, Button, Card, Checkbox, Input, PageActions, Tip } from '../ui.js'
import { useSchoolZone } from '../zone.js'

// 账号管理, the admin's alone: the accounts besides `admin`, each with its roles. A new account, or one given new
// credentials, gets a password and an authenticator secret made by the server, shown here once to be passed on; the
// server keeps only the password's hash. Disabling an account or giving it new credentials logs it out at once.

type AccountRole = Exclude<Role, 'admin'>
const ROLES: AccountRole[] = ['board', 'ops', 'teach', 'cs', 'maintain']

/** What each role may use, said beside it. */
const ROLE_SCOPE: Record<AccountRole, string> = {
  board: '只看学校里程',
  ops: '运营数据：今天、复盘、审核、花费和插件、社团数据',
  teach: '教学：排课、审课',
  cs: '查学生，只能看，和恢复每天的次数',
  maintain: '开关和维护',
}

const ROLE_TONES: Record<AccountRole, 'indigo' | 'blue' | 'green' | 'yellow' | 'gray'> = {
  board: 'indigo',
  ops: 'blue',
  teach: 'green',
  cs: 'yellow',
  maintain: 'gray',
}

function RolePicker({ value, onChange }: { value: AccountRole[]; onChange: (roles: AccountRole[]) => void }) {
  return (
    <fieldset>
      <legend className="mb-2 font-medium text-gray-900">角色</legend>
      <div className="space-y-2">
        {ROLES.map((role) => (
          <Checkbox
            key={role}
            checked={value.includes(role)}
            onChange={(event) => onChange(event.target.checked ? [...value, role] : value.filter((one) => one !== role))}
          >
            <span className="font-medium text-gray-900">{ROLE_NAMES[role]}</span>
            <span className="ml-2 text-gray-600">{ROLE_SCOPE[role]}</span>
          </Checkbox>
        ))}
      </div>
    </fieldset>
  )
}

/** The password and the secret, shown once: to be passed on to the account's owner now. */
function Shown({ name, credentials, onClose }: { name: string; credentials: Credentials; onClose: () => void }) {
  const row = (label: string, value: string) => (
    <div>
      <p className="text-xs font-semibold text-gray-600">{label}</p>
      <code className="mt-1 block rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm break-all text-gray-900 select-all">
        {value}
      </code>
    </div>
  )
  return (
    <Card title={`${name} 的登录信息`} className="border-amber-300">
      <div className="mt-4 space-y-3 text-sm">
        <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-900" role="status">
          只显示这一次，关掉就看不到了。请现在交给账号的使用人：在验证器 App 里手动添加密钥（或打开下面的链接），然后用账号名、密码和验证器上的数字登录。
        </p>
        {row('账号名', name)}
        {row('密码', credentials.password)}
        {row('验证器密钥', credentials.totpSecret)}
        {row('验证器链接', credentials.otpauthUri)}
        <Button onClick={onClose}>已经交给使用人了，关掉</Button>
      </div>
    </Card>
  )
}

type Asking =
  | { what: 'create' }
  | { what: 'roles'; account: AdminAccountView }
  | { what: 'disable' | 'enable' | 'reset'; account: AdminAccountView }

export function Accounts() {
  const zone = useSchoolZone()
  const titleId = useId()
  const nameId = useId()
  const accounts = useLoad<{ accounts: AdminAccountView[] }>(ACCOUNTS_PATH)
  const [asking, setAsking] = useState<Asking>()
  const [name, setName] = useState('')
  const [roles, setRoles] = useState<AccountRole[]>([])
  const [shown, setShown] = useState<{ name: string; credentials: Credentials }>()
  const close = () => setAsking(undefined)
  const replace = (account: AdminAccountView) => {
    const list = accounts.data?.accounts ?? []
    const others = list.filter((one) => one.id !== account.id)
    accounts.set({ accounts: [...others, account].sort((a, b) => a.name.localeCompare(b.name)) })
  }

  let body
  if (accounts.data === undefined) {
    body =
      accounts.error === undefined ? <Loading what="账号" /> : <Failed what="账号" reason={accounts.error.message} retry={accounts.reload} />
  } else if (accounts.data.accounts.length === 0) {
    body = <Empty why="除了 admin 还没有别的账号。用页头的按钮建一个，比如 ops1、teach1、cs1。" />
  } else {
    body = (
      <DataTable caption="账号" quietCaption head={[{ label: '账号', fit: true, sort: 'text' }, { label: '角色', sort: 'text' }, { label: '最后登录', fit: true, sort: 'time' }, { label: '状态', fit: true, sort: 'text' }, { label: '', clamp: false }]} wide>
        {accounts.data.accounts.map((account) => (
          <tr key={account.id}>
            <td className={`${CELL} font-semibold whitespace-nowrap text-gray-900`}>{account.name}</td>
            <td className={CELL}>
              <span className="flex flex-wrap gap-1.5">
                {account.roles.map((role) => (
                  <Badge key={role} tone={ROLE_TONES[role]}>
                    {ROLE_NAMES[role]}
                  </Badge>
                ))}
              </span>
            </td>
            <td className={`${CELL} whitespace-nowrap`} data-sort={account.lastLoginAt}>{account.lastLoginAt === null ? '还没登录过' : moment(account.lastLoginAt, zone)}</td>
            <td className={`${CELL} whitespace-nowrap`}>
              {account.disabledAt === null ? <Badge tone="green">可以用</Badge> : <Badge tone="gray">已停用</Badge>}
            </td>
            <td className={`${CELL} text-right`}>
              <span className="inline-flex flex-wrap justify-end gap-2">
                <Button size="small" onClick={() => setAsking({ what: 'roles', account })} aria-label={`改 ${account.name} 的角色`}>
                  改角色
                </Button>
                <Button size="small" onClick={() => setAsking({ what: 'reset', account })} aria-label={`给 ${account.name} 重新生成密码和验证器`}>
                  重新生成密码
                </Button>
                {account.disabledAt === null ? (
                  <Button type="danger" size="small" onClick={() => setAsking({ what: 'disable', account })} aria-label={`停用 ${account.name}`}>
                    停用
                  </Button>
                ) : (
                  <Button size="small" onClick={() => setAsking({ what: 'enable', account })} aria-label={`恢复 ${account.name}`}>
                    恢复
                  </Button>
                )}
              </span>
            </td>
          </tr>
        ))}
      </DataTable>
    )
  }

  return (
    <div className="space-y-6">
      <PageActions>
        <Button
          type="primary"
          onClick={() => {
            setName('')
            setRoles([])
            setAsking({ what: 'create' })
          }}
        >
          新建账号
        </Button>
      </PageActions>
      {shown !== undefined && <Shown name={shown.name} credentials={shown.credentials} onClose={() => setShown(undefined)} />}
      <Card
        title={
          <span className="inline-flex items-center gap-2">
            账号
            <Tip about="账号">admin 是管理员自己的账号，密码和验证器在服务器的配置里，这里不列。其它账号只能用自己角色的页面。</Tip>
          </span>
        }
        titleId={titleId}
      >
        <div className="mt-4">{body}</div>
      </Card>
      {asking?.what === 'create' && (
        <Confirm
          title="新建账号"
          confirm="新建"
          busy="正在新建"
          cancel="不建了"
          canConfirm={name.trim() !== '' && roles.length > 0}
          onConfirm={async () => {
            const made = await createAccount(name.trim(), roles)
            replace(made.account)
            setShown({ name: made.account.name, credentials: made.credentials })
            close()
          }}
          onCancel={close}
        >
          <div>
            <label htmlFor={nameId} className="mb-1 block font-medium text-gray-900">
              账号名
            </label>
            <Input id={nameId} value={name} maxLength={32} placeholder="例如 ops1" autoCapitalize="none" onChange={(event) => setName(event.target.value)} />
            <p className="mt-1 text-xs text-gray-600">小写字母和数字，字母开头。建好后会显示一次密码和验证器密钥。</p>
          </div>
          <RolePicker value={roles} onChange={setRoles} />
        </Confirm>
      )}
      {asking?.what === 'roles' && (
        <RolesDialog account={asking.account} onDone={(account) => (replace(account), close())} onCancel={close} />
      )}
      {asking?.what === 'reset' && (
        <Confirm
          title={`给 ${asking.account.name} 重新生成密码和验证器`}
          confirm="重新生成"
          busy="正在生成"
          cancel="不改了"
          danger
          onConfirm={async () => {
            const made = await resetCredentials(asking.account.id)
            replace(made.account)
            setShown({ name: made.account.name, credentials: made.credentials })
            close()
          }}
          onCancel={close}
        >
          <p>旧密码和旧验证器马上失效，这个账号现在登录着的地方会被退出。新的只显示一次。</p>
        </Confirm>
      )}
      {(asking?.what === 'disable' || asking?.what === 'enable') && (
        <Confirm
          title={`${asking.what === 'disable' ? '停用' : '恢复'} ${asking.account.name}`}
          confirm={asking.what === 'disable' ? '停用' : '恢复'}
          busy="正在保存"
          cancel="不改了"
          danger={asking.what === 'disable'}
          onConfirm={async () => {
            replace(await updateAccount(asking.account.id, { disabled: asking.what === 'disable' }))
            close()
          }}
          onCancel={close}
        >
          <p>
            {asking.what === 'disable'
              ? '停用后这个账号马上被退出，也登录不了；它做过的事还留着它的名字。'
              : '恢复后可以用原来的密码和验证器登录。'}
          </p>
        </Confirm>
      )}
    </div>
  )
}

function RolesDialog({
  account,
  onDone,
  onCancel,
}: {
  account: AdminAccountView
  onDone: (account: AdminAccountView) => void
  onCancel: () => void
}) {
  const [roles, setRoles] = useState<AccountRole[]>(account.roles)
  return (
    <Confirm
      title={`改 ${account.name} 的角色`}
      confirm="保存"
      busy="正在保存"
      cancel="不改了"
      canConfirm={roles.length > 0}
      onConfirm={async () => onDone(await updateAccount(account.id, { roles }))}
      onCancel={onCancel}
    >
      <p>改完马上生效，不用重新登录。</p>
      <RolePicker value={roles} onChange={setRoles} />
    </Confirm>
  )
}
