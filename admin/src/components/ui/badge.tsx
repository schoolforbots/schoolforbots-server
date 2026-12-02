import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Badge: a status in a small rounded label. The words say it; the colour only helps. Each tone's words are
// 4.5:1 or more on its fill (palette.test.tsx).
export const badgeVariants = cva(
  'ui-badge inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap',
  {
    variants: {
      tone: {
        gray: 'bg-muted text-gray-700',
        green: 'bg-green-100 text-green-800',
        yellow: 'bg-yellow-100 text-yellow-800',
        red: 'bg-red-100 text-red-700',
        indigo: 'bg-indigo-100 text-indigo-700',
        blue: 'bg-blue-100 text-blue-700',
      },
    },
    defaultVariants: { tone: 'gray' },
  },
)

export function Badge({
  className,
  tone,
  asChild = false,
  ...props
}: ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot : 'span'
  return <Component data-slot="badge" className={cn(badgeVariants({ tone }), className)} {...props} />
}
