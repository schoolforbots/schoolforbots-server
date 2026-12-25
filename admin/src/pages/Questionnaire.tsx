import { useId, useRef, useState, type ReactNode } from 'react'
import { useMay } from '../account.js'
import {
  exportQuestionnaire,
  QUESTIONNAIRE_PATH,
  questionnaireParentPath,
  questionnaireStatsPath,
  questionnaireSubmissionsPath,
  request,
  revealParentEmail,
  setQuestionnaireOpen,
  useLoad,
  type ApiError,
  type QuestionnaireHistory,
  type QuestionnaireOverview,
  type QuestionnaireParent,
  type QuestionnaireQuestion,
  type QuestionnaireScope,
  type QuestionnaireStats,
  type QuestionnaireSubmission,
  type QuestionnaireSubmissionsPage,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Done } from '../components/Done.js'
import { Masked } from '../components/Masked.js'
import { Empty, Failed, Loading, Reading } from '../components/States.js'
import { StudentLink } from '../components/StudentLink.js'
import { StudentStatusBadge } from '../components/StudentStatus.js'
import { CellText } from '../components/ui/table.js'
import { count, localDay, moment, wholePercent } from '../labels.js'
import { DESKTOP, useMedia } from '../media.js'
import { Badge, Button, Card, Modal, Segmented, TILE_LABEL, tileClass } from '../ui.js'
import { useSchoolZone } from '../zone.js'

// 家长问卷, for operations and customer service: whether parents may fill it in, how many have, the numbers of each
// question, every submission newest first, and one parent's from the first to the last. The questions and options are
// the server's, as the parents see them. Only the admin opens and closes it and may see a whole email; everyone here may
// export it. Nothing on the page changes an answer.

const SCOPES: { value: QuestionnaireScope; label: string }[] = [
  { value: 'latest', label: '每位家长最近一份' },
  { value: 'all', label: '所有提交' },
]

/** Whether parents may fill it in now, and the admin's button for it: a second click, on a computer. */
function OpenCard({ overview, onChanged }: { overview: QuestionnaireOverview; onChanged: (next: QuestionnaireOverview) => void }) {
  const zone = useSchoolZone()
  const mayChange = useMay()
  const onComputer = useMedia(DESKTOP)
  const [asking, setAsking] = useState(false)
  const [done, setDone] = useState<{ text: string; n: number }>()
  const opener = useRef<HTMLButtonElement>(null)
  const { open, changedAt } = overview

  return (
    <Card
      title="是否开放"
      actions={
        mayChange &&
        onComputer && (
          <Button ref={opener} onClick={() => setAsking(true)}>
            {open ? '关闭问卷' : '打开问卷'}
          </Button>
        )
      }
    >
      <div className="mt-4 space-y-3 text-sm text-gray-700">
        <p className="flex flex-wrap items-center gap-2">
          <Badge tone={open ? 'green' : 'gray'}>{open ? '现在开放' : '现在关闭'}</Badge>
          <span>{open ? '家长登录学校网站后能看到问卷，也能提交。' : '家长现在看不到题目，也不能提交。已经交的都留着。'}</span>
        </p>
        <p className="text-xs text-gray-600">
          {changedAt === null ? '还没有打开过。' : `最近一次${open ? '打开' : '关闭'}：${moment(changedAt, zone)}。`}
          {!mayChange ? '只有管理员能打开和关闭。' : !onComputer && '打开和关闭请在电脑上操作。'}
        </p>
        {done !== undefined && <Done key={done.n} text={done.text} />}
      </div>
      {asking && (
        <Confirm
          title={open ? '关闭家长问卷？' : '打开家长问卷？'}
          confirm={open ? '关闭问卷' : '打开问卷'}
          busy={open ? '正在关闭' : '正在打开'}
          cancel={open ? '先不关' : '先不开'}
          onCancel={() => {
            setAsking(false)
            opener.current?.focus()
          }}
          onConfirm={async () => {
            const next = await setQuestionnaireOpen(!open)
            onChanged(next)
            setAsking(false)
            setDone((last) => ({ text: next.open ? '已打开，家长现在就能填。' : '已关闭，家长现在不能再提交。', n: (last?.n ?? 0) + 1 }))
          }}
        >
          {open ? (
            <p>关闭以后，家长马上看不到题目，正在填的也交不了。已经交的都留着，这一页照样能看、能导出。</p>
          ) : (
            <>
              <p className="font-medium text-gray-900">校规补充发布、主人同意后才能打开。</p>
              <p>打开以后，所有登录学校网站的家长马上能看到问卷、能提交。</p>
            </>
          )}
          <p>这次改动会记进操作记录。</p>
        </Confirm>
      )}
    </Card>
  )
}

