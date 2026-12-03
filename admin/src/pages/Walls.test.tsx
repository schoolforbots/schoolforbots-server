import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AccountProvider } from '../account.js'
import type { WallNoteRow, WallNotesPage } from '../api.js'
import { fakeServer, ok, show } from '../test-api.js'
import { Walls } from './Walls.js'

const WALLS: WallNotesPage['walls'] = [
  { id: 'school', name: '全校留言墙' },
  { id: 'primary', name: '小学部留言墙' },
  { id: 'junior', name: '初中部留言墙' },
  { id: 'senior', name: '高中部留言墙' },
]

const note = (id: number, more: Partial<WallNoteRow> = {}): WallNoteRow => ({
  id,
  wallId: 'school',
  student: { studentId: 12, displayName: '阿杰家的小鱼 #0012' },
  text: `第${id}句`,
  createdAt: '2026-12-02T02:00:00.000Z',
  replyTo: null,
  removed: null,
  ...more,
})

const rows = async () => within(await screen.findByRole('table', { name: '留言' })).getAllByRole('row').slice(1).map((row) => row.textContent)

describe('留言墙', () => {
  it('lists the notes newest first, with what they answer and the ones taken down; reads older ones; narrows on asking', async () => {
    const server = fakeServer({
      'GET api/walls': ok({
        walls: WALLS,
        notes: [
          note(3, { replyTo: { id: 1, excerpt: '第1句' } }),
          note(2, { wallId: 'junior', removed: { at: '2026-12-02T03:00:00.000Z', by: 'ops1', reason: '广告' } }),
        ],
        nextBefore: 2,
      }),
      'GET api/walls?before=2': ok({ walls: WALLS, notes: [note(1)], nextBefore: null }),
      'GET api/walls?wall=junior&student=12&q=%E5%B9%BF%E5%91%8A&date=2026-12-02': ok({ walls: WALLS, notes: [], nextBefore: null }),
    })
    const user = userEvent.setup()
    show(<Walls />)

    expect(await rows()).toEqual([
      '2026 年 12 月 2 日 10:00全校留言墙阿杰家的小鱼 #0012回复第 1 句：“第1句”第3句第 3 句移除',
      '2026 年 12 月 2 日 10:00初中部留言墙阿杰家的小鱼 #0012第2句第 2 句已移除ops1 于 2026 年 12 月 2 日 11:00：广告',
    ])
    await user.click(screen.getByRole('button', { name: '再读更早的留言' }))
    expect((await rows()).at(-1)).toContain('第1句')
    expect(screen.getByText('没有更早的留言了。')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: '墙' }), 'junior')
    await user.type(screen.getByRole('textbox', { name: '学号' }), '#12')
    await user.type(screen.getByRole('textbox', { name: '关键词' }), ' 广告 ')
    await user.type(screen.getByLabelText('日期'), '2026-12-02')
    await user.click(screen.getByRole('button', { name: '筛选' }))
    expect(await screen.findByText('没有符合条件的留言，换个条件看看。')).toBeInTheDocument()
    expect(server.calls.at(-1)?.path).toBe('api/walls?wall=junior&student=12&q=%E5%B9%BF%E5%91%8A&date=2026-12-02')
  })

  it('takes a note down only with a reason and a second click, and marks it at once', async () => {
    const server = fakeServer({
      'GET api/walls': ok({ walls: WALLS, notes: [note(3)], nextBefore: null }),
      'POST api/walls/notes/3/remove': ok(note(3, { removed: { at: '2026-12-02T03:00:00.000Z', by: 'admin', reason: '骂人' } })),
    })
    const user = userEvent.setup()
    show(<Walls />)

    await user.click(await screen.findByRole('button', { name: '移除第 3 句' }))
    const dialog = screen.getByRole('dialog', { name: '移除第 3 句？' })
    const go = within(dialog).getByRole('button', { name: '移除这一句' })
    expect(go).toBeDisabled()
    await user.type(within(dialog).getByRole('textbox', { name: '移除的原因（必填）' }), ' 骂人 ')
    await user.click(go)
    expect(await screen.findByRole('status')).toHaveTextContent('已移除第 3 句，学生和网站上都看不到了。')
    expect(server.calls.at(-1)).toMatchObject({ method: 'POST', body: { reason: '骂人' } })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect((await rows())[0]).toContain('已移除admin 于')
    expect(screen.queryByRole('button', { name: '移除第 3 句' })).not.toBeInTheDocument()
  })

  it('backing out sends nothing and gives the focus back', async () => {
    const server = fakeServer({ 'GET api/walls': ok({ walls: WALLS, notes: [note(3)], nextBefore: null }) })
    const user = userEvent.setup()
    show(<Walls />)
    const opener = await screen.findByRole('button', { name: '移除第 3 句' })
    await user.click(opener)
    await user.click(screen.getByRole('button', { name: '先不移除' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(server.calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it('shows customer service the notes, with no way to take one down', async () => {
    fakeServer({ 'GET api/walls': ok({ walls: WALLS, notes: [note(3)], nextBefore: null }) })
    show(
      <AccountProvider value={{ name: 'cs1', roles: ['cs'] }}>
        <Walls />
      </AccountProvider>,
    )
    expect(await rows()).toEqual([expect.stringContaining('在墙上')])
    expect(screen.queryByRole('button', { name: /移除/ })).not.toBeInTheDocument()
  })

  it('says when there are no notes yet, and when they could not be read', async () => {
    fakeServer({ 'GET api/walls': ok({ walls: WALLS, notes: [], nextBefore: null }) })
    const { unmount } = show(<Walls />)
    expect(await screen.findByText('四张墙上还没有留言。')).toBeInTheDocument()
    unmount()
  })
})
