import { useId, useState } from 'react'
import type { Division, LessonQueue, Loaded } from '../api.js'
import { Failed, Loading } from '../components/States.js'
import { CELL, DataTable } from '../components/Tables.js'
import { TopicDialog } from '../components/TopicDialog.js'
import { DIVISION_NAMES, dayName, slotStatus } from '../labels.js'
import { Button, Card, PageActions, Tip } from '../ui.js'
import { PoetryPlanCard } from './PoetryPlan.js'

// 排课: what is taught on the days ahead, in one place. The lessons' topics, a day and a division at a time (the same
// dialog as 审课's header), and the poetry club's days. More of what the school teaches ahead of time goes here as it
// comes, one card each, no wider than they need on a wide screen. A lesson already made shows its title and where it stands, with
// no button: a new topic for it is given from 审课, which says first that the lesson will be made again.

const DIVISIONS = Object.keys(DIVISION_NAMES) as Division[]

/** The lesson days after today, a topic for each division: the one given, or the model's own. */
function LessonTopics({ queue, onGive }: { queue: LessonQueue; onGive: (initial?: { date: string; division: Division }) => void }) {
  const ahead = queue.days.filter((day) => day.date > queue.today)
  return (
    <DataTable caption="课程题目" quietCaption head={['日期', ...DIVISIONS.map((division) => DIVISION_NAMES[division])]} wide>
      {ahead.map((day) => (
        <tr key={day.date}>
          <td className={`${CELL} whitespace-nowrap`}>{dayName(day.date)}</td>
          {DIVISIONS.map((division) => {
            const slot = day.divisions.find((one) => one.division === division)
            const label = `${dayName(day.date)} ${DIVISION_NAMES[division]}`
            return (
              <td key={division} className={CELL}>
                {slot === undefined ? (
                  <span className="text-gray-500">不上课</span>
                ) : slot.status !== 'missing' ? (
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span>{slot.title ?? slot.topic}</span>
                    <span className="text-xs text-gray-500">{slotStatus(slot)}</span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={slot.topic === null ? 'text-gray-500' : undefined}>{slot.topic ?? '大模型自己出题'}</span>
                    {!slot.locked && (
                      <Button size="small" onClick={() => onGive({ date: day.date, division })} aria-label={`给 ${label} 指定题目`}>
                        {slot.topic === null ? '指定' : '改'}
                      </Button>
                    )}
                  </div>
                )}
              </td>
            )
          })}
        </tr>
      ))}
    </DataTable>
  )
}

export function Schedule({ queue }: { queue: Loaded<LessonQueue> }) {
  const titleId = useId()
  const [giving, setGiving] = useState<{ initial?: { date: string; division: Division } }>()
  const [notice, setNotice] = useState<string>()

  let body
  if (queue.data !== undefined) body = <LessonTopics queue={queue.data} onGive={(initial) => setGiving({ initial })} />
  else if (queue.error !== undefined) body = <Failed what="课表" reason={queue.error.message} retry={queue.reload} />
  else body = <Loading what="课表" />

  return (
    <div className="space-y-6">
      <PageActions>
        <Button type="primary" onClick={() => setGiving({})} disabled={queue.data === undefined}>
          给某一天指定题目
        </Button>
      </PageActions>
      {notice !== undefined && (
        <p className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-800" role="status">
          {notice}
        </p>
      )}
      <div className="max-w-4xl space-y-6">
        <Card
          title={
            <span className="inline-flex items-center gap-2">
              课程题目
              <Tip about="课程题目">没指定题目的课，大模型按课程大纲自己出题。已经生成的课显示它的课题，要换题目去审课页改。更远的日子用页头的按钮指定。</Tip>
            </span>
          }
          titleId={titleId}
        >
          <div className="mt-4">{body}</div>
        </Card>
        <PoetryPlanCard />
      </div>
      {giving !== undefined && queue.data !== undefined && (
        <TopicDialog
          queue={queue.data}
          initial={giving.initial}
          onClose={() => setGiving(undefined)}
          onDone={(text) => {
            setGiving(undefined)
            setNotice(text)
            queue.reload()
          }}
        />
      )}
    </div>
  )
}
