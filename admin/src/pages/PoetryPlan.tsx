import { useId, useState } from 'react'
import {
  clearChainTopic,
  clearPoemleLine,
  POETRY_PLAN_PATH,
  setChainTopic,
  setPoemleLine,
  useLoad,
  type ChainTopicInput,
  type PlannedChain,
  type PlannedPoemle,
  type PoetryPlan,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Failed, Loading } from '../components/States.js'
import { CELL, DataTable } from '../components/Tables.js'
import { chainTitle, dayName } from '../labels.js'
import { Badge, Button, Card, Input, RadioGroup, Tip } from '../ui.js'
import { NativeSelect } from '../components/ui/native-select.js'

// The poetry club's days ahead, today first: each day's chain topic and Poemle line, set by hand or left to the school.
// A day can be set or cleared until it is begun (a poem started, a guess made). Everything is answered by
// `api/clubs/poetry/plan`; every change answers with the plan as it now is.

type Shape = 'jueju5' | 'jueju7' | 'lvshi5' | 'lvshi7' | 'ci'
const SHAPES: { value: Shape; label: string }[] = [
  { value: 'jueju5', label: '五言绝句' },
  { value: 'jueju7', label: '七言绝句' },
  { value: 'lvshi5', label: '五言律诗' },
  { value: 'lvshi7', label: '七言律诗' },
  { value: 'ci', label: '词' },
]

/** The shape of a topic in words: 五言绝句, 词·忆江南. */
export function shapeName(chain: Pick<PlannedChain, 'form' | 'chars' | 'cipai'>): string {
  if (chain.form === 'ci') return `词·${chain.cipai ?? ''}`
  return `${chain.chars === 5 ? '五言' : '七言'}${chain.form === 'jueju' ? '绝句' : '律诗'}`
}

function chainState(chain: PlannedChain) {
  if (chain.started) return <Badge tone="gray">已开写，不能改</Badge>
  if (chain.setByAdmin) return <Badge tone="blue">指定</Badge>
  if (chain.fixed) return <Badge tone="gray">已定（轮换）</Badge>
  return <Badge tone="gray">按轮换</Badge>
}

function poemleState(poemle: PlannedPoemle) {
  if (poemle.started) return <Badge tone="gray">已有人猜，不能改</Badge>
  if (poemle.setByAdmin) return <Badge tone="blue">指定</Badge>
  return <Badge tone="gray">{poemle.picked ? '已随机挑好' : '当天随机挑'}</Badge>
}

type Asking =
  | { what: 'chain'; date: string; chain: PlannedChain }
  | { what: 'clearChain'; date: string }
  | { what: 'poemle'; date: string; poemle: PlannedPoemle }
  | { what: 'clearPoemle'; date: string }

