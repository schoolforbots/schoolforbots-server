import { Button, Input, Modal, RadioGroup, Tip } from '../ui.js'
import { useEffect, useId, useState, type ReactNode } from 'react'
import {
  putTopic,
  request,
  sameStamp,
  slotPath,
  type SingleSlot,
  TOPICS_PATH,
  useLoad,
  type ApiError,
  type Division,
  type GivenTopic,
  type LessonQueue,
  type Loaded,
  type QueueSlot,
} from '../api.js'
import { useFocusOnMount } from '../focus.js'
import { Reading } from './States.js'
import { HINT, LABEL, NOTICE, REFUSAL } from './lesson/look.js'
import { addDays, DIVISION_NAMES, shortDayName } from '../labels.js'

// 给某一天指定题目: a topic for one division on any school day after today, however far ahead (a festival months away,
// say). The server says why a day will not do (a weekend, a break). A lesson already approved is made again for a new
// topic, so that is asked first. Under the form, the topics given for the days after today: one picked there comes up
// in the form, to change or take away.

const DIVISIONS = Object.keys(DIVISION_NAMES) as Division[]

/**
 * A sentence that takes the focus when it appears: the question before an approved lesson is made again, or the
 * server's refusal. Either way the button pressed is gone or disabled, and Esc still has to reach the dialog.
 */
function Said({ children, className }: { children: ReactNode; className: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className={className} role="alert">
      {children}
    </p>
  )
}

/** The topics given for the days after today, each one a button that brings it up in the form. */
function GivenTopics({
  given,
  today,
  chosen,
  onPick,
}: {
  given: Loaded<{ topics: GivenTopic[] }>
  today: string
  chosen: { date: string; division: Division }
  onPick: (topic: GivenTopic) => void
}) {
  const titleId = useId()
  const later = given.data?.topics.filter((t) => t.date > today) ?? []
  let body: ReactNode
  if (given.data === undefined && given.error !== undefined) {
    body = (
      <div className={`${REFUSAL} mt-2`} role="alert">
        <p>没能读取已经指定的题目。{given.error.message}</p>
        <Button size="small" onClick={given.reload}>
          重新读取
        </Button>
      </div>
    )
  } else if (given.data === undefined) {
    body = (
      <Reading className="mt-2 text-sm text-gray-600">正在读取已经指定的题目</Reading>
    )
  } else if (later.length === 0) {
    body = <p className="mt-2 text-sm text-gray-600">明天以后还没有指定题目。</p>
  } else {
    body = (
      <ul className="mt-2 max-h-40 divide-y divide-gray-200 overflow-y-auto rounded-md border border-gray-200" aria-labelledby={titleId}>
        {later.map((t) => (
          <li key={`${t.date}/${t.division}`}>
            <Button
              size="small"
              type="text"
              className="w-full justify-start rounded-none py-2 whitespace-normal aria-pressed:bg-gray-100 aria-pressed:font-semibold aria-pressed:text-gray-900"
              aria-pressed={t.date === chosen.date && t.division === chosen.division}
              onClick={() => onPick(t)}
            >
              {shortDayName(t.date)} {DIVISION_NAMES[t.division]}《{t.topic}》
            </Button>
          </li>
        ))}
      </ul>
    )
  }
  return (
    <section className="border-t border-gray-200 pt-4" aria-labelledby={titleId}>
      <div className="flex items-center gap-2">
        <h3 id={titleId} className="text-sm font-medium text-gray-900">
          已经指定的题目
        </h3>
        {later.length > 0 && <Tip about="已经指定的题目">点一个，它会出现在上面，可以改，也可以取消。</Tip>}
      </div>
      {body}
    </section>
  )
}

type Selection = { date: string; division: Division; slot?: QueueSlot; error?: ApiError }

