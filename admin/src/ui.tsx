import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type MouseEventHandler,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { Badge as BadgeBase } from './components/ui/badge.js'
import { Button as ButtonBase } from './components/ui/button.js'
import { Card as CardBase, cardSurface, CardAction, CardDescription, CardHeader, CardTitle } from './components/ui/card.js'
import { Checkbox as CheckboxBase } from './components/ui/checkbox.js'
import { Dialog, DialogContent, DialogFooter, DialogTitle } from './components/ui/dialog.js'
import { Input as InputBase } from './components/ui/input.js'
import { Popover, PopoverAnchor, PopoverContent } from './components/ui/popover.js'
import { RadioGroup as RadioGroupBase, RadioGroupButton, RadioGroupItem, RadioGroupRoot } from './components/ui/radio-group.js'
import { Textarea as TextareaBase } from './components/ui/textarea.js'
import { cn } from './lib/utils.js'

// The controls and the building blocks of the pages. The controls are shadcn/ui's (components/ui/, Radix underneath
// for the checkbox and the radios), wrapped here in the props the pages were written with, so the keyboard, screen
// readers and the tests see buttons, fields, checkboxes and radios as they are; the dialog and the tip are its Dialog
// and Popover.

const cx = cn

type ButtonType = 'primary' | 'default' | 'danger' | 'link' | 'text'

// The page's names for the kinds of button, and shadcn/ui's. `link` is the soft accent chip for going somewhere; `text`
// the soft grey one for a small action beside what it acts on (components/ui/button.tsx).
const BUTTON_VARIANT = {
  primary: 'default',
  default: 'outline',
  danger: 'destructive',
  link: 'soft',
  text: 'secondary',
} as const satisfies Record<ButtonType, string>

export function Button({
  type = 'default',
  size = 'middle',
  htmlType = 'button',
  block = false,
  className,
  children,
  ref,
  ...rest
}: {
  type?: ButtonType
  size?: 'small' | 'middle'
  htmlType?: 'button' | 'submit'
  block?: boolean
  className?: string
  children?: ReactNode
  ref?: Ref<HTMLButtonElement>
  onClick?: MouseEventHandler<HTMLButtonElement>
  disabled?: boolean
  'aria-describedby'?: string
  'aria-pressed'?: boolean
  'aria-expanded'?: boolean
  'aria-controls'?: string
  'aria-label'?: string
  'aria-current'?: boolean | 'true' | 'false'
  tabIndex?: number
}) {
  return (
    <ButtonBase
      ref={ref}
      type={htmlType}
      variant={BUTTON_VARIANT[type]}
      size={size === 'small' ? 'sm' : 'default'}
      className={cx(block && 'w-full', className)}
      {...rest}
    >
      {children}
    </ButtonBase>
  )
}

/** How many characters of `max` are used, under a field that shows its count. */
function Count({ value, max }: { value: string; max?: number }) {
  return (
    <span className="ui-count mt-1 block text-right text-xs text-gray-600" aria-hidden="true">
      {max === undefined ? [...value].length : `${[...value].length} / ${max}`}
    </span>
  )
}

export function Input({
  className,
  showCount = false,
  ref,
  value,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'value'> & {
  value?: string
  showCount?: boolean
  ref?: Ref<HTMLInputElement>
}) {
  // As wide as its box; a page's own class (date-input, lookup-field) sets another width over this one.
  const field = <InputBase ref={ref} value={value} className={className} {...rest} />
  if (!showCount) return field
  return (
    <div>
      {field}
      <Count value={value ?? ''} max={rest.maxLength} />
    </div>
  )
}

/** A text box that grows with what is written in it, between `autoSize`'s rows. */
export function TextArea({
  className,
  autoSize,
  showCount = false,
  ref,
  value,
  ...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value'> & {
  value?: string
  autoSize?: { minRows: number; maxRows: number }
  showCount?: boolean
  ref?: Ref<HTMLTextAreaElement>
}) {
  const own = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const box = own.current
    if (box === null || autoSize === undefined) return
    const style = getComputedStyle(box)
    const line = parseFloat(style.lineHeight) || 22
    const frame =
      parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) * 2 || 0
    box.style.height = 'auto'
    const wanted = Math.min(Math.max(box.scrollHeight, autoSize.minRows * line + frame), autoSize.maxRows * line + frame)
    box.style.height = `${wanted}px`
    box.style.overflowY = box.scrollHeight > wanted ? 'auto' : 'hidden'
  }, [value, autoSize?.minRows, autoSize?.maxRows])

  const field = (
    <TextareaBase
      ref={(node) => {
        own.current = node
        if (typeof ref === 'function') ref(node)
        else if (ref) ref.current = node
      }}
      value={value}
      rows={autoSize?.minRows ?? 4}
      className={className}
      {...rest}
    />
  )
  if (!showCount) return field
  return (
    <div>
      {field}
      <Count value={value ?? ''} max={rest.maxLength} />
    </div>
  )
}

