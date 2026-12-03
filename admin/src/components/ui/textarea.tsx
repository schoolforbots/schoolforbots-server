import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'
import { fieldClass } from './input.js'

// shadcn/ui's Textarea, with the fields' look (input.tsx).
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea data-slot="textarea" className={cn(fieldClass, 'block w-full resize-y leading-relaxed', className)} {...props} />
}
