import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'
import { fieldClass } from './input.js'

// shadcn/ui's NativeSelect: the browser's own drop-down, with the fields' look (input.tsx). The browser draws the list,
// so the keyboard works as everywhere else (the arrow keys, Enter, Esc, a first letter to jump), a click elsewhere
// closes it, a phone shows its own picker, and nothing moves for someone who asked for less motion. Its `id` is
// required: a `<label htmlFor>` on the page names it, seen.
export function NativeSelect({ className, ...props }: ComponentProps<'select'> & { id: string }) {
  return <select data-slot="native-select" className={cn(fieldClass, className)} {...props} />
}
