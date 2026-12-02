import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's RadioGroup (Radix underneath: one Tab stop for the group, the arrow keys move between the choices and
// choose), in the admin's colours: a round field edge, a teal dot inside when chosen.
export function RadioGroup({ className, ...props }: ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupPrimitive.Root data-slot="radio-group" className={cn('flex flex-wrap gap-2', className)} {...props} />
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

/** The bare parts, for a group drawn another way (the joined buttons of `Segmented` in ui.tsx). */
export const RadioGroupRoot = RadioGroupPrimitive.Root
export const RadioGroupButton = RadioGroupPrimitive.Item
