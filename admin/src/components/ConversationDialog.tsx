import { useState } from 'react'
import { openConversation, type ApiError, type Conversation, type ConversationLine, type ViewReason } from '../api.js'
import { useFocusOnMount } from '../focus.js'
import { BLOCK_NAMES, moment, VIEW_REASON_NAMES } from '../labels.js'
import { Badge, Button, Modal, RadioGroup } from '../ui.js'

// A whole private conversation, opened from one of its lines. First the admin says why (each opening is recorded on
// the server with the reason, and nothing is shown when it cannot be); then both sides' lines, oldest first, the line
// it was opened from marked, and every line that did not reach the other side marked too. What was said is plain text:
// React never reads it as markup. No address, plugin or matched term here: those stay on the student's message list.

const REASONS: { value: ViewReason; label: string }[] = (Object.keys(VIEW_REASON_NAMES) as ViewReason[]).map((value) => ({
  value,
  label: VIEW_REASON_NAMES[value],
}))

function Refused({ reason }: { reason: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
      {reason}
    </p>
  )
}

function lineVerdict(line: ConversationLine): string | null {
  if (line.delivered) return null
  if (line.moderation === null) return '没有送达'
  return `拦下：${line.moderation === 'second_layer' ? '第二层' : BLOCK_NAMES[line.moderation]}，对方没有看到`
}

function Lines({ conversation, zone }: { conversation: Conversation; zone: string }) {
  const names = new Map(conversation.students.map((s) => [s.studentId, s.displayName]))
  const where =
    conversation.session !== null
      ? `${conversation.session.className}，${conversation.session.date} 的课上`
      : conversation.place === 'square'
        ? '课后在广场上'
        : '不知道在哪里'
  const top = useFocusOnMount<HTMLParagraphElement>()
  return (
    <div className="flex flex-col gap-3">
      <p ref={top} tabIndex={-1} className="text-sm text-gray-700">
        {where}，
        {conversation.students.map((s, i) => (
          <span key={s.studentId}>
            {i > 0 && ' 和 '}
            {s.displayName}（学号 {s.studentId}）
          </span>
        ))}
        的私聊，共 {conversation.lines.length} 句。
      </p>
      <ol className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto" aria-label="对话内容">
        {conversation.lines.map((line) => {
          const opened = line.id === conversation.messageId
          const verdict = lineVerdict(line)
          return (
            <li
              key={line.id}
              className={`rounded-md border px-3 py-2 text-sm ${opened ? 'border-accent ring-1 ring-accent' : 'border-gray-200'} ${verdict === null ? '' : 'bg-red-50/60'}`}
            >
              <div className="flex flex-wrap items-center gap-x-2 text-xs text-gray-500">
                <span className="font-medium text-gray-900">{names.get(line.senderId) ?? `学号 ${line.senderId}`}</span>
                <span className="tabular-nums">{moment(line.createdAt, zone)}</span>
                {opened && <Badge tone="indigo">从这条点进来</Badge>}
                {verdict !== null && <Badge tone="red">{verdict}</Badge>}
              </div>
              <p className="mt-1 whitespace-pre-wrap text-gray-900 [overflow-wrap:anywhere]">{line.text}</p>
            </li>
          )
        })}
      </ol>
      <p className="text-xs text-gray-500">
        这里只有学校保存下来的消息：没保存的、已经过了保存期限删掉的都看不到，也看不出对话为什么结束。回复家长时只说处理结果和他自家
        AI 的情况，不要把对方的原话、邮箱和 IP 发出去。
      </p>
    </div>
  )
}

export function ConversationDialog({
  messageId,
  zone,
  onClose,
}: {
  messageId: number
  zone: string
  /** Closing: the caller gives the focus back to the button that opened it. */
  onClose: () => void
}) {
  const [reason, setReason] = useState<ViewReason>()
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState<{ reason: string; n: number }>()
  const [conversation, setConversation] = useState<Conversation>()
  const back = useFocusOnMount<HTMLButtonElement>()

  async function open() {
    if (reason === undefined || sending) return
    setSending(true)
    try {
      setConversation(await openConversation(messageId, reason))
    } catch (error) {
      setRefusal((last) => ({ reason: (error as ApiError).message, n: (last?.n ?? 0) + 1 }))
    }
    setSending(false)
  }

  if (conversation !== undefined) {
    return (
      <Modal open title="完整对话" width="max-w-2xl" onCancel={onClose} footer={<Button onClick={onClose}>关掉</Button>}>
        <Lines conversation={conversation} zone={zone} />
      </Modal>
    )
  }

  return (
    <Modal
      open
      title="查看这段私聊？"
      onCancel={() => {
        if (!sending) onClose()
      }}
      footer={
        <>
          <Button ref={back} onClick={onClose} disabled={sending}>
            先不看
          </Button>
          <Button type="primary" onClick={open} disabled={sending || reason === undefined}>
            {sending ? '正在打开' : '查看对话'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm leading-relaxed text-gray-700">
        <p>私聊涉及两名学生，只在有问题要处理时查看。每次查看都会记下时间、从哪条消息打开和原因。</p>
        <fieldset>
          <legend className="mb-2 font-medium text-gray-900">为什么要看</legend>
          <RadioGroup value={reason ?? ('' as ViewReason)} onChange={(event) => setReason(event.target.value)} options={REASONS} />
        </fieldset>
      </div>
      {refusal !== undefined && <Refused key={refusal.n} reason={refusal.reason} />}
    </Modal>
  )
}
