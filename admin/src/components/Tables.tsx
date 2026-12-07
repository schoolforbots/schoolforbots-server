import { Children, cloneElement, isValidElement, useId, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { cn } from '../lib/utils.js'
import { NativeSelect } from './ui/native-select.js'
import {
  CellText,
  Table,
  TableBody,
  TableCaption,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  TableSortButton,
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
 * - `sort`: the rows can be sorted by this column (`SortKind` below; `true` is `'number'` in a column of `numeric`,
 *   `'text'` in any other).
 */
export type Column =
  | string
  | { label: string; width?: string; min?: string; fit?: boolean; clamp?: boolean; sort?: true | SortKind }

/**
 * How a column's cells are compared, each by its `data-sort` (a string or a number), or by its words when it has none:
 * - `'text'`: as words, in the order of `zh-CN` (Chinese by its pinyin), the numbers in them as numbers (`1.10` after `1.9`);
 * - `'number'`: as numbers (`data-sort` the number itself, not as it is written: `0.25` for 「25%」);
 * - `'time'`: by the moment (`data-sort` an ISO time or a date, not as it is shown).
 * A cell with nothing (a `data-sort` of `''`, `null` or `undefined`, or one that is not a number or a time) is always
 * put last, whichever way the column goes. Rows that are alike keep their own order between them. A row with
 * `data-sort-last` (a 合计 under the others) stays at the bottom.
 *
 * A click on a column's head sorts the rows by it, from the least (A to Z, the earliest, the smallest) up; a second
 * click the other way; a third puts them back in the order the page gave. Until a head is clicked, the rows are in
 * that order. On a phone, where the table is a pile of cards and its head is not shown, a drop-down above the cards does
 * the same.
 */
export type SortKind = 'text' | 'number' | 'time'

interface Shape {
  label: string
  width?: string
  min?: string
  fit: boolean
  numeric: boolean
  clamp: boolean
  sort?: SortKind
}

function shapes(head: Column[], numeric: number[]): Shape[] {
  return head.map((column, i) => {
    const { label, width, min, fit, clamp, sort } = typeof column === 'string' ? { label: column } : column
    const isNumber = numeric.includes(i)
    const fits = fit ?? (isNumber && width === undefined)
    return {
      label,
      width,
      min,
      fit: fits,
      numeric: isNumber,
      clamp: clamp ?? !(fits || isNumber),
      sort: sort === true ? (isNumber ? 'number' : 'text') : sort,
    }
  })
}

/** The rows' order: by which column, which way; `undefined` for the order the page gave. */
interface Order {
  column: number
  descending: boolean
}

/** The words of a cell, everything written in it put together. */
function wordsOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'bigint') return String(node)
  if (Array.isArray(node)) return node.map(wordsOf).join('')
  if (isValidElement(node)) return wordsOf((node.props as { children?: ReactNode }).children)
  return ''
}

const collator = new Intl.Collator('zh-CN', { numeric: true })

/** What a cell is sorted by, as its column compares it; `null` for a cell with nothing to sort by. */
function sortKey(cell: Cell | undefined, kind: SortKind): string | number | null {
  if (cell === undefined) return null
  const props = cell.props as Cell['props'] & { 'data-sort'?: string | number | null }
  const value = 'data-sort' in props ? props['data-sort'] : wordsOf(props.children)
  if (value === null || value === undefined) return null
  if (kind === 'text') {
    const words = String(value).trim()
    return words === '' ? null : words
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const written = value.trim()
  if (written === '') return null
  const key = kind === 'number' ? Number(written.replaceAll(',', '')) : Date.parse(written)
  return Number.isFinite(key) ? key : null
}

function cellsOf(row: Row): Cell[] {
  return Children.toArray(row.props.children).filter(isValidElement) as Cell[]
}

/** The rows in the order asked for (see `SortKind`). */
function sorted(rows: ReactNode, order: Order, kind: SortKind): ReactNode[] {
  const all = Children.toArray(rows)
  const last = all.filter((row) => isValidElement(row) && (row as Row).props['data-sort-last'] !== undefined)
  const keyed = all
    .filter((row) => !last.includes(row))
    .map((row, at) => ({ row, at, key: isValidElement(row) ? sortKey(cellsOf(row as Row)[order.column], kind) : null }))
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) return a.key === b.key ? a.at - b.at : a.key === null ? 1 : -1
    const by =
      typeof a.key === 'number' && typeof b.key === 'number' ? a.key - b.key : collator.compare(String(a.key), String(b.key))
    return (order.descending ? -by : by) || a.at - b.at
  })
  return [...keyed.map(({ row }) => row), ...last]
}

function directionOf(order: Order | undefined, column: number): 'ascending' | 'descending' | 'none' {
  if (order?.column !== column) return 'none'
  return order.descending ? 'descending' : 'ascending'
}

/** The words for one way of a column, on the phone's drop-down. */
const WAYS: Record<SortKind, [string, string]> = {
  text: ['升序', '降序'],
  number: ['从小到大', '从大到小'],
  time: ['从早到晚', '从晚到早'],
}

type Cell = ReactElement<{ 'data-label'?: string; className?: string; children?: ReactNode }>
type Row = ReactElement<{ children?: ReactNode; 'data-sort-last'?: unknown }>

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
 * A column with `sort` sorts the rows (`SortKind` above); a row's cells say what they are sorted by with `data-sort`.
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
  const [order, setOrder] = useState<Order>()
  const pickId = useId()
  const sortable = columns.flatMap((column, i) => (column.sort === undefined ? [] : [{ ...column, sort: column.sort, at: i }]))
  const sortBy = order === undefined ? undefined : columns[order.column]?.sort
  const rows = order === undefined || sortBy === undefined ? Children.toArray(children) : sorted(children, order, sortBy)
  // Each click on a head: from the least up, then the other way, then the page's own order again.
  const step = (column: number) =>
    setOrder(order?.column !== column ? { column, descending: false } : order.descending ? undefined : { column, descending: true })
  return (
    <TableContainer
      className={className}
      style={wide ? ({ '--table-min': minWidth ?? '32rem' } as CSSProperties) : undefined}
      {...(region === undefined ? {} : { tabIndex: 0, role: 'region', 'aria-label': region })}
    >
      {stack && sortable.length > 0 && (
        // The phone's way to sort: its head is hidden there, the table being a pile of cards.
        <div className="mb-3 flex items-center gap-2 md:hidden">
          <label htmlFor={pickId} className="text-sm font-medium text-gray-700">
            排序<span className="visually-hidden">：{caption}</span>
          </label>
          <NativeSelect
            id={pickId}
            className="min-w-0 flex-1"
            value={order === undefined ? '' : `${order.column}:${order.descending ? 'desc' : 'asc'}`}
            onChange={(event) => {
              const [column, way] = event.target.value.split(':')
              setOrder(event.target.value === '' ? undefined : { column: Number(column), descending: way === 'desc' })
            }}
          >
            <option value="">原来的顺序</option>
            {sortable.flatMap((column) =>
              (['asc', 'desc'] as const).map((way, k) => (
                <option key={`${column.at}:${way}`} value={`${column.at}:${way}`}>
                  {`${column.label}，${WAYS[column.sort][k]}`}
                </option>
              )),
            )}
          </NativeSelect>
        </div>
      )}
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
                aria-sort={column.sort === undefined ? undefined : directionOf(order, i)}
              >
                {column.sort === undefined ? (
                  column.label
                ) : (
                  <TableSortButton direction={directionOf(order, i)} onClick={() => step(i)}>
                    {column.label}
                  </TableSortButton>
                )}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>{shaped(rows, columns)}</TableBody>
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
