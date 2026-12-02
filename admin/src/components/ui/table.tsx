import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.js'

// shadcn/ui's Table, in the admin's colours. What every table does (the rules are in styles.css, under `.ui-table`):
// - a tinted head on a firm line, and hairlines between the rows, every other row a shade darker;
// - the row under the pointer lit, with a teal edge on its first cell, so a long row is followed across;
// - in its box (`TableContainer`), the head stays put while the rows scroll up and down, and the first column, which
//   names the row, stays put while the columns scroll sideways;
// - numbers on the right, in figures of one width (`tableNum`);
// - words wrap inside their column; a long string with no spaces (an email, a link) is broken where it must be, so it
//   never runs over the next column.
// On a phone, a table made with `stack` is a pile of cards instead, one a row (components/Tables.tsx).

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
