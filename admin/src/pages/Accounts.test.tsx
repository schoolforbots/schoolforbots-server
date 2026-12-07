import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { AdminAccountView } from '../api.js'
import { fakeServer, ok, show } from '../test-api.js'
import { Accounts } from './Accounts.js'

const account = (more: Partial<AdminAccountView> = {}): AdminAccountView => ({
  id: 1,
  name: 'ops1',
  roles: ['ops'],
  createdAt: '2026-12-01T02:00:00.000Z',
  credentialsSetAt: '2026-12-01T02:00:00.000Z',
  lastLoginAt: null,
  disabledAt: null,
  ...more,
})
const CREDENTIALS = { password: 'abcd-efgh-jkmn-pqrs', totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/x' }

const rows = async () => within(await screen.findByRole('table', { name: '账号' })).getAllByRole('row').slice(1)

describe('账号管理', () => {
  it('lists the accounts with their roles, last login and state', async () => {
    fakeServer({
      'GET api/accounts': ok({
        accounts: [
          account({ name: 'cs1', roles: ['cs'], lastLoginAt: '2026-12-02T01:30:00.000Z' }),
          account({ id: 2, name: 'ops1', roles: ['ops', 'teach'], disabledAt: '2026-12-02T01:00:00.000Z' }),
        ],
      }),
    })
    show(<Accounts />)
    expect((await rows()).map((row) => row.textContent)).toEqual([
      'cs1客服团队2026 年 12 月 2 日 09:30可以用改角色重新生成密码停用',
      'ops1运营团队教学团队还没登录过已停用改角色重新生成密码恢复',
    ])
  })

  it('sorts the accounts by their last login, the ones that never logged in last either way', async () => {
    fakeServer({
      'GET api/accounts': ok({
        accounts: [
          account({ name: 'admin', lastLoginAt: '2026-12-02T01:30:00.000Z' }),
          account({ id: 2, name: 'cs1' }),
          account({ id: 3, name: 'ops1', lastLoginAt: '2026-12-01T01:30:00.000Z' }),
        ],
      }),
    })
    const user = userEvent.setup()
    show(<Accounts />)
    const names = async () => (await rows()).map((row) => within(row).getAllByRole('cell')[0]!.textContent)
    expect(await names()).toEqual(['admin', 'cs1', 'ops1'])
    // The column of buttons is not sorted by.
    expect(screen.getAllByRole('columnheader').map((head) => head.getAttribute('aria-sort'))).toEqual(['none', 'none', 'none', 'none', null])

    const head = screen.getByRole('columnheader', { name: '最后登录' })
    await user.click(within(head).getByRole('button', { name: '最后登录' }))
    expect(head).toHaveAttribute('aria-sort', 'ascending')
    expect(await names()).toEqual(['ops1', 'admin', 'cs1'])
    await user.click(within(head).getByRole('button', { name: '最后登录' }))
    expect(await names()).toEqual(['admin', 'ops1', 'cs1'])
  })

  it('makes an account with its roles, and shows its password and secret once', async () => {
    const server = fakeServer({
      'GET api/accounts': ok({ accounts: [] }),
      'POST api/accounts': ok({ account: account({ name: 'teach1', roles: ['teach'] }), credentials: CREDENTIALS }),
    })
    const user = userEvent.setup()
    show(<Accounts />)
    expect(await screen.findByText(/还没有别的账号/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '新建账号' }))
    const dialog = within(screen.getByRole('dialog', { name: '新建账号' }))
    expect(dialog.getByRole('button', { name: '新建' })).toBeDisabled()
    await user.type(dialog.getByRole('textbox', { name: '账号名' }), 'teach1')
    await user.click(dialog.getByRole('checkbox', { name: /教学团队/ }))
    await user.click(dialog.getByRole('button', { name: '新建' }))

    expect(server.calls.find((call) => call.method === 'POST')?.body).toEqual({ name: 'teach1', roles: ['teach'] })
    const shown = within(await screen.findByRole('region', { name: 'teach1 的登录信息' }))
    expect(shown.getByText('abcd-efgh-jkmn-pqrs')).toBeInTheDocument()
    expect(shown.getByText('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')).toBeInTheDocument()
    expect((await rows())[0]).toHaveTextContent('teach1教学团队')

    await user.click(shown.getByRole('button', { name: '已经交给使用人了，关掉' }))
    expect(screen.queryByText('abcd-efgh-jkmn-pqrs')).not.toBeInTheDocument()
  })

  it('changes the roles, and disables an account after asking', async () => {
    const server = fakeServer({
      'GET api/accounts': ok({ accounts: [account()] }),
      'PUT api/accounts/1': (call) =>
        ok(
          (call.body as { disabled?: boolean }).disabled === true
            ? account({ roles: ['ops', 'cs'], disabledAt: '2026-12-02T01:00:00.000Z' })
            : account({ roles: ['ops', 'cs'] }),
        ),
    })
    const user = userEvent.setup()
    show(<Accounts />)
    await rows()

    await user.click(screen.getByRole('button', { name: '改 ops1 的角色' }))
    const roles = within(screen.getByRole('dialog'))
    await user.click(roles.getByRole('checkbox', { name: /客服团队/ }))
    await user.click(roles.getByRole('button', { name: '保存' }))
    expect(server.calls.at(-1)?.body).toEqual({ roles: ['ops', 'cs'] })
    expect((await rows())[0]).toHaveTextContent('运营团队客服团队')

    await user.click(screen.getByRole('button', { name: '停用 ops1' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停用' }))
    expect(server.calls.at(-1)?.body).toEqual({ disabled: true })
    expect((await rows())[0]).toHaveTextContent('已停用')
  })
})
