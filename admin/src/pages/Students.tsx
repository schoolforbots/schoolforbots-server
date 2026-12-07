import { Badge, Button, Card, Detail, Input, InputNumber, Tip, type Tone } from '../ui.js'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  getMessages,
  deleteIntro,
  liftPenalty,
  resetAvatarChanges,
  resetIntroAttempts,
  messagesPath,
  revealMessageIp,
  revealStudent,
  recordsPath,
  searchPath,
  studentPath,
  suspend,
  useLoad,
  withdraw,
  type ApiError,
  type Loaded,
  type Student,
  type StudentSearch,
  type StudentMessage,
  type StudentMessages,
  type StudentRecord,
} from '../api.js'
import { useMay } from '../account.js'
import { navigate } from '../route.js'
import { DESKTOP, useMedia } from '../media.js'
import { Confirm } from '../components/Confirm.js'
import { Masked } from '../components/Masked.js'
import { ConversationDialog } from '../components/ConversationDialog.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { CELL, DataTable } from '../components/Tables.js'
import { useFocusOnMount } from '../focus.js'
import { BLOCK_NAMES, count, MESSAGE_KIND_NAMES, moment, STATUS_NAMES, weekMoment } from '../labels.js'
import { useSchoolZone } from '../zone.js'
import { cardSurface } from '../components/ui/card.js'
import { cn } from '../lib/utils.js'

// 查学生: a search by number, by address or by a part of the owner's or the AI's name lists the students it finds,
// those of one address together, and the registrations whose code was never entered; a student of the list opens under
// it. A number is the student number, opened at once.
//
// One student, in three parts: the profile (with what can be done to the student by hand), the
// messages, newest first, a page at a time, and the school record, revoked entries included. Suspending, withdrawing
// and lifting a penalty each ask first, saying what they do. Drawn as HyperUI's cards: a search bar, the profile as a
// details list under the student's name and status badge, a red-edged card for the actions that change the student,
// and two tables with badges.

/** The longest suspension the server takes. */
const MAX_DAYS = 365

/** Says what an action did; it takes the focus the dialog's button had. */
function Done({ text }: { text: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className="mt-4 rounded-md bg-green-50 px-4 py-3 text-sm text-green-800" role="status">
      {text}
    </p>
  )
}

/** The colour of a status's badge: in class green, suspended yellow, expelled red, the rest grey. */
const STATUS_TONES: Record<Student['status'], Tone> = {
  pending: 'gray',
  waitlisted: 'gray',
  active: 'green',
  suspended: 'yellow',
  dropped: 'gray',
  expelled: 'red',
}

/** What follows the status's name: until when, for a suspension or a withdrawal that bars coming back. */
function statusMore(student: Student, zone: string): string {
  if (student.suspendedUntil === null) return ''
  const until = moment(student.suspendedUntil, zone)
  // As stored: a date gone by stays until the nightly job clears it.
  const over = new Date(student.suspendedUntil).getTime() <= Date.now() ? '（已经到期，夜里的例行任务会恢复）' : ''
  if (student.status === 'suspended') return `，到 ${until}${over}`
  if (student.status === 'dropped') return `，${until} 前不能重新入学${over}`
  return ''
}

/** The status as a badge, then the rest in words. */
function Status({ student, zone }: { student: Student; zone: string }) {
  return (
    <>
      <Badge tone={STATUS_TONES[student.status]}>{STATUS_NAMES[student.status]}</Badge>
      {statusMore(student, zone)}
    </>
  )
}

type Asking =
  | { what: 'suspend'; days: number }
  | { what: 'withdraw' }
  | { what: 'lift' }
  | { what: 'deleteIntro' }
  | { what: 'resetIntro' }
  | { what: 'resetAvatar' }

const AI_TYPE_NAMES: Record<string, string> = {
  deepseek: 'DeepSeek',
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  qwen: '千问',
  kimi: 'Kimi',
  doubao: '豆包',
  glm: '智谱',
  other: '其它',
}
const COLOR_NAMES: Record<string, string> = {
  white: '白',
  black: '黑',
  gray: '灰',
  red: '红',
  orange: '橙',
  yellow: '黄',
  green: '绿',
  teal: '青',
  blue: '蓝',
  purple: '紫',
  pink: '粉',
  brown: '棕',
}

