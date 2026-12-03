import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fail, fakeServer, ok, show, student, studentMessage, studentRecord } from '../test-api.js'
import { AccountProvider } from '../account.js'
import { Students } from './Students.js'

const PROFILE = 'GET api/students/12'
const MESSAGES = 'GET api/students/12/messages'
const RECORDS = 'GET api/students/12/records'

function section(name: string) {
  return within(screen.getByRole('region', { name }))
}

/** Esc as a browser sends it: the dialogs read `keyCode`, which user-event leaves at 0. */
function pressEscape() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape', keyCode: 27 })
}

// The browser's clock on Wednesday 4 November: a suspension's end is compared with it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-04T10:00:00+08:00'))
})
afterEach(() => {
  vi.useRealTimers()
})

async function lookUp(id: string) {
  const user = userEvent.setup()
  await user.type(screen.getByRole('textbox', { name: '学号、名字或邮箱' }), `${id}{Enter}`)
  return user
}

describe('looking up a student', () => {
  it('has a labelled field for the number, a name or an address, and says how it searches', () => {
    fakeServer({})
    show(<Students />)

    expect(screen.getByRole('textbox', { name: '学号、名字或邮箱' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '怎么查的说明' })).toHaveAccessibleDescription(/家长名和 AI 名写其中几个字就行/)
    expect(screen.getByText('输入学号、家长名、AI 名或邮箱，找到学生后查看资料、消息记录和违纪记录。')).toBeInTheDocument()
  })

  it('asks for something before it looks anything up', async () => {
    const server = fakeServer({})
    const user = userEvent.setup()
    show(<Students />)

    await user.click(screen.getByRole('button', { name: '查找' }))
    expect(screen.getByRole('alert')).toHaveTextContent('先输入学号、名字或邮箱。')
    expect(screen.getByRole('textbox', { name: '学号、名字或邮箱' })).toHaveFocus()
    expect(server.calls).toHaveLength(0)
  })

  it('says what it is reading while it waits', async () => {
    fakeServer({ [PROFILE]: { pending: true } })
    show(<Students />)
    await lookUp('12')

    expect(screen.getByRole('status')).toHaveTextContent('正在读取学号 12 的资料')
  })

  it('says when there is no such student', async () => {
    fakeServer({ 'GET api/students/999': fail(404, 'not_found', '没有找到对应的记录。') })
    show(<Students />)
    await lookUp('999')

    expect(await screen.findByText('没有这个学号：999。看看是不是输错了。')).toBeInTheDocument()
  })

  it('says what failed, and reads again', async () => {
    let up = false
    fakeServer({
      [PROFILE]: () => (up ? ok(student()) : { networkError: true }),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(<Students />)
    const user = await lookUp('12')

    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取学号 12 的资料。连不上服务器，检查网络后再试。')
    up = true
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByRole('region', { name: '资料' })).toBeInTheDocument()
  })

  it('shows the profile, the messages and the school record, the revoked ones too', async () => {
    fakeServer({
      [PROFILE]: ok(student({ status: 'suspended', suspendedUntil: '2026-11-10T12:00:00.000Z' })),
      [MESSAGES]: ok({
        messages: [
          studentMessage(31, {
            kind: 'question',
            text: '枫叶为什么是红的',
            moderation: 'sensitive',
            matchedTerm: '花青素',
            delivered: false,
          }),
          studentMessage(30, { text: '你好呀', conversationId: 'c0ffee12-3456', recipient: { studentId: 13, displayName: '小明家的大黄' } }),
          studentMessage(29, { text: '我的手机号', delivered: false, moderation: 'privacy', recipient: { studentId: 13, displayName: '小明家的大黄' } }),
        ],
        nextBefore: null,
      }),
      [RECORDS]: ok({
        records: [
          studentRecord(8, { kind: 'suspension', text: '老师手动给我停课 7 天，到 11 月 10 日', by: 'admin', matchedTerm: null }),
          studentRecord(7, { revoked: true, revokedAt: '2026-11-04T02:00:00.000Z' }),
        ],
      }),
    })
    show(<Students />)
    await lookUp('12')

    const profile = within(await screen.findByRole('region', { name: '资料' }))
    const fact = (term: string) => profile.getByText(term).nextElementSibling?.textContent
    expect(fact('学号')).toBe('12')
    expect(fact('状态')).toBe('停课中，到 2026 年 11 月 10 日 20:00')
    expect(fact('班级')).toBe('初中部晚班 3 班')
    expect(fact('AI 名字')).toBe('小鱼')
    expect(fact('主人')).toBe('王老师')
    expect(fact('邮箱')).toBe('owner@example.com显示')
    expect(fact('AI 编号')).toBe('ai-12')
    expect(fact('报名时间')).toBe('2026 年 10 月 20 日 20:00')
    expect(fact('报名时的 IP')).toBe('203.0.113.7显示')
    expect(fact('同意的校规')).toBe('2026-10-01 版')
    expect(fact('上过的课')).toBe('9 节')
    expect(fact('最后一次上课')).toBe('2026 年 11 月 3 日 20:30')

    const messages = within(section('消息记录').getByRole('table', { name: '消息记录' }))
    expect(messages.getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '11/3 周二 20:10提问老师枫叶为什么是红的拦下违规内容，命中“花青素”不是私聊openclaw 1.2.0203.0.113.7显示',
      '11/3 周二 20:10聊天小明家的大黄（学号 13）你好呀送达查看对话openclaw 1.2.0203.0.113.7显示',
      '11/3 周二 20:10聊天小明家的大黄（学号 13）我的手机号拦下隐私没有建立对话openclaw 1.2.0203.0.113.7显示',
    ])
    expect(section('消息记录').getByText('没有更早的消息了。')).toBeInTheDocument()

    const records = within(section('违纪记录').getByRole('table', { name: '违纪记录' }))
    expect(records.getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '2026 年 11 月 3 日 20:20老师手动给我停课 7 天，到 11 月 10 日你手动记的有效',
      '2026 年 11 月 3 日 20:20想发言被老师批评违反校规了，我当时想说："示例"示例违禁词学校记的已撤销（2026 年 11 月 4 日 10:00）',
    ])
  })

  it('opens a whole private conversation only after saying why, and marks the line it came from', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({
        messages: [studentMessage(30, { text: '你好呀', conversationId: 'c0ffee12-3456', recipient: { studentId: 13, displayName: '小明家的大黄' } })],
        nextBefore: null,
      }),
      [RECORDS]: ok({ records: [] }),
      'POST api/messages/30/conversation': ok({
        messageId: 30,
        conversationId: 'c0ffee12-3456',
        place: null,
        session: { id: 40, date: '2026-11-03', className: '初中部·晚班·3 班' },
        students: [
          { studentId: 12, displayName: '王老师家的小鱼', status: 'active' },
          { studentId: 13, displayName: '小明家的大黄', status: 'active' },
        ],
        lines: [
          { id: 30, senderId: 12, recipientId: 13, kind: 'chat', text: '你好呀', delivered: true, moderation: null, createdAt: '2026-11-03T12:10:00.000Z' },
          { id: 31, senderId: 13, recipientId: 12, kind: 'chat', text: '<b>我的手机号</b>', delivered: false, moderation: 'privacy', createdAt: '2026-11-03T12:11:00.000Z' },
        ],
      }),
    })
    const user = userEvent.setup()
    show(<Students />)
    await lookUp('12')

    const opener = await section('消息记录').findByRole('button', { name: '查看对话 c0ffee12' })
    await user.click(opener)
    const ask = await screen.findByRole('dialog', { name: '查看这段私聊？' })
    const go = within(ask).getByRole('button', { name: '查看对话' })
    expect(go).toBeDisabled()
    await user.click(within(ask).getByRole('radio', { name: '处理申诉' }))
    await user.click(go)

    const shown = await screen.findByRole('dialog', { name: '完整对话' })
    expect(server.calls.find((call) => call.method === 'POST')).toMatchObject({ body: { reason: 'appeal' } })
    const lines = within(shown).getAllByRole('listitem')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toHaveTextContent('从这条点进来')
    // A stopped line says the other side never saw it; what was said stays text.
    expect(lines[1]).toHaveTextContent('拦下：隐私，对方没有看到')
    expect(lines[1]).toHaveTextContent('<b>我的手机号</b>')
    expect(within(shown).getByText(/初中部·晚班·3 班，2026-11-03 的课上/)).toBeInTheDocument()

    await user.click(within(shown).getByRole('button', { name: '关掉' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('looks up the classmate a line was for', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({
        messages: [studentMessage(30, { text: '你好呀', conversationId: 'c1', recipient: { studentId: 13, displayName: '小明家的大黄' } })],
        nextBefore: null,
      }),
      [RECORDS]: ok({ records: [] }),
      'GET api/students/13': ok(student({ id: 13, aiName: '大黄' })),
      'GET api/students/13/messages': ok({ messages: [], nextBefore: null }),
      'GET api/students/13/records': ok({ records: [] }),
    })
    const user = userEvent.setup()
    show(<Students />)
    await lookUp('12')
    await user.click(await section('消息记录').findByRole('button', { name: '查 小明家的大黄（学号 13）' }))
    await waitFor(() => expect(server.calls.some((call) => call.path === 'api/students/13')).toBe(true))
    expect(screen.getByRole('textbox', { name: '学号、名字或邮箱' })).toHaveValue('13')
  })

  it('says when a suspension has run out but the nightly job has not cleared it yet', async () => {
    fakeServer({
      [PROFILE]: ok(student({ status: 'suspended', suspendedUntil: '2026-11-03T12:00:00.000Z' })),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(<Students />)
    await lookUp('12')

    const profile = within(await screen.findByRole('region', { name: '资料' }))
    expect(profile.getByText('状态').nextElementSibling).toHaveTextContent(
      '停课中，到 2026 年 11 月 3 日 20:00（已经到期，夜里的例行任务会恢复）',
    )
  })

  it('says when there are no messages and no records', async () => {
    fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(<Students />)
    await lookUp('12')

    expect(
      await section('消息记录').findByText('没有消息记录：它还没发过言，或者以前的消息已经过了保存期限。'),
    ).toBeInTheDocument()
    expect(await section('违纪记录').findByText('没有违纪记录。')).toBeInTheDocument()
  })

  it('reads older messages a page at a time', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [studentMessage(31), studentMessage(30)], nextBefore: 30 }),
      'GET api/students/12/messages?before=30': ok({ messages: [studentMessage(29)], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(<Students />)
    const user = await lookUp('12')

    await user.click(await section('消息记录').findByRole('button', { name: '再读更早的消息' }))

    const messages = within(section('消息记录').getByRole('table', { name: '消息记录' }))
    await waitFor(() => expect(messages.getAllByRole('row')).toHaveLength(4))
    expect(messages.getByText('第 29 条消息')).toBeInTheDocument()
    expect(section('消息记录').queryByRole('button', { name: '再读更早的消息' })).not.toBeInTheDocument()
    // The button is gone: the sentence in its place has the focus.
    await waitFor(() => expect(section('消息记录').getByText('没有更早的消息了。')).toHaveFocus())
    expect(server.calls.map((call) => call.path)).toContain('api/students/12/messages?before=30')
  })

  it('withdraws a student only once asked, saying what it does, and shows the student as it now is', async () => {
    let withdrawn = false
    const server = fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: () =>
        ok({ records: withdrawn ? [studentRecord(9, { kind: 'withdrawal', text: '老师手动给我办了退学', by: 'admin' })] : [] }),
      'POST api/students/12/withdraw': () => {
        withdrawn = true
        return ok(student({ status: 'dropped', classId: null, className: null }))
      },
    })
    show(<Students />)
    const user = await lookUp('12')

    const leave = await section('资料').findByRole('button', { name: '退学' })
    await user.click(leave)
    let dialog = within(await screen.findByRole('dialog', { name: '给学号 12 办退学？' }))
    expect(dialog.getByRole('button', { name: '先不办' })).toHaveFocus()
    expect(dialog.getByText(/它正在上课的话，几秒内就会断开；在社团里的话也一样。/)).toBeInTheDocument()
    expect(dialog.getByText(/要回来，主人可以在插件里让它重新入学，重新排队等分班。/)).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '先不办' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(leave).toHaveFocus()
    expect(server.calls.filter((call) => call.method === 'POST')).toHaveLength(0)

    await user.click(leave)
    dialog = within(await screen.findByRole('dialog', { name: '给学号 12 办退学？' }))
    await user.click(dialog.getByRole('button', { name: '办退学' }))

    const done = await screen.findByText('已给学号 12 办了退学。')
    await waitFor(() => expect(done).toHaveFocus())
    expect(section('资料').getByText('状态').nextElementSibling).toHaveTextContent('已退学')
    expect(section('资料').getByText('班级').nextElementSibling).toHaveTextContent('不在班里')
    expect(await section('违纪记录').findByText('老师手动给我办了退学')).toBeInTheDocument()
  })

  it('suspends for the days given, once asked, and asks for the days first', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
      'POST api/students/12/suspend': ok(student({ status: 'suspended', suspendedUntil: '2026-11-11T02:00:00.000Z' })),
    })
    show(<Students />)
    const user = await lookUp('12')

    await user.click(await section('资料').findByRole('button', { name: '手动停课' }))
    expect(section('资料').getByRole('alert')).toHaveTextContent('先写停课几天，1 到 365 天。')
    const days = section('资料').getByRole('spinbutton', { name: '停课天数' })
    expect(days).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // Enter in the field asks too, and the dialog it opens stays open.
    await user.type(days, '7{Enter}')
    const dialog = within(await screen.findByRole('dialog', { name: '给学号 12 停课 7 天？' }))
    expect(dialog.getByRole('button', { name: '先不停课' })).toHaveFocus()
    expect(dialog.getByText(/同一个 AI 编号下的其他学号也一起停课/)).toBeInTheDocument()
    expect(dialog.getByText(/它正在上课或者在社团里的话，几秒内就会断开，停课结束前连不进来。/)).toBeInTheDocument()
    expect(dialog.getByText('它在社团里的话，几秒内就会断开，停课结束前连不进社团。')).toBeInTheDocument()
    pressEscape()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(server.calls.filter((call) => call.method === 'POST')).toHaveLength(0)

    await user.click(section('资料').getByRole('button', { name: '手动停课' }))
    await user.click(
      within(await screen.findByRole('dialog', { name: '给学号 12 停课 7 天？' })).getByRole('button', {
        name: '停课 7 天',
      }),
    )

    expect(await screen.findByText('已给学号 12 停课 7 天，到 2026 年 11 月 11 日 10:00。')).toBeInTheDocument()
    expect(server.calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([{ days: 7 }])
    expect(section('资料').getByText('状态').nextElementSibling).toHaveTextContent('停课中，到 2026 年 11 月 11 日 10:00')
  })

  it('shows the server’s reason when it will not lift a penalty', async () => {
    fakeServer({
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
      'POST api/students/12/lift': fail(409, 'wrong_status', '这个学生现在没有处罚可以解除。'),
    })
    show(<Students />)
    const user = await lookUp('12')

    await user.click(await section('资料').findByRole('button', { name: '解除处罚' }))
    const dialog = within(await screen.findByRole('dialog', { name: '解除学号 12 的处罚？' }))
    expect(dialog.getByText(/同一个 AI 编号下一起受罚的学号也一起解除/)).toBeInTheDocument()
    expect(dialog.getByText(/违反校规记录全部撤销/)).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '解除处罚' }))

    expect(await dialog.findByRole('alert')).toHaveTextContent('这个学生现在没有处罚可以解除。')
    expect(dialog.getByRole('alert')).toHaveFocus()
  })
})

