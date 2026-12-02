import { Children, cloneElement, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { cn } from '../lib/utils.js'
import {
  Table,
  TableBody,
  TableCaption,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  tableCell,
  tableNum,
  tableRowHead,
} from './ui/table.js'

// The pages' tables, on the shared table (components/ui/table.tsx): the caption above as the table's title and its
// name, numbers on the right in figures of one width. A row's cells take the classes `ROW_HEAD`, `CELL` and `NUM` below.
//
// On a phone a table is a stack of cards, one a row: each cell on a line of its own, its column's name before it
// (`data-label`, put on every cell here from `head`), so nothing scrolls sideways and nothing folds a character a line.
// On a wider screen a wide table keeps room for its words and scrolls sideways in its box when it must.

/** The first cell of a row, naming it. */
export const ROW_HEAD = tableRowHead
/** A cell of words. */
export const CELL = tableCell
/** A cell with a number: on the right, figures of one width. */
export const NUM = tableNum

type Cell = ReactElement<{ 'data-label'?: string; children?: ReactNode }>
type Row = ReactElement<{ children?: ReactNode }>

/** Each cell of each row given its column's name, for the cards a phone shows. */
function labelled(rows: ReactNode, head: string[]): ReactNode {
  return Children.map(rows, (row) => {
    if (!isValidElement(row)) return row
    const tr = row as Row
    let column = 0
    const cells = Children.map(tr.props.children, (cell) => {
      if (!isValidElement(cell)) return cell
      const label = head[column++] ?? ''
      return cloneElement(cell as Cell, { 'data-label': label })
    })
    return cloneElement(tr, {}, cells)
  })
}

/**
 * Rows under a header; each row is the caller's `<tr>`. `wide`: as wide as the card, for rows of text.
 * `quietCaption`: the heading above already says what the caption would, so it is only read out, not shown.
 * `numeric`: which columns (0-based) hold numbers, so their heads line up on the right too.
 * `stack`: on a phone, a card a row (the default); without it the table scrolls sideways in its box there too.
 * `className`: of the box, as `chart-table` sets a lower height for a chart's numbers.
 * `region`: the box's name, when it is to be a stop of its own for the keyboard (to scroll it with the arrow keys).
 */
export function DataTable({
  caption,
  head,
  wide = false,
  quietCaption = false,
  numeric = [],
  minWidth,
  stack = true,
  className,
  region,
  children,
}: {
  caption: string
  head: string[]
  wide?: boolean
  /** A wide table's least width, past which it scrolls sideways in its box (32rem unless said). */
  minWidth?: string
  quietCaption?: boolean
  numeric?: number[]
  stack?: boolean
  className?: string
  region?: string
  children: ReactNode
}) {
  return (
    <TableContainer
      className={className}
      style={wide ? ({ '--table-min': minWidth ?? '32rem' } as CSSProperties) : undefined}
      {...(region === undefined ? {} : { tabIndex: 0, role: 'region', 'aria-label': region })}
    >
      <Table className={cn(stack && 'ui-table-stack', wide ? 'ui-table-wide w-full' : 'min-w-full')}>
        {quietCaption ? <caption className="visually-hidden">{caption}</caption> : <TableCaption>{caption}</TableCaption>}
        <TableHeader>
          <TableRow>
            {head.map((cell, i) => (
              <TableHead key={cell} numeric={numeric.includes(i)}>
                {cell}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>{stack ? labelled(children, head) : children}</TableBody>
      </Table>
    </TableContainer>
  )
}

/**
 * One number a row: what it counts, then the number with its unit. It sits right under the heading that names it, so
 * its caption is only read out.
 */
export function NumberTable({ caption, rows }: { caption: string; rows: [string, string][] }) {
  return (
    <Table className="ui-table-plain min-w-full">
      <caption className="visually-hidden">{caption}</caption>
      <TableBody>
        {rows.map(([label, value]) => (
          <TableRow key={label}>
            <th scope="row" className="min-w-28 py-2.5 pr-3 text-left font-normal text-gray-700">
              {label}
            </th>
            <td className="py-2.5 pl-3 text-right font-medium text-foreground tabular-nums">{value}</td>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
