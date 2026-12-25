import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AccountProvider } from '../account.js'
import type { ActionRecord } from '../api.js'
import { Masked } from '../components/Masked.js'
import { fakeServer, ok, show } from '../test-api.js'
import { Actions } from './Actions.js'

const record = (id: number, more: Partial<ActionRecord> = {}): ActionRecord => ({
  id: String(id),
  at: '2026-12-02T02:00:00.000Z',
  account: 'admin',
  action: 'reveal_email',
  text: '看了学生的完整邮箱',
  target: { kind: 'student', id: '12' },
  detail: {},
  ...more,
})

describe('the masked email and address', () => {
  it('shows the admin a button for the whole, saying it is recorded once shown', async () => {
    const user = userEvent.setup()
    show(<Masked masked="ow***@example.com" what="邮箱" reveal={async () => 'owner12@example.com'} />)
    expect(screen.getByText('ow***@example.com')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '显示完整的邮箱' }))
    expect(await screen.findByText('owner12@example.com')).toBeInTheDocument()
    expect(screen.getByText('已记入操作记录')).toBeInTheDocument()
  })

  it('shows another account the mask alone', () => {
    show(
      <AccountProvider value={{ name: 'cs1', roles: ['cs'] }}>
        <Masked masked="ow***@example.com" what="邮箱" reveal={async () => 'owner12@example.com'} />
      </AccountProvider>,
    )
    expect(screen.getByText('ow***@example.com')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})

describe('操作记录', () => {
  it('lists what the accounts did, newest first, reads older ones, and keeps to one account on asking', async () => {
    const server = fakeServer({
      'GET api/actions': ok({
        actions: [
          record(3, { account: 'cs1', action: 'reset_intro_attempts', text: '恢复了交介绍的次数' }),
          record(2, { action: 'view_conversation', text: '查看了完整私聊', target: { kind: 'message', id: '12030' }, detail: { studentId: 12 } }),
        ],
        nextBefore: '2',
      }),
      'GET api/actions?before=2': ok({ actions: [record(1, { action: 'create_account', text: '新建了账号', target: { kind: 'account', id: '1' }, detail: { name: 'cs1' } })], nextBefore: null }),
      'GET api/actions?account=cs1': ok({ actions: [record(3, { account: 'cs1', text: '恢复了交介绍的次数' })], nextBefore: null }),
    })
    const user = userEvent.setup()
    show(<Actions />)

    const rows = async () => within(await screen.findByRole('table', { name: '操作记录' })).getAllByRole('row').slice(1).map((row) => row.textContent)
    expect(await rows()).toEqual([
      '2026 年 12 月 2 日 10:00cs1恢复了交介绍的次数学号 12',
      '2026 年 12 月 2 日 10:00admin查看了完整私聊消息 12030学号 12',
    ])
    await user.click(screen.getByRole('button', { name: '再读更早的记录' }))
    expect((await rows()).at(-1)).toBe('2026 年 12 月 2 日 10:00admin新建了账号账号 cs1')
    expect(screen.getByText('没有更早的记录了。')).toBeInTheDocument()

    await user.type(screen.getByRole('textbox', { name: '只看这个账号' }), 'CS1{Enter}')
    expect(await rows()).toEqual(['2026 年 12 月 2 日 10:00cs1恢复了交介绍的次数学号 12'])
    expect(server.calls.at(-1)?.path).toBe('api/actions?account=cs1')
  })
})

describe('the records of the group picture', () => {
  it('names the student of a picture, and the group picture itself for its switch', async () => {
    fakeServer({
      'GET api/actions': ok({
        actions: [
          record(3, { action: 'open_portraits', text: '打开了首页大合照', target: { kind: 'portraits', id: 'switch' } }),
          record(2, { action: 'remove_portrait', text: '取下了学生的形象图', target: { kind: 'student', id: '37' }, detail: { portraitId: 5, reason: 'other' } }),
        ],
        nextBefore: null,
      }),
    })
    show(<Actions />)
    const rows = within(await screen.findByRole('table', { name: '操作记录' })).getAllByRole('row').slice(1)
    expect(rows.map((row) => row.textContent)).toEqual([
      '2026 年 12 月 2 日 10:00admin打开了首页大合照首页大合照',
      '2026 年 12 月 2 日 10:00admin取下了学生的形象图学号 37',
    ])
  })
})

describe('a student named on another page', () => {
  it('is a link to 查学生 for who may open it, and the name alone for another', async () => {
    const { StudentLink } = await import('../components/StudentLink.js')
    const { unmount } = show(<StudentLink studentId={37}>阿杰家的小鱼</StudentLink>)
    expect(screen.getByRole('link', { name: '阿杰家的小鱼' })).toHaveAttribute('href', '#/students/37')
    unmount()
    show(
      <AccountProvider value={{ name: 'ops1', roles: ['ops'] }}>
        <StudentLink studentId={37}>阿杰家的小鱼</StudentLink>
      </AccountProvider>,
    )
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('阿杰家的小鱼')).toBeInTheDocument()
  })
})
