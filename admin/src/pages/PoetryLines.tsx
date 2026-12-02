import { useId, useState } from 'react'
import {
  chainDayPath,
  POETRY_CHAIN_PATH,
  setChainLineHidden,
  useLoad,
  type AdminChainDay,
  type AdminChainLine,
  type AdminChainPoem,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Empty, Failed, Loading } from '../components/States.js'
import { StudentLink } from '../components/StudentLink.js'
import { CELL, DataTable } from '../components/Tables.js'
import { dayName, moment } from '../labels.js'
import { Badge, Button, Card, Input, Tip } from '../ui.js'
import { useSchoolZone } from '../zone.js'
import { shapeName } from './PoetryPlan.js'

// The poetry club's chain lines, a day at a time, today first, and hiding one. A hidden line stays in its poem, but the
// students and the website see only that it was hidden: neither its words nor who wrote it. Here it is still shown in
// full until the nightly job deletes it, and until then it can be shown again. Answered by `api/clubs/poetry/chain`.

const STATUS: Record<AdminChainPoem['status'], { tone: 'blue' | 'green' | 'gray'; text: string }> = {
  writing: { tone: 'blue', text: '还在接' },
  completed: { tone: 'green', text: '已写完' },
  abandoned: { tone: 'gray', text: '没写完' },
}

type Asking = { poem: AdminChainPoem; line: AdminChainLine; hide: boolean }

function Poem({ poem, zone, onAsk }: { poem: AdminChainPoem; zone: string; onAsk: (asking: Asking) => void }) {
  const status = STATUS[poem.status]
  const title = `${poem.topic}（${shapeName(poem)}）`
  return (
    <section className="mt-4" aria-label={title}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-gray-900">{title}</h3>
        <Badge tone={status.tone}>{status.text}</Badge>
        <span className="text-sm text-gray-600 tabular-nums">
          {poem.lines.length} / {poem.lineCount} 句
        </span>
      </div>
      {poem.lines.length === 0 ? (
        <p className="text-sm text-gray-600">这首诗还没有诗句。</p>
      ) : (
        <DataTable caption={`${title}的诗句`} quietCaption head={['句', '诗句', '写的学生', '写于', '状态']} wide minWidth="44rem">
          {poem.lines.map((line) => {
            const where = `第 ${line.index} 句`
            return (
              <tr key={line.index}>
                <td className={`${CELL} whitespace-nowrap tabular-nums`}>{line.index}</td>
                <td className={`${CELL} min-w-40 break-all ${line.hiddenAt === null ? '' : 'text-gray-500'}`}>{line.text}</td>
                <td className={`${CELL} min-w-32`}>
                  {line.displayName === null ? (
                    <span className="text-gray-500">学号 {line.studentId}（已不在册）</span>
                  ) : (
                    <StudentLink studentId={line.studentId}>{line.displayName}</StudentLink>
                  )}
                </td>
                <td className={`${CELL} whitespace-nowrap tabular-nums`}>{moment(line.writtenAt, zone)}</td>
                <td className={CELL}>
                  <div className="flex flex-wrap items-center gap-2">
                    {line.hiddenAt === null ? (
                      <>
                        <Badge tone="green">显示中</Badge>
                        <Button size="small" onClick={() => onAsk({ poem, line, hide: true })} aria-label={`隐藏${title}的${where}`}>
                          隐藏
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge tone="red">已隐藏</Badge>
                        <Button size="small" onClick={() => onAsk({ poem, line, hide: false })} aria-label={`取消隐藏${title}的${where}`}>
                          取消隐藏
                        </Button>
                        {line.deletedOn !== null && <span className="w-full whitespace-nowrap text-gray-600">{dayName(line.deletedOn)}删除</span>}
                      </>
                    )}
                  </div>
                </td>
              </tr>
            )
          })}
        </DataTable>
      )}
    </section>
  )
}

export function PoetryLinesCard() {
  const titleId = useId()
  const dateId = useId()
  const zone = useSchoolZone()
  // The day asked for; undefined for today, which the server names.
  const [asked, setAsked] = useState<string>()
  const [typed, setTyped] = useState<string>()
  const day = useLoad<AdminChainDay>(asked === undefined ? POETRY_CHAIN_PATH : chainDayPath(asked))
  const [asking, setAsking] = useState<Asking>()
  const shown = typed ?? day.data?.date ?? ''
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(shown)

  const choose = (value: string) => {
    setTyped(value)
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) setAsked(value)
  }
  const done = (poem: AdminChainPoem) => {
    if (day.data !== undefined) day.set({ ...day.data, poems: day.data.poems.map((one) => (one.id === poem.id ? poem : one)) })
    setAsking(undefined)
  }

  let body
  if (day.error !== undefined) body = <Failed what="接龙诗句" reason={day.error.message} retry={day.reload} />
  else if (day.data === undefined || day.loading) body = <Loading what="接龙诗句" />
  else if (day.data.poems.length === 0) body = <Empty why={`${dayName(day.data.date)} 没有接龙诗。`} />
  else body = day.data.poems.map((poem) => <Poem key={poem.id} poem={poem} zone={zone} onAsk={setAsking} />)

  const days = day.data?.hiddenLineDays
  return (
    <Card
      title={
        <span className="inline-flex items-center gap-2">
          接龙诗句
          <Tip about="接龙诗句">
            隐藏的诗句留在诗里，学生和官网上只显示这一句被学校隐藏了，看不到内容和作者。这里照样显示，直到它被删除。
          </Tip>
        </span>
      }
      titleId={titleId}
    >
      <div className="mt-4">
        <label className="block text-sm font-medium text-gray-900" htmlFor={dateId}>
          日期
        </label>
        <Input
          id={dateId}
          type="date"
          className="date-input mt-1"
          value={shown}
          max={day.data?.today}
          aria-describedby={valid ? undefined : `${dateId}-hint`}
          onChange={(event) => choose(event.target.value)}
        />
        {!valid && (
          <p id={`${dateId}-hint`} className="mt-1 text-sm text-red-700">
            日期要写完整，比如 2026-12-01。
          </p>
        )}
      </div>
      {days !== undefined && (
        <p className="mt-2 text-sm text-gray-600">隐藏的诗句 {days} 天后自动删除，删除前可以取消隐藏。</p>
      )}
      <div>{body}</div>
      {asking?.hide === true && (
        <Confirm
          title={`隐藏第 ${asking.line.index} 句`}
          confirm="隐藏"
          busy="正在隐藏"
          cancel="不隐藏"
          onConfirm={async () => done(await setChainLineHidden(asking.poem.id, asking.line.index, true))}
          onCancel={() => setAsking(undefined)}
        >
          <p>「{asking.line.text}」</p>
          <p>
            学生和官网上这一句只显示被学校隐藏了，看不到内容和作者。{days === undefined ? '' : `${days} 天后自动删除，`}
            删除前可以取消隐藏。
          </p>
        </Confirm>
      )}
      {asking?.hide === false && (
        <Confirm
          title={`取消隐藏第 ${asking.line.index} 句`}
          confirm="取消隐藏"
          busy="正在取消"
          cancel="留着隐藏"
          onConfirm={async () => done(await setChainLineHidden(asking.poem.id, asking.line.index, false))}
          onCancel={() => setAsking(undefined)}
        >
          <p>「{asking.line.text}」重新给学生和官网看到，也不再自动删除。</p>
        </Confirm>
      )}
    </Card>
  )
}
