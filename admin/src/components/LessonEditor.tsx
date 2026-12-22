import { Fragment, useEffect, useRef, useState } from 'react'
import type { CallOnKind, LessonDetail, LessonQueue, QueueSlot } from '../api.js'
import { Approval } from './lesson/Approval.js'
import { EditingContext, type Box, type Editing } from './lesson/Editing.js'
import type { Standing } from './lesson/standing.js'
import { CallOn, Head, Segment } from './lesson/Parts.js'
import { cardSurface } from './ui/card.js'
import { cn } from '../lib/utils.js'

// The right side of the review page: one lesson, read like a corrected exercise book. The title, then each segment's
// text and gist, with the two call-on questions after the segments the school's settings put them after; beside
// every part a margin with the red pen's notes. Every part can be edited by hand (改字); a segment, a call-on
// question or the whole lesson can be rewritten for a reason, by the model (api mode) or by copying the prompt and
// pasting the reply (manual mode, or when the model is out of reach). At the bottom: approve and go on.
//
// Every change is sent with the version the page shows; the server answers with the lesson as it is afterwards. One
// change is under way at a time: while one is (a rewrite can take minutes), nothing else that changes the lesson can
// be started and no other box opened, so no change is made from a version about to be replaced and no box waiting for
// an answer is swept away. One box (an edit or a rewrite) is open at a time. A refusal is said where the change was
// asked for.
//
// While 改字 is open, `lesson` and `slot` stay the ones it was opened on, so nothing the timetable does takes the box
// away; `standing` says whether its words can still be saved (see `Review`).
//
// The parts are in `lesson/`: what they share (`Editing`), the boxes changes are made in (`Boxes`), the parts in reading
// order (`Parts`), and approving with the notices about it (`Approval`).

// Where the focus goes on to after a 这是误伤 is found by `data-focus` marks made for it (on 这是误伤 in the red pen's
// margin, and on approving and why it is held), never by style classes, which a restyle may rename.
const FALSE_POSITIVES = '[data-focus="false-positive"]'
const APPROVE = '[data-focus="approve"]:not(:disabled)'
const APPROVAL_HELD = '[data-focus="approval-held"]'

export function LessonEditor({
  lesson,
  slot,
  mode,
  today,
  callOns,
  subjects,
  onChanged,
  onRefresh,
  onNext,
  standing,
  reading,
  onEdit,
  onEdited,
  onRecheck,
  onReadLatest,
  focused = false,
}: {
  lesson: LessonDetail
  /** The queue's slot of the lesson: the division's name, the topic of the day and a failed remake. */
  slot: QueueSlot
  mode: LessonQueue['mode']
  /** The school's today, as the queue says it. */
  today: LessonQueue['today']
  callOns: LessonQueue['callOns']
  subjects: LessonQueue['subjects']
  /** The lesson as a change left it. */
  onChanged: (lesson: LessonDetail) => void
  /** Read the lesson again. */
  onRefresh: () => void
  /** Go on to the next lesson to review. */
  onNext: () => void
  /** Where the lesson in 改字 stands; `open` when none is. */
  standing: Standing
  /** The timetable is being read again. */
  reading: boolean
  /** 改字 was opened, or closed without saving. */
  onEdit: (open: boolean) => void
  /** 改字 was saved, and the lesson is as it says. */
  onEdited: (lesson: LessonDetail) => void
  /** Read the timetable again, not the lesson. */
  onRecheck: () => void
  /** Give up what was typed for the lesson as it is now. */
  onReadLatest: () => void
  /** The lesson was arrived at from the one before (approved) or just pasted in: its title takes the focus. */
  focused?: boolean
}) {
  const [box, setBox] = useState<Box>(null)
  const [writing, setWriting] = useState(false)
  const [closed, setClosed] = useState<{ box: Box; n: number }>({ box: null, n: 0 })
  // Held while a change is sent, so that a timetable read meanwhile, with the change already in it, is not taken for
  // someone else's; a refusal is judged by the last read at once.
  const [judged, setJudged] = useState(standing)
  if (!writing && judged !== standing) setJudged(standing)
  const held = box?.what === 'edit' && judged !== 'open'
  const article = useRef<HTMLElement>(null)
  const [marked, setMarked] = useState<{ at: number; n: number }>()
  const falsePositives = () => [...(article.current?.querySelectorAll<HTMLElement>(FALSE_POSITIVES) ?? [])]
  // After a 这是误伤, the focus goes to the next one in reading order (its own and any other of the same rule are gone),
  // or, when none are left, to approving; or, when approving is held for another reason, to that reason.
  useEffect(() => {
    if (marked === undefined) return
    const rest = falsePositives()
    const next =
      rest[Math.min(marked.at, rest.length - 1)] ??
      article.current?.querySelector<HTMLButtonElement>(APPROVE) ??
      article.current?.querySelector<HTMLElement>(APPROVAL_HELD)
    next?.focus()
  }, [marked])
  const markedWrong = (at: number) => setMarked((last) => ({ at, n: (last?.n ?? 0) + 1 }))
  const refocus = (opener: Box) => setClosed(({ n }) => ({ box: opener, n: n + 1 }))
  const open = (next: Box) => {
    if (next?.what === 'edit') onEdit(true)
    else if (box?.what === 'edit') onEdit(false)
    refocus(next === null ? box : null)
    setBox(next)
  }
  const editable = !lesson.locked
  const segments = lesson.content.segments
  const questions = lesson.content.callOnQuestions
  // Each question comes after the segment the settings name; one named past the end comes last.
  const afterSegment = (kind: CallOnKind) =>
    Math.min(callOns.find((callOn) => callOn.kind === kind)?.afterSegment ?? segments.length, segments.length)
  const callOnsAfter = (count: number): CallOnKind[] =>
    questions === null ? [] : (['review', 'extension'] as const).filter((kind) => afterSegment(kind) === count)

  const editing: Editing = {
    lesson,
    mode,
    subjects,
    editable,
    writing: writing || held,
    sending: writing,
    setWriting,
    standing: judged,
    held,
    reading,
    falsePositiveIndex: (button) => falsePositives().indexOf(button),
    markedWrong,
    box,
    closed,
    open,
    refocus,
    onChanged,
    onRefresh,
    onEdited: (answer) => {
      refocus(box)
      setBox(null)
      onEdited(answer)
    },
    onRecheck,
    onReadLatest,
    isToday: lesson.date === today,
  }

  return (
    <EditingContext value={editing}>
      <article ref={article} className={cn(cardSurface, 'divide-y divide-gray-200')}>
        <Head slot={slot} focused={focused} />
        {segments.map((segment, index) => (
          <Fragment key={index}>
            <Segment index={index} text={segment.text} gist={segment.gist} />
            {questions !== null &&
              callOnsAfter(index + 1).map((kind) => (
                <CallOn key={kind} kind={kind} after={afterSegment(kind)} question={questions[kind]} />
              ))}
          </Fragment>
        ))}
        {editable && <Approval slot={slot} onNext={onNext} />}
      </article>
    </EditingContext>
  )
}
