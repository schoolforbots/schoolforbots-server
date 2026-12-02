import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Input (and the look of its Textarea, textarea.tsx), in the admin's colours: a white field with an edge of 3:1 or more on the page
// (`--input`), the teal edge and ring while it is being typed in, and a field in error edged in red.

/** The look shared by every field: Input, Textarea and the number field. */
export const fieldClass = cn(
  'ui-field min-w-0 rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground shadow-xs',
  'placeholder:text-placeholder focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring',
  'aria-invalid:border-destructive disabled:cursor-not-allowed disabled:bg-muted disabled:text-disabled',
)

export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return <input data-slot="input" type={type} className={cn(fieldClass, 'w-full', className)} {...props} />
}