function ChainDialog({
  date,
  chain,
  cipai,
  onDone,
  onCancel,
}: {
  date: string
  chain: PlannedChain
  cipai: PoetryPlan['cipai']
  onDone: (plan: PoetryPlan) => void
  onCancel: () => void
}) {
  const topicId = useId()
  const tuneId = useId()
  const [topic, setTopic] = useState(chain.setByAdmin ? chain.topic : '')
  const [shape, setShape] = useState<Shape>(
    chain.setByAdmin ? (chain.form === 'ci' ? 'ci' : (`${chain.form}${chain.chars ?? 7}` as Shape)) : 'jueju7',
  )
  const [tune, setTune] = useState(chain.setByAdmin && chain.cipai !== null ? chain.cipai : (cipai[0]?.name ?? ''))
  const input = (): ChainTopicInput =>
    shape === 'ci'
      ? { topic: topic.trim(), form: 'ci', cipai: tune }
      : { topic: topic.trim(), form: shape.startsWith('jueju') ? 'jueju' : 'lvshi', chars: shape.endsWith('5') ? 5 : 7 }
  const shapeOfTune = cipai.find((one) => one.name === tune)?.lineChars
  return (
    <Confirm
      title={`指定 ${dayName(date)} 的接龙题目`}
      confirm="指定"
      busy="正在指定"
      cancel="不改了"
      canConfirm={topic.trim() !== '' && (shape !== 'ci' || tune !== '')}
      onConfirm={async () => onDone(await setChainTopic(date, input()))}
      onCancel={onCancel}
    >
      <p>这一天有人写下第一句以后就不能再改。指定的题目不参加轮换，后一天接着轮换。</p>
      <div>
        <label htmlFor={topicId} className="mb-1 block font-medium text-gray-900">
          题目
        </label>
        <Input id={topicId} value={topic} maxLength={20} onChange={(event) => setTopic(event.target.value)} />
      </div>
      <fieldset>
        <legend className="mb-1 font-medium text-gray-900">体裁</legend>
        <RadioGroup<Shape> value={shape} options={SHAPES} onChange={(event) => setShape(event.target.value)} />
      </fieldset>
      {shape === 'ci' && (
        <div>
          <label htmlFor={tuneId} className="mb-1 block font-medium text-gray-900">
            词牌
          </label>
          <NativeSelect
            id={tuneId}
            className="w-full"
            value={tune}
            onChange={(event) => setTune(event.target.value)}
          >
            {cipai.map((one) => (
              <option key={one.name} value={one.name}>
                {one.name}（{one.lineChars.join('、')}）
              </option>
            ))}
          </NativeSelect>
          {shapeOfTune !== undefined && (
            <p className="mt-1 text-gray-600">
              共 {shapeOfTune.length} 句，每句的字数：{shapeOfTune.join('、')}。
            </p>
          )}
        </div>
      )}
    </Confirm>
  )
}

function PoemleDialog({
  date,
  poemle,
  onDone,
  onCancel,
}: {
  date: string
  poemle: PlannedPoemle
  onDone: (plan: PoetryPlan) => void
  onCancel: () => void
}) {
  const ids = { sentence: useId(), title: useId(), author: useId() }
  const [line, setLine] = useState(poemle.line ?? { sentence: '', title: '', author: '' })
  const field = (key: keyof typeof line, label: string, max: number, placeholder: string) => (
    <div>
      <label htmlFor={ids[key]} className="mb-1 block font-medium text-gray-900">
        {label}
      </label>
      <Input
        id={ids[key]}
        value={line[key]}
        maxLength={max}
        placeholder={placeholder}
        onChange={(event) => setLine({ ...line, [key]: event.target.value })}
      />
    </div>
  )
  return (
    <Confirm
      title={`指定 ${dayName(date)} 的诗乐`}
      confirm="指定"
      busy="正在指定"
      cancel="不改了"
      canConfirm={line.sentence.trim() !== '' && line.title.trim() !== '' && line.author.trim() !== ''}
      onConfirm={async () => onDone(await setPoemleLine(date, line))}
      onCancel={onCancel}
    >
      <p>这一句就是当天的答案，可以不在句库里。这一天有人猜过以后就不能再改。</p>
      {field('sentence', '诗句', 60, '例如 白日依山尽，黄河入海流')}
      {field('title', '诗题', 40, '例如 登鹳雀楼')}
      {field('author', '作者', 40, '例如 王之涣')}
    </Confirm>
  )
}

/** The days shown until the rest are asked for: a week, today first. */
export const FIRST_DAYS = 7