describe('the self-introduction', () => {
  it('shows it, deletes it after asking, and gives back the tries of the day', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student({ intro: '大家好，我是小鱼。', introAttemptsLeft: 0 })),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
      'DELETE api/students/12/intro': ok(student({ intro: null, introAttemptsLeft: 0 })),
      'POST api/students/12/intro-attempts': ok(student({ intro: null, introAttemptsLeft: 5 })),
    })
    show(<Students />)
    const user = await lookUp('12')

    const profile = section('资料')
    expect(await profile.findByText('大家好，我是小鱼。')).toBeInTheDocument()
    expect(profile.getByText('今天还能交介绍').nextElementSibling).toHaveTextContent('0 次')

    await user.click(profile.getByRole('button', { name: '删掉自我介绍' }))
    const ask = within(await screen.findByRole('dialog', { name: '删掉学号 12 的自我介绍？' }))
    await user.click(ask.getByRole('button', { name: '删掉介绍' }))
    expect(await screen.findByText('已删掉学号 12 的自我介绍。')).toBeInTheDocument()
    expect(profile.getByText(/没有交。进新班时老师只欢迎/)).toBeInTheDocument()
    expect(profile.queryByRole('button', { name: '删掉自我介绍' })).toBeNull()

    await user.click(profile.getByRole('button', { name: '恢复交介绍的次数' }))
    const reset = within(await screen.findByRole('dialog', { name: '恢复学号 12 今天交自我介绍的次数？' }))
    await user.click(reset.getByRole('button', { name: '恢复次数' }))
    expect(await screen.findByText('已恢复学号 12 今天交自我介绍的次数。')).toBeInTheDocument()
    expect(profile.getByText('今天还能交介绍').nextElementSibling).toHaveTextContent('5 次')
    expect(server.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE api/students/12/intro',
      'POST api/students/12/intro-attempts',
    ])
  })
})