/** A whole number between `min` and `max`; empty is `null`. */
export function InputNumber({
  value,
  onChange,
  onPressEnter,
  min,
  max,
  className,
  ref,
  ...rest
}: {
  value: number | null
  onChange: (value: number | null) => void
  onPressEnter?: (event: KeyboardEvent<HTMLInputElement>) => void
  min?: number
  max?: number
  precision?: number
  id?: string
  className?: string
  ref?: Ref<HTMLInputElement>
  'aria-describedby'?: string
}) {
  const { precision: _precision, ...attributes } = rest
  return (
    <InputBase
      ref={ref}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={1}
      value={value ?? ''}
      className={cx('w-24 tabular-nums', className)}
      onChange={(event) => {
        const text = event.target.value.trim()
        if (text === '') return onChange(null)
        const n = Math.round(Number(text))
        onChange(Number.isFinite(n) ? n : null)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onPressEnter?.(event)
      }}
      {...attributes}
    />
  )
}

/** A box to tick, its words beside it; a click on the words ticks it too. */
export function Checkbox({
  checked,
  onChange,
  children,
}: {
  checked: boolean
  /** Called with what the box now says, in the shape of a change event's target. */
  onChange: (event: { target: { checked: boolean } }) => void
  children: ReactNode
}) {
  const textId = useId()
  return (
    <label className="inline-flex min-h-6 items-center gap-2 text-sm text-foreground">
      <CheckboxBase
        checked={checked}
        aria-labelledby={textId}
        onCheckedChange={(state) => onChange({ target: { checked: state === true } })}
      />
      <span id={textId}>{children}</span>
    </label>
  )
}

/** One choice of a few, each a radio button drawn as a bordered pill. */
export function RadioGroup<T extends string>({
  value,
  onChange,
  options,
}: {
  /** Null while none is chosen yet. */
  value: T | null
  onChange: (event: { target: { value: T } }) => void
  options: { value: T; label: string }[]
}) {
  const name = useId()
  return (
    <RadioGroupBase value={value ?? ''} onValueChange={(chosen) => onChange({ target: { value: chosen as T } })}>
      {options.map((option, i) => (
        <label
          key={option.value}
          className="ui-choice inline-flex items-center gap-2 rounded-md border border-gray-300 bg-card px-3 py-2 text-sm font-medium text-gray-700 shadow-xs not-has-aria-checked:hover:bg-background has-aria-checked:border-primary has-aria-checked:bg-accent-soft/40 has-aria-checked:text-foreground has-aria-checked:ring-1 has-aria-checked:ring-primary"
        >
          <RadioGroupItem value={option.value} aria-labelledby={`${name}-${i}`} />
          <span id={`${name}-${i}`}>{option.label}</span>
        </label>
      ))}
    </RadioGroupBase>
  )
}

/** A row of joined buttons, one of them chosen: a radio group underneath (one Tab stop, the arrow keys choose). */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  'aria-label': label,
}: {
  options: { label: string; value: T }[]
  value: T
  onChange: (value: T) => void
  'aria-label': string
}) {
  return (
    <RadioGroupRoot
      aria-label={label}
      value={String(value)}
      onValueChange={(chosen) => {
        const option = options.find((one) => String(one.value) === chosen)
        if (option !== undefined) onChange(option.value)
      }}
      className="inline-flex rounded-md border border-border bg-card p-0.5 text-xs font-medium"
    >
      {options.map((option) => (
        <RadioGroupButton
          key={String(option.value)}
          value={String(option.value)}
          className="ui-segment relative rounded-sm px-2.5 py-1 text-gray-600 not-aria-checked:hover:text-foreground aria-checked:bg-primary aria-checked:text-primary-foreground focus-visible:outline-offset-1"
        >
          {option.label}
        </RadioGroupButton>
      ))}
    </RadioGroupRoot>
  )
}

/**
 * A dialog over the page (components/ui/dialog.tsx): Tab stays inside it, Esc calls `onCancel`, a click beside it does
 * nothing (what was typed in it is not lost), and when it closes the focus goes back to what had it before, unless the
 * page has already put it somewhere. It opens on itself, unless what is in it takes the focus as it appears.
 */
