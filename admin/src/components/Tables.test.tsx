import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CELL, DataTable } from './Tables.js'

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
