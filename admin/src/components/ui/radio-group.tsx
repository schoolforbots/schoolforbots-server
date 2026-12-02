import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import type { ComponentProps, KeyboardEvent } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's RadioGroup (Radix underneath: one Tab stop for the group, the arrow keys move between the choices and
// choose), in the admin's colours: a round field edge, a teal dot inside when chosen.

const NEXT = new Set(['ArrowRight', 'ArrowDown'])
const PREVIOUS = new Set(['ArrowLeft', 'ArrowUp'])

/**
 * Radix's root, choosing with the arrow keys here. Radix moves the focus a moment after the key goes down and chooses
 * the radio it lands on only if the key is still down by then, so a quick press moved the focus without choosing.
 * Here the next choice is made as the key goes down, round from the last to the first, as native radio buttons do;
 * Radix still moves the focus to it.
 */
export function RadioGroupRoot({ onKeyDown, onValueChange, ...props }: ComponentProps<typeof RadioGroupPrimitive.Root>) {
  function choose(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event)
    const step = NEXT.has(event.key) ? 1 : PREVIOUS.has(event.key) ? -1 : 0
    // (Radix has already called preventDefault on the key, to keep the page from scrolling.)
    if (step === 0 || onValueChange === undefined) return
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')]
    const at = radios.indexOf(event.target as HTMLButtonElement)
    if (at === -1) return
    const next = radios[(at + step + radios.length) % radios.length]
    if (next !== undefined) onValueChange(next.value)
  }
  return <RadioGroupPrimitive.Root loop onKeyDown={choose} onValueChange={onValueChange} {...props} />
}

export function RadioGroup({ className, ...props }: ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupRoot data-slot="radio-group" className={cn('flex flex-wrap gap-2', className)} {...props} />
}

export function RadioGroupItem({ className, ...props }: ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      className={cn(
        'inline-grid size-4 shrink-0 place-content-center rounded-full border border-input bg-card shadow-xs',
        'aria-checked:border-primary disabled:cursor-not-allowed disabled:bg-muted',
        className,
      )}
      {...props}
    >
      <RadioGroupPrimitive.Indicator data-slot="radio-group-indicator" className="block size-2 rounded-full bg-primary" />
    </RadioGroupPrimitive.Item>
  )
}

/** A bare choice, for a group drawn another way (the joined buttons of `Segmented` in ui.tsx, in a `RadioGroupRoot`). */
export const RadioGroupButton = RadioGroupPrimitive.Item
