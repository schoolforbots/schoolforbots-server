import { Button, TextArea, Tip } from '../../ui.js'
import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { editPart, restore, rewrite, sameStamp, type LessonPart, type PromptTarget, type RewriteTarget } from '../../api.js'
import { CopyPrompt } from '../CopyPrompt.js'
import { PasteDialog } from '../PasteDialog.js'
import { Refusal, useAction, useEditing } from './Editing.js'
import { BOX, BOX_ACTIONS, HINT, LABEL, REFUSAL } from './look.js'

// The boxes a change to the lesson is made in, opened under what they change: 改字 for one part, a reason for a
// rewrite, and after a rewrite, the way back to the version before it.

type TextAreaRef = HTMLTextAreaElement

/** Esc closes a box, unless what it sent is still under way. */
const closeOnEscape = (busy: boolean, close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || busy) return
  event.stopPropagation()
  close()
}

export function EditBox({ part, text, labelId }: { part: LessonPart; text: string; labelId: string }) {
  const { lesson, writing, open } = useEditing()
  const [draft, setDraft] = useState(text)
  const [original] = useState(lesson)
  const outdated = !sameStamp(original, lesson) || original.version !== lesson.version
  const action = useAction()
  const field = useRef<TextAreaRef>(null)

  async function save() {
    if (!outdated && await action.run(() => editPart(original, part, draft))) open(null)
  }

  return (
    <div className={BOX} onKeyDown={closeOnEscape(writing, () => open(null))}>
      <TextArea
        ref={field}
        aria-labelledby={labelId}
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        autoSize={{ minRows: 2, maxRows: 12 }}
      />
      <div className={BOX_ACTIONS}>
        <Button type="primary" size="small" onClick={save} disabled={writing || outdated}>
          保存改动
        </Button>
        <Button size="small" onClick={() => open(null)} disabled={writing}>
          不改了
        </Button>
      </div>
      {outdated && <p role="status" className={HINT}>课文已更新。可先复制输入的文字，关闭后对照新课文重新编辑。</p>}
      <Refusal action={action} back={field} />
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
