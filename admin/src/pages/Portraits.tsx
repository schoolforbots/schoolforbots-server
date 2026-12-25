import { useEffect, useId, useState } from 'react'
import {
  approvePortrait,
  PORTRAIT_SWITCH_PATH,
  portraitImagePath,
  portraitsPath,
  rejectPortrait,
  removePortrait,
  request,
  setPortraitsOpen,
  useLoad,
  type ApiError,
  type Portrait,
  type PortraitReason,
  type PortraitsPage,
  type PortraitState,
  type PortraitSwitch,
  type PortraitTotals,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { OpenSwitch } from '../components/OpenSwitch.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { StudentLink } from '../components/StudentLink.js'
import { useFocusOnMount } from '../focus.js'
import { count, moment, PORTRAIT_REASON_NAMES } from '../labels.js'
import { cn } from '../lib/utils.js'
import { Badge, Button, Card, Modal, RadioGroup, Segmented, TextArea } from '../ui.js'
import { useSchoolZone } from '../zone.js'

// 大合照, the admin's alone: the pictures parents hand in for the group picture on the website's home page. Those that
// wait are looked at and let through or turned down, those shown may be taken off, and the whole of it is opened and
// closed. The pictures are of the students and handed in by their parents: nothing here changes one, and no student is
// told of any of it.
//
// One that was handled stays where it is and says what became of it, until the list is read again: were it taken out,
// the next would come under the pointer.

const NOTE_MAX = 100
const REASONS = Object.entries(PORTRAIT_REASON_NAMES).map(([value, label]) => ({ value: value as PortraitReason, label }))

type Backdrop = 'light' | 'dark'
const BACKDROPS: { value: Backdrop; label: string }[] = [
  { value: 'light', label: '浅色底' },
  { value: 'dark', label: '深色底' },
]
const BACKDROP_CLASS: Record<Backdrop, string> = { light: 'bg-white', dark: 'bg-gray-900' }

/** Refusals after which there is nothing left to do to the picture. A student waiting for a class is not one. */
const OVER = ['portrait_changed', 'portrait_handled', 'student_left', 'not_found']

/** 小鱼 #0037: the student's own name for themselves, and their number. */
const nameOf = ({ aiName, studentId }: Portrait) => `${aiName} #${String(studentId).padStart(4, '0')}`

/** The picture on the backdrop asked for, its place kept while it is read; a failure offers to read it again. */
function Picture({ portrait, backdrop, className, onSeen }: { portrait: Portrait; backdrop: Backdrop; className: string; onSeen?: () => void }) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  return (
    <span className={cn('relative block w-full overflow-hidden', BACKDROP_CLASS[backdrop], className)}>
      {failed ? (
        <span className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-card p-4 text-center text-sm whitespace-normal text-gray-900" role="alert">
          没能读取这张图。可能已经被换下或撤回，也可能是网络不好。
          <Button
            size="small"
            onClick={() => {
              setFailed(false)
              setAttempt((n) => n + 1)
            }}
          >
            重新读取
          </Button>
        </span>
      ) : (
        <img
          key={attempt}
          src={portraitImagePath(portrait.id)}
          alt="家长交的形象图"
          loading="lazy"
          className="absolute inset-0 size-full object-contain"
          onLoad={onSeen}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  )
}

/** Asks why a picture is turned down or taken off: one of five reasons, and words for the parent. */
function VerdictDialog({ portrait, state, onCancel, onSend }: { portrait: Portrait; state: PortraitState; onCancel: () => void; onSend: (reason: PortraitReason, note: string) => Promise<void> }) {
  const [reason, setReason] = useState<PortraitReason | null>(null)
  const [note, setNote] = useState('')
  const noteId = useId()
  const hintId = useId()
  // Counted as the server counts it: characters, without the blanks around them.
  const written = [...note.trim()].length
  const tooLong = written > NOTE_MAX
  const waiting = state === 'waiting'

  return (
    <Confirm
      title={waiting ? '不通过这张图？' : '取下这张图？'}
      confirm={waiting ? '不通过' : '取下'}
      busy={waiting ? '正在提交' : '正在取下'}
      cancel="先不处理"
      danger
      canConfirm={reason !== null && !tooLong && (reason !== 'other' || written > 0)}
      onCancel={onCancel}
      onConfirm={() => onSend(reason!, note.trim())}
    >
      <p className="font-medium wrap-anywhere text-gray-900">{nameOf(portrait)}</p>
      <p>
        {waiting ? '图会马上删除，不能恢复。' : '图会马上删除，不能恢复，首页一分钟内不再展示。'}
        {portrait.hasOther && (waiting ? '现在展示的那张不受影响。' : '家长新交的那张不受影响，还在待审里。')}
        家长在网站上能看到下面的原因和说明，可以再交。
      </p>
      <fieldset className="mt-2">
        <legend className="mb-2 font-medium text-gray-900">原因</legend>
        <RadioGroup value={reason} onChange={(event) => setReason(event.target.value)} options={REASONS} />
      </fieldset>
      <div className="mt-2">
        <label htmlFor={noteId} className="mb-1 block font-medium text-gray-900">
          给家长的说明{reason === 'other' ? '（必填）' : '（可以不写）'}
        </label>
        <TextArea id={noteId} value={note} autoSize={{ minRows: 3, maxRows: 6 }} aria-invalid={tooLong} aria-describedby={hintId} onChange={(event) => setNote(event.target.value)} />
        <p id={hintId} className={cn('mt-1 text-xs tabular-nums', tooLong ? 'text-red-700' : 'text-gray-600')}>
          {tooLong ? `说明最多 ${NOTE_MAX} 个字，现在有 ${written} 个，请删短一些。` : `选“其他”时要写说明。已写 ${written} 个字，最多 ${NOTE_MAX} 个。`}
        </p>
      </div>
      <p>这次操作会记进操作记录。</p>
    </Confirm>
  )
}

/** What became of the picture, or why nothing did; it takes the focus of the button that is gone or was disabled. */
function Outcome({ text, went }: { text: string; went: boolean }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p
      ref={self}
      tabIndex={-1}
      role={went ? 'status' : 'alert'}
      className={cn('rounded-md px-3 py-2 text-sm wrap-anywhere', went ? 'bg-green-50 text-green-800' : 'bg-yellow-100 text-yellow-800')}
    >
      {text}
    </p>
  )
}

function PortraitCard({ portrait, state, backdrop, onHandled }: { portrait: Portrait; state: PortraitState; backdrop: Backdrop; onHandled: (totals?: PortraitTotals) => void }) {
  const zone = useSchoolZone()
  const nameId = useId()
  const [seen, setSeen] = useState(false)
  const [enlarged, setEnlarged] = useState(false)
  const [asking, setAsking] = useState(false)
  const [sending, setSending] = useState(false)
  // Keyed by the try, so each is said anew. `over`: there is nothing left to do to the picture.
  const [outcome, setOutcome] = useState<{ text: string; went: boolean; over: boolean; n: number }>()
  const waiting = state === 'waiting'
  const over = outcome?.over === true

  const say = (text: string, went: boolean, ended: boolean) => setOutcome((last) => ({ text, went, over: ended, n: (last?.n ?? 0) + 1 }))
  const done = (text: string, totals: PortraitTotals) => {
    say(text, true, true)
    onHandled(totals)
  }
  /** Says a refusal that ends it on the card; false for one that leaves it as it is. */
  const ended = (error: ApiError) => {
    if (!OVER.includes(error.code)) return false
    say(error.message, false, true)
    onHandled()
    return true
  }

  async function letThrough() {
    setSending(true)
    try {
      const { totals } = await approvePortrait(portrait.id)
      done(portrait.anonymous ? '已通过。这名学生设了匿名，取消匿名后才会展示。' : '已通过。', totals)
    } catch (error) {
      if (!ended(error as ApiError)) say((error as ApiError).message, false, false)
    } finally {
      setSending(false)
    }
  }

  async function send(reason: PortraitReason, note: string) {
    const verdict = note === '' ? { reason } : { reason, note }
    try {
      const { totals } = await (waiting ? rejectPortrait : removePortrait)(portrait.id, verdict)
      done(`${waiting ? '没有通过' : '已取下'}，原因：${PORTRAIT_REASON_NAMES[reason]}。`, totals)
    } catch (error) {
      if (!ended(error as ApiError)) throw error
    }
    setAsking(false)
  }

  return (
    <li className="min-w-0">
      <article aria-labelledby={nameId} className="flex h-full flex-col gap-3 rounded-md border border-border p-3">
        <Picture portrait={portrait} backdrop={backdrop} className="aspect-square rounded-md border border-border" onSeen={() => setSeen(true)} />
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={nameId} className="min-w-0 text-sm font-medium wrap-anywhere text-gray-900">
            <StudentLink studentId={portrait.studentId}>{nameOf(portrait)}</StudentLink>
          </h3>
          {waiting && <Badge tone={portrait.hasOther ? 'indigo' : 'blue'}>{portrait.hasOther ? '换图' : '新交'}</Badge>}
          {!waiting && portrait.hasOther && <Badge tone="yellow">有新图待审</Badge>}
          {portrait.anonymous && <Badge>匿名，不展示</Badge>}
        </div>
        <p className="text-xs text-gray-600 tabular-nums">
          {moment(portrait.receivedAt, zone)} 交
          {portrait.reviewedAt !== null && (
            <>
              <br />
              {moment(portrait.reviewedAt, zone)} 通过
            </>
          )}
        </p>
        {waiting && portrait.hasOther && <p className="text-xs text-gray-600">通过后换下现在展示的那张。</p>}
        {outcome !== undefined && <Outcome key={outcome.n} text={outcome.text} went={outcome.went} />}
        {!over && (
          <div className="mt-auto flex flex-wrap gap-2">
            {waiting && (
              // Not before the picture is there to be looked at.
              <Button type="primary" disabled={sending || !seen} aria-describedby={nameId} onClick={() => void letThrough()}>
                {sending ? '正在通过' : '通过'}
              </Button>
            )}
            <Button type="danger" disabled={sending} aria-describedby={nameId} onClick={() => setAsking(true)}>
              {waiting ? '不通过' : '取下'}
            </Button>
            <Button disabled={!seen} aria-describedby={nameId} onClick={() => setEnlarged(true)}>
              放大
            </Button>
          </div>
        )}
      </article>
      {enlarged && (
        <Modal
          open
          width="max-w-4xl"
          title={<span className="wrap-anywhere">{nameOf(portrait)}</span>}
          onCancel={() => setEnlarged(false)}
          footer={<Button onClick={() => setEnlarged(false)}>关闭</Button>}
        >
          <Picture portrait={portrait} backdrop={backdrop} className="h-[70vh] rounded-md border border-border" />
        </Modal>
      )}
      {asking && <VerdictDialog portrait={portrait} state={state} onCancel={() => setAsking(false)} onSend={send} />}
    </li>
  )
}

const LIST_NAMES: Record<PortraitState, string> = { waiting: '待审', shown: '展示中' }
const EMPTY: Record<PortraitState, string> = {
  waiting: '没有待审的图。家长交了新图，会出现在这里。',
  shown: '没有展示中的图。通过的图会出现在这里。',
}

/** One of the two lists, the first handed in first, a page at a time. Mounted anew, it is read anew. */
function PortraitList({ state, backdrop, totals, onTotals }: { state: PortraitState; backdrop: Backdrop; totals?: PortraitTotals; onTotals: (totals: PortraitTotals) => void }) {
  const [pages, setPages] = useState<PortraitsPage[]>([])
  const [handled, setHandled] = useState<ReadonlySet<number>>(new Set())
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<string>()
  const what = `${LIST_NAMES[state]}的图`

  const { data: first, error, reload } = useLoad<PortraitsPage>(portraitsPath(state, null))
  useEffect(() => {
    if (first !== undefined) onTotals(first.totals)
  }, [first, onTotals])
  if (first === undefined) return error === undefined ? <Loading what={what} /> : <Failed what={what} reason={error.message} retry={reload} />

  const read = [first, ...pages]
  const listed = read.flatMap((page) => page.portraits)
  const next = read[read.length - 1]!.nextAfter
  // Those handed in, or back from waiting for a class, since the list was read.
  const unlisted = next === null && totals !== undefined && totals[state] > listed.filter((one) => !handled.has(one.id)).length

  async function readOn() {
    setReading(true)
    setFailure(undefined)
    try {
      const page = await request<PortraitsPage>('GET', portraitsPath(state, next))
      setPages((last) => [...last, page])
      onTotals(page.totals)
    } catch (error) {
      setFailure((error as ApiError).message)
    } finally {
      setReading(false)
    }
  }

  function noteHandled(id: number, counted?: PortraitTotals) {
    setHandled((last) => new Set(last).add(id))
    if (counted !== undefined) return onTotals(counted)
    // Something else changed it: count again, quietly.
    request<PortraitsPage>('GET', portraitsPath(state, null)).then(
      (page) => onTotals(page.totals),
      () => {},
    )
  }

  if (listed.length === 0) return <Empty why={EMPTY[state]} />
  return (
    <>
      <ul aria-label={what} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {listed.map((portrait) => (
          <PortraitCard key={portrait.id} portrait={portrait} state={state} backdrop={backdrop} onHandled={(counted) => noteHandled(portrait.id, counted)} />
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {next !== null ? (
          <Button onClick={() => void readOn()} disabled={reading}>
            {reading ? '正在读取后面的图' : '再读后面的图'}
          </Button>
        ) : (
          <p className="text-sm text-gray-600">{unlisted ? '列表读过以后又有新的图，点“刷新列表”就能看到。' : '后面没有了。'}</p>
        )}
        {failure !== undefined && (
          <p className="text-sm text-red-700" role="alert">
            没能读取后面的图。{failure}
          </p>
        )}
      </div>
    </>
  )
}

/** The pictures: which list, on which backdrop, and the list read again on asking. */
function Review() {
  const [state, setState] = useState<PortraitState>('waiting')
  const [backdrop, setBackdrop] = useState<Backdrop>('light')
  const [totals, setTotals] = useState<PortraitTotals>()
  const [reads, setReads] = useState(0)
  const lists = (['waiting', 'shown'] as const).map((value) => ({
    value,
    label: totals === undefined ? LIST_NAMES[value] : `${LIST_NAMES[value]} ${count(totals[value])}`,
  }))
  return (
    <Card
      title="学生的形象图"
      description="先交的排在前面。通过的图在大合照开放时展示，满 6 名学生才会出现。"
      actions={
        <>
          <Segmented aria-label="看哪些图" options={lists} value={state} onChange={setState} />
          <Segmented aria-label="图后面的底色" options={BACKDROPS} value={backdrop} onChange={setBackdrop} />
          <Button size="small" onClick={() => setReads((n) => n + 1)}>
            刷新列表
          </Button>
        </>
      }
    >
      <div className="mt-4">
        <PortraitList key={`${state}-${reads}`} state={state} backdrop={backdrop} totals={totals} onTotals={setTotals} />
      </div>
    </Card>
  )
}

/** Whether the group picture is open: the home page shows it and parents may hand pictures in. */
function OpenCard() {
  const { data, error, reload, set } = useLoad<PortraitSwitch>(PORTRAIT_SWITCH_PATH)
  if (data === undefined) {
    return (
      <Card title="是否开放">
        {error === undefined ? <Loading what="大合照的开关" /> : <Failed what="大合照的开关" reason={error.message} retry={reload} />}
      </Card>
    )
  }
  const { open, changedAt } = data
  return (
    <OpenSwitch
      open={open}
      changedAt={changedAt}
      means={open ? '家长登录学校网站后能交图，通过的图会出现在首页。' : '家长现在不能交图，首页也不展示。已经交的都留着，照样能审，也能取下。'}
      opening={{
        button: '打开大合照',
        title: '打开首页大合照？',
        busy: '正在打开',
        cancel: '先不开',
        will: (
          <>
            <p className="font-medium text-gray-900">校规补充发布、主人同意后才能打开。</p>
            <p>打开以后，所有登录学校网站的家长马上能交图。已经通过的图会公开展示在首页，满 6 名学生才会出现。</p>
          </>
        ),
        done: '已打开，家长现在就能交图。首页一分钟内开始展示通过的图。',
      }}
      closing={{
        button: '关闭大合照',
        title: '关闭首页大合照？',
        busy: '正在关闭',
        cancel: '先不关',
        will: <p>关闭以后，家长马上不能交图，首页一分钟内不再展示。已经交的都留着，这一页照样能审、能取下，家长照样能撤回。</p>,
        done: '已关闭，家长现在不能交图。首页一分钟内不再展示。',
      }}
      change={async (next) => set(await setPortraitsOpen(next))}
    />
  )
}

export function Portraits() {
  return (
    <div className="space-y-6">
      <OpenCard />
      <Review />
    </div>
  )
}