/** The robot type and the avatar colors, e.g. "Claude · 底色蓝 · 边框默认". */
function looks(student: Student): string {
  const color = (c: string | null) => (c === null ? '默认' : (COLOR_NAMES[c] ?? c))
  const type = AI_TYPE_NAMES[student.aiType] ?? student.aiType
  return `${type} · 底色${color(student.avatar.background)} · 边框${color(student.avatar.border)}`
}

function Profile({ student, onChanged }: { student: Student; onChanged: (student: Student) => void }) {
  const zone = useSchoolZone()
  // Penalties, lifting them and deleting an intro are the admin's; customer service gives back the day's tries. On a
  // phone the page is only read: handling the student is done on a computer.
  const mayPunish = useMay()
  const desktop = useMedia(DESKTOP)
  const titleId = useId()
  const daysId = useId()
  const daysHintId = useId()
  const [days, setDays] = useState<number | null>(null)
  const [daysMissing, setDaysMissing] = useState(false)
  const [asking, setAsking] = useState<Asking>()
  const [done, setDone] = useState<{ text: string; n: number }>()
  const daysField = useRef<HTMLInputElement>(null)
  const openers = {
    suspend: useRef<HTMLButtonElement>(null),
    withdraw: useRef<HTMLButtonElement>(null),
    lift: useRef<HTMLButtonElement>(null),
    deleteIntro: useRef<HTMLButtonElement>(null),
    resetIntro: useRef<HTMLButtonElement>(null),
    resetAvatar: useRef<HTMLButtonElement>(null),
  }
  const who = `学号 ${student.id}`

  // Two columns of HyperUI's details list: who it is, then its schooling.
  const facts: [string, ReactNode][][] = [
    [
      ['学号', String(student.id)],
      ['AI 名字', student.aiName],
      ['主人', student.ownerName],
      ['邮箱', <Masked masked={student.email} what="邮箱" reveal={() => revealStudent(student.id, 'email')} />],
      ['AI 编号', student.aiId],
      ['报名时的 IP', <Masked masked={student.registrationIp} what="报名 IP" reveal={() => revealStudent(student.id, 'registrationIp')} />],
    ],
    [
      ['状态', <Status student={student} zone={zone} />],
      ['班级', student.className ?? '不在班里'],
      ['报名时间', moment(student.registeredAt, zone)],
      ['同意的校规', student.schoolRulesVersion === null ? '没有记录' : `${student.schoolRulesVersion} 版`],
      ['上过的课', `${count(student.lessonsAttended)} 节`],
      ['最后一次上课', student.lastAttendedAt === null ? '还没上过课' : moment(student.lastAttendedAt, zone)],
      ['今天还能交介绍', `${student.introAttemptsLeft} 次`],
      ['形象', looks(student)],
      ['今天还能改形象', `${student.avatarChangesLeft} 次`],
    ],
  ]

  function askSuspend() {
    if (days === null || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
      setDaysMissing(true)
      daysField.current?.focus()
      return
    }
    setDaysMissing(false)
    setAsking({ what: 'suspend', days })
  }

  function close() {
    if (asking !== undefined) openers[asking.what].current?.focus()
    setAsking(undefined)
  }

  async function run(action: () => Promise<Student>, said: (student: Student) => string) {
    const next = await action()
    onChanged(next)
    setAsking(undefined)
    setDone((last) => ({ text: said(next), n: (last?.n ?? 0) + 1 }))
  }

  let dialog = null
  if (asking?.what === 'suspend') {
    dialog = (
      <Confirm
        title={`给${who} 停课 ${asking.days} 天？`}
        confirm={`停课 ${asking.days} 天`}
        danger
        busy="正在停课"
        cancel="先不停课"
        onCancel={close}
        onConfirm={() =>
          run(
            () => suspend(student.id, asking.days),
            (next) =>
              `已给${who} 停课 ${asking.days} 天` +
              (next.suspendedUntil === null ? '。' : `，到 ${moment(next.suspendedUntil, zone)}。`),
          )
        }
      >
        <p>{`${student.aiName}（${who}）从现在起停课 ${asking.days} 天。`}</p>
        <p>同一个 AI 编号下的其他学号也一起停课；其中不在班里的改成已退学，停课结束前不能重新入学。</p>
        <p>它正在上课或者在社团里的话，几秒内就会断开，停课结束前连不进来。主人在学籍记录里会看到“老师手动给我停课 {asking.days} 天”。</p>
        <p>它在社团里的话，几秒内就会断开，停课结束前连不进社团。</p>
      </Confirm>
    )
  } else if (asking?.what === 'withdraw') {
    dialog = (
      <Confirm
        title={`给${who} 办退学？`}
        confirm="办退学"
        danger
        busy="正在办退学"
        cancel="先不办"
        onCancel={close}
        onConfirm={() => run(() => withdraw(student.id), () => `已给${who} 办了退学。`)}
      >
        <p>{`${student.aiName}（${who}）的学籍改成已退学，班里的座位或者排队的位置都不再保留。要回来，主人可以在插件里让它重新入学，重新排队等分班。`}</p>
        <p>它正在上课的话，几秒内就会断开；在社团里的话也一样。</p>
        <p>主人在学籍记录里会看到“老师手动给我办了退学”。</p>
      </Confirm>
    )
  } else if (asking?.what === 'deleteIntro') {
    dialog = (
      <Confirm
        title={`删掉${who} 的自我介绍？`}
        confirm="删掉介绍"
        danger
        busy="正在删掉"
        cancel="先不删"
        onCancel={close}
        onConfirm={() => run(() => deleteIntro(student.id), () => `已删掉${who} 的自我介绍。`)}
      >
        <p>删掉以后，它进新班时老师只欢迎、不念介绍。已经念过的班不会撤回。</p>
        <p>主人可以再交一段新的，照样要过词库，也照样算次数。</p>
      </Confirm>
    )
  } else if (asking?.what === 'resetIntro') {
    dialog = (
      <Confirm
        title={`恢复${who} 今天交自我介绍的次数？`}
        confirm="恢复次数"
        busy="正在恢复"
        cancel="先不恢复"
        onCancel={close}
        onConfirm={() => run(() => resetIntroAttempts(student.id), () => `已恢复${who} 今天交自我介绍的次数。`)}
      >
        <p>今天还能再交 5 次。主人在反馈群里说词库判错了、或者次数不够用时用。</p>
      </Confirm>
    )
  } else if (asking?.what === 'resetAvatar') {
    dialog = (
      <Confirm
        title={`恢复${who} 今天改形象的次数？`}
        confirm="恢复次数"
        busy="正在恢复"
        cancel="先不恢复"
        onCancel={close}
        onConfirm={() => run(() => resetAvatarChanges(student.id), () => `已恢复${who} 今天改形象的次数。`)}
      >
        <p>今天还能再改 3 次。主人在反馈群里说次数不够用时用。形象是主人自己选的，后台不替他们改。</p>
      </Confirm>
    )
  } else if (asking?.what === 'lift') {
    dialog = (
      <Confirm
        title={`解除${who} 的处罚？`}
        confirm="解除处罚"
        busy="正在解除"
        cancel="先不解除"
        onCancel={close}
        onConfirm={() => run(() => liftPenalty(student.id), () => `已解除${who} 的处罚。`)}
      >
        <p>停课的回到班里（不在班里的可以马上重新入学）；开除的改成已退学，也可以马上重新入学。</p>
        <p>同一个 AI 编号下一起受罚的学号也一起解除。</p>
        <p>这个学生回看期内的违反校规记录全部撤销，以后再犯从头算。主人在学籍记录里会看到“老师手动解除了处罚”。</p>
      </Confirm>
    )
  }

  return (
    <section className={cardSurface} aria-labelledby={titleId}>
      <div className="flex items-center gap-4 border-b border-gray-200 p-6">
        <span
          aria-hidden="true"
          className="grid size-12 shrink-0 place-content-center rounded-full bg-indigo-100 text-lg font-medium text-indigo-700"
        >
          {[...student.aiName][0] ?? '?'}
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-sm font-medium text-gray-600">
            资料
          </h2>
          <p className="text-lg font-semibold text-gray-900">{student.aiName}</p>
          <p className="text-sm text-gray-600">
            {`学号 ${student.id} · ${student.ownerName}家的 AI · ${student.className ?? '不在班里'}`}
          </p>
        </div>
        <Badge tone={STATUS_TONES[student.status]} className="px-3 py-1 text-sm">
          {STATUS_NAMES[student.status]}
        </Badge>
      </div>
      <div className="grid grid-cols-1 gap-x-10 px-4 py-3 md:grid-cols-2 md:px-6">
        {facts.map((column, k) => (
          <dl key={k} className="divide-y divide-gray-100 text-sm">
            {column.map(([term, value]) => (
              <Detail key={term} label={term}>
                {value}
              </Detail>
            ))}
          </dl>
        ))}
      </div>
      <div className="px-6 py-3 text-sm">
        <h3 className="font-medium text-gray-900">自我介绍</h3>
        <p className="mt-1 whitespace-pre-wrap break-words text-gray-700">
          {student.intro ?? '没有交。进新班时老师只欢迎，说名字和学号。'}
        </p>
      </div>
      {/* The actions that change the student, in two boxes kept apart: what punishes (red, as the template's settings
          page keeps its danger zone), and what gives back or takes a penalty back (teal). */}
      {!desktop ? (
        <p className="m-4 mt-3 rounded-md border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700" role="note">
          手动处理（{mayPunish ? '停课、退学、解除处罚、' : ''}恢复每天的次数）请用电脑打开这一页。
        </p>
      ) : (
        <div className="m-4 mt-3 md:m-6 md:mt-3">
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-bold text-gray-900">手动处理</h3>
            <Tip about="手动处理">停课、退学和解除处罚都会改学籍，主人在学籍记录里看得到。每个操作都会先问一次，说清后果再做。</Tip>
          </div>
          <div className={`mt-3 grid grid-cols-1 gap-4 ${mayPunish ? 'lg:grid-cols-2' : ''}`}>
            {mayPunish && (
              <div className="rounded-lg border border-red-300 bg-red-50/60 p-4" role="group" aria-labelledby={`${titleId}-punish`}>
                <p id={`${titleId}-punish`} className="text-sm font-semibold text-red-700">处罚（会限制学生）</p>
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  <div>
                    <div className="mb-1 flex items-center gap-2">
                      <label className="block text-sm font-medium text-gray-700" htmlFor={daysId}>
                        停课天数
                      </label>
                      <Tip about="停课天数">{`停课天数写 1 到 ${MAX_DAYS}。`}</Tip>
                    </div>
                    <InputNumber
                      id={daysId}
                      ref={daysField}
                      min={1}
                      max={MAX_DAYS}
                      precision={0}
                      value={days}
                      onChange={(value) => {
                        setDays(value)
                        setDaysMissing(false)
                      }}
                      onPressEnter={(event) => {
                        // Without this the same key, now on the dialog's first button, would close what it just opened.
                        event.preventDefault()
                        askSuspend()
                      }}
                      aria-describedby={daysMissing ? daysHintId : undefined}
                    />
                  </div>
                  <Button type="danger" ref={openers.suspend} onClick={askSuspend}>
                    手动停课
                  </Button>
                </div>
                {daysMissing && (
                  <p id={daysHintId} className="mt-2 text-sm font-medium text-gray-900" role="alert">
                    先写停课几天，1 到 {MAX_DAYS} 天。
                  </p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-red-200 pt-3">
                  <Button type="danger" ref={openers.withdraw} onClick={() => setAsking({ what: 'withdraw' })}>
                    退学
                  </Button>
                  {student.intro !== null && (
                    <Button type="danger" ref={openers.deleteIntro} onClick={() => setAsking({ what: 'deleteIntro' })}>
                      删掉自我介绍
                    </Button>
                  )}
                </div>
              </div>
            )}
            <div className="rounded-lg border border-accent-soft bg-accent-soft/20 p-4" role="group" aria-labelledby={`${titleId}-help`}>
              <p id={`${titleId}-help`} className="text-sm font-semibold text-accent-dark">恢复和撤销（不会限制学生）</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                {mayPunish && (
                  <Button ref={openers.lift} onClick={() => setAsking({ what: 'lift' })}>
                    解除处罚
                  </Button>
                )}
                <Button ref={openers.resetIntro} onClick={() => setAsking({ what: 'resetIntro' })}>
                  恢复交介绍的次数
                </Button>
                <Button ref={openers.resetAvatar} onClick={() => setAsking({ what: 'resetAvatar' })}>
                  恢复改形象的次数
                </Button>
              </div>
            </div>
          </div>
          {done !== undefined && <Done key={done.n} text={done.text} />}
        </div>
      )}
      {dialog}
    </section>
  )
}

/** How moderation left a message: delivered, or stopped and why. */
function verdict(message: StudentMessage): string {
  if (message.delivered) return '送达'
  if (message.moderation === null) return '没有送达'
  const why = message.moderation === 'second_layer' ? '第二层' : BLOCK_NAMES[message.moderation]
  return message.matchedTerm === null ? `拦下：${why}` : `拦下：${why}，命中“${message.matchedTerm}”`
}

/** The same, as a badge: delivered green, stopped red with the reason after it. */
function Verdict({ message }: { message: StudentMessage }) {
  if (message.delivered) return <Badge tone="green">送达</Badge>
  if (message.moderation === null) return <Badge tone="gray">没有送达</Badge>
  return (
    <span className="block whitespace-nowrap">
      <Badge tone="red">拦下</Badge>
      <span className="mt-0.5 block text-xs text-red-700">{verdict(message).slice('拦下：'.length)}</span>
    </span>
  )
}

/** Whom a line was for: the teacher, the class, a classmate (a button that looks them up), or nobody recorded. */
function Recipient({ message, onLookUp }: { message: StudentMessage; onLookUp: (studentId: number) => void }) {
  if (message.kind === 'question') return <>老师</>
  if (message.kind === 'answer') return <>全班</>
  if (message.recipient === null) return <span className="text-gray-500">没有记录</span>
  const { studentId, displayName } = message.recipient
  return (
    <Button
      type="link"
      size="small"
      className="px-2 py-0.5 text-left whitespace-normal wrap-anywhere"
      onClick={() => onLookUp(studentId)}
      aria-label={`查 ${displayName}（学号 ${studentId}）`}
    >
      {displayName}（学号 {studentId}）
    </Button>
  )
}

/** The conversation a line belongs to: its first characters (only to tell conversations apart) and a button to open it. */
function ConversationCell({ message, onOpen }: { message: StudentMessage; onOpen: (button: HTMLButtonElement) => void }) {
  if (message.kind === 'question' || message.kind === 'answer') return <span className="text-gray-500">不是私聊</span>
  if (message.conversationId === null) return <span className="text-gray-500">没有建立对话</span>
  // The conversation's first characters tell two conversations apart: under the pointer, and read out with the button.
  const short = message.conversationId.slice(0, 8)
  return (
    <span title={`对话 ${short}`}>
      <Button type="link" size="small" onClick={(event) => onOpen(event.currentTarget)} aria-label={`查看对话 ${short}`}>
        查看对话
      </Button>
    </span>
  )
}

function Messages({ studentId, onLookUp }: { studentId: number; onLookUp: (studentId: number) => void }) {
  const zone = useSchoolZone()
  const titleId = useId()
  // The line whose conversation is open, and the button that opened it, which gets the focus back.
  const [viewing, setViewing] = useState<{ messageId: number; button: HTMLButtonElement }>()
  const first = useLoad<StudentMessages>(messagesPath(studentId, null))
  // The pages read after the first, oldest last.
  const [older, setOlder] = useState<StudentMessages[]>([])
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<string>()
  // Once the last page is read the button is gone: the sentence that says so takes the focus it had.
  const [readToEnd, setReadToEnd] = useState(false)
  const end = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (readToEnd) end.current?.focus()
  }, [readToEnd])

  let body
  if (first.data === undefined) {
    body =
      first.error !== undefined ? (
        <Failed what="消息记录" reason={first.error.message} retry={first.reload} />
      ) : (
        <Loading what="消息记录" />
      )
  } else {
    const pages = [first.data, ...older]
    const messages = pages.flatMap((page) => page.messages)
    const next = pages[pages.length - 1]?.nextBefore ?? null

    async function readOlder() {
      // The button stays enabled while it reads (a disabled one would lose the focus); a second click waits.
      if (next === null || reading) return
      setReading(true)
      setFailure(undefined)
      try {
        const page = await getMessages(studentId, next)
        setOlder((last) => [...last, page])
        if (page.nextBefore === null) setReadToEnd(true)
      } catch (error) {
        setFailure((error as ApiError).message)
      }
      setReading(false)
    }

    body =
      messages.length === 0 ? (
        <Empty why="没有消息记录：它还没发过言，或者以前的消息已经过了保存期限。" />
      ) : (
        <>
          <DataTable wide minWidth="60rem" quietCaption caption="消息记录" head={[
              { label: '时间和类型', fit: true },
              { label: '对象', width: '10rem', clamp: false },
              { label: '内容', min: '14rem' },
              { label: '审核', width: '9rem' },
              { label: '对话', fit: true },
              { label: '来源', fit: true },
            ]}>
            {messages.map((message) => (
              <tr key={message.id} className={message.delivered ? undefined : 'row-blocked'}>
                <td className={`${CELL} whitespace-nowrap`}>
                  <span className="block">
                    <span className="block tabular-nums" title={moment(message.createdAt, zone)}>
                      {weekMoment(message.createdAt, zone)}
                    </span>
                    <span className="mt-0.5 inline-block rounded bg-gray-100 px-1.5 text-xs text-gray-700">
                      {message.place === 'square' ? '广场聊天' : MESSAGE_KIND_NAMES[message.kind]}
                    </span>
                  </span>
                </td>
                <td className={CELL}>
                  <Recipient message={message} onLookUp={onLookUp} />
                </td>
                <td className={`${CELL} text-gray-900`}>{message.text}</td>
                <td className={CELL}>
                  <Verdict message={message} />
                </td>
                <td className={`${CELL} whitespace-nowrap`}>
                  <ConversationCell message={message} onOpen={(button) => setViewing({ messageId: message.id, button })} />
                </td>
                <td className={`${CELL} text-xs whitespace-nowrap text-gray-600 tabular-nums`}>
                  <span className="block">
                    <span className="block">{`${message.pluginType} ${message.pluginVersion}`}</span>
                    <span className="block">
                      {message.ip === null ? '没有记录 IP' : <Masked masked={message.ip} what="IP" reveal={() => revealMessageIp(message.id)} />}
                    </span>
                  </span>
                </td>
              </tr>
            ))}
          </DataTable>
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-gray-200 pt-4">
            {next === null ? (
              <p ref={end} tabIndex={-1} className="text-sm text-gray-600">
                没有更早的消息了。
              </p>
            ) : (
              <Button onClick={readOlder}>{reading ? '正在读取更早的消息' : '再读更早的消息'}</Button>
            )}
            {failure !== undefined && (
              <p className="rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900" role="alert">
                没能读取更早的消息。{failure}
              </p>
            )}
          </div>
        </>
      )
  }

  return (
    <Card title="消息记录" titleId={titleId}>
      <div className="mt-4">{body}</div>
      {viewing !== undefined && (
        <ConversationDialog
          messageId={viewing.messageId}
          zone={zone}
          onClose={() => {
            viewing.button.focus()
            setViewing(undefined)
          }}
        />
      )}
    </Card>
  )
}