export function TopicDialog({
  queue,
  initial,
  onClose,
  onStale,
  onDone,
}: {
  queue: LessonQueue
  /** The day and division to start from, when it is one that can be given a topic. */
  initial?: { date: string; division: Division }
  onClose: () => void
  /** The save was refused because the day changed elsewhere: the queue is to be read again. */
  onStale: () => void
  /** `notice` says what was done, in a sentence. */
  onDone: (notice: string, date: string, division: Division) => void
}) {
  const tomorrow = addDays(queue.today, 1)
  const start =
    initial !== undefined && initial.date > queue.today
      ? initial
      : { date: queue.days.find((day) => day.date > queue.today)?.date ?? tomorrow, division: 'primary' as const }
  // The list is only a picker. It has no revision to pair with its topic.
  const given = useLoad<{ topics: GivenTopic[] }>(TOPICS_PATH)
  const slotOf = (on: string, of: Division) =>
    queue.days.find((day) => day.date === on)?.divisions.find((one) => one.division === of)
  const [selection, setSelection] = useState<Selection>(() => ({ ...start, slot: slotOf(start.date, start.division) }))
  const { date, division, slot, error } = selection
  const [draft, setDraft] = useState<string>()
  const now = slot?.topic ?? null
  const topic = draft ?? now ?? ''
  const [confirming, setConfirming] = useState(false)
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState<{ reason: string; n: number; stale?: boolean }>()
  const ids = { date: useId(), topic: useId(), now: useId() }

  // Capture one snapshot per selection, even when the same out-of-window entry is picked twice.
  useEffect(() => {
    if (!selection.date || selection.slot || selection.error) return
    const complete = (result: Partial<Selection>) =>
      setSelection(current => current === selection ? { ...selection, ...result } : current)
    request<SingleSlot>('GET', slotPath(selection.date, selection.division)).then(
      (answer) => complete({ slot: answer }),
      (failure: ApiError) => complete({ error: failure }),
    )
  }, [selection])
  const latest = slotOf(date, division)
  const outdated = slot && latest && slot.schoolToday === queue.today && !sameStamp(slot, latest)
  const unavailable = !slot || slot.locked || outdated || slot.schoolToday !== queue.today || date <= queue.today
  const label = slot?.label ?? DIVISION_NAMES[division]

  /** Another day or division: its own topic, if it has one, is the one to change. */
  function choose(nextDate: string, nextDivision: Division) {
    if (sending) return
    setSelection({ date: nextDate, division: nextDivision, slot: slotOf(nextDate, nextDivision) })
    setDraft(undefined)
    setConfirming(false)
    setRefusal(undefined)
  }

  async function send(value: string | null) {
    if (date === '') {
      setRefusal((last) => ({ reason: '先选一个日期。', n: (last?.n ?? 0) + 1 }))
      return
    }
    if (unavailable || sending) return
    setSending(true)
    setRefusal(undefined)
    try {
      const { result } = await putTopic(date, division, value, slot)
      const day = shortDayName(date)
      const notice =
        value === null
          ? `已取消 ${day} ${label}的题目。`
          : `已给 ${day} ${label}指定题目《${value.trim()}》。` +
            (result === 'regenerating' ? '这节课已经回到待审，正在按新题目重新生成，新稿出来以后再审。' : '')
      onDone(notice, date, division)
    } catch (error) {
      const { code, message } = error as ApiError
      const stale = code === 'stale_version'
      setRefusal((last) => ({ reason: message, n: (last?.n ?? 0) + 1, stale }))
      setSending(false)
      setConfirming(false)
      if (stale) onStale()
    }
  }

  function give() {
    // An approved lesson made again goes back to review: say so before it happens.
    const remakes = slot && slot.status !== 'missing' && topic.trim() !== (slot.topic ?? '')
    if (remakes && !confirming) setConfirming(true)
    else void send(topic)
  }

  const manual = queue.mode === 'manual'
  const footer = confirming ? (
    <>
      <Button onClick={() => setConfirming(false)} disabled={sending || unavailable}>
        先不改
      </Button>
      <Button type="primary" onClick={give} disabled={sending || unavailable}>
        按新题目重写
      </Button>
    </>
  ) : (
    <>
      <Button disabled={sending} onClick={onClose}>关闭</Button>
      {now !== null && (
        <Button onClick={() => void send(null)} disabled={sending || unavailable}>
          取消题目
        </Button>
      )}
      <Button type="primary" onClick={give} disabled={sending || unavailable}>
        指定这个题目
      </Button>
    </>
  )

  return (
    <Modal open title="给某一天指定题目" width="max-w-xl" onCancel={() => { if (!sending) onClose() }} footer={footer}>
      <div className="space-y-4">
        <div>
          <div className="flex items-center gap-2">
            <label className={LABEL} htmlFor={ids.date}>
              日期
            </label>
            <Tip about="指定题目">
              只给选中的学部定题目，其余学部照常上那天的科目。今天的课已经定了，可以选明天以后的任何一个上学日，几个月以后的也行。
            </Tip>
          </div>
          <Input
            id={ids.date}
            type="date"
            className="date-input mt-1"
            value={date}
            disabled={sending}
            min={tomorrow}
            onChange={(event) => choose(event.target.value, division)}
          />
        </div>
        <fieldset className="min-w-0 border-0 p-0">
          <legend className={`${LABEL} mb-1`}>学部</legend>
          <RadioGroup
            value={division}
            onChange={(event) => choose(date, event.target.value as Division)}
            options={DIVISIONS.map((key) => ({ value: key, label: slotOf(date, key)?.label ?? DIVISION_NAMES[key] }))}
          />
        </fieldset>
        <div>
        <label className={LABEL} htmlFor={ids.topic}>
          题目
        </label>
        <Input
          className="mt-1"
          id={ids.topic}
          disabled={sending || unavailable}
          value={topic}
          maxLength={60}
          showCount
          aria-describedby={ids.now}
          onChange={(event) => {
            setDraft(event.target.value)
            setConfirming(false)
          }}
        />
        <p id={ids.now} className={HINT}>
          {slot && (now !== null ? `现在的题目：《${now}》。` : '这一天这个学部还没有指定题目。')}
          {slot !== undefined &&
            slot.status !== 'missing' &&
            slot.status !== 'approved' &&
            (manual
              ? '这节课已经生成了，换了题目会撤掉，要按新题目重新复制提示词、粘贴结果。'
              : '这节课已经生成了，换了题目会按新题目重新生成。')}
          {now !== null && slot !== undefined && slot.status !== 'missing' && '取消题目不会撤掉已经做好的课。'}
        </p>
        </div>
        {error && (
          <Said className={REFUSAL}>{error.message}<Button size="small" onClick={() => choose(date, division)}>重新读取</Button></Said>
        )}
        {date && !slot && !error && <Reading>正在读取课次</Reading>}
        {slot?.locked && <Said className={REFUSAL}>已开课，不能再改。</Said>}
        {outdated && (
          <Said className={REFUSAL}>课次已更新。<Button size="small" onClick={() => choose(date, division)}>读取新题目</Button></Said>
        )}
        {slot && slot.schoolToday !== queue.today && <Said className={REFUSAL}>学校日期已变化，请刷新。</Said>}
        {confirming && (
          <Said className={`${NOTICE} font-medium`}>
            {shortDayName(date)} {label}的课{slot?.status === 'approved' ? '已经通过了' : '已有课文'}。这节课会按新题目重写，需要重新审。
            {manual && '现在是手动粘贴：它会撤掉，要重新复制提示词、粘贴结果。'}
          </Said>
        )}
        {/* Once the queue has been read again, the notice above says the day changed, and offers its topic. */}
        {refusal !== undefined && !(refusal.stale && outdated) && (
          <Said key={refusal.n} className={REFUSAL}>
            {refusal.reason}
            {refusal.stale && !latest && <Button size="small" onClick={() => choose(date, division)}>读取新题目</Button>}
          </Said>
        )}
        <GivenTopics given={given} today={queue.today} chosen={{ date, division }} onPick={(t) => choose(t.date, t.division)} />
      </div>
    </Modal>
  )
}
