import { Button, TextArea, Tip } from '../../ui.js'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { editPart, restore, rewrite, sameStamp, type ApiError, type LessonPart, type PromptTarget, type RewriteTarget } from '../../api.js'
import { CopyPrompt } from '../CopyPrompt.js'
import { PasteDialog } from '../PasteDialog.js'
import { Refusal, useAction, useEditing } from './Editing.js'
import { BOX, BOX_ACTIONS, HINT, LABEL, NOTICE, REFUSAL } from './look.js'
import { standingNote } from './standing.js'

// The boxes a change to the lesson is made in, opened under what they change: 改字 for one part, a reason for a
// rewrite, and after a rewrite, the way back to the version before it.

type TextAreaRef = HTMLTextAreaElement

/** Esc closes a box, unless what it sent is still under way. */
const closeOnEscape = (busy: boolean, close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || busy) return
  event.stopPropagation()
  close()
}

/**
 * Refusals that say the lesson can no longer be changed as it was, or is there no more, and a save whose answer never
 * came: the timetable, read again, tells what happened.
 */
const settledByReading = (error: ApiError) =>
  error.unconfirmed || ['stale_version', 'lesson_locked', 'not_a_lesson_day', 'not_found'].includes(error.code)

/**
 * 改字: one part's words. The lesson under it is the one the box was opened on, whatever the timetable has become since
 * (see `Review`), so the words stay until they are saved or given up; `standing` says whether they can be saved.
 */
export function EditBox({ part, text, labelId }: { part: LessonPart; text: string; labelId: string }) {
  const { lesson, sending, standing, held, reading, open, onEdited, onRecheck, onReadLatest } = useEditing()
  const [draft, setDraft] = useState(text)
  const [maybeSaved, setMaybeSaved] = useState(false)
  const action = useAction()
  const field = useRef<TextAreaRef>(null)
  const note = useRef<HTMLDivElement>(null)
  const retried = useRef(false)
  const unsettled = action.error !== undefined && settledByReading(action.error)
  // Not saved, and the timetable that says why not read yet: not to be sent again meanwhile.
  const waiting = unsettled && reading

  let why: string | undefined
  if (standing !== 'open') why = standingNote(standing, maybeSaved)
  else if (waiting) {
    why = (action.error?.unconfirmed ? '没有收到保存结果' : '这次没有保存成功') + '，正在读取最新课表核对。你改的字还在。'
  } else if (unsettled) why = '这次没有保存成功。最新课表里这节课没有变，可以再保存一次。'

  // The button that sent the words was disabled meanwhile and lost the focus. A note that comes by itself takes none:
  // the reader may be typing.
  useEffect(() => {
    if (unsettled) note.current?.focus()
  }, [action.error])
  // 重新读取 goes once the timetable is read, and the focus it had goes back to the words.
  useEffect(() => {
    if (retried.current && document.activeElement === document.body) field.current?.focus()
    retried.current = false
  }, [standing])

  async function save() {
    if (held || waiting) return
    await action.run(() => editPart(lesson, part, draft), {
      done: onEdited,
      refused: (error) => {
        if (error.unconfirmed) setMaybeSaved(true)
        if (settledByReading(error)) onRecheck()
      },
    })
  }

  return (
    <div className={BOX} onKeyDown={closeOnEscape(sending, () => open(null))}>
      <TextArea
        ref={field}
        aria-labelledby={labelId}
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        autoSize={{ minRows: 2, maxRows: 12 }}
      />
      <div className={BOX_ACTIONS}>
        <Button type="primary" size="small" onClick={save} disabled={sending || held || waiting}>
          保存改动
        </Button>
        <Button size="small" onClick={() => open(null)} disabled={sending}>
          不改了
        </Button>
      </div>
      {/* Always there, so that what comes into it is read out. */}
      <div ref={note} tabIndex={-1} role="status" className="rounded-md">
        {why !== undefined && (
          <div className={`${NOTICE} mt-3 flex flex-wrap items-center gap-x-3 gap-y-2`}>
            <p>{why}</p>
            {standing === 'unread' && (
              <Button
                key="again"
                size="small"
                onClick={() => {
                  retried.current = true
                  onRecheck()
                }}
              >
                {reading ? '正在读取' : '重新读取'}
              </Button>
            )}
            {standing === 'changed' && (
              <Button
                key="latest"
                size="small"
                // The second click of a double click on 重新读取 may land here, and would throw the words away.
                onClick={(event) => {
                  if (event.detail < 2) onReadLatest()
                }}
              >
                读取最新内容
              </Button>
            )}
          </div>
        )}
      </div>
      {why === undefined && <Refusal action={action} back={field} />}
    </div>
  )
}

/**
 * A rewrite: the reason it is for (required), then the model (in `api` mode), or the prompt to copy and the reply to
 * paste. The way by hand is always there, not only when the model fails: the reviewer may rather have another model
 * write it.
 */
