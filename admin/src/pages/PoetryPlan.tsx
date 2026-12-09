import { useEffect, useId, useState } from 'react'
import {
  clearChainTopic,
  clearPoemleLine,
  POETRY_PLAN_PATH,
  previewChainTopic,
  restoreChainTopic,
  setChainTopic,
  setPoemleLine,
  useLoad,
  type ChainKind,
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
//
// A chain topic is set one of two ways: in place of the day's topic in turn (that topic is then never set again, until
// given back in the list below the plan; the days after keep theirs), or as a day of its own (the day's topic and all
// after it move on a day). The dialog shows the days after as the choice would make them before it is kept.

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

const KINDS: { value: ChainKind; label: string }[] = [
  { value: 'replace', label: '换掉这天的题目' },
  { value: 'insert', label: '这天插一个题目' },
]

/** A topic with its shape, as the plan lists it: 《冬夜》（七言绝句）, 《忆江南·江南》. */
const topicName = (chain: Pick<PlannedChain, 'topic' | 'form' | 'chars' | 'cipai'>) =>
  `${chainTitle(chain)}${chain.form !== 'ci' ? `（${shapeName(chain)}）` : ''}`

const sameTopic = (a: PlannedChain, b: PlannedChain) => a.topic === b.topic && a.form === b.form && a.chars === b.chars && a.cipai === b.cipai

function chainState(chain: PlannedChain) {
  if (chain.started) return <Badge tone="gray">已开写，不能改</Badge>
  if (chain.setByAdmin) return chain.kind === 'replace' ? <Badge tone="blue">指定·换题</Badge> : <Badge tone="indigo">指定·插题</Badge>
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
  | { what: 'clearChain'; date: string; chain: PlannedChain }
  | { what: 'restore'; topic: string }
  | { what: 'poemle'; date: string; poemle: PlannedPoemle }
  | { what: 'clearPoemle'; date: string }

/** What the choice does to the day's topic in turn, said with the topic when it is known. */
function kindSays(kind: ChainKind | null, chain: PlannedChain): string {
  // Set here already, the day shows its own topic: the one of the turn is known only for a replace.
  const own = !chain.setByAdmin ? chain.topic : chain.kind === 'replace' ? chain.replaced : null
  const theirs = own === null ? '这天本来轮到的题目' : `这天本来轮到的《${own}》`
  if (kind === 'replace') return `${theirs}以后都不再出（不管什么体裁），后面的日子题目不变。不再出的题目列在排期下面，可以恢复。`
  if (kind === 'insert') return `${theirs}和后面的题目都往后推一天，照样会出。`
  return '题目不好想换掉，选“换掉这天的题目”；特殊日子想多出一个，选“这天插一个题目”。'
}

/** The days from `date` on, as the preview gives them, each with what it had before when that changes. */
const PREVIEW_DAYS = 8

function ChainPreview({ date, plan, preview }: { date: string; plan: PoetryPlan; preview: PoetryPlan | string | undefined }) {
  if (preview === undefined) return <p className="text-gray-600">写好题目、选好方式后，这里列出这天起 {PREVIEW_DAYS} 天的题目。</p>
  if (typeof preview === 'string') return <p className="text-gray-600">预览不了：{preview}</p>
  const from = preview.days.findIndex((day) => day.date === date)
  const days = preview.days.slice(from, from + PREVIEW_DAYS)
  const was = new Map(plan.days.map((day) => [day.date, day.chain]))
  return (
    <div>
      <p className="mb-1 font-medium text-gray-900">指定以后，这天起 {PREVIEW_DAYS} 天的题目</p>
      <ul className="space-y-1" aria-label="指定以后的题目">
        {days.map(({ date: day, chain }) => {
          const before = was.get(day)
          return (
            <li key={day}>
              <span className="text-gray-600">{dayName(day)}</span> {topicName(chain)}
              {before !== undefined && !sameTopic(before, chain) && <span className="text-gray-600">，原来是{topicName(before)}</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ChainDialog({
  date,
  chain,
  plan,
  onDone,
  onCancel,
}: {
  date: string
  chain: PlannedChain
  plan: PoetryPlan
  onDone: (plan: PoetryPlan) => void
  onCancel: () => void
}) {
  const { cipai } = plan
  const topicId = useId()
  const tuneId = useId()
  const [kind, setKind] = useState<ChainKind | null>(chain.setByAdmin ? (chain.kind ?? 'insert') : null)
  const [preview, setPreview] = useState<PoetryPlan | string>()
  const [topic, setTopic] = useState(chain.setByAdmin ? chain.topic : '')
  const [shape, setShape] = useState<Shape>(
    chain.setByAdmin ? (chain.form === 'ci' ? 'ci' : (`${chain.form}${chain.chars ?? 7}` as Shape)) : 'jueju7',
  )
  const [tune, setTune] = useState(chain.setByAdmin && chain.cipai !== null ? chain.cipai : (cipai[0]?.name ?? ''))
  const filled = topic.trim() !== '' && (shape !== 'ci' || tune !== '')
  const input = (chosen: ChainKind): ChainTopicInput =>
    shape === 'ci'
      ? { topic: topic.trim(), form: 'ci', cipai: tune, kind: chosen }
      : { topic: topic.trim(), form: shape.startsWith('jueju') ? 'jueju' : 'lvshi', chars: shape.endsWith('5') ? 5 : 7, kind: chosen }
  const shapeOfTune = cipai.find((one) => one.name === tune)?.lineChars
  // The preview follows the dialog, a moment after the typing stops; an answer to an older choice is dropped.
  useEffect(() => {
    if (kind === null || !filled) {
      setPreview(undefined)
      return
    }
    let current = true
    const asked = input(kind)
    const timer = setTimeout(() => {
      previewChainTopic(date, asked).then(
        (next) => current && setPreview(next),
        (err: unknown) => current && setPreview(err instanceof Error ? err.message : '没能读取预览。'),
      )
    }, 300)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [date, kind, topic, shape, tune, filled])
  return (
    <Confirm
      title={`指定 ${dayName(date)} 的接龙题目`}
      confirm="指定"
      busy="正在指定"
      cancel="不改了"
      canConfirm={filled && kind !== null}
      onConfirm={async () => onDone(await setChainTopic(date, input(kind!)))}
      onCancel={onCancel}
    >
      <p>这一天有人写下第一句以后就不能再改。指定的题目如果之后按轮换也会轮到，到那一天跳过它一次，换下一个。</p>
      <fieldset>
        <legend className="mb-1 font-medium text-gray-900">怎么指定</legend>
        <RadioGroup<ChainKind> value={kind} options={KINDS} onChange={(event) => setKind(event.target.value)} />
        <p className="mt-1 text-gray-600">{kindSays(kind, chain)}</p>
      </fieldset>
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
      <ChainPreview date={date} plan={plan} preview={preview} />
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
              <span>{topicName(chain)}</span>
              {chainState(chain)}
            </div>
            {chain.kind === 'replace' && chain.replaced !== null && <div className="mt-1 text-gray-600">换掉了《{chain.replaced}》</div>}
            {!chain.started && (
              <div className="mt-2 flex gap-2">
                <Button size="small" onClick={() => onAsk({ what: 'chain', date, chain })} aria-label={`指定 ${dayName(date)} 的接龙题目`}>
                  {chain.setByAdmin ? '改' : '指定'}
                </Button>
                {chain.setByAdmin && (
                  <Button size="small" onClick={() => onAsk({ what: 'clearChain', date, chain })} aria-label={`取消 ${dayName(date)} 指定的接龙题目`}>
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

/** The topics put aside by a replace, each to be given back. */
function TopicBans({ bans, onAsk }: { bans: PoetryPlan['bans']; onAsk: (asking: Asking) => void }) {
  const headingId = useId()
  return (
    <section className="mt-6" aria-labelledby={headingId}>
      <h3 id={headingId} className="inline-flex items-center gap-2 font-medium text-gray-900">
        不再出的题目
        <Tip about="不再出的题目">
          换题时被换掉的题目，不管什么体裁，按轮换都不会再出。恢复以后，还没定下的日子按轮换又会轮到它。
        </Tip>
      </h3>
      {bans.length === 0 ? (
        <p className="mt-2 text-gray-600">还没有。用“换掉这天的题目”指定时，被换掉的题目会列在这里。</p>
      ) : (
        <div className="mt-2">
          <DataTable caption="不再出的题目" quietCaption head={['题目', '在哪天被换掉', '']}>
            {bans.map((ban) => (
              <tr key={ban.topic}>
                <td className={`${CELL} break-all`}>《{ban.topic}》</td>
                <td className={`${CELL} whitespace-nowrap`}>{dayName(ban.date)}</td>
                <td className={CELL}>
                  <Button size="small" onClick={() => onAsk({ what: 'restore', topic: ban.topic })} aria-label={`恢复《${ban.topic}》`}>
                    恢复
                  </Button>
                </td>
              </tr>
            ))}
          </DataTable>
        </div>
      )}
    </section>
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
      {plan.data !== undefined && <TopicBans bans={plan.data.bans} onAsk={setAsking} />}
      {asking?.what === 'chain' && plan.data !== undefined && (
        <ChainDialog date={asking.date} chain={asking.chain} plan={plan.data} onDone={done} onCancel={close} />
      )}
      {asking?.what === 'restore' && (
        <Confirm
          title={`恢复《${asking.topic}》`}
          confirm="恢复"
          busy="正在恢复"
          cancel="不恢复"
          onConfirm={async () => done(await restoreChainTopic(asking.topic))}
          onCancel={close}
        >
          <p>恢复以后，还没定下的日子按轮换又会轮到它，后面几天的题目可能会变。已经定下的日子不变。</p>
        </Confirm>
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
          <p>
            这一天回到按题目列表轮换，还没定下的日子按轮换重新排。
            {asking.chain.kind === 'replace' && asking.chain.replaced !== null && `被换掉的《${asking.chain.replaced}》也恢复，又会按轮换出。`}
          </p>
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