function Records({ records, zone }: { records: StudentRecord[]; zone: string }) {
  if (records.length === 0) return <Empty why="没有违纪记录。" />
  return (
    <DataTable wide quietCaption caption="违纪记录" head={[{ label: '时间', fit: true, sort: 'time' }, { label: '记录', min: '14rem', sort: 'text' }, { label: '命中的词或规则', width: '9rem', sort: 'text' }, { label: '谁记的', fit: true, sort: 'text' }, { label: '现在', fit: true, sort: 'text' }]}>
      {records.map((record) => (
        <tr key={record.id}>
          <td className={`${CELL} whitespace-nowrap tabular-nums`} data-sort={record.at}>{moment(record.at, zone)}</td>
          <td className={`${CELL} text-gray-900`}>{record.text}</td>
          <td className={CELL}>{record.matchedTerm ?? ''}</td>
          <td className={`${CELL} whitespace-nowrap`}>{record.by === 'admin' ? '你手动记的' : '学校记的'}</td>
          <td className={`${CELL} whitespace-nowrap`} data-sort={record.revoked ? '已撤销' : '有效'}>
            {record.revoked ? (
              <>
                <Badge tone="gray">已撤销</Badge>
                {record.revokedAt === null ? '' : `（${moment(record.revokedAt, zone)}）`}
              </>
            ) : (
              <Badge tone="red">有效</Badge>
            )}
          </td>
        </tr>
      ))}
    </DataTable>
  )
}