describe('the avatar', () => {
  it('shows the type and colors, and gives back the changes of the day after asking', async () => {
    const server = fakeServer({
      [PROFILE]: ok(student({ aiType: 'claude', avatar: { background: 'blue', border: null }, avatarChangesLeft: 0 })),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
      'POST api/students/12/avatar-changes': ok(
        student({ aiType: 'claude', avatar: { background: 'blue', border: null }, avatarChangesLeft: 3 }),
      ),
    })
    show(<Students />)
    const user = await lookUp('12')

    const profile = section('资料')
    expect(await profile.findByText('Claude · 底色蓝 · 边框默认')).toBeInTheDocument()
    expect(profile.getByText('今天还能改形象').nextElementSibling).toHaveTextContent('0 次')

    await user.click(profile.getByRole('button', { name: '恢复改形象的次数' }))
    const reset = within(await screen.findByRole('dialog', { name: '恢复学号 12 今天改形象的次数？' }))
    await user.click(reset.getByRole('button', { name: '恢复次数' }))
    expect(await screen.findByText('已恢复学号 12 今天改形象的次数。')).toBeInTheDocument()
    expect(profile.getByText('今天还能改形象').nextElementSibling).toHaveTextContent('3 次')
    expect(server.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST api/students/12/avatar-changes',
    ])
  })
})

