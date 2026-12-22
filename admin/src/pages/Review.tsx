import { useEffect, useId, useRef, useState } from 'react'
import {
  aheadOfGeneration,
  lessonPath,
  nextToReview,
  pastable,
  queueSlots,
  request,
  slotKey,
  slotPath,
  sameStamp,
  useLoad,
  type Division,
  type LessonDetail,
  type LessonQueue as Queue,
  type Loaded,
  type QueueSlot,
  type SingleSlot,
} from '../api.js'
import { LessonEditor } from '../components/LessonEditor.js'
import { LessonQueue } from '../components/LessonQueue.js'
import { DaySubject } from '../components/lesson/Subject.js'
import { Empty, Failed, LessonSkeleton, Loading } from '../components/States.js'
import { FAILURE, slotTone } from '../components/lesson/look.js'
import { needsLookup, standingOf, type QueueRead, type SlotLookup, type Standing } from '../components/lesson/standing.js'
import { dayName, sentence, slotStatus } from '../labels.js'
import { Badge, Button, Card, Tip } from '../ui.js'
import { cardSurface } from '../components/ui/card.js'
import { cn } from '../lib/utils.js'

// The review page (审课): the list of the days ahead on the left, the chosen lesson on the right. It opens on the first
// lesson awaiting review; approving one moves on to the next. The list is the layout's own (`queue`), so the count
// on the tab and the list say the same thing, and every change reads it again.
//
// The list is read again whenever the browser's tab is come back to, and may then say anything: nothing at all (the
// read failed), another version, a holiday, a new day. Words being typed into 改字 must survive all of it, so from the
// moment its box opens (`Draft`) the right side keeps to the lesson as it was then, until the words are saved or given
// up. The list on the left goes on as ever; the box only says whether its words can still be saved (`standingOf`).

/** `slot` as `lesson` now stands in it. */
function slotWith(slot: QueueSlot, lesson: LessonDetail): QueueSlot {
  const status = lesson.approvedAt !== null ? 'approved' : lesson.flags.length > 0 ? 'flagged' : 'pending'
  return {
    ...slot,
    status,
    title: lesson.title,
    schoolToday: lesson.schoolToday,
    slotRevision: lesson.slotRevision,
    needsReview: !lesson.locked && slot.reviewState !== 'waiting' && slot.reviewState !== 'study'
      && (status !== 'approved' || slot.reviewState === 'changed'),
    flags: lesson.flags.length,
    lessonId: lesson.id,
    version: lesson.version,
    subject: lesson.subject,
    subjectSet: lesson.subjectSet,
  }
}

/**
 * The queue as `lesson` now stands in it, until the queue read again says so too: the list, the tab's count and the
 * next lesson to review follow a change at once.
 */
function withLesson(queue: Queue, lesson: LessonDetail): Queue {
  return {
    ...queue,
    days: queue.days.map((day) =>
      day.date !== lesson.date
        ? day
        : {
            ...day,
            divisions: day.divisions.map((slot) => (slot.division !== lesson.division ? slot : slotWith(slot, lesson))),
          },
    ),
  }
}

/** The lesson in 改字, with its slot and its queue, as they were when the box opened, or as a change made here left them. */
interface Draft {
  key: string
  lesson: LessonDetail
  slot: QueueSlot
  queue: Queue
  /** False once saved, or closed right after: the lesson as saved then stays until the queue is read again. */
  open: boolean
  /**
   * The last read of the queue when a change made here was answered. It may not know the lesson as it is now, so it
   * says nothing about it: only the next one does.
   */
  aheadOf?: QueueRead
}