export function Modal({
  open,
  title,
  footer,
  onCancel,
  afterOpenChange,
  children,
  width = 'max-w-lg',
}: {
  open: boolean
  title: ReactNode
  footer?: ReactNode
  onCancel: () => void
  /** Called once it is open, before it would take the focus itself: it may put the focus inside. */
  afterOpenChange?: (opened: boolean) => void
  children?: ReactNode
  /** A Tailwind max-width class. */
  width?: string
}) {
  if (!open) return null
  return (
    <Dialog onClose={onCancel}>
      <DialogContent
        className={width}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        <Opened afterOpenChange={afterOpenChange} />
        <div className="p-6">
          <DialogTitle>{title}</DialogTitle>
          <div className="mt-3 text-sm text-gray-700">{children}</div>
        </div>
        {footer !== undefined && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  )
}

/** Tells the dialog's owner it is open, as its content appears (before the dialog would focus itself). */
function Opened({ afterOpenChange }: { afterOpenChange?: (opened: boolean) => void }) {
  useEffect(() => afterOpenChange?.(true), [])
  return null
}

// ---------------------------------------------------------------------------------------------------------------------
// Building blocks of the pages (HyperUI's analytics dashboard)

/** A white card, `rounded-lg border border-gray-200 bg-white p-5`, with its title and its actions on one line. */
/**
 * An explanation kept out of the way: a small 「?」 beside what it explains, and the words in a popover
 * (components/ui/popover.tsx). It opens while the pointer is over the 「?」, while the keyboard is on it, and on a click
 * or a tap, which keeps it open until the next one; Esc or a click anywhere else closes it. The words are also in the
 * page out of sight, so the button reads them out as its description, open or not. Only for explanations: what has to
 * be done stays on the page.
 */
export function Tip({ about, children, className }: { about: string; children: ReactNode; className?: string }) {
  const tipId = useId()
  const [open, setOpen] = useState(false)
  // Opened by a click, a tap or Enter: it stays open when the pointer or the focus leaves.
  const [kept, setKept] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const leaving = useRef<number>(undefined)
  const stay = () => window.clearTimeout(leaving.current)
  const show = () => (stay(), setOpen(true))
  const hide = () => {
    stay()
    setOpen(false)
    setKept(false)
  }
  // The pointer may cross the gap between the 「?」 and the box without closing it.
  const leave = () => {
    stay()
    if (!kept) leaving.current = window.setTimeout(hide, 120)
  }
  useEffect(() => stay, [])
  const mouse = (event: PointerEvent<HTMLElement>) => event.pointerType === 'mouse'

  return (
    <Popover open={open} onOpenChange={(next) => (next ? show() : hide())}>
      <span className={cx('inline-flex align-middle', className)}>
        <PopoverAnchor asChild>
          <button
            ref={button}
            type="button"
            aria-label={`${about}的说明`}
            aria-describedby={tipId}
            aria-expanded={open}
            onPointerEnter={(event) => mouse(event) && show()}
            onPointerLeave={(event) => mouse(event) && leave()}
            onFocus={(event) => event.currentTarget.matches(':focus-visible') && show()}
            onBlur={() => kept || hide()}
            onClick={() => {
              if (open && kept) hide()
              else {
                show()
                setKept(true)
              }
            }}
            className="grid size-5 place-content-center rounded-full border border-gray-300 bg-card text-xs font-semibold text-gray-600 hover:border-accent hover:text-accent-dark aria-expanded:border-accent aria-expanded:text-accent-dark"
          >
            ?
          </button>
        </PopoverAnchor>
        <span id={tipId} className="visually-hidden">
          {children}
        </span>
      </span>
      {/* The same words, seen: hidden from screen readers, which have them as the button's description. */}
      <PopoverContent
        aria-hidden="true"
        role={undefined}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (button.current?.contains(event.target as Node)) event.preventDefault()
        }}
        onPointerEnter={(event) => mouse(event) && stay()}
        onPointerLeave={(event) => mouse(event) && leave()}
        className="text-left text-xs leading-relaxed font-normal text-gray-600"
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}

export function Card({
  title,
  titleId,
  description,
  actions,
  className,
  children,
  label,
}: {
  title?: ReactNode
  titleId?: string
  description?: ReactNode
  actions?: ReactNode
  className?: string
  children?: ReactNode
  /** The card's name when it has no title. */
  label?: string
}) {
  const ownId = useId()
  const headingId = titleId ?? ownId
  return (
    <CardBase asChild className={className}>
      <section
        aria-labelledby={title === undefined ? undefined : headingId}
        aria-label={title === undefined ? label : undefined}
      >
        {(title !== undefined || actions !== undefined) && (
          <CardHeader>
            {title !== undefined && (
              <div className="flex items-center gap-2">
                <CardTitle id={headingId}>{title}</CardTitle>
                {description !== undefined && <Tip about={typeof title === 'string' ? title : '这一块'}>{description}</Tip>}
              </div>
            )}
            {actions !== undefined && <CardAction>{actions}</CardAction>}
          </CardHeader>
        )}
        {description !== undefined && title === undefined && <CardDescription>{description}</CardDescription>}
        {children}
      </section>
    </CardBase>
  )
}

