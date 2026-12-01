import { Children, cloneElement, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { TBODY, TH } from '../ui.js'

// The pages' tables of numbers, as HyperUI's tables: a heavier rule under the header, hairlines between rows, the
// caption above as the table's title and its name, numbers on the right in figures of one width. A row's cells take
// the classes `ROW_HEAD`, `CELL` and `NUM` below.
//
// On a phone a table is a stack of cards, one a row: each cell on a line of its own, its column's name before it
// (`data-label`, put on every cell here from `head`), so nothing scrolls sideways and nothing folds a character a line.
// On a wider screen a wide table keeps room for its words and scrolls sideways in its box when it must.

/** The first cell of a row, naming it. */
export const ROW_HEAD = 'px-3 py-2 text-left font-medium text-gray-900'
/** A cell of words. */
export const CELL = 'px-3 py-2 text-gray-700'
/** A cell with a number: on the right, figures of one width. */
export const NUM = 'px-3 py-2 text-right whitespace-nowrap text-gray-700 tabular-nums'

const CAPTION = 'table-caption mb-2 text-left text-sm font-semibold text-accent-dark'

/**
 * Rows under a header; each row is the caller's `<tr>`. `wide`: as wide as the card, for rows of text.
 * `quietCaption`: the heading above already says what the caption would, so it is only read out, not shown.
 * `numeric`: which columns (0-based) hold numbers, so their heads line up on the right too.
 */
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

export function DataTable({
  caption,
  head,
  wide = false,
  quietCaption = false,
  numeric = [],
  minWidth,
  children,
}: {
  caption: string
  head: string[]
  wide?: boolean
  /** A wide table's least width, past which it scrolls sideways in its box (32rem unless said). */
  minWidth?: string
  quietCaption?: boolean
  numeric?: number[]
  children: ReactNode
}) {
  return (
    <div className="table-box overflow-x-auto" style={wide ? ({ '--table-min': minWidth ?? '32rem' } as CSSProperties) : undefined}>
      <table className={`ui-table ui-table-stack text-sm ${wide ? 'ui-table-wide w-full' : 'min-w-full'}`}>
        <caption className={quietCaption ? 'visually-hidden' : CAPTION}>{caption}</caption>
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th key={cell} scope="col" className={numeric.includes(i) ? `${TH} text-right` : TH}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={TBODY}>{labelled(children, head)}</tbody>
      </table>
    </div>
  )
}

/**
 * One number a row: what it counts, then the number with its unit. It sits right under the heading that names it, so
 * its caption is only read out.
 */
export function NumberTable({ caption, rows }: { caption: string; rows: [string, string][] }) {
  return (
    <table className="ui-table ui-table-plain min-w-full divide-y divide-gray-200 text-sm">
      <caption className="visually-hidden">{caption}</caption>
      <tbody className={TBODY}>
        {rows.map(([label, value]) => (
          <tr key={label}>
            <th scope="row" className="min-w-[7em] py-2.5 pr-3 text-left font-normal text-gray-700">
              {label}
            </th>
            <td className="py-2.5 pl-3 text-right font-medium text-gray-900 tabular-nums">{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