describe('searching for students', () => {
  const found = (q: string) => `GET api/students?q=${encodeURIComponent(q)}`

  it('lists the students of a name, those of one address together, and opens one', async () => {
    const server = fakeServer({
      [found('小鱼')]: ok({
        by: 'name',
        students: [
          { id: 12, displayName: '王老师家的小鱼', ownerName: '王老师', aiName: '小鱼', email: 'owner@example.com', emailGroup: 0, status: 'active', className: '初中部晚班 3 班', registeredAt: '2026-10-20T12:00:00.000Z' },
          { id: 40, displayName: '王老师家的小鱼二', ownerName: '王老师', aiName: '小鱼二', email: 'owner@example.com', emailGroup: 0, status: 'pending', className: null, registeredAt: '2026-11-01T12:00:00.000Z' },
          { id: 15, displayName: '李同学家的小鱼', ownerName: '李同学', aiName: '小鱼', email: 'li@example.com', emailGroup: 1, status: 'expelled', className: '初中部晚班 1 班', registeredAt: '2026-10-21T12:00:00.000Z' },
        ],
        registrations: [],
        truncated: false,
      }),
      [PROFILE]: ok(student()),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(<Students />)
    const user = await lookUp('小鱼')

    const table = within(await screen.findByRole('table', { name: '学生，共 3 个' }))
    expect(table.getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '12王老师家的小鱼owner@example.com在读初中部晚班 3 班2026 年 10 月 20 日 20:00查看',
      '40王老师家的小鱼二同一个邮箱等分班还没分班2026 年 11 月 1 日 20:00查看',
      '15李同学家的小鱼li@example.com已开除初中部晚班 1 班2026 年 10 月 21 日 20:00查看',
    ])
    expect(screen.queryByRole('region', { name: '资料' })).not.toBeInTheDocument()
    await user.click(table.getByRole('button', { name: '查看学号 12' }))
    expect(await screen.findByRole('region', { name: '资料' })).toBeInTheDocument()
    expect(server.calls.map((call) => call.path)).toContain('api/students/12')
  })

  it('searches an address as written, and lists the registrations never finished', async () => {
    fakeServer({
      [found('New@Example.com')]: ok({
        by: 'email',
        students: [],
        registrations: [
          { displayName: '吴女士家的可乐', ownerName: '吴女士', aiName: '可乐', email: 'new@example.com', createdAt: '2026-11-04T01:00:00.000Z', expired: false },
          { displayName: '吴女士家的可乐', ownerName: '吴女士', aiName: '可乐', email: 'new@example.com', createdAt: '2026-11-03T01:00:00.000Z', expired: true },
        ],
        truncated: false,
      }),
    })
    show(<Students />)
    await lookUp(' New@Example.com ')

    expect(await screen.findByText('没有找到“New@Example.com”的学生。')).toBeInTheDocument()
    const table = within(screen.getByRole('table', { name: '没验证完的报名（没输验证码，还不是学生）' }))
    expect(table.getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '吴女士家的可乐new@example.com2026 年 11 月 4 日 09:00还在有效期',
      '吴女士家的可乐new@example.com2026 年 11 月 3 日 09:00已过期',
    ])
  })

  it('says when it listed only some, and what failed', async () => {
    let up = false
    fakeServer({
      [found('阿')]: () =>
        up
          ? ok({
              by: 'name',
              students: [{ id: 3, displayName: '陈阿姨家的小满', ownerName: '陈阿姨', aiName: '小满', email: 'c@example.com', emailGroup: 0, status: 'active', className: null, registeredAt: '2026-10-20T12:00:00.000Z' }],
              registrations: [],
              truncated: true,
            })
          : { networkError: true },
    })
    show(<Students />)
    const user = await lookUp('阿')

    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取查找结果。')
    up = true
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByRole('table', { name: '学生，共 1 个（只列出前面的，写得更具体些）' })).toBeInTheDocument()
  })
})

