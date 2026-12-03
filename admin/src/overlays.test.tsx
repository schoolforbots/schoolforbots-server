import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOADING_DELAY, Loading, Reading } from './components/States.js'
import { NativeSelect } from './components/ui/native-select.js'
import { Button, Input, Modal, Tip } from './ui.js'

// The shared overlays and states (components/ui/, ui.tsx, components/States.tsx), apart from any page: the dialog,
// the tip, the drop-down and the words of a read under way.

function Asking({ onCancel }: { onCancel?: () => void }) {
  const [open, setOpen] = useState(false)
  const close = () => {
    onCancel?.()
    setOpen(false)
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>打开</Button>
      <Modal
        open={open}
        title="确认"
        onCancel={close}
        footer={
          <>
            <Button onClick={close}>取消</Button>
            <Button type="primary" onClick={close}>
              确定
            </Button>
          </>
        }
      >
        <label htmlFor="why">原因</label>
        <Input id="why" />
      </Modal>
    </>
  )
}

describe('the dialog', () => {
  it('opens on itself, keeps Tab inside, closes on Esc and gives the focus back to its opener', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    render(<Asking onCancel={onCancel} />)
    const opener = screen.getByRole('button', { name: '打开' })
    await user.click(opener)

    const dialog = screen.getByRole('dialog', { name: '确认' })
    expect(dialog).toHaveFocus()
    await user.tab()
    expect(within(dialog).getByRole('textbox', { name: '原因' })).toHaveFocus()
    await user.tab()
    await user.tab()
    expect(within(dialog).getByRole('button', { name: '确定' })).toHaveFocus()
    // Round to the first again, never out to the page.
    await user.tab()
    expect(within(dialog).getByRole('textbox', { name: '原因' })).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('stays open on a click beside it, so what was typed is not lost', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    render(<Asking onCancel={onCancel} />)
    await user.click(screen.getByRole('button', { name: '打开' }))
    await user.type(screen.getByRole('textbox', { name: '原因' }), '刷屏')

    // The grey cover is the dialog's parent.
    const cover = screen.getByRole('dialog', { name: '确认' }).parentElement!
    await user.click(cover)
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: '原因' })).toHaveValue('刷屏')
  })
})

describe('the tip', () => {
  it('describes its button whether open or not, and opens on a click until Esc', async () => {
    const user = userEvent.setup()
    render(<Tip about="复盘">每周一 0 点复盘上一周。</Tip>)
    const button = screen.getByRole('button', { name: '复盘的说明' })
    expect(button).toHaveAccessibleDescription('每周一 0 点复盘上一周。')
    expect(button).toHaveAttribute('aria-expanded', 'false')

    await user.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    // The words seen in the box are hidden from screen readers, which have them as the description.
    expect(screen.getAllByText('每周一 0 点复盘上一周。')).toHaveLength(2)

    await user.keyboard('{Escape}')
    expect(button).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens while the pointer is over it and closes a moment after it leaves', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<Tip about="花费">本月的花费。</Tip>)
    const button = screen.getByRole('button', { name: '花费的说明' })
    await user.hover(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    await user.unhover(button)
    // Time to cross the gap to the box.
    expect(button).toHaveAttribute('aria-expanded', 'true')
    act(() => vi.advanceTimersByTime(200))
    expect(button).toHaveAttribute('aria-expanded', 'false')
    vi.useRealTimers()
  })

  it('opens when the keyboard comes to it', async () => {
    const user = userEvent.setup()
    render(<Tip about="验证码">6 位数字。</Tip>)
    await user.tab()
    expect(screen.getByRole('button', { name: '验证码的说明' })).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('the drop-down', () => {
  function Week() {
    const [week, setWeek] = useState('b')
    return (
      <>
        <label htmlFor="week">看哪一周</label>
        <NativeSelect id="week" value={week} onChange={(event) => setWeek(event.target.value)}>
          <option value="a">上上周</option>
          <option value="b">上周</option>
          <option value="c">本周</option>
        </NativeSelect>
      </>
    )
  }

  it('is named by its label, looks like the other fields and chooses', async () => {
    const user = userEvent.setup()
    render(<Week />)
    const select = screen.getByRole('combobox', { name: '看哪一周' })
    expect(select).toHaveClass('ui-field')
    expect(select).toHaveValue('b')
    await user.selectOptions(select, '本周')
    expect(select).toHaveValue('c')
  })
})

describe('the words of a read under way', () => {
  afterEach(() => vi.useRealTimers())

  it('keep their place but show only after a moment, so a quick answer does not flash them', () => {
    vi.useFakeTimers()
    render(
      <>
        <Loading what="学校数据" />
        <Reading>正在更新</Reading>
      </>,
    )
    const loading = screen.getByText('正在读取学校数据')
    const reading = screen.getByText('正在更新')
    expect(loading).toHaveClass('invisible')
    expect(reading).toHaveClass('invisible')
    act(() => vi.advanceTimersByTime(LOADING_DELAY - 1))
    expect(loading).toHaveClass('invisible')
    act(() => vi.advanceTimersByTime(1))
    expect(loading).not.toHaveClass('invisible')
    expect(reading).not.toHaveClass('invisible')
  })
})