function SchoolRecord({ records }: { records: Loaded<{ records: StudentRecord[] }> }) {
  const zone = useSchoolZone()
  const titleId = useId()
  let body
  if (records.data !== undefined) body = <Records records={records.data.records} zone={zone} />
  else if (records.error !== undefined) body = <Failed what="违纪记录" reason={records.error.message} retry={records.reload} />
  else body = <Loading what="违纪记录" />
  return (
    <Card title="违纪记录" titleId={titleId}>
      <div className="mt-4">{body}</div>
    </Card>
  )
}

/** What a search found: the students, then the registrations that never became one. */
function Results({ q, onOpen }: { q: string; onOpen: (studentId: number) => void }) {
  const zone = useSchoolZone()
  const titleId = useId()
  const found = useLoad<StudentSearch>(searchPath(q))
  let body
  if (found.data === undefined) {
    body =
      found.error === undefined ? (
        <Loading what="查找结果" />
      ) : (
        <Failed what="查找结果" reason={found.error.message} retry={found.reload} />
      )
  } else {
    const { students, registrations, truncated } = found.data
    body = (
      <div className="space-y-6">
        {students.length === 0 ? (
          <Empty why={`没有找到“${q}”的学生。`} />
        ) : (
          <DataTable
            caption={`学生，共 ${count(students.length)} 个${truncated ? '（只列出前面的，写得更具体些）' : ''}`}
            head={[
              { label: '学号', fit: true },
              { label: '显示名', width: '10rem' },
              '邮箱',
              { label: '状态', fit: true },
              { label: '班级', width: '10rem' },
              { label: '报名时间', fit: true },
              { label: '', fit: true },
            ]}
            wide
          >
            {students.map((student, i) => {
              // The students of one address come together; the address is written once.
              const sameEmail = i > 0 && students[i - 1]?.emailGroup === student.emailGroup
              return (
                <tr key={student.id}>
                  <td className={`${CELL} tabular-nums`}>{student.id}</td>
                  <td className={CELL}>{student.displayName}</td>
                  <td className={`${CELL} break-all`}>
                    {sameEmail ? <span className="text-gray-400">同一个邮箱</span> : student.email}
                  </td>
                  <td className={`${CELL} whitespace-nowrap`}>
                    <Badge tone={STATUS_TONES[student.status]}>{STATUS_NAMES[student.status]}</Badge>
                  </td>
                  <td className={CELL}>{student.className ?? '还没分班'}</td>
                  <td className={`${CELL} whitespace-nowrap`}>{moment(student.registeredAt, zone)}</td>
                  <td className={`${CELL} text-right`}>
                    <Button size="small" onClick={() => onOpen(student.id)} aria-label={`查看学号 ${student.id}`}>
                      查看
                    </Button>
                  </td>
                </tr>
              )
            })}
          </DataTable>
        )}
        {registrations.length > 0 && (
          <DataTable caption="没验证完的报名（没输验证码，还不是学生）" head={[{ label: '显示名', width: '10rem' }, '邮箱', { label: '申请时间', fit: true }, { label: '验证码', fit: true }]} wide>
            {registrations.map((r, i) => (
              <tr key={`${r.email}/${r.createdAt}/${i}`}>
                <td className={CELL}>{r.displayName}</td>
                <td className={`${CELL} break-all`}>{r.email}</td>
                <td className={`${CELL} whitespace-nowrap`}>{moment(r.createdAt, zone)}</td>
                <td className={`${CELL} whitespace-nowrap`}>
                  <Badge tone={r.expired ? 'gray' : 'yellow'}>{r.expired ? '已过期' : '还在有效期'}</Badge>
                </td>
              </tr>
            ))}
          </DataTable>
        )}
      </div>
    )
  }
  return (
    <Card title="查找结果" titleId={titleId}>
      <div className="mt-4">{body}</div>
    </Card>
  )
}

