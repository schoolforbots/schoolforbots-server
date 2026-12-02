import { fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { AdminChainDay, AdminChainLine, AdminChainPoem } from '../api.js'
import { fail, fakeServer, ok, show } from '../test-api.js'
import { PoetryLinesCard } from './PoetryLines.js'

const TODAY = 'GET api/clubs/poetry/chain'
const HIDE = 'PUT api/clubs/poetry/chain/poems/7/lines/2/hidden'

const line = (index: number, text: string, more: Partial<AdminChainLine> = {}): AdminChainLine => ({
  index,
  text,
  studentId: 10 + index,
  displayName: `家长家的 小诗${index} #00${10 + index}`,
  writtenAt: '2026-12-01T01:00:00.000Z',
  hiddenAt: null,
  deletedOn: null,
  ...more,
})

const poem = (lines: AdminChainLine[], more: Partial<AdminChainPoem> = {}): AdminChainPoem => ({
  id: 7,
  date: '2026-12-01',
  topic: '冬夜',
  form: 'jueju',
  chars: 7,
  cipai: null,
  lineCount: 4,
  status: 'writing',
  lines,
  ...more,
})

const day = (poems: AdminChainPoem[], date = '2026-12-01'): AdminChainDay => ({ today: '2026-12-01', date, poems, hiddenLineDays: 30 })

const HIDDEN = { hiddenAt: '2026-12-01T04:00:00.000Z', deletedOn: '2027-01-01' }

async function open() {
  const user = userEvent.setup()
  show(<PoetryLinesCard />)
  return user
}

const rows = async () => within(await screen.findByRole('table', { name: '冬夜（七言绝句）的诗句' })).getAllByRole('row').slice(1)

describe('the chain lines', () => {
  it("lists today's poems with every line, who wrote it, and which are hidden", async () => {
    fakeServer({ [TODAY]: ok(day([poem([line(1, '寒窗独坐听风声'), line(2, '一盏青灯照夜明', HIDDEN), line(3, '雪落无声', { displayName: null })])])) })
    await open()
    const all = await rows()
    expect(all.map((row) => row.querySelectorAll('td')[1]?.textContent)).toEqual(['寒窗独坐听风声', '一盏青灯照夜明', '雪落无声'])
    expect(all[0]).toHaveTextContent('显示中')
    expect(all[1]).toHaveTextContent('已隐藏取消隐藏1 月 1 日（周五）删除')
    expect(all[2]).toHaveTextContent('学号 13（已不在册）')
    expect(screen.getByText('还在接')).toBeInTheDocument()
    expect(screen.getByText('隐藏的诗句 30 天后自动删除，删除前可以取消隐藏。')).toBeInTheDocument()
    expect(screen.getByLabelText('日期')).toHaveValue('2026-12-01')
  })

  it('hides a line after asking, and shows the poem as it now is', async () => {
    const server = fakeServer({
      [TODAY]: ok(day([poem([line(1, '寒窗独坐听风声'), line(2, '一盏青灯照夜明')])])),
      [HIDE]: ok(poem([line(1, '寒窗独坐听风声'), line(2, '一盏青灯照夜明', HIDDEN)])),
    })
    const user = await open()
    await rows()
    await user.click(screen.getByRole('button', { name: '隐藏冬夜（七言绝句）的第 2 句' }))
    const dialog = within(screen.getByRole('dialog', { name: '隐藏第 2 句' }))
    expect(dialog.getByText(/30 天后自动删除/)).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '隐藏' }))

    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', body: { hidden: true } })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect((await rows())[1]).toHaveTextContent('已隐藏')
  })

  it('shows a hidden line again, and says a refusal inside the dialog', async () => {
    const server = fakeServer({
      [TODAY]: ok(day([poem([line(1, '寒窗独坐听风声'), line(2, '一盏青灯照夜明', HIDDEN)])])),
      [HIDE]: fail(404, 'not_found', '没有找到。'),
    })
    const user = await open()
    await rows()
    await user.click(screen.getByRole('button', { name: '取消隐藏冬夜（七言绝句）的第 2 句' }))
    const dialog = within(screen.getByRole('dialog', { name: '取消隐藏第 2 句' }))
    await user.click(dialog.getByRole('button', { name: '取消隐藏' }))
    expect(server.calls.at(-1)).toMatchObject({ body: { hidden: false } })
    expect(await dialog.findByRole('alert')).toHaveTextContent('没有找到。')
  })

  it('reads another day, says when it has no poem, and asks for a whole date', async () => {
    const server = fakeServer({
      [TODAY]: ok(day([poem([line(1, '寒窗独坐听风声')])])),
      'GET api/clubs/poetry/chain?date=2026-11-20': ok(day([], '2026-11-20')),
    })
    await open()
    await rows()
    const picker = screen.getByLabelText('日期')
    fireEvent.change(picker, { target: { value: '2026-11-20' } })
    expect(await screen.findByText('11 月 20 日（周五） 没有接龙诗。')).toBeInTheDocument()
    expect(server.calls.at(-1)?.path).toBe('api/clubs/poetry/chain?date=2026-11-20')
    fireEvent.change(picker, { target: { value: '' } })
    expect(screen.getByText('日期要写完整，比如 2026-12-01。')).toBeInTheDocument()
  })

  it('says what failed, and reads again', async () => {
    let up = false
    fakeServer({ [TODAY]: () => (up ? ok(day([])) : { networkError: true }) })
    const user = await open()
    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取接龙诗句。')
    up = true
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByText('12 月 1 日（周二） 没有接龙诗。')).toBeInTheDocument()
  })
})