export type Tone = 'gray' | 'green' | 'yellow' | 'red' | 'indigo' | 'blue'

/** A status in a small rounded label (components/ui/badge.tsx): the words say it, the colour only helps. */
export function Badge({ tone = 'gray', className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
  return (
    <BadgeBase tone={tone} className={className}>
      {children}
    </BadgeBase>
  )
}

/** The hues of the stat tiles, in turn; each has `.tile-<hue>` in styles.css. */
export const HUES = ['teal', 'sky', 'violet', 'amber', 'rose', 'emerald'] as const
export type Hue = (typeof HUES)[number]

/** The classes of a stat tile of `hue` (the `i`-th tile takes the `i`-th hue, round again). */
export function tileClass(hue: Hue | number): string {
  const name = typeof hue === 'number' ? HUES[hue % HUES.length] : hue
  return cn(`tile tile-${name} p-5`, cardSurface)
}

/** The name of a stat tile, in its hue. */
export const TILE_LABEL = 'tile-label block text-sm font-medium'

/** A line of label and value (HyperUI's details list), inside a `<dl className="divide-y divide-gray-200">`. */
export function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 py-3 sm:grid-cols-3 sm:gap-4">
      <dt className="font-medium text-gray-900">{label}</dt>
      <dd className="text-gray-700 sm:col-span-2">{children}</dd>
    </div>
  )
}

// The line's colour, from the theme (styles.css): the accent, or the red of a number that went the wrong way.
const SPARK = { indigo: 'var(--color-accent)', red: 'var(--color-chart-worse)' }

/**
 * A small daily line under a number, with its axes: the highest and lowest value on the left, the first and last day
 * below, and the last day's point marked. It repeats the numbers of the charts further down the page, so a reader of
 * the page is not read it again.
 */
export function Sparkline({
  values,
  dates,
  format,
  tone = 'indigo',
}: {
  values: number[]
  /** `YYYY-MM-DD` of each value; with `format`, the axes are labelled. */
  dates?: string[]
  format?: (value: number) => string
  tone?: keyof typeof SPARK
}) {
  if (values.length < 2) return <div className="h-14" aria-hidden="true" />
  const width = 120
  const height = 48
  const high = Math.max(...values)
  const low = Math.min(...values)
  const span = high - low || 1
  const x = (i: number) => (i / (values.length - 1)) * width
  const y = (value: number) => height - 4 - ((value - low) / span) * (height - 8)
  const line = values.map((value, i) => `${x(i).toFixed(1)},${y(value).toFixed(1)}`).join(' ')
  const last = values[values.length - 1]!
  const svg = (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block h-12 w-full overflow-visible">
      <line x1="0" x2={width} y1={height / 2} y2={height / 2} className="stroke-gray-200" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
      <polyline
        points={line}
        fill="none"
        style={{ stroke: SPARK[tone] }}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={x(values.length - 1)} cy={y(last)} r="2.5" style={{ fill: SPARK[tone] }} />
    </svg>
  )
  if (dates === undefined || format === undefined) return <div aria-hidden="true">{svg}</div>
  const short = (date: string) => {
    const [, month, day] = date.split('-').map(Number)
    return `${month}/${day}`
  }
  return (
    <figure aria-hidden="true" className="text-2xs text-gray-500 tabular-nums">
      <div className="flex gap-1.5">
        <div className="flex flex-col justify-between text-right">
          <span>{format(high)}</span>
          <span>{format(low)}</span>
        </div>
        <div className="min-w-0 flex-1 border-b border-l border-gray-300">{svg}</div>
      </div>
      <div className="mt-0.5 flex justify-between pl-8">
        <span>{short(dates[0] ?? '')}</span>
        <span>最近 {values.length} 天</span>
        <span>{short(dates[dates.length - 1] ?? '')}</span>
      </div>
    </figure>
  )
}

export const PAGE_ACTIONS_ID = 'page-actions'

/**
 * Puts a page's main actions in the header, right of its title (the template's "New report"). A page shown without
 * the frame (on its own, as in the tests) keeps them where it put them.
 */
export function PageActions({ children }: { children: ReactNode }) {
  // undefined until the header is looked for, before the first paint.
  const [slot, setSlot] = useState<HTMLElement | null>()
  useLayoutEffect(() => setSlot(document.getElementById(PAGE_ACTIONS_ID)), [])
  if (slot === undefined) return null
  return slot === null ? <div className="mb-4 flex flex-wrap justify-end gap-2">{children}</div> : createPortal(children, slot)
}
