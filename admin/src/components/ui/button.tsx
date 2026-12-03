import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Button, in the admin's colours: every kind has a body to see (a filled or outlined chip) and none is
// underlined, so what can be clicked looks like it without the pointer over it. The focus ring is the page's own
// (styles.css `:focus-visible`), which no kind takes away. Pressed, a button sinks a little, unless less motion is asked.
export const buttonVariants = cva(
  [
    'ui-button inline-flex items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap',
    'transition duration-(--duration-micro) active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100',
    'disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-disabled disabled:shadow-none disabled:active:scale-100',
  ],
  {
    variants: {
      variant: {
        /** The one main action of a place: filled with the primary teal. */
        default:
          'border-primary bg-primary text-primary-foreground shadow-xs hover:border-primary-hover hover:bg-primary-hover active:bg-gray-800',
        /** Any other action: white, outlined, washed with the teal under the pointer. */
        outline:
          'border-gray-300 bg-card text-foreground shadow-xs hover:border-primary hover:bg-accent-soft/20 active:bg-accent-soft/40',
        /** An action that removes or stops something. */
        destructive:
          'border-red-300 bg-red-50 text-destructive shadow-xs hover:border-red-400 hover:bg-red-100 active:bg-red-200',
        /** Going somewhere: the soft teal chip. */
        soft: 'border-accent-soft bg-accent-soft/30 text-accent-dark hover:border-primary hover:bg-accent-soft/60 active:bg-accent-soft',
        /** A small action beside what it acts on: the soft grey chip. */
        secondary:
          'border-border bg-secondary text-secondary-foreground hover:border-gray-300 hover:bg-gray-100 active:bg-gray-200',
      },
      size: {
        default: 'px-4 py-2 text-sm',
        sm: 'px-3 py-1.5 text-xs',
      },
    },
    defaultVariants: { variant: 'outline', size: 'default' },
  },
)

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = 'button',
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot : 'button'
  return (
    <Component
      data-slot="button"
      type={asChild ? undefined : type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}
