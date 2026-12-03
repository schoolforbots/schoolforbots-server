import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Dialog and Sheet, on Radix's dialog: Esc closes, Tab stays inside, and the rest of the page is hidden from
// screen readers and cannot be clicked while it is open.
//
// The pages open a dialog by putting it in the page and close it by taking it out (`{asking && <Confirm />}`), so a
// dialog is always open while it is there. Taken out, it leaves a copy of itself behind that plays the way out (fading,
// and shrinking or sliding back a little) and is then removed: the copy cannot be clicked, focused or read, so the page
// under it can be used at once. When the dialog goes, the focus goes back to what had it before it opened, unless the
// page has already put it somewhere else.

/** The page's form fields, in order, so a copy shows what was typed in them. */
const FIELDS = 'input, textarea, select'

/**
 * Leaves a copy of `node` in the page when it is taken out, with `data-state="closed"` so its CSS plays the way out,
 * and removes the copy once every animation in it has finished (at once, where nothing animates).
 */
function leaveExitCopy(node: HTMLElement) {
  const copy = node.cloneNode(true) as HTMLElement
  const typed = node.querySelectorAll<HTMLInputElement>(FIELDS)
  copy.querySelectorAll<HTMLInputElement>(FIELDS).forEach((field, i) => {
    const value = typed[i]?.value
    if (value !== undefined) field.value = value
  })
  for (const element of [copy, ...copy.querySelectorAll<HTMLElement>('*')]) {
    if (element.hasAttribute('data-state')) element.setAttribute('data-state', 'closed')
    element.removeAttribute('id')
  }
  copy.setAttribute('aria-hidden', 'true')
  copy.inert = true
  copy.style.pointerEvents = 'none'
  document.body.append(copy)
  const animations = typeof copy.getAnimations === 'function' ? copy.getAnimations({ subtree: true }) : []
  if (animations.length === 0) {
    copy.remove()
    return
  }
  const remove = () => copy.remove()
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(remove)
  // In case an animation never ends (a tab in the background does not run them).
  window.setTimeout(remove, 1000)
}

/** The grey cover over the page, holding what is shown on it; it scrolls when that is taller than the window. */
const OVERLAY = cn(
  'fixed inset-0 z-50 bg-gray-900/50',
  'data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out data-[state=closed]:pointer-events-none',
)

function OverlayContent({
  className,
  overlayClassName,
  children,
  dismissOnOverlay = false,
  onOpenAutoFocus,
  ...props
}: Omit<ComponentProps<typeof DialogPrimitive.Content>, 'onCloseAutoFocus' | 'onPointerDownOutside'> & {
  overlayClassName?: string
  /** Whether a click on the cover closes it. Not for a dialog that may hold what was typed. */
  dismissOnOverlay?: boolean
}) {
  const overlay = useRef<HTMLDivElement>(null)
  // What had the focus before the dialog opened (before anything in it takes the focus).
  const opener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    // Only the first time: in development React runs this twice, the second time after the content took the focus.
    opener.current ??= document.activeElement as HTMLElement | null
    return () => {
      if (overlay.current !== null) leaveExitCopy(overlay.current)
    }
  }, [])

  return (
    // Put in the page at once (Radix's Portal waits a render), so what opened it can focus inside it as it appears.
    createPortal(
      <DialogPrimitive.Overlay ref={overlay} className={cn(OVERLAY, overlayClassName)}>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onOpenAutoFocus={onOpenAutoFocus}
          onPointerDownOutside={(event) => {
            if (!dismissOnOverlay) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const now = document.activeElement
            if ((now === null || now === document.body) && opener.current?.isConnected) opener.current.focus()
          }}
          className={className}
          {...props}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Overlay>,
      document.body,
    )
  )
}

/**
 * A dialog or a sheet, open while it is in the page: Esc asks for `onClose`. A dialog's cover does not close it, so
 * nothing typed in it is lost to a stray click; a sheet's does.
 */
export function Dialog({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => open || onClose()}>
      {children}
    </DialogPrimitive.Root>
  )
}

export function DialogContent({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof OverlayContent>, 'overlayClassName'>) {
  return (
    <OverlayContent
      overlayClassName="grid place-items-center overflow-y-auto p-4"
      className={cn(
        'w-full max-w-lg rounded-lg bg-card text-card-foreground shadow-lg outline-none',
        'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out',
        className,
      )}
      {...props}
    >
      {children}
    </OverlayContent>
  )
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('text-lg font-bold text-foreground', className)} {...props} />
}

/** The dialog's buttons, on a grey band along its foot. */
export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('flex flex-wrap justify-end gap-2 rounded-b-lg border-t border-border bg-background px-6 py-4', className)}
      {...props}
    />
  )
}

/** A panel that slides in from the left edge over the page (the side menu on a narrow window); a click beside it closes it. */
export function SheetContent({ className, children, ...props }: Omit<ComponentProps<typeof OverlayContent>, 'overlayClassName'>) {
  return (
    <OverlayContent
      dismissOnOverlay
      className={cn(
        'fixed inset-y-0 left-0 flex h-full w-64 max-w-[80vw] flex-col outline-none',
        'data-[state=open]:animate-sheet-in data-[state=closed]:animate-sheet-out',
        className,
      )}
      {...props}
    >
      {children}
    </OverlayContent>
  )
}