/** The lesson of a slot, read, then kept as each change leaves it. */
function LessonPane({
  lessonId,
  date,
  slot,
  mode,
  today,
  callOns,
  subjects,
  frozen,
  standing,
  reading,
  onChanged,
  onNext,
  onEdit,
  onEdited,
  onRecheck,
  onReadLatest,
  focused,
}: {
  lessonId: number
  date: string
  slot: QueueSlot
  mode: Queue['mode']
  today: Queue['today']
  callOns: Queue['callOns']
  subjects: Queue['subjects']
  /** The lesson to show in place of the one read (see `Draft`). */
  frozen: LessonDetail | undefined
  standing: Standing
  /** The queue is being read. */
  reading: boolean
  /** The lesson changed (as `lesson` says, when a change answered with it). */
  onChanged: (lesson?: LessonDetail) => void
  onNext: () => void
  /** 改字 was opened on `lesson`, or closed without saving (null). */
  onEdit: (lesson: LessonDetail | null) => void
  onEdited: (lesson: LessonDetail) => void
  onRecheck: () => void
  onReadLatest: () => void
  /** Arrived at by approving the lesson before. */
  focused: boolean
}) {
  const lesson = useLoad<LessonDetail>(lessonPath(lessonId))
  const shown = frozen ?? (lesson.error ? undefined : lesson.data)
  if (shown === undefined) {
    return lesson.error !== undefined ? (
      <Card>
        <Failed what="这节课" reason={lesson.error.message} retry={lesson.reload} />
      </Card>
    ) : (
      <Card>
        <Loading what="这节课" />
      </Card>
    )
  }
  if (!sameStamp(shown, slot) || shown.id !== lessonId || shown.date !== date
    || shown.division !== slot.division || shown.version !== slot.version || shown.locked !== slot.locked
    || !Array.isArray(shown.content?.segments) || !Array.isArray(shown.flags) || shown.flags.length !== slot.flags
    || (shown.approvedAt === null ? slot.status === 'approved' : !shown.approvedAt || slot.status !== 'approved')) {
    // One of the two is still on its way: whether they agree is not known yet.
    if (lesson.loading || reading) return <Card><Loading what="这节课" /></Card>
    return <Card><Failed what="最新课文" reason="课文和课表版本不一致，请重新读取。"
      retry={() => { lesson.reload(); onChanged() }} /></Card>
  }
  return (
    <>
      <LessonEditor
        lesson={shown}
        slot={slot}
        mode={mode}
        today={today}
        callOns={callOns}
        subjects={subjects}
        onChanged={(answer) => {
          lesson.set(answer)
          onChanged(answer)
        }}
        onRefresh={() => {
          lesson.reload()
          onChanged()
        }}
        onNext={onNext}
        standing={standing}
        reading={reading}
        onEdit={(open) => onEdit(open ? shown : null)}
        onEdited={(answer) => {
          lesson.set(answer)
          onEdited(answer)
        }}
        onRecheck={onRecheck}
        onReadLatest={onReadLatest}
        focused={focused}
      />
    </>
  )
}

