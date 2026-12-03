import { useId, useRef, useState } from 'react'
import { useMay } from '../account.js'
import { removeWallNote, request, useLoad, wallsPath, type ApiError, type WallFilter, type WallId, type WallNoteRow, type WallNotesPage } from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { StudentLink } from '../components/StudentLink.js'
import { CELL, DataTable } from '../components/Tables.js'
import { NativeSelect } from '../components/ui/native-select.js'
import { cardSurface } from '../components/ui/card.js'
import { useFocusOnMount } from '../focus.js'
import { moment } from '../labels.js'
import { cn } from '../lib/utils.js'
import { Badge, Button, Card, Input, TextArea, Tip } from '../ui.js'
import { useSchoolZone } from '../zone.js'

// 留言墙, for operations and customer service: the notes of the four message walls, newest first, 50 at a time, by
// wall, student, word and day; the ones taken down too, marked, with who took them down and why. Operations (and the
// admin) may take a note down, with a reason and a second click: the students and the website stop seeing it at once,
// the row stays until the nightly job deletes it as it would any note, and 操作记录 records who did it.

const LABEL = 'mb-1 block text-sm font-medium text-gray-700'
/** The most characters a reason may have, as the server takes it. */
const REASON_MAX = 200
const NO_FILTER: WallFilter = { wall: '', student: '', q: '', date: '' }

function Done({ text }: { text: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-800" role="status">
      {text}
    </p>
  )
}

/** The note a note answers, above its words: its first characters, or that it is gone. */
function Answering({ replyTo }: { replyTo: NonNullable<WallNoteRow['replyTo']> }) {
  return (
    <span className="mb-1 block text-xs text-gray-500">
      回复第 {replyTo.id} 句：{replyTo.excerpt === null ? '（原留言已经删掉了）' : `“${replyTo.excerpt}”`}
    </span>
  )
}

