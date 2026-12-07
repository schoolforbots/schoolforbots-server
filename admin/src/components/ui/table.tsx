import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { cn } from '../../lib/utils.js'
import { Button } from './button.js'

// shadcn/ui's Table, in the admin's colours. What every table does (the rules are in styles.css, under `.ui-table`):
// - a tinted head on a firm line, and hairlines between the rows, every other row a shade darker;
// - the row under the pointer lit, with a teal edge on its first cell, so a long row is followed across;
// - in its box (`TableContainer`), the head stays put while the rows scroll up and down, and the first column, which
//   names the row, stays put while the columns scroll sideways;
// - numbers on the right, in figures of one width (`tableNum`);
// - the columns are as wide as the table says (components/Tables.tsx `Column`), never as wide as their words: words
//   wrap inside their column, a long string with no spaces (an email, a link) is broken anywhere, and past three lines
//   a cell is cut short with a button to read the rest (`CellText`);
// - a column the rows can be sorted by has a button for a head, with an arrow for the way they go (`TableSortButton`).
// On a phone, a table made with `stack` is a pile of cards instead, one a row (components/Tables.tsx).

/**
 * The words of a cell, three lines at most: a long string with no spaces is broken anywhere, and words cut short end
 * with 「…」 and a button under them that shows the rest (and folds it again). The button is there only when something
 * is cut, and it is a real button: the keyboard reaches it, a finger taps it.
 */
export function CellText({ children, className }: { children: ReactNode; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const measure = () => {
    const element = box.current
    if (element !== null && !open) setCut(element.scrollHeight > element.clientHeight + 1)
  }
  // After every change of the words, and whenever the column's width changes (the window, the table's box).
  useLayoutEffect(measure)
  useEffect(() => {
    const element = box.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(measure)
    watch.observe(element)
    return () => watch.disconnect()
  }, [open])
  return (
    <div className={cn('min-w-0', className)}>
      <div ref={box} data-slot="cell-text" className={cn('wrap-anywhere', !open && 'line-clamp-3')}>
        {children}
      </div>
      {(cut || open) && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-1 px-2 py-0.5"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? '收起' : '展开全文'}
        </Button>
      )}
    </div>
  )
}

/** The scrolling box around a table: no taller than most of the window, sideways when the columns do not fit. */
export function TableContainer({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="table-container" className={cn('table-box ui-table-scroll overflow-auto', className)} {...props} />
}

export function Table({ className, ...props }: ComponentProps<'table'>) {
  return <table data-slot="table" className={cn('ui-table text-sm', className)} {...props} />
}

export function TableHeader(props: ComponentProps<'thead'>) {
  return <thead data-slot="table-header" {...props} />
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  return <tbody data-slot="table-body" className={cn('divide-y divide-border', className)} {...props} />
}

export function TableRow(props: ComponentProps<'tr'>) {
  return <tr data-slot="table-row" {...props} />
}

/** A column's head; `numeric` puts it on the right, over its numbers. */
export function TableHead({ className, numeric = false, ...props }: ComponentProps<'th'> & { numeric?: boolean }) {
  return (
    <th
      data-slot="table-head"
      scope="col"
      className={cn(tableHead, numeric && 'text-right', className)}
      {...props}
    />
  )
}

/** Which way a column is sorted, or not at all. */
export type SortDirection = 'ascending' | 'descending' | 'none'

/**
 * The head of a column the rows can be sorted by: a real button (the keyboard reaches it, Enter and Space press it),
 * its column's name and an arrow for the way the rows go now; two faint arrows while they keep their own order. The
 * `<th>` around it says the same with `aria-sort`.
 */
export function TableSortButton({
  direction,
  className,
  children,
  ...props
}: Omit<ComponentProps<'button'>, 'type'> & { direction: SortDirection }) {
  return (
    <button
      type="button"
      data-slot="table-sort"
      className={cn(
        '-mx-1 inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 font-semibold whitespace-nowrap text-inherit hover:text-accent-dark',
        className,
      )}
      {...props}
    >
      {children}
      <SortArrow direction={direction} />
    </button>
  )
}

function SortArrow({ direction }: { direction: SortDirection }) {
  return (
    <svg
      viewBox="0 0 12 12"
      aria-hidden="true"
      className={cn('size-3 flex-none', direction === 'none' ? 'text-gray-400' : 'text-accent')}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {direction === 'ascending' && <path d="M6 10V2M2.5 5.5 6 2l3.5 3.5" />}
      {direction === 'descending' && <path d="M6 2v8M2.5 6.5 6 10l3.5-3.5" />}
      {direction === 'none' && <path d="M3.5 4.5 6 2l2.5 2.5M3.5 7.5 6 10l2.5-2.5" />}
    </svg>
  )
}

export function TableCell({ className, ...props }: ComponentProps<'td'>) {
  return <td data-slot="table-cell" className={cn(tableCell, className)} {...props} />
}

export function TableCaption({ className, ...props }: ComponentProps<'caption'>) {
  return <caption data-slot="table-caption" className={cn('table-caption mb-2 text-left text-sm font-semibold text-accent-dark', className)} {...props} />
}

/** The classes of a column's head. */
export const tableHead = 'px-3 py-2 text-left font-medium whitespace-nowrap text-foreground'
/** The classes of a cell of words. */
export const tableCell = 'px-3 py-2 text-gray-700 wrap-break-word'
/** The classes of a cell with a number: on the right, figures of one width, never broken. */
export const tableNum = 'px-3 py-2 text-right whitespace-nowrap text-gray-700 tabular-nums'
/** The classes of the first cell of a row (a `<th scope="row">`), naming it. */
export const tableRowHead = 'px-3 py-2 text-left font-medium text-foreground wrap-break-word'