/** A slot whose lesson is not made yet: why, and what comes next. */
function MissingLesson({
  date,
  slot,
  queue,
  focused,
  onSubjectSet,
}: {
  date: string
  slot: QueueSlot
  queue: Queue
  /** Arrived at by giving up words typed for the lesson that was here. */
  focused: boolean
  /** The day's subject was set or taken away. */
  onSubjectSet: () => void
}) {
  const titleId = useId()
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => void (focused && title.current?.focus()), [])
  const failed = slot.generationFailed
  const ahead = aheadOfGeneration(queue, date)
  // Why, and what comes next: a fixed sentence for each case, in a tip beside "这节课还没有生成".
  let aside: string | undefined
  if (slot.locked) aside = '这一天已经开课，没有课的学部那天改上了自习。'
  else if (date === queue.today) {
    aside =
      '系统只给明天以后的上学日备课，今天的课不会再自动生成了。要今天上这节课，用左边这一行的“复制提示词”和“粘贴结果”补上，' +
      '赶在开门前审过；不然这个学部今天上自习。'
  } else if (queue.mode === 'manual') {
    aside = '用左边这一行的“复制提示词”把提示词交给大模型，再点“粘贴结果”，把回复整段贴回来。'
  } else if (ahead) {
    aside =
      '离上课还早：系统只给今天之后几天里的上学日自动备课（天数是学校配置里的 lessonGeneration.horizonDays，示例配置是 7 天），' +
      '等这一天进了这个范围才会生成这节课。想自己定内容，现在就可以用左边这一行的“复制提示词”和“粘贴结果”补上；' +
      '也可以先给这一天定个题目，到时按题目生成。'
  } else if (failed !== null) {
    aside = '系统会接着重试；等不及的话，用左边这一行的“复制提示词”和“粘贴结果”手动补上。'
  } else aside = '系统会自动生成这节课，生成好以后出现在这里等你审。'

  return (
    <section className={cardSurface} aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-200 px-6 py-5">
        <h2 ref={title} tabIndex={-1} id={titleId} className="text-lg font-bold text-gray-900">
          {dayName(date)} {slot.label}
        </h2>
        <Badge tone={slotTone(slot)}>{slotStatus(slot, ahead)}</Badge>
      </div>
      {/* HyperUI's empty state: what is not there, why, and what comes next. */}
      <div className="space-y-3 px-6 py-10 text-sm text-gray-700">
        <div className="flex items-center gap-2">
          <p className="text-base font-medium text-gray-900">{slot.reviewState === 'study' ? '本周没有上过课，今天自习。' :
            slot.reviewState === 'waiting' ? '等本周有课后再备复习课。' : '这节课还没有生成。'}</p>
          {!slot.reviewState && aside !== undefined && <Tip about="这节课">{aside}</Tip>}
        </div>
        {slot.topic !== null && <p>这一天的题目：《{slot.topic}》，生成时会用上。</p>}
        <DaySubject date={date} slot={slot} suggestions={queue.subjects} onDone={onSubjectSet} />
        {failed !== null && (
          <p className={FAILURE}>
            生成失败，试了 {failed.attempts} 次。最后一次的原因：{sentence(failed.lastError)}
          </p>
        )}
      </div>
    </section>
  )
}

/** Nothing is waiting to be read: says so, and how many lessons are still to be made. */
function AllReviewed({ queue, focused }: { queue: Queue; focused: boolean }) {
  const missing = queueSlots(queue).filter(({ slot }) => slot.status === 'missing' && !slot.locked && !slot.reviewState)
  // The ones on days ahead of the model's, which may be pasted in but need not be (in api mode); the ones to paste in
  // by hand; and the ones the model is still to make.
  const early = queue.mode === 'api' ? missing.filter(({ date }) => aheadOfGeneration(queue, date)).length : 0
  const toPaste = missing.filter(({ date, slot }) => pastable(queue, date, slot)).length - early
  const toWait = missing.length - toPaste - early
  const done = useRef<HTMLParagraphElement>(null)
  // Arrived at by approving the last lesson: the news takes the focus the approve button had.
  useEffect(() => void (focused && done.current?.focus()), [])
  return (
    // HyperUI's empty state, centred in the card.
    <div className={cn(cardSurface, 'flex flex-col items-center gap-3 px-6 py-16 text-center')}>
      <span aria-hidden="true" className="grid size-12 place-content-center rounded-full bg-green-100 text-green-700">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" className="size-6">
          <path d="m4.5 10.5 3.5 3.5 7.5-8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <p ref={done} tabIndex={-1} className="text-lg font-semibold text-gray-900">
        这几天要审的课都审完了。
      </p>
      {toPaste > 0 && (
        <p className="text-sm text-gray-600">{`还有 ${toPaste} 节课要手动补上：用左边那一行的“复制提示词”和“粘贴结果”。`}</p>
      )}
      {early > 0 && (
        <p className="text-sm text-gray-600">{`还有 ${early} 节课离上课还早，系统到时会自动生成；想自己定内容，可以先用左边那一行的“复制提示词”和“粘贴结果”补上。`}</p>
      )}
      {toWait > 0 && (
        <p className="text-sm text-gray-600">{`还有 ${toWait} 节课没生成，系统生成好以后，会出现在左边等你审。`}</p>
      )}
    </div>
  )
}