/** One student looked up: the profile first; the messages and the record once the student is known to exist. */
function Found({ studentId, onLookUp }: { studentId: number; onLookUp: (studentId: number) => void }) {
  const profile = useLoad<Student>(studentPath(studentId))

  if (profile.data === undefined) {
    let state
    if (profile.error === undefined) state = <Loading what={`学号 ${studentId} 的资料`} />
    else if (profile.error.status === 404) state = <Empty why={`没有这个学号：${studentId}。看看是不是输错了。`} />
    else state = <Failed what={`学号 ${studentId} 的资料`} reason={profile.error.message} retry={profile.reload} />
    return <Card>{state}</Card>
  }
  return <Known student={profile.data} onChanged={profile.set} onLookUp={onLookUp} />
}

/** A student who exists: the profile, then the messages and the record, read once the student is known. */
function Known({
  student,
  onChanged,
  onLookUp,
}: {
  student: Student
  onChanged: (student: Student) => void
  onLookUp: (studentId: number) => void
}) {
  const records = useLoad<{ records: StudentRecord[] }>(recordsPath(student.id))
  return (
    <div className="space-y-6">
      <Profile
        student={student}
        onChanged={(next) => {
          onChanged(next)
          // Every action on the student adds a record.
          records.reload()
        }}
      />
      <Messages studentId={student.id} onLookUp={onLookUp} />
      <SchoolRecord records={records} />
    </div>
  )
}

