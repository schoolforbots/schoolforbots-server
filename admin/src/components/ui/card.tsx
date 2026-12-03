import { Slot } from '@radix-ui/react-slot'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Card, as the admin draws it: a white box on the grey page with a hairline edge, lifting a little under the
// pointer (styles.css `.lift`). Its head runs to the box's edges on a pale wash of the teal, with a small teal mark
// before the title.

/** The surface of a card, for a box laid out by its page (a section with its own head). */
export const cardSurface = 'lift rounded-lg border border-border bg-card text-card-foreground'

/** A card: the surface with room inside, rising into place when the page opens. */
export function Card({ className, asChild = false, ...props }: ComponentProps<'div'> & { asChild?: boolean }) {
  const Component = asChild ? Slot : 'div'
  return <Component data-slot="card" className={cn('ui-card card-in p-5', cardSurface, className)} {...props} />
}

/** The head of a card: its title on the left, its actions on the right, across the card's whole width. */
export function CardHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        'card-head -mx-5 -mt-5 mb-1 flex flex-wrap items-center justify-between gap-3 rounded-t-lg border-b border-border px-5 py-3',
        className,
      )}
      {...props}
    />
  )
}

/** The title of a card, after its mark (drawn before it, so it is not read out). */
export function CardTitle({ className, children, ...props }: ComponentProps<'h2'>) {
  return (
    <h2
      data-slot="card-title"
      className={cn(
        'flex items-center gap-2 text-lg font-bold text-card-foreground before:size-2.5 before:shrink-0 before:rounded-sm before:bg-primary',
        className,
      )}
      {...props}
    >
      <span>{children}</span>
    </h2>
  )
}

export function CardDescription({ className, ...props }: ComponentProps<'p'>) {
  return <p data-slot="card-description" className={cn('mt-1 text-sm text-muted-foreground', className)} {...props} />
}

export function CardAction({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="card-action" className={cn('ml-auto flex flex-wrap items-center gap-2', className)} {...props} />
}