export function Review({ queue }: { queue: Loaded<Queue> }) {
  // undefined: not chosen yet (the page picks the first lesson to review); null: nothing chosen.
  const [selected, setSelected] = useState<string | null>()
  // Bumped to read the open lesson again after something outside it changed it (a topic).
  const [reread, setReread] = useState(0)
  // Where approving (or pasting) moved the page to: that lesson's title, or the all-reviewed sentence (null), takes
  // the focus when it shows. Anything chosen otherwise leaves the focus where it is.
  const [arrived, setArrived] = useState<string | null>()
  const [draft, setDraft] = useState<Draft>()

  // The last finished read. `queue.error` alone cannot say it: it is cleared as soon as another read begins.
  const [read, setRead] = useState<QueueRead>({ queue: undefined, error: undefined })
  const answer = queue.error ? undefined : queue.data
  if (!queue.loading && (queue.error !== read.error || (answer !== undefined && answer !== read.queue))) {
    setRead({ queue: answer ?? read.queue, error: queue.error })
  }
  if (draft !== undefined && !draft.open && draft.aheadOf !== read) setDraft(undefined)

  // With a box open, the list goes on with the last one read whole.
  const data = draft === undefined ? answer : read.queue

  // A slow save must not put an earlier queue back after a refresh or a page change.
  const current = useRef({ data, read })
  useEffect(() => {
    current.current = { data, read }
    return () => { current.current = { data: undefined, read } }
  }, [data, read])

  // A read asked for by the box counts as under way at once, not only from the render that begins it.
  const [asked, setAsked] = useState<QueueRead>()
  const reading = queue.loading || asked === read
  function recheck() {
    setAsked(current.current.read)
    queue.reload()
  }

  // The slot of the lesson in the box, asked for by itself when the list has it no more.
  const editing = draft?.open && draft.aheadOf !== read ? draft.lesson : undefined
  const lookingUp = editing !== undefined && needsLookup(editing, read)
  const [lookup, setLookup] = useState<SlotLookup>()
  useEffect(() => {
    if (!lookingUp) return
    let late = false
    const found = (slot?: SingleSlot) => {
      if (!late) setLookup({ read, slot })
    }
    request<SingleSlot>('GET', slotPath(editing.date, editing.division)).then(found, () => found())
    return () => { late = true }
  }, [lookingUp, read])
  const standing = editing === undefined ? 'open' : standingOf(editing, read, lookup)

  /** After a change: the queue follows the lesson at once, then is read again. */
  function changed(lesson?: LessonDetail) {
    if (lesson && data && data === current.current.data && lesson.schoolToday === data.today) {
      queue.set(withLesson(data, lesson))
    }
    queue.reload()
  }

  /**
   * A change to the lesson of `from` was answered: the right side goes on with `lesson`. An answer that comes when the
   * page has moved on touches no box opened since.
   */
  function follow(from: Draft | undefined, lesson: LessonDetail, open: boolean) {
    if (from === undefined) return
    const aheadOf = current.current.read
    setDraft((now) => (now === from ? { ...from, lesson, slot: slotWith(from.slot, lesson), open, aheadOf } : now))
  }

  /** Goes on to another slot. The words typed for the one before go with it; the slot already open stays as it is. */
  function go(key: string | null) {
    if (key !== selected) setDraft(undefined)
    setSelected(key)
  }

  /** The box is gone: the lesson is shown as the list has it now, read again unless nothing about it moved. */
  function leaveDraft({ key, lesson }: Draft, readAgain: boolean) {
    setDraft(undefined)
    const slot = answer && queueSlots(answer).find((entry) => entry.key === key)?.slot
    if (answer !== undefined && slot === undefined) {
      // Its day left the list: on to the next lesson to review, as when nothing is chosen.
      const next = nextToReview(answer, null)
      setSelected(next)
      setArrived(next)
    } else if (readAgain || reading || slot?.lessonId !== lesson.id || slot.version !== lesson.version
      || slot.locked !== lesson.locked || !sameStamp(slot, lesson)) {
      setReread((n) => n + 1)
      setArrived(key)
    }
  }

  // Nothing chosen (not yet, or all was reviewed) or the chosen slot left the list (its day went by): open the first
  // lesson to review, if there is one now. A lesson given a new topic, for one, is back to review.
  if (draft === undefined && data !== undefined && !queueSlots(data).some((entry) => entry.key === selected)) {
    const first = nextToReview(data, null)
    if (first !== selected) setSelected(first)
  }

  if (data === undefined) {
    return (
      <Card>
        {queue.error !== undefined ? (
          <Failed what="这几天的课" reason={queue.error.message} retry={queue.reload} />
        ) : (
          <LessonSkeleton what="这几天的课" />
        )}
      </Card>
    )
  }
  if (draft === undefined && data.days.length === 0) {
    return (
      <Card>
        <Empty why="接下来几天都不上课，校历中可确定的上课日不足十天。"
          action={<Button onClick={queue.reload}>重新读取</Button>} />
      </Card>
    )
  }

  const chosen = queueSlots(data).find((entry) => entry.key === selected)
  // What the right side shows: the lesson in the box as it was, or the chosen slot as the list has it.
  const pane = draft === undefined
    ? chosen && { key: chosen.key, date: chosen.date, slot: chosen.slot, queue: data, lessonId: chosen.slot.lessonId }
    : { ...draft, date: draft.lesson.date, lessonId: draft.lesson.id }

  let main
  if (pane === undefined) main = <AllReviewed queue={data} focused={arrived === null} />
  else if (pane.lessonId === null) {
    main = <MissingLesson key={`${pane.key}/${pane.slot.slotRevision}/${data.today}`} date={pane.date} slot={pane.slot} queue={data} focused={arrived === pane.key} onSubjectSet={queue.reload} />
  }
  else {
    main = (
      <LessonPane
        key={`${pane.lessonId}/${reread}`}
        date={pane.date}
        lessonId={pane.lessonId}
        slot={pane.slot}
        mode={pane.queue.mode}
        today={pane.queue.today}
        callOns={pane.queue.callOns}
        subjects={pane.queue.subjects}
        frozen={draft?.lesson}
        standing={standing}
        reading={reading}
        onChanged={(lesson) => {
          if (lesson !== undefined) follow(draft, lesson, draft?.open === true)
          changed(lesson)
        }}
        onNext={() => {
          const next = nextToReview(data, pane.key)
          go(next)
          setArrived(next)
        }}
        onEdit={(lesson) => {
          if (lesson !== null) {
            setDraft({ key: pane.key, lesson, slot: pane.slot, queue: pane.queue, open: true, aheadOf: draft?.aheadOf })
          } else if (draft !== undefined) {
            if (draft.aheadOf === read) setDraft({ ...draft, open: false })
            else leaveDraft(draft, false)
          }
        }}
        onEdited={(lesson) => {
          follow(draft, lesson, false)
          changed(lesson)
        }}
        onRecheck={recheck}
        onReadLatest={() => {
          if (draft !== undefined) leaveDraft(draft, true)
          queue.reload()
        }}
        focused={arrived === pane.key}
      />
    )
  }

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-(--cols-review)">
      <LessonQueue
        queue={data}
        selected={selected}
        onSelect={(key) => {
          go(key)
          setArrived(undefined)
        }}
        onPasted={(key, lesson) => {
          changed(lesson)
          go(key)
          // The row's buttons go with the missing lesson: the lesson's title takes the focus.
          setArrived(key)
        }}
        onPastedTooLate={(key) => {
          // The slot got a lesson meanwhile (made by the model, or pasted in elsewhere): the list read again shows it,
          // and its title takes the focus, as a lesson pasted in here would.
          queue.reload()
          go(key)
          setArrived(key)
        }}
        onTopicGiven={(date: string, division: Division) => {
          // The focus is back on the topic button; the lesson read again does not take it.
          setArrived(undefined)
          queue.reload()
          if (!draft?.open && chosen?.key === slotKey(date, division)) setReread((n) => n + 1)
        }}
        reloadFailure={draft === undefined ? queue.error : read.error}
        onRetry={queue.reload}
      />
      <div className="min-w-0">{main}</div>
    </div>
  )
}