function Plan({ plan, all, onAsk }: { plan: PoetryPlan; all: boolean; onAsk: (asking: Asking) => void }) {
  const days = all ? plan.days : plan.days.slice(0, FIRST_DAYS)
  return (
    <DataTable caption="古诗词社排期" quietCaption head={['日期', '诗词接龙', '诗乐']} wide>
      {days.map(({ date, chain, poemle }) => (
        <tr key={date}>
          <td className={`${CELL} whitespace-nowrap`}>
            {dayName(date)}
            {date === plan.today && <span className="ml-1 text-gray-500">今天</span>}
          </td>
          <td className={CELL}>
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {chainTitle(chain)}
                {chain.form !== 'ci' && `（${shapeName(chain)}）`}
              </span>
              {chainState(chain)}
            </div>
            {!chain.started && (
              <div className="mt-2 flex gap-2">
                <Button size="small" onClick={() => onAsk({ what: 'chain', date, chain })} aria-label={`指定 ${dayName(date)} 的接龙题目`}>
                  {chain.setByAdmin ? '改' : '指定'}
                </Button>
                {chain.setByAdmin && (
                  <Button size="small" onClick={() => onAsk({ what: 'clearChain', date })} aria-label={`取消 ${dayName(date)} 指定的接龙题目`}>
                    取消指定
                  </Button>
                )}
              </div>
            )}
          </td>
          <td className={CELL}>
            <div className="flex flex-wrap items-center gap-2">
              {poemle.line !== null && (
                <span>
                  {poemle.line.sentence}（{poemle.line.author}《{poemle.line.title}》）
                </span>
              )}
              {poemleState(poemle)}
            </div>
            {!poemle.started && (
              <div className="mt-2 flex gap-2">
                <Button size="small" onClick={() => onAsk({ what: 'poemle', date, poemle })} aria-label={`指定 ${dayName(date)} 的诗乐`}>
                  {poemle.setByAdmin ? '改' : '指定'}
                </Button>
                {poemle.setByAdmin && (
                  <Button size="small" onClick={() => onAsk({ what: 'clearPoemle', date })} aria-label={`取消 ${dayName(date)} 指定的诗乐`}>
                    取消指定
                  </Button>
                )}
              </div>
            )}
          </td>
        </tr>
      ))}
    </DataTable>
  )
}

export function PoetryPlanCard() {
  const titleId = useId()
  const plan = useLoad<PoetryPlan>(POETRY_PLAN_PATH)
  const [asking, setAsking] = useState<Asking>()
  const [all, setAll] = useState(false)
  const done = (next: PoetryPlan) => {
    plan.set(next)
    setAsking(undefined)
  }
  const close = () => setAsking(undefined)

  let body
  if (plan.data !== undefined) body = <Plan plan={plan.data} all={all} onAsk={setAsking} />
  else if (plan.error !== undefined) body = <Failed what="古诗词社排期" reason={plan.error.message} retry={plan.reload} />
  else body = <Loading what="古诗词社排期" />

  return (
    <Card
      title={
        <span className="inline-flex items-center gap-2">
          古诗词社排期
          <Tip about="古诗词社排期">
            今天起 30 天，先列最近 7 天。没指定的日子照旧：接龙按题目列表轮换，诗乐当天第一个人来时从句库里随机挑。指定的题目和诗句只在后台看得到，当天才给学生。
          </Tip>
        </span>
      }
      titleId={titleId}
    >
      <div className="mt-4">{body}</div>
      {plan.data !== undefined && plan.data.days.length > FIRST_DAYS && (
        <div className="mt-3">
          <Button size="small" type="text" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? `只看最近 ${FIRST_DAYS} 天` : `看全部 ${plan.data.days.length} 天`}
          </Button>
        </div>
      )}
      {asking?.what === 'chain' && plan.data !== undefined && (
        <ChainDialog date={asking.date} chain={asking.chain} cipai={plan.data.cipai} onDone={done} onCancel={close} />
      )}
      {asking?.what === 'poemle' && <PoemleDialog date={asking.date} poemle={asking.poemle} onDone={done} onCancel={close} />}
      {asking?.what === 'clearChain' && (
        <Confirm
          title={`取消 ${dayName(asking.date)} 指定的接龙题目`}
          confirm="取消指定"
          busy="正在取消"
          cancel="留着"
          onConfirm={async () => done(await clearChainTopic(asking.date))}
          onCancel={close}
        >
          <p>这一天回到按题目列表轮换。</p>
        </Confirm>
      )}
      {asking?.what === 'clearPoemle' && (
        <Confirm
          title={`取消 ${dayName(asking.date)} 指定的诗乐`}
          confirm="取消指定"
          busy="正在取消"
          cancel="留着"
          onConfirm={async () => done(await clearPoemleLine(asking.date))}
          onCancel={close}
        >
          <p>这一天回到当天从句库里随机挑。</p>
        </Confirm>
      )}
    </Card>
  )
}