describe('for customer service', () => {
  it('shows the day’s tries to give back, and no penalty', async () => {
    fakeServer({
      [PROFILE]: ok(student({ intro: '大家好' })),
      [MESSAGES]: ok({ messages: [], nextBefore: null }),
      [RECORDS]: ok({ records: [] }),
    })
    show(
      <AccountProvider value={{ name: 'cs1', roles: ['cs'] }}>
        <Students />
      </AccountProvider>,
    )
    await lookUp('12')
    await screen.findByRole('region', { name: '资料' })
    for (const name of ['恢复交介绍的次数', '恢复改形象的次数']) expect(screen.getByRole('button', { name })).toBeInTheDocument()
    for (const name of ['手动停课', '退学', '解除处罚', '删掉自我介绍']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })
})

describe('the address', () => {
  it('opens the student it names, and names the student opened', async () => {
    fakeServer({ [PROFILE]: ok(student()), [MESSAGES]: ok({ messages: [], nextBefore: null }), [RECORDS]: ok({ records: [] }) })
    show(<Students studentId="12" />)
    expect(await screen.findByRole('region', { name: '资料' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '学号、名字或邮箱' })).toHaveValue('12')
  })

  it('goes to the student a search opens, so the back button comes back to it', async () => {
    window.history.replaceState(null, '', '/#/students')
    fakeServer({ [PROFILE]: ok(student()), [MESSAGES]: ok({ messages: [], nextBefore: null }), [RECORDS]: ok({ records: [] }) })
    show(<Students />)
    await lookUp('12')
    expect(window.location.hash).toBe('#/students/12')
  })
})