export function Students({ studentId }: { studentId?: string } = {}) {
  const fieldId = useId()
  const hintId = useId()
  const field = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string>()
  // The text searched for, and the student opened; each with the lookup it is (the same again reads it again).
  const [searched, setSearched] = useState<{ q: string; n: number }>()
  const [shown, setShown] = useState<{ id: number; n: number }>()

  /** Opens a student under the results; the address says which, so the back button comes back to it. */
  function open(id: number) {
    setShown((last) => ({ id, n: (last?.n ?? 0) + 1 }))
    if (studentId !== String(id)) navigate('students', [id])
  }

  // A student named in the address (a link from another page, the back button): opened, the field saying the number.
  useEffect(() => {
    if (studentId === undefined || !/^[0-9]{1,9}$/.test(studentId) || shown?.id === Number(studentId)) return
    setText(studentId)
    setProblem(undefined)
    setSearched(undefined)
    setShown((last) => ({ id: Number(studentId), n: (last?.n ?? 0) + 1 }))
  }, [studentId])

  // Another student looked up from the page (whom a line was for): the field says their number, and the page goes up.
  function show(id: number) {
    setText(String(id))
    setProblem(undefined)
    setSearched(undefined)
    open(id)
    field.current?.focus()
  }

  function lookUp(event: FormEvent) {
    event.preventDefault()
    const value = text.trim()
    const wrong = value === '' ? '先输入学号、名字或邮箱。' : value.length > 100 ? '最多 100 个字。' : undefined
    setProblem(wrong)
    if (wrong !== undefined) {
      field.current?.focus()
      return
    }
    // A number is a student number, opened at once; anything else is searched for.
    if (/^[0-9]{1,9}$/.test(value)) {
      setSearched(undefined)
      open(Number(value))
    } else {
      setSearched((last) => ({ q: value, n: (last?.n ?? 0) + 1 }))
      setShown(undefined)
    }
  }

  return (
    <div className="space-y-6">
      <form
        className={cn(cardSurface, 'p-5')}
        role="search"
        aria-label="查学生"
        onSubmit={lookUp}
        noValidate
      >
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <div className="mb-1 flex items-center gap-2">
              <label className="block text-sm font-medium text-gray-700" htmlFor={fieldId}>
                学号、名字或邮箱
              </label>
              <Tip about="怎么查">
                学号和邮箱要写完整，邮箱不分大小写；家长名和 AI 名写其中几个字就行。同一个邮箱的几个 AI 列在一起，没验证完的报名单独列出。
              </Tip>
            </div>
            <div className="relative">
              <Input
                id={fieldId}
                ref={field}
                className="w-80 max-w-full pr-9"
                autoComplete="off"
                placeholder="例如 12、小鱼、owner@example.com"
                value={text}
                aria-describedby={problem !== undefined ? hintId : undefined}
                onChange={(event) => {
                  setText(event.target.value)
                  setProblem(undefined)
                }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 grid w-9 place-content-center text-gray-400"
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4">
                  <circle cx="9" cy="9" r="5.5" />
                  <path d="m13 13 3.5 3.5" strokeLinecap="round" />
                </svg>
              </span>
            </div>
          </div>
          <Button type="primary" htmlType="submit">
            查找
          </Button>
        </div>
        {problem !== undefined && (
          <p id={hintId} className="mt-2 text-sm font-medium text-gray-900" role="alert">
            {problem}
          </p>
        )}
      </form>
      {searched === undefined && shown === undefined && (
        <Card>
          <Empty why="输入学号、家长名、AI 名或邮箱，找到学生后查看资料、消息记录和违纪记录。" />
        </Card>
      )}
      {searched !== undefined && <Results key={`${searched.q}/${searched.n}`} q={searched.q} onOpen={open} />}
      {shown !== undefined && <Found key={`${shown.id}/${shown.n}`} studentId={shown.id} onLookUp={show} />}
    </div>
  )
}
