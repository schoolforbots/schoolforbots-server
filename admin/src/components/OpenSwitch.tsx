import { useRef, useState, type ReactNode } from 'react'
import { useMay } from '../account.js'
import { moment } from '../labels.js'
import { DESKTOP, useMedia } from '../media.js'
import { Badge, Button, Card } from '../ui.js'
import { useSchoolZone } from '../zone.js'
import { Confirm } from './Confirm.js'
import { Done } from './Done.js'

// Whether something of the school is open to parents, on the page of that thing: which it is now and what that means,
// and the admin's button to change it, on a second click and on a computer. For what is not among the switches of
// 开关和维护, which maintenance may change too.

/** One way of changing it. */
interface Change {
  /** The button that asks, and does it in the dialog. */
  button: string
  title: string
  busy: string
  cancel: string
  /** What doing it will do, in the dialog. */
  will: ReactNode
  /** Said once it is done. */
  done: string
}

export function OpenSwitch({
  open,
  changedAt,
  means,
  opening,
  closing,
  change,
}: {
  open: boolean
  /** When it was last changed; null before the first time. */
  changedAt: string | null
  /** What it is for the parents while it is so. */
  means: string
  opening: Change
  closing: Change
  /** Does it; fails with the server's ApiError. */
  change: (open: boolean) => Promise<void>
}) {
  const zone = useSchoolZone()
  const mayChange = useMay()
  const onComputer = useMedia(DESKTOP)
  const [asking, setAsking] = useState(false)
  const [done, setDone] = useState<{ text: string; n: number }>()
  const opener = useRef<HTMLButtonElement>(null)
  const next = open ? closing : opening

  return (
    <Card
      title="是否开放"
      actions={
        mayChange &&
        onComputer && (
          <Button ref={opener} onClick={() => setAsking(true)}>
            {next.button}
          </Button>
        )
      }
    >
      <div className="mt-4 space-y-3 text-sm text-gray-700">
        <p className="flex flex-wrap items-center gap-2">
          <Badge tone={open ? 'green' : 'gray'}>{open ? '现在开放' : '现在关闭'}</Badge>
          <span>{means}</span>
        </p>
        <p className="text-xs text-gray-600">
          {changedAt === null ? '还没有打开过。' : `最近一次${open ? '打开' : '关闭'}：${moment(changedAt, zone)}。`}
          {!mayChange ? '只有管理员能打开和关闭。' : !onComputer && '打开和关闭请在电脑上操作。'}
        </p>
        {done !== undefined && <Done key={done.n} text={done.text} />}
      </div>
      {asking && (
        <Confirm
          title={next.title}
          confirm={next.button}
          busy={next.busy}
          cancel={next.cancel}
          onCancel={() => {
            setAsking(false)
            opener.current?.focus()
          }}
          onConfirm={async () => {
            await change(!open)
            setAsking(false)
            setDone((last) => ({ text: next.done, n: (last?.n ?? 0) + 1 }))
          }}
        >
          {next.will}
          <p>这次改动会记进操作记录。</p>
        </Confirm>
      )}
    </Card>
  )
}
