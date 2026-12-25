import { useId, useState } from 'react'
import { actionsPath, request, useLoad, type ActionRecord, type ApiError } from '../api.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { CELL, DataTable } from '../components/Tables.js'
import { moment } from '../labels.js'
import { Badge, Button, Card, Input, Tip, type Tone } from '../ui.js'
import { useSchoolZone } from '../zone.js'
import { StudentLink } from '../components/StudentLink.js'
import { cardSurface } from '../components/ui/card.js'
import { cn } from '../lib/utils.js'

// 操作记录, the admin's alone: what the accounts did that touches a person, newest first, 50 at a time. Showing an
// email or an address in full, opening a private conversation, penalties, the day's tries given back, the accounts.
// The record never holds the email, the address or the words: only who, when, what and on whom.

/** How heavy an action is, by its colour: amber for seeing what is masked, red for a penalty, the rest calm. */
function toneOf(action: string): Tone {
  if (action.startsWith('reveal_') || action === 'view_conversation') return 'yellow'
  if (['suspend', 'withdraw', 'delete_intro', 'remove_wall_note', 'remove_art_picture', 'remove_portrait'].includes(action)) return 'red'
  if (action.endsWith('_account') || action === 'change_roles' || action === 'reset_credentials') return 'indigo'
  return 'green'
}

const TARGET_NAMES: Record<string, string> = { student: '学号', message: '消息', account: '账号', wall_note: '留言', art_picture: '画', lesson: '课程', lesson_day: '课位', questionnaire: '问卷版本', questionnaire_parent: '家长编号' }

function target(record: ActionRecord): string {
  const name = record.detail.name
  if (record.target.kind === 'account' && typeof name === 'string') return `账号 ${name}`
  if (record.target.kind === 'portraits') return '首页大合照'
  const student = record.detail.studentId
  if (record.target.kind === 'message' && typeof student === 'number') return `消息 ${record.target.id}（学号 ${student}）`
  return `${TARGET_NAMES[record.target.kind] ?? record.target.kind} ${record.target.id}`
}

export function Actions() {
  const zone = useSchoolZone()
  const titleId = useId()
  const filterId = useId()
  const [text, setText] = useState('')
  const [account, setAccount] = useState('')
  const first = useLoad<{ actions: ActionRecord[]; nextBefore: string | null }>(actionsPath(null, account))
  // The pages read after the first, by the button; started again when the first page is.
  const [more, setMore] = useState<{ for: string; actions: ActionRecord[]; next: string | null }>()
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<string>()

  const loadedMore = more !== undefined && more.for === account ? more : undefined
  const rows = [...(first.data?.actions ?? []), ...(loadedMore?.actions ?? [])]
  const next = loadedMore !== undefined ? loadedMore.next : (first.data?.nextBefore ?? null)

  async function readOlder() {
    if (next === null) return
    setReading(true)
    setFailure(undefined)
    try {
      const page = await request<{ actions: ActionRecord[]; nextBefore: string | null }>('GET', actionsPath(next, account))
      setMore({ for: account, actions: [...(loadedMore?.actions ?? []), ...page.actions], next: page.nextBefore })
    } catch (error) {
      setFailure((error as ApiError).message)
    } finally {
      setReading(false)
    }
  }

  let body
  if (first.data === undefined) {
    body = first.error === undefined ? <Loading what="操作记录" /> : <Failed what="操作记录" reason={first.error.message} retry={first.reload} />
  } else if (rows.length === 0) {
    body = <Empty why={account === '' ? '还没有操作记录。' : `${account} 还没有操作记录。`} />
  } else {
    body = (
      <>
        <DataTable caption="操作记录" quietCaption head={[{ label: '时间', fit: true }, { label: '账号', fit: true }, '做了什么', { label: '对象', fit: true }]} wide>
          {rows.map((record) => (
            <tr key={record.id}>
              <td className={`${CELL} whitespace-nowrap tabular-nums`}>{moment(record.at, zone)}</td>
              <td className={`${CELL} font-semibold whitespace-nowrap text-gray-900`}>{record.account}</td>
              <td className={CELL}>
                <Badge tone={toneOf(record.action)}>{record.text}</Badge>
              </td>
              <td className={`${CELL} whitespace-nowrap`}>
                {record.target.kind === 'student' ? (
                  <StudentLink studentId={Number(record.target.id)}>{target(record)}</StudentLink>
                ) : typeof record.detail.studentId === 'number' ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {`消息 ${record.target.id}`}
                    <StudentLink studentId={record.detail.studentId}>学号 {record.detail.studentId}</StudentLink>
                  </span>
                ) : (
                  target(record)
                )}
              </td>
            </tr>
          ))}
        </DataTable>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {next === null ? (
            <p className="text-sm text-gray-600">没有更早的记录了。</p>
          ) : (
            <Button onClick={() => void readOlder()} disabled={reading}>
              {reading ? '正在读取更早的记录' : '再读更早的记录'}
            </Button>
          )}
          {failure !== undefined && (
            <p className="text-sm text-red-700" role="alert">
              没能读取更早的记录。{failure}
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
        aria-label="按账号筛选"
        onSubmit={(event) => {
          event.preventDefault()
          setAccount(text.trim().toLowerCase())
        }}
      >
        <div>
          <label htmlFor={filterId} className="mb-1 block text-sm font-medium text-gray-700">
            只看这个账号
          </label>
          <Input id={filterId} className="w-56 max-w-full" placeholder="例如 cs1，空着看全部" value={text} onChange={(event) => setText(event.target.value)} />
        </div>
        <Button type="primary" htmlType="submit">
          筛选
        </Button>
      </form>
      <Card
        title={
          <span className="inline-flex items-center gap-2">
            操作记录
            <Tip about="操作记录">
              各个账号做过的、涉及学生和账号的事：看完整邮箱和 IP、查看私聊、处罚、恢复次数、账号的改动，家长问卷的开关和导出，首页大合照的审核、取下和开关。不记邮箱、IP 和消息内容本身。
            </Tip>
          </span>
        }
        titleId={titleId}
      >
        <div className="mt-4">{body}</div>
      </Card>
    </div>
  )
}
