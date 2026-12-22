import { Button, Input, Tip } from '../../ui.js'
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  changeSubject,
  getLesson,
  putDaySubject,
  type ApiError,
  type LessonQueue,
  type QueueSlot,
} from '../../api.js'
import { useFocusOnMount } from '../../focus.js'
import { isSubjectBox, Refusal, useAction, useEditing, useOpener } from './Editing.js'
import { BOX, BOX_ACTIONS, HINT, LABEL, REFUSAL } from './look.js'

// The subject of a day's lesson. The school config gives each weekday one; the reviewer can set another for a day and
// division, or change the subject of a lesson already made, approved or not: only the subject changes, so an approved
// lesson stays approved. On a lesson (`LessonSubject`) the change is made in the lesson editor like any other; on a
// day without a lesson yet (`DaySubject`), the subject waits for the lesson to be made.

/** The most characters a subject has, as the server checks it. */
const MAX_SUBJECT_CHARS = 10

/** Where the subject a day has comes from, said after it. */
function source(subjectSet: string | null, topic: string | null): string {
  if (subjectSet !== null) return '在这里设的'
  return topic !== null ? '这一天指定了题目' : '按学校配置'
}

/**
 * The box a subject is written in: a text field that suggests the school's subjects (any other can be typed), then
 * saving, taking away the subject set for the day (`onClear`, when there is one) and closing. Esc closes it too.
 */
function SubjectForm({
  initial,
  suggestions,
  busy,
  onSave,
  onClear,
  onCancel,
  children,
}: {
  initial: string
  suggestions: string[]
  busy: boolean
  onSave: (subject: string) => void
  onClear?: () => void
  onCancel: () => void
  /** Why the server refused, said under the buttons. */
  children?: ReactNode
}) {
  const [subject, setSubject] = useState(initial)
  const ids = { field: useId(), list: useId(), hint: useId() }
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || busy) return
    event.stopPropagation()
    onCancel()
  }
  return (
    <div className={BOX} onKeyDown={escape}>
      <label className={LABEL} htmlFor={ids.field}>
        科目
      </label>
      <Input
        id={ids.field}
        className="mt-1"
        list={ids.list}
        autoFocus
        value={subject}
        maxLength={MAX_SUBJECT_CHARS}
        showCount
        aria-describedby={ids.hint}
        disabled={busy}
        onChange={(event) => setSubject(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !busy) onSave(subject)
        }}
      />
      <datalist id={ids.list}>
        {suggestions.map((one) => (
          <option key={one} value={one} />
        ))}
      </datalist>
      <p id={ids.hint} className={HINT}>
        可以从学校配置的科目里选，也可以写别的，最多 {MAX_SUBJECT_CHARS} 个字。
      </p>
      <div className={BOX_ACTIONS}>
        <Button type="primary" size="small" onClick={() => onSave(subject)} disabled={busy}>
          保存科目
        </Button>
        {onClear !== undefined && (
          <Button size="small" onClick={onClear} disabled={busy}>
            取消设的科目
          </Button>
        )}
        <Button size="small" onClick={onCancel} disabled={busy}>
          不改了
        </Button>
      </div>
      {children}
    </div>
  )
}

/** The subject of the lesson in the editor's head: 改科目 opens the box, in place of any other box open. */
export function LessonSubject({ suggestions }: { suggestions: LessonQueue['subjects'] }) {
  const { lesson, editable, writing, box, open } = useEditing()
  const opener = useOpener(isSubjectBox)
  const action = useAction()
  const labelId = useId()

  async function save(subject: string) {
    if (await action.run(() => changeSubject(lesson, subject))) open(null)
  }
  async function clear() {
    // The day's subject goes; the lesson goes back to the one it would have had, read again with it.
    const done = await action.run(async () => {
      await putDaySubject(lesson.date, lesson.division, null, lesson)
      return getLesson(lesson.id)
    })
    if (done) open(null)
  }

  return (
    <div className="pb-3">
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
        <span id={labelId}>
          科目：<span className="font-medium text-gray-900">{lesson.subject}</span>（{source(lesson.subjectSet, lesson.topic)}）
        </span>
        {editable && (
          <Button ref={opener} size="small" disabled={writing} aria-describedby={labelId} onClick={() => open({ what: 'subject' })}>
            改科目
          </Button>
        )}
        <Tip about="科目">
          只改科目，课的内容不变，不用重写；已经通过的课仍然算通过。改了以后，这一天的科目也跟着改，这节课以后重新生成也按这个科目。
        </Tip>
      </div>
      {editable && isSubjectBox(box) && (
        <SubjectForm
          key={`${lesson.schoolToday}/${lesson.slotRevision}`}
          initial={lesson.subject}
          suggestions={suggestions}
          busy={writing}
          onSave={(subject) => void save(subject)}
          onClear={lesson.subjectSet === null ? undefined : () => void clear()}
          onCancel={() => open(null)}
        >
          <Refusal action={action} />
        </SubjectForm>
      )}
    </div>
  )
}

/** A refusal of the server, said where the subject was being set; it takes the focus as it appears. */
function Refused({ error }: { error: ApiError }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className={REFUSAL} role="alert">
      {error.message}
    </p>
  )
}

/** The subject of a day without a lesson yet: what it will be made for, and setting another, until the day begins. */
export function DaySubject({
  date,
  slot,
  suggestions,
  onDone,
}: {
  date: string
  slot: QueueSlot
  suggestions: LessonQueue['subjects']
  /** The subject was set or taken away: the queue is to be read again. */
  onDone: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<{ error: ApiError; n: number }>()
  const labelId = useId()
  const opener = useRef<HTMLButtonElement>(null)

  function close() {
    setEditing(false)
    setRefusal(undefined)
    opener.current?.focus()
  }

  async function send(subject: string | null) {
    setBusy(true)
    setRefusal(undefined)
    try {
      await putDaySubject(date, slot.division, subject, slot)
      setBusy(false)
      close()
      onDone()
    } catch (error) {
      setBusy(false)
      setRefusal((last) => ({ error: error as ApiError, n: (last?.n ?? 0) + 1 }))
    }
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <p id={labelId}>
          这一天的科目：<span className="font-medium text-gray-900">{slot.subject ?? '还没定'}</span>
          （{source(slot.subjectSet, slot.topic)}），生成时会用上。
        </p>
        {!slot.locked && (
          <Button ref={opener} size="small" aria-describedby={labelId} onClick={() => setEditing(true)}>
            设科目
          </Button>
        )}
      </div>
      {editing && (
        <SubjectForm
          initial={slot.subject ?? ''}
          suggestions={suggestions}
          busy={busy}
          onSave={(subject) => void send(subject)}
          onClear={slot.subjectSet === null ? undefined : () => void send(null)}
          onCancel={close}
        >
          {refusal !== undefined && <Refused key={refusal.n} error={refusal.error} />}
        </SubjectForm>
      )}
    </div>
  )
}
