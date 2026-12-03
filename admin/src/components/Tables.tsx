import { Children, cloneElement, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { cn } from '../lib/utils.js'
import {
  CellText,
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

/**
 * A column: its name, or its name and how wide it is.
 * - `width` (a CSS length, `14rem`): the column is that wide, whatever its cells say.
 * - `fit`: as wide as its widest cell, on one line (a date, a status, a button, a number). Number columns fit unless
 *   given a width.
 * - neither: at least `min` (6rem unless said), sharing what is left of the table's width with the other such
 *   columns; the column a table is about (a title, a message) says a larger `min`.
 * - `clamp: false`: the cells are not cut at three lines (a cell that cuts its own words, or holds only controls).
 * The words of every other cell are at most three lines, with a button to read the rest (components/ui/table.tsx
 * `CellText`), so no cell can widen its column or push another out of sight.
 */
export type Column = string | { label: string; width?: string; min?: string; fit?: boolean; clamp?: boolean }

interface Shape {
  label: string
  width?: string
  min?: string
  fit: boolean
  numeric: boolean
  clamp: boolean
}

function shapes(head: Column[], numeric: number[]): Shape[] {
  return head.map((column, i) => {
    const { label, width, min, fit, clamp } = typeof column === 'string' ? { label: column } : column
    const isNumber = numeric.includes(i)
    const fits = fit ?? (isNumber && width === undefined)
    return { label, width, min, fit: fits, numeric: isNumber, clamp: clamp ?? !(fits || isNumber) }
  })
}

type Cell = ReactElement<{ 'data-label'?: string; className?: string; children?: ReactNode }>
type Row = ReactElement<{ children?: ReactNode }>

/**
 * Each cell of each row made as its column says: on one line in a column that fits, its words at most three lines in
 * a column of words, and given its column's name, for the cards a phone shows.
 */
function shaped(rows: ReactNode, columns: Shape[]): ReactNode {
  return Children.map(rows, (row) => {
    if (!isValidElement(row)) return row
    const tr = row as Row
    let at = 0
    const cells = Children.map(tr.props.children, (child) => {
      if (!isValidElement(child)) return child
      const cell = child as Cell
      const column = columns[at++]
      return cloneElement(
        cell,
        {
          'data-label': column?.label ?? '',
          className: cn(cell.props.className, column?.fit && 'whitespace-nowrap'),
        },
        column?.clamp ? <CellText>{cell.props.children}</CellText> : cell.props.children,
      )
    })
    return cloneElement(tr, {}, cells)
  })
}

/**
 * Rows under a header; each row is the caller's `<tr>`. `wide`: as wide as the card, for rows of text.
 * `head`: the columns (`Column` above: how wide each is, and whether its cells are cut at three lines).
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
  head: Column[]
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
  const columns = shapes(head, numeric)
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
            {columns.map((column, i) => (
              <TableHead
                key={i}
                numeric={column.numeric}
                // A column that fits is as narrow as its cells allow (they do not wrap); one with no width keeps its least.
                className={column.fit ? 'w-px' : column.width === undefined && column.min === undefined ? 'min-w-24' : undefined}
                style={
                  column.width !== undefined
                    ? { width: column.width, minWidth: column.width }
                    : column.min !== undefined
                      ? { minWidth: column.min }
                      : undefined
                }
              >
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>{shaped(children, columns)}</TableBody>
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