export function ReasonBox({ target, what }: { target: RewriteTarget; what: string }) {
  const { lesson, mode, writing, open, onChanged } = useEditing()
  const [original] = useState(lesson)
  const outdated = !sameStamp(original, lesson) || original.version !== lesson.version
  const [reason, setReason] = useState(
    target.kind === 'rewrite_lesson' && lesson.content.subject === '复习' ? '按本周最新的课题和要点重新生成，不沿用已移除的内容。' : '',
  )
  const [unsaid, setUnsaid] = useState(false)
  const [pasting, setPasting] = useState(false)
  const action = useAction()
  const field = useRef<TextAreaRef>(null)
  const pasteButton = useRef<HTMLButtonElement>(null)
  const fieldId = useId()
  const prompt: PromptTarget = {
    stamp: original,
    kind: target.kind,
    date: lesson.date,
    division: lesson.division,
    lessonId: lesson.id,
    segmentIndex: 'segmentIndex' in target ? target.segmentIndex : undefined,
    callOn: 'callOn' in target ? target.callOn : undefined,
    reason: reason.trim(),
  }

  /** Whether the reason is written; if not, says so and puts the cursor where it goes. */
  function ready(): boolean {
    if (outdated) return false
    const said = reason.trim() !== ''
    setUnsaid(!said)
    if (!said) field.current?.focus()
    return said
  }

  async function send() {
    if (ready() && (await action.run(() => rewrite(original, target, reason.trim())))) open(null)
  }

  return (
    <div className={BOX} onKeyDown={closeOnEscape(writing, () => open(null))}>
      <div className="mb-2 flex items-center gap-2">
        <label className={LABEL} htmlFor={fieldId}>
          重写的理由
        </label>
        <Tip about="重写的理由">说清楚哪里不合适、想改成什么样，大模型照着重写；也可以复制提示词交给别的模型，再把回复粘贴回来。理由会存下来，每周复盘时用。</Tip>
      </div>
      <TextArea
        ref={field}
        id={fieldId}
        autoFocus
        maxLength={1000}
        showCount
        disabled={action.busy}
        value={reason}
        onChange={(event) => {
          setReason(event.target.value)
          setUnsaid(false)
        }}
        autoSize={{ minRows: 3, maxRows: 8 }}
      />
      {outdated && <p role="status" className={HINT}>课文已更新，请关闭后重新核对重写内容。</p>}
      {unsaid && (
        <p className={REFUSAL} role="alert">
          先写重写的理由：哪里不合适，想改成什么样。
        </p>
      )}
      <div className={BOX_ACTIONS}>
        {mode === 'api' && (
          <Button type="primary" size="small" onClick={send} disabled={writing || outdated}>
            {action.busy ? '正在重写' : '请大模型重写'}
          </Button>
        )}
        {!outdated && <CopyPrompt target={prompt} ready={ready} />}
        <Button ref={pasteButton} size="small" onClick={() => ready() && setPasting(true)} disabled={writing || outdated}>
          粘贴结果
        </Button>
        <Button size="small" onClick={() => open(null)} disabled={writing}>
          不重写了
        </Button>
      </div>
      {action.busy && (
        <p className={HINT} role="status">
          大模型正在重写，可能要一分钟以上，别关这一页。
        </p>
      )}
      <Refusal action={action} back={field} />
      {pasting && (
        <PasteDialog
          title={`粘贴结果：${what}`}
          target={{ ...prompt, baseVersion: original.version }}
          onClose={() => {
            // The dialog goes away with this box's state, so it gives no focus back itself.
            pasteButton.current?.focus()
            setPasting(false)
          }}
          onPasted={(answer) => {
            setPasting(false)
            onChanged(answer)
            open(null)
          }}
        />
      )}
    </div>
  )
}

/**
 * After a rewrite: what it was for, and the way back to the version before it. Once back, this goes away, and the
 * focus goes to the button that rewrites the same thing (`target`).
 */
export function Restore({ what, target }: { what: string; target: RewriteTarget }) {
  const { lesson, writing, refocus } = useEditing()
  const action = useAction()
  const button = useRef<HTMLButtonElement>(null)
  const [latest, before] = lesson.versions
  if (latest === undefined || before === undefined) return null

  async function goBack(to: number) {
    if (await action.run(() => restore(lesson, to))) refocus({ what: 'rewrite', target })
  }

  return (
    <div className="mt-3 flex flex-col items-start gap-1.5 rounded-md border border-gray-200 bg-gray-50 p-3 text-xs text-gray-700">
      <p>{what}刚重写过。</p>
      {latest.reason !== null && <p className="break-all text-gray-500">理由：{latest.reason}</p>}
      <Button ref={button} size="small" onClick={() => void goBack(before.version)} disabled={writing}>
        换回上一版
      </Button>
      <Refusal action={action} back={button} />
    </div>
  )
}
