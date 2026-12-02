import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { RadioGroup, Segmented } from './ui.js'

// The radio groups choose with the arrow keys, as native radio buttons do: the first press already chooses, however
// quickly the key comes back up.

function Days() {
  const [days, setDays] = useState(7)
  return (
    <Segmented
      aria-label="看最近几天"
      options={[7, 30, 90].map((n) => ({ label: `${n} 天`, value: n }))}
      value={days}
      onChange={setDays}
    />
  )
}

function Kinds() {
  const [kind, setKind] = useState<'a' | 'b' | 'c'>('a')
  return (
    <RadioGroup
      value={kind}
      onChange={(event) => setKind(event.target.value)}
      options={[
        { value: 'a', label: '甲' },
        { value: 'b', label: '乙' },
        { value: 'c', label: '丙' },
      ]}
    />
  )
}

describe('the radio groups and the keyboard', () => {
  it('Tab reaches the chosen segment, and one press of an arrow chooses the next', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">before</button>
        <Days />
      </>,
    )
    await user.click(screen.getByRole('button', { name: 'before' }))
    await user.tab()
    expect(screen.getByRole('radio', { name: '7 天' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('radio', { name: '30 天' })).toBeChecked()
    expect(screen.getByRole('radio', { name: '30 天' })).toHaveFocus()
    await user.keyboard('{ArrowLeft}{ArrowLeft}')
    // Round from the first to the last, as native radios go.
    expect(screen.getByRole('radio', { name: '90 天' })).toBeChecked()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'before' })).toHaveFocus()
  })

  it('a radio group of pills chooses with one press of an arrow too', async () => {
    const user = userEvent.setup()
    render(<Kinds />)
    await user.click(screen.getByRole('radio', { name: '甲' }))
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('radio', { name: '乙' })).toBeChecked()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('radio', { name: '甲' })).toBeChecked()
  })
})
