import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CELL, DataTable, NUM } from './Tables.js'

// A cell of words is cut at three lines, with a button to read the rest; jsdom lays nothing out, so the cell's heights
// are made up here: a cell of the long words is taller than the three lines it shows.
function heights(tall: (element: HTMLElement) => boolean) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return tall(this) ? 200 : 66
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(66)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a table’s columns', () => {
  it('cuts long words at three lines, with a button that shows the rest and folds it again', async () => {
    heights((element) => element.textContent?.startsWith('https://') ?? false)
    const user = userEvent.setup()
    render(
      <DataTable caption="广播" head={['标题', { label: '发布时间', fit: true }]}>
        <tr>
          <td className={CELL}>https://example.com/a-very-long-link-without-any-spaces</td>
          <td className={CELL}>2026 年 12 月 2 日 18:00</td>
        </tr>
        <tr>
          <td className={CELL}>短的</td>
          <td className={CELL}>还没发布</td>
        </tr>
      </DataTable>,
    )
    const [, first, second] = screen.getAllByRole('row')
    const more = within(first!).getByRole('button', { name: '展开全文' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    // A short cell, and a cell of a column that fits, have nothing to show more of.
    expect(within(second!).queryByRole('button')).not.toBeInTheDocument()
    expect(within(first!).getAllByRole('cell')[1]).toHaveClass('whitespace-nowrap')

    await user.click(more)
    expect(within(first!).getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
    await user.click(within(first!).getByRole('button', { name: '收起' }))
    expect(within(first!).getByRole('button', { name: '展开全文' })).toBeInTheDocument()
  })

  it('gives a column its width, a column that fits none, and any other at least 6rem', () => {
    render(
      <DataTable caption="消息" head={[{ label: '对象', width: '11rem' }, { label: '时间', fit: true }, '内容']} numeric={[]}>
        <tr>
          <td className={CELL}>王老师家的小鱼</td>
          <td className={CELL}>12/2</td>
          <td className={CELL}>你好</td>
        </tr>
      </DataTable>,
    )
    const [who, when, what] = screen.getAllByRole('columnheader')
    expect(who!.style.width).toBe('11rem')
    expect(when).toHaveClass('w-px')
    expect(what).toHaveClass('min-w-24')
  })
})

describe('sorting a table', () => {
  // Five rows: a name, a number written with a thousands comma, a time (shown one way, sorted by `data-sort`), and an
  // empty cell or two, which always go last. The last row is a total that stays at the bottom.
  function Scores() {
    const rows: [string, number | null, string | null][] = [
      ['乙', 1200, '2026-12-02T10:00:00Z'],
      ['甲', 30, null],
      ['丙', null, '2026-12-01T09:00:00Z'],
      ['Alpha', 5, '2026-12-03T08:00:00Z'],
    ]
    return (
      <DataTable
        caption="积分"
        head={[{ label: '学生', sort: true }, { label: '积分', sort: true }, { label: '最后一局', sort: 'time' }, { label: '', clamp: false }]}
        numeric={[1]}
      >
        {rows.map(([name, points, at]) => (
          <tr key={name}>
            <td className={CELL}>{name}</td>
            <td className={NUM}>{points === null ? '' : points.toLocaleString('zh-CN')}</td>
            <td className={CELL} data-sort={at}>
              {at === null ? '还没下过' : at.slice(5, 10)}
            </td>
            <td className={CELL}>
              <button type="button">查看</button>
            </td>
          </tr>
        ))}
        <tr data-sort-last>
          <td className={CELL}>合计</td>
          <td className={NUM}>1,235</td>
          <td className={CELL} />
          <td className={CELL} />
        </tr>
      </DataTable>
    )
  }

  const names = () =>
    screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]!.textContent)

  it('keeps the rows in the order given until a head is clicked', () => {
    render(<Scores />)
    expect(names()).toEqual(['乙', '甲', '丙', 'Alpha', '合计'])
    const [who, points, when, actions] = screen.getAllByRole('columnheader')
    expect(who).toHaveAttribute('aria-sort', 'none')
    expect(points).toHaveAttribute('aria-sort', 'none')
    expect(when).toHaveAttribute('aria-sort', 'none')
    // A column of buttons is not sorted by: no button in its head, no aria-sort.
    expect(actions).not.toHaveAttribute('aria-sort')
    expect(within(actions!).queryByRole('button')).not.toBeInTheDocument()
  })

  it('sorts up on the first click, down on the second, and back to the order given on the third', async () => {
    const user = userEvent.setup()
    render(<Scores />)
    const head = screen.getByRole('columnheader', { name: '积分' })
    const button = within(head).getByRole('button', { name: '积分' })

    await user.click(button)
    expect(head).toHaveAttribute('aria-sort', 'ascending')
    // As numbers, not as words (1,200 after 30), the empty cell last, the total at the bottom.
    expect(names()).toEqual(['Alpha', '甲', '乙', '丙', '合计'])

    await user.click(button)
    expect(head).toHaveAttribute('aria-sort', 'descending')
    expect(names()).toEqual(['乙', '甲', 'Alpha', '丙', '合计'])

    await user.click(button)
    expect(head).toHaveAttribute('aria-sort', 'none')
    expect(names()).toEqual(['乙', '甲', '丙', 'Alpha', '合计'])
  })

  it('sorts words in the order of zh-CN, and times by the moment, not as they are shown', async () => {
    const user = userEvent.setup()
    render(<Scores />)
    await user.click(screen.getByRole('button', { name: '学生' }))
    // The Chinese by pinyin, 丙 (bing), 甲 (jia), 乙 (yi), then the Latin letters, as zh-CN puts them.
    expect(names()).toEqual(['丙', '甲', '乙', 'Alpha', '合计'])

    await user.click(screen.getByRole('button', { name: '最后一局' }))
    expect(screen.getByRole('columnheader', { name: '学生' })).toHaveAttribute('aria-sort', 'none')
    expect(screen.getByRole('columnheader', { name: '最后一局' })).toHaveAttribute('aria-sort', 'ascending')
    expect(names()).toEqual(['丙', '乙', 'Alpha', '甲', '合计'])
    await user.click(screen.getByRole('button', { name: '最后一局' }))
    // The other way, and the cell with no time still last.
    expect(names()).toEqual(['Alpha', '乙', '丙', '甲', '合计'])
  })

  it('is sorted from the keyboard: the heads are buttons reached by Tab, pressed by Enter and Space', async () => {
    const user = userEvent.setup()
    render(<Scores />)
    await user.tab()
    // In the DOM, the phone's drop-down comes first; then the heads.
    expect(screen.getByLabelText(/排序/)).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: '学生' })).toHaveFocus()
    await user.tab()
    const points = screen.getByRole('button', { name: '积分' })
    expect(points).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('columnheader', { name: '积分' })).toHaveAttribute('aria-sort', 'ascending')
    await user.keyboard(' ')
    expect(screen.getByRole('columnheader', { name: '积分' })).toHaveAttribute('aria-sort', 'descending')
  })

  it('has a drop-down to sort by on a phone, where the head is not shown, kept in step with the heads', async () => {
    const user = userEvent.setup()
    render(<Scores />)
    const pick = screen.getByRole('combobox', { name: '排序：积分' })
    expect(pick.closest('div')).toHaveClass('md:hidden')
    expect(within(pick).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '原来的顺序',
      '学生，升序',
      '学生，降序',
      '积分，从小到大',
      '积分，从大到小',
      '最后一局，从早到晚',
      '最后一局，从晚到早',
    ])

    await user.selectOptions(pick, '最后一局，从晚到早')
    expect(names()).toEqual(['Alpha', '乙', '丙', '甲', '合计'])
    expect(screen.getByRole('columnheader', { name: '最后一局' })).toHaveAttribute('aria-sort', 'descending')

    await user.click(screen.getByRole('button', { name: '学生' }))
    expect(pick).toHaveDisplayValue('学生，升序')
    await user.selectOptions(pick, '原来的顺序')
    expect(names()).toEqual(['乙', '甲', '丙', 'Alpha', '合计'])
  })

  it('has no drop-down when no column sorts, or when the table is not a pile of cards on a phone', () => {
    const { unmount } = render(
      <DataTable caption="消息" head={['对象', '内容']}>
        <tr>
          <td className={CELL}>小鱼</td>
          <td className={CELL}>你好</td>
        </tr>
      </DataTable>,
    )
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    unmount()
    render(
      <DataTable caption="每天的数字" head={[{ label: '日期', sort: 'time' }]} stack={false}>
        <tr>
          <td className={CELL} data-sort="2026-12-01">12/1</td>
        </tr>
      </DataTable>,
    )
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '日期' })).toBeInTheDocument()
  })
})