function Totals({ overview }: { overview: QuestionnaireOverview }) {
  const labelId = useId()
  const tiles = [
    { key: 'parents', label: '交过问卷的家长', value: `${count(overview.parents)} 位` },
    { key: 'submissions', label: '一共收到', value: `${count(overview.submissions)} 份` },
  ]
  return (
    <div className="grid grid-cols-2 gap-4">
      {tiles.map((tile, i) => (
        <article key={tile.key} className={`flex flex-col gap-3 ${tileClass(i)}`} role="group" aria-labelledby={`${labelId}-${tile.key}`}>
          <strong id={`${labelId}-${tile.key}`} className={TILE_LABEL}>
            {tile.label}
          </strong>
          <span className="text-2xl font-medium text-gray-900 tabular-nums">{tile.value}</span>
        </article>
      ))}
    </div>
  )
}

const titleOf = (question: QuestionnaireQuestion, i: number) => `第 ${i + 1} 题 ${question.title}`

/** A question's numbers: every option with how many picked it, and its share of those who answered the question. */
function QuestionNumbers({ title, question, numbers }: { title: string; question: QuestionnaireQuestion; numbers: QuestionnaireStats['questions'][number] }) {
  const titleId = useId()
  const { answered } = numbers
  const labels = new Map(question.options?.map((option) => [option.id, option.label]))
  return (
    <section aria-labelledby={titleId} className="py-5 first:pt-0 last:pb-0">
      <h3 id={titleId} className="text-sm font-semibold text-gray-900">
        {title}
      </h3>
      <p className="mt-1 text-xs text-gray-600">
        {question.type === 'text' ? `${count(answered)} 份写了内容` : `${count(answered)} 份答了这一题`}
        {question.type === 'multi' && '。可以多选，各项合计可能超过 100%'}
      </p>
      {numbers.options.length > 0 && (
        <ul className="mt-3 space-y-3 md:space-y-2">
          {numbers.options.map((option) => {
            const share = answered === 0 ? undefined : wholePercent(option.count, answered)
            return (
              <li key={option.id} className="grid grid-cols-3 items-center gap-x-4 gap-y-1 text-sm md:grid-cols-6">
                <span className="col-span-2 text-gray-700">{labels.get(option.id) ?? option.id}</span>
                <span className="text-right text-gray-900 tabular-nums md:order-last">
                  {count(option.count)} 份{share !== undefined && `，${share}`}
                </span>
                {/* The same numbers, seen. */}
                <span aria-hidden="true" className="col-span-3 h-2 rounded-sm bg-gray-100">
                  <span className="block h-full rounded-r-sm bg-accent" style={{ width: share ?? 0 }} />
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function Numbers({ questions }: { questions: QuestionnaireQuestion[] }) {
  const [scope, setScope] = useState<QuestionnaireScope>('latest')
  const stats = useLoad<QuestionnaireStats>(questionnaireStatsPath(scope))

  let body
  if (stats.error !== undefined) {
    body = <Failed what="统计" reason={stats.error.message} retry={stats.reload} />
  } else if (stats.data === undefined) {
    body = <Loading what="统计" />
  } else {
    // While the other way is read, the numbers there are still the last one's, and say so.
    const { scope: counted, submissions } = stats.data
    body = (
      <>
        <p className="mb-5 text-sm text-gray-700">
          {counted === 'latest' ? `现在按每位家长最近一份统计，共 ${count(submissions)} 份。` : `现在按所有提交统计，共 ${count(submissions)} 份。`}
        </p>
        {counted !== scope && <Reading className="mb-5 text-sm text-gray-600">正在换成另一种统计</Reading>}
        <div className="divide-y divide-gray-200">
          {stats.data.questions.map((numbers, i) => {
            const question = questions.find((one) => one.id === numbers.id)
            return question && <QuestionNumbers key={numbers.id} title={titleOf(question, i)} question={question} numbers={numbers} />
          })}
        </div>
      </>
    )
  }
  return (
    <Card
      title="每题统计"
      description="百分比是选了这一项的份数，占答了这一题的份数的多少，四舍五入到整数，所以合计可能不是 100%。换一种统计，上面的总数和下面的逐份内容不变。"
      actions={<Segmented aria-label="按什么统计" options={SCOPES} value={scope} onChange={setScope} />}
    >
      <div className="mt-4">{body}</div>
    </Card>
  )
}

/** Who sent it in: 家长编号, the masked email, and the email's students as they are now. */
function Parent({ parent }: { parent: QuestionnaireParent }) {
  return (
    <div className="space-y-2 text-sm">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-gray-900">家长编号 {parent.id}</span>
        <Masked masked={parent.email} reveal={() => revealParentEmail(parent.id)} what={`邮箱（家长编号 ${parent.id}）`} />
      </p>
      <ul aria-label={`家长编号 ${parent.id} 名下的学生`} className="flex flex-wrap gap-x-4 gap-y-2">
        {parent.students.map((student) => (
          <li key={student.studentId} className="inline-flex flex-wrap items-center gap-1.5 wrap-anywhere">
            <StudentLink studentId={student.studentId}>{student.displayName}</StudentLink>
            <StudentStatusBadge status={student.status} />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The answers of a submission, each under its whole question; the ones in `changed` marked. */
function AnswerList({ questions, submission, changed = [] }: { questions: QuestionnaireQuestion[]; submission: QuestionnaireSubmission; changed?: string[] }) {
  return (
    <dl className="grid gap-x-8 gap-y-3 text-sm md:grid-cols-2">
      {questions.map((question, i) => {
        const answer = submission.answers[question.id] ?? null
        return (
          <div key={question.id} className={question.type === 'text' ? 'min-w-0 md:col-span-2' : 'min-w-0'}>
            <dt className="flex flex-wrap items-center gap-x-2 text-xs text-gray-600">
              {titleOf(question, i)}
              {changed.includes(question.id) && <Badge tone="yellow">有变化</Badge>}
            </dt>
            <dd className={`mt-1 ${answer === null ? 'text-gray-500' : 'text-gray-900'}`}>
              {/* Text, never markup; its line breaks and spaces as they were written. */}
              {answer === null ? '没填' : <CellText className="whitespace-pre-wrap">{answer}</CellText>}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

/** One submission: when it came, which of the parent's own it is, and what `children` say of it. */
function Submission({ submission, actions, children }: { submission: QuestionnaireSubmission; actions?: ReactNode; children: ReactNode }) {
  const zone = useSchoolZone()
  const titleId = useId()
  return (
    <li className="py-5 first:pt-0 last:pb-0">
      <article aria-labelledby={titleId} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id={titleId} className="text-sm font-semibold text-gray-900 tabular-nums">
            {moment(submission.submittedAt, zone)}，第 {submission.seq} 份
          </h3>
          {actions}
        </div>
        {children}
      </article>
    </li>
  )
}

/** Everything a parent has sent in, from the first to the last, with what changed each time. */
function HistoryDialog({ parentId, questions, onClose }: { parentId: number; questions: QuestionnaireQuestion[]; onClose: () => void }) {
  const history = useLoad<QuestionnaireHistory>(questionnaireParentPath(parentId))
  let body
  if (history.data === undefined) {
    body =
      history.error === undefined ? <Loading what="历次提交" /> : <Failed what="历次提交" reason={history.error.message} retry={history.reload} />
  } else {
    const { parent, submissions } = history.data
    body = (
      <div className="space-y-5">
        <Parent parent={parent} />
        <p>一共 {count(submissions.length)} 份，从旧到新。和前一份不一样的题标着“有变化”。</p>
        <ol className="divide-y divide-gray-200 border-t border-gray-200 pt-5" aria-label="历次提交">
          {submissions.map((submission) => (
            <Submission key={submission.id} submission={submission}>
              {submission.changed?.length === 0 && <p className="text-sm text-gray-600">和前一份完全一样。</p>}
              <AnswerList questions={questions} submission={submission} changed={submission.changed ?? []} />
            </Submission>
          ))}
        </ol>
      </div>
    )
  }
  return (
    <Modal open title={`家长编号 ${parentId} 的历次提交`} width="max-w-3xl" onCancel={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
      {body}
    </Modal>
  )
}

/** Saves `file` from the browser, as `name`. */
function save(file: Blob, name: string) {
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  // Some browsers read the address only after the click has returned.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function Submissions({ questions, total }: { questions: QuestionnaireQuestion[]; total: number }) {
  const zone = useSchoolZone()
  const noteId = useId()
  const first = useLoad<QuestionnaireSubmissionsPage>(questionnaireSubmissionsPath(null))
  // The pages read after the first, by the button.
  const [more, setMore] = useState<QuestionnaireSubmissionsPage>()
  const [busy, setBusy] = useState<'older' | 'export'>()
  const [failure, setFailure] = useState<{ of: 'older' | 'export'; reason: string }>()
  const [exported, setExported] = useState<{ text: string; n: number }>()
  const [shown, setShown] = useState<number>()
  const rows = [...(first.data?.submissions ?? []), ...(more?.submissions ?? [])]
  const next = (more ?? first.data)?.nextBefore ?? null

  async function during(what: 'older' | 'export', act: () => Promise<void>) {
    setBusy(what)
    setFailure(undefined)
    try {
      await act()
    } catch (error) {
      setFailure({ of: what, reason: (error as ApiError).message })
    } finally {
      setBusy(undefined)
    }
  }
  const readOlder = () =>
    during('older', async () => {
      const page = await request<QuestionnaireSubmissionsPage>('GET', questionnaireSubmissionsPath(next))
      setMore({ submissions: [...(more?.submissions ?? []), ...page.submissions], nextBefore: page.nextBefore })
    })
  const exportAll = () =>
    during('export', async () => {
      const file = await exportQuestionnaire()
      const name = `家长问卷 ${localDay(new Date().toISOString(), zone)}.xlsx`
      save(file, name)
      setExported((last) => ({ text: `已导出全部提交，文件名是“${name}”。这次导出记进了操作记录。`, n: (last?.n ?? 0) + 1 }))
    })

  let body
  if (first.data === undefined) {
    body = first.error === undefined ? <Loading what="逐份内容" /> : <Failed what="逐份内容" reason={first.error.message} retry={first.reload} />
  } else if (rows.length === 0) {
    body = <Empty why="还没有人填。家长交了以后，每一份会列在这里。" />
  } else {
    body = (
      <>
        <ol className="divide-y divide-gray-200" aria-label="逐份内容">
          {rows.map((submission) => (
            <Submission
              key={submission.id}
              submission={submission}
              actions={
                <Button size="small" onClick={() => setShown(submission.parent.id)} aria-label={`看家长编号 ${submission.parent.id} 的历次提交`}>
                  历次提交
                </Button>
              }
            >
              <Parent parent={submission.parent} />
              <AnswerList questions={questions} submission={submission} />
            </Submission>
          ))}
        </ol>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {next === null ? (
            <p className="text-sm text-gray-600">没有更早的提交了。</p>
          ) : (
            <Button onClick={() => void readOlder()} disabled={busy !== undefined}>
              {busy === 'older' ? '正在读取更早的提交' : '再读更早的提交'}
            </Button>
          )}
          {failure?.of === 'older' && (
            <p className="text-sm text-red-700" role="alert">
              没能读取更早的提交。{failure.reason}
            </p>
          )}
        </div>
      </>
    )
  }

  return (
    <Card
      title="逐份内容"
      description="所有提交，从新到旧。学生的名字和状态是现在的，不是提交时的。导出的 Excel 文件里也是所有提交，一份一行，邮箱遮住一部分。"
      actions={
        <Button onClick={() => void exportAll()} disabled={busy !== undefined || total === 0} aria-describedby={total === 0 ? noteId : undefined}>
          {busy === 'export' ? '正在导出' : '导出 Excel'}
        </Button>
      }
    >
      <div className="mt-4 space-y-4">
        {total === 0 && (
          <p id={noteId} className="text-sm text-gray-600">
            还没有提交，没有可以导出的。
          </p>
        )}
        {exported !== undefined && <Done key={exported.n} text={exported.text} />}
        {failure?.of === 'export' && (
          <p className="text-sm text-red-700" role="alert">
            没能导出。{failure.reason}
          </p>
        )}
        {body}
      </div>
      {shown !== undefined && <HistoryDialog parentId={shown} questions={questions} onClose={() => setShown(undefined)} />}
    </Card>
  )
}

export function Questionnaire() {
  const overview = useLoad<QuestionnaireOverview>(QUESTIONNAIRE_PATH)
  if (overview.data === undefined) {
    return (
      <Card label="家长问卷">
        {overview.error === undefined ? <Loading what="家长问卷" /> : <Failed what="家长问卷" reason={overview.error.message} retry={overview.reload} />}
      </Card>
    )
  }
  const { form, submissions } = overview.data
  return (
    <div className="space-y-6">
      <OpenCard overview={overview.data} onChanged={overview.set} />
      <Totals overview={overview.data} />
      <Numbers questions={form.questions} />
      <Submissions questions={form.questions} total={submissions} />
    </div>
  )
}