export function Walls() {
  const zone = useSchoolZone()
  const titleId = useId()
  const ids = { wall: useId(), student: useId(), q: useId(), date: useId(), reason: useId() }
  const mayRemove = useMay('ops')
  // What the fields say, and what the list is narrowed to (set by 筛选).
  const [fields, setFields] = useState<WallFilter>(NO_FILTER)
  const [filter, setFilter] = useState<WallFilter>(NO_FILTER)
  const key = wallsPath(filter, null)
  const first = useLoad<WallNotesPage>(key)
  // The pages read after the first, by the button; started again when the first page is.
  const [more, setMore] = useState<{ for: string; notes: WallNoteRow[]; next: number | null }>()
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<string>()
  // Notes taken down here, as the server answered: they replace the rows read before.
  const [changed, setChanged] = useState<Map<number, WallNoteRow>>(new Map())
  const [asking, setAsking] = useState<WallNoteRow>()
  const [reason, setReason] = useState('')
  const [done, setDone] = useState<{ text: string; n: number }>()
  const opener = useRef<HTMLButtonElement | null>(null)

  const loadedMore = more !== undefined && more.for === key ? more : undefined
  const rows = [...(first.data?.notes ?? []), ...(loadedMore?.notes ?? [])].map((note) => changed.get(note.id) ?? note)
  const next = loadedMore !== undefined ? loadedMore.next : (first.data?.nextBefore ?? null)
  const walls = first.data?.walls ?? []
  const wallName = (id: WallId) => walls.find((wall) => wall.id === id)?.name ?? id

  async function readOlder() {
    if (next === null) return
    setReading(true)
    setFailure(undefined)
    try {
      const page = await request<WallNotesPage>('GET', wallsPath(filter, next))
      setMore({ for: key, notes: [...(loadedMore?.notes ?? []), ...page.notes], next: page.nextBefore })
    } catch (error) {
      setFailure((error as ApiError).message)
    } finally {
      setReading(false)
    }
  }

  function ask(note: WallNoteRow, button: HTMLButtonElement) {
    opener.current = button
    setReason('')
    setAsking(note)
  }

  function close() {
    setAsking(undefined)
    opener.current?.focus()
  }

  let dialog = null
  if (asking !== undefined) {
    const said = reason.trim()
    dialog = (
      <Confirm
        title={`移除第 ${asking.id} 句？`}
        confirm="移除这一句"
        busy="正在移除"
        cancel="先不移除"
        danger
        canConfirm={said !== '' && [...said].length <= REASON_MAX}
        onCancel={close}
        onConfirm={async () => {
          const removed = await removeWallNote(asking.id, said)
          setChanged((last) => new Map(last).set(removed.id, removed))
          setAsking(undefined)
          setDone((last) => ({ text: `已移除第 ${removed.id} 句，学生和网站上都看不到了。`, n: (last?.n ?? 0) + 1 }))
        }}
      >
        <p>{`${asking.student.displayName} 在${wallName(asking.wallId)}上写的：“${asking.text}”`}</p>
        <p>移除以后学生和学校网站马上看不到这一句；回复它的留言会显示“原留言已经不在了”。数据库里留着这一句和移除的原因，到期后和其他留言一样删掉。这次移除会记进操作记录。</p>
        <div>
          <label htmlFor={ids.reason} className={LABEL}>
            移除的原因（必填）
          </label>
          <TextArea
            id={ids.reason}
            value={reason}
            maxLength={REASON_MAX}
            showCount
            autoSize={{ minRows: 2, maxRows: 5 }}
            placeholder="例如：广告、骂人、透露了个人信息"
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      </Confirm>
    )
  }

  let body
  if (first.data === undefined) {
    body = first.error === undefined ? <Loading what="留言" /> : <Failed what="留言" reason={first.error.message} retry={first.reload} />
  } else if (rows.length === 0) {
    body = <Empty why={key === wallsPath(NO_FILTER, null) ? '四张墙上还没有留言。' : '没有符合条件的留言，换个条件看看。'} />
  } else {
    body = (
      <>
        <DataTable
          caption="留言"
          quietCaption
          head={[
            { label: '时间', fit: true },
            { label: '墙', min: '5rem' },
            { label: '学生', min: '8rem' },
            { label: '内容', min: '12rem' },
            { label: '状态', fit: true, clamp: false },
          ]}
          wide
        >
          {rows.map((note) => (
            <tr key={note.id}>
              <td className={`${CELL} whitespace-nowrap tabular-nums`}>{moment(note.createdAt, zone)}</td>
              <td className={CELL}>{wallName(note.wallId)}</td>
              <td className={CELL}>
                <StudentLink studentId={note.student.studentId}>{note.student.displayName}</StudentLink>
              </td>
              <td className={`${CELL} break-words`}>
                {note.replyTo !== null && <Answering replyTo={note.replyTo} />}
                <span className={note.removed === null ? 'text-gray-900' : 'text-gray-500 line-through'}>{note.text}</span>
                <span className="mt-1 block text-xs text-gray-500">第 {note.id} 句</span>
              </td>
              <td className={`${CELL} whitespace-nowrap`}>
                {note.removed !== null ? (
                  <span className="flex flex-col items-start gap-1">
                    <Badge tone="red">已移除</Badge>
                    <span className="text-xs whitespace-normal text-gray-600">
                      {`${note.removed.by} 于 ${moment(note.removed.at, zone)}：${note.removed.reason}`}
                    </span>
                  </span>
                ) : mayRemove ? (
                  <Button size="small" onClick={(event) => ask(note, event.currentTarget)} aria-label={`移除第 ${note.id} 句`}>
                    移除
                  </Button>
                ) : (
                  <Badge tone="green">在墙上</Badge>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {next === null ? (
            <p className="text-sm text-gray-600">没有更早的留言了。</p>
          ) : (
            <Button onClick={() => void readOlder()} disabled={reading}>
              {reading ? '正在读取更早的留言' : '再读更早的留言'}
            </Button>
          )}
          {failure !== undefined && (
            <p className="text-sm text-red-700" role="alert">
              没能读取更早的留言。{failure}
            </p>
          )}
        </div>
      </>
    )
  }

  return (
    <div className="space-y-6">
      <form
        className={cn(cardSurface, 'flex flex-wrap items-end gap-3 p-4 md:p-5')}
        role="search"
        aria-label="筛选留言"
        onSubmit={(event) => {
          event.preventDefault()
          setFilter({ ...fields, student: fields.student.trim().replace(/^#/, ''), q: fields.q.trim() })
        }}
      >
        <div>
          <label htmlFor={ids.wall} className={LABEL}>
            墙
          </label>
          <NativeSelect id={ids.wall} className="w-40" value={fields.wall} onChange={(event) => setFields({ ...fields, wall: event.target.value as WallId | '' })}>
            <option value="">全部四张墙</option>
            {walls.map((wall) => (
              <option key={wall.id} value={wall.id}>
                {wall.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div>
          <label htmlFor={ids.student} className={LABEL}>
            学号
          </label>
          <Input id={ids.student} className="w-32" inputMode="numeric" placeholder="例如 37" value={fields.student} onChange={(event) => setFields({ ...fields, student: event.target.value })} />
        </div>
        <div>
          <label htmlFor={ids.q} className={LABEL}>
            关键词
          </label>
          <Input id={ids.q} className="w-48 max-w-full" placeholder="留言里的字" value={fields.q} onChange={(event) => setFields({ ...fields, q: event.target.value })} />
        </div>
        <div>
          <label htmlFor={ids.date} className={LABEL}>
            日期
          </label>
          <Input id={ids.date} type="date" className="date-input" value={fields.date} onChange={(event) => setFields({ ...fields, date: event.target.value })} />
        </div>
        <Button type="primary" htmlType="submit">
          筛选
        </Button>
        <Button
          onClick={() => {
            setFields(NO_FILTER)
            setFilter(NO_FILTER)
          }}
        >
          清空
        </Button>
      </form>
      {done !== undefined && <Done key={done.n} text={done.text} />}
      <Card
        title={
          <span className="inline-flex items-center gap-2">
            留言墙
            <Tip about="留言墙">
              全校一张、小学部初中部高中部各一张。学生在每张墙上看到最新的 100 句；被挤出去的留言和移除的留言，过一段时间由夜里的例行任务删掉。{mayRemove ? '不合适的留言可以移除，要写原因。' : '移除留言要找运营团队。'}
            </Tip>
          </span>
        }
        titleId={titleId}
      >
        <div className="mt-4">{body}</div>
      </Card>
      {dialog}
    </div>
  )
}
