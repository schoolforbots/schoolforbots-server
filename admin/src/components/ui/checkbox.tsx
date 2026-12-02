import * as CheckboxPrimitive from '@radix-ui/react-checkbox'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Checkbox (Radix underneath: a button with the checkbox role, Space ticks it), in the admin's colours:
// edged like a field, filled with the primary teal when ticked. The tick is drawn here, so no icon library is needed.
export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        'ui-check peer inline-grid size-4 shrink-0 place-content-center rounded-sm border border-input bg-card text-primary-foreground shadow-xs',
        'aria-checked:border-primary aria-checked:bg-primary disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-muted',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator data-slot="checkbox-indicator" className="grid place-content-center">
        <svg viewBox="0 0 12 12" aria-hidden="true" className="size-3 fill-none stroke-current stroke-2">
          <polyline points="2.5 6.5 5 9 9.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}
