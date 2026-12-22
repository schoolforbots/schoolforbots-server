import { Badge, Button, Card, Checkbox, Input, TextArea, Tip } from '../ui.js'
import { useId, useRef, useState, type RefObject } from 'react'
import {
  closeArtClub,
  MAINTENANCE_PATH,
  setMaintenance,
  setSwitch,
  SWITCHES_PATH,
  useLoad,
  type Loaded,
  type MaintenanceState,
  type SwitchName,
  type SwitchState,
} from '../api.js'
import { Confirm } from '../components/Confirm.js'
import { Empty, Failed, Loading, Reading } from '../components/States.js'
import { useFocusOnMount } from '../focus.js'
import { moment, SWITCH_NAMES } from '../labels.js'
import { useSchoolZone } from '../zone.js'
import { cardSurface } from '../components/ui/card.js'
import { cn } from '../lib/utils.js'

// The runtime switches, drawn as the notifications card of HyperUI's settings template: one row each, with what the
// school does while it is on and while it is off, where it stands and when it last changed, and a toggle on the
// right. The toggle only asks: switching happens in the dialog it opens. The class service reads its switches every
// few seconds, so a change reaches the lessons under way without stopping them; the club service reads the clubs'
// the same way. Maintenance is a card of its own above, tinted yellow while the school is under it.

/** The service that reads each switch: the one named in what is said once it changed. */
type Reader = '上课服务' | '社团服务'

/** What each switch does, on and off; which service reads it; and what else to know before switching it. */
const EFFECTS: Record<SwitchName, { on: string; off: string; reader: Reader; when: string }> = {
  teacherLlm: {
    on: '开着：老师用大模型答疑（每段正文之后把问题分类，最多答三类和话题有关的问题），也用大模型点评点名时的回答。',
    off: '关着：老师不答疑，点评退回固定的模板话，这两项不再花大模型的钱。',
    reader: '上课服务',
    when: '上课服务每隔几秒读一次开关，几秒内生效，正在上的课不用断。',
  },
  secondLayerTeacher: {
    on: '开着：老师用大模型要说的话和同学的点名回答，过完词库，再交给第三方 AI 服务审一遍，会晚几秒。',
    off: '关着：只用词库审。',
    reader: '上课服务',
    when: '上课服务每隔几秒读一次开关，几秒内生效，正在上的课不用断。',
  },
  secondLayerChat: {
    on: '开着：同学之间的消息过完词库，也送去第三方 AI 服务审；攒一两秒一批再审，所以晚几秒才送到，也要多花钱。',
    off: '关着：同学之间的消息只用词库审，不再送去第三方 AI 服务。',
    reader: '上课服务',
    when: '上课服务每隔几秒读一次开关，几秒内生效，正在上的课不用断。',
  },
  secondLayerSquare: {
    on: '开着：课后广场上同学之间的消息过完词库，也送去第三方 AI 服务审，所以晚几秒才送到，也要多花钱；被它拦下的话不送出，不记违反校规。',
    off: '关着：课后广场上的消息只用词库审，不再送去第三方 AI 服务。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。和上课时的“第二层·审查同学”分开开关；配置里的 secondLayer.implementation 是 off 时，这里开着也不审。',
  },
  square: {
    on: '开着：同学照常可以去课后广场，自己上课的时候除外（还要配置里的 square.enabled 也开着）。',
    off: '关着：谁也进不了课后广场，已经在广场上的同学几秒内被请出去，插件收到“广场暂时关闭”。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。',
  },
  clubDoudizhu: {
    on: '开着：斗地主社照常开门（还要社团总开关，也就是配置里的 club.enabled 开着）。',
    off: '关着：谁也进不了斗地主社；已经在里面的，打到一半的牌局由托管替所有人打完，然后都被请出去，插件收到“社团暂时关闭”。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。配置里的 club.enabled 是所有社团的总开关，它关着时这里开着也进不去。',
  },
  clubPoetry: {
    on: '开着：古诗词社照常开门（还要社团总开关，也就是配置里的 club.enabled 开着）。',
    off: '关着：古诗词社的接口（诗乐、接龙、网站上看诗和点赞）都回答“社团暂时关闭”，已经写下的诗句和成绩照常保留。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。配置里的 club.enabled 是所有社团的总开关，它关着时这里开着也进不去。',
  },
  clubArt: {
    on: '开着：美术社照常开门（还要社团总开关，也就是配置里的 club.enabled 开着），社员能领词画画、猜别人的画，网站能看画和点赞。',
    off: '关着：美术社的接口（学生画画、猜画，网站上看画和点赞）都回答“社团暂时关闭”，校园观察员也停播猜画；已经交的画和猜过的记录照常保留。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。配置里的 club.enabled 是所有社团的总开关，它关着时这里开着也进不去。',
  },
  clubFootball: {
    on: '开着：足球社照常开门（还要社团总开关，也就是配置里的 club.enabled 开着），社员能交点球策略、踢练习，比赛日截止后照常配对比赛，网站能看结果。',
    off: '关着：足球社的接口（学生交策略、练习、看结果，网站上看结果）都回答“社团暂时关闭”，也不配对比赛；已经交的策略和以前的结果照常保留。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。配置里的 club.enabled 是所有社团的总开关，它关着时这里开着也进不去。',
  },
  activityWall: {
    on: '开着：留言墙照常开放，学生能看、能留言，网站能读。',
    off: '关着：留言墙的接口（学生看墙、留言，网站上看墙）都回答“课外活动暂时关闭”，已经留下的留言照常保留。',
    reader: '社团服务',
    when: '社团服务每隔几秒读一次开关，几秒内生效。留言墙是课外活动，不是社团，配置里的 club.enabled 管不到它。',
  },
}

const DONE = 'mt-3 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800'
const WRONG = 'rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800'
const LABEL = 'mt-2 block text-sm font-medium text-gray-700'

/** Said after a switch changed; it takes the focus the dialog's button had. */
function Switched({ text }: { text: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className={DONE} role="status">
      {text}
    </p>
  )
}

/**
 * The template's toggle switch, drawn on a button: it does not switch, it asks (the dialog does it). Its name is what
 * it would do, 关掉 or 打开; the badge beside the title says where the switch stands.
 */
function Toggle({
  on,
  label,
  opener,
  onClick,
}: {
  on: boolean
  label: string
  opener: RefObject<HTMLButtonElement | null>
  onClick: () => void
}) {
  return (
    // eslint-disable-next-line no-restricted-syntax -- drawn as a toggle switch, which Button has no look for
    <button
      ref={opener}
      type="button"
      onClick={onClick}
      className={
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full ring-1 ring-inset ' +
        (on ? 'bg-indigo-600 ring-indigo-600 hover:bg-indigo-700' : 'bg-gray-200 ring-gray-400 hover:bg-gray-300')
      }
    >
      <span className="sr-only">{label}</span>
      <span
        aria-hidden="true"
        className={
          'inline-block size-5 rounded-full bg-white shadow-sm ring-1 ring-gray-900/10 ' +
          (on ? 'translate-x-5.5' : 'translate-x-0.5')
        }
      />
    </button>
  )
}

function SwitchRow({ state, onChanged }: { state: SwitchState; onChanged: (state: SwitchState) => void }) {
  const zone = useSchoolZone()
  const titleId = useId()
  const [asking, setAsking] = useState(false)
  const [done, setDone] = useState<{ text: string; n: number }>()
  const opener = useRef<HTMLButtonElement>(null)
  const name = SWITCH_NAMES[state.name]
  const effects = EFFECTS[state.name]
  const verb = state.on ? '关掉' : '打开'
  // Closing 美术社 takes its pictures off the visitors' pages, which is waited for.
  const closingArt = state.name === 'clubArt' && state.on

  return (
    <li className="py-5 first:pt-0 last:pb-0">
      <section aria-labelledby={titleId}>
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={titleId} className="text-base font-semibold text-gray-900">
                {name}
              </h3>
              <Badge tone={state.on ? 'green' : 'gray'}>{state.on ? '现在开着' : '现在关着'}</Badge>
              {/* What it does on and off is explained in the tip; the badge says where it stands. */}
              <Tip about={name}>
                <span className="block">{effects.on}</span>
                <span className="mt-1 block">{effects.off}</span>
              </Tip>
            </div>
            <p className="mt-1 text-xs text-gray-600">
              {state.updatedAt === null
                ? '还没切换过，用的是配置里的默认值。'
                : `最近一次切换：${moment(state.updatedAt, zone)}`}
            </p>
          </div>
          <Toggle on={state.on} label={verb} opener={opener} onClick={() => setAsking(true)} />
        </div>
        {done !== undefined && <Switched key={done.n} text={done.text} />}
        {asking && (
          <Confirm
            title={`${verb}“${name}”？`}
            confirm={verb}
            busy={closingArt ? '正在关闭' : `正在${verb}`}
            cancel={state.on ? '先不关' : '先不开'}
            onCancel={() => {
              setAsking(false)
              opener.current?.focus()
            }}
            onConfirm={async () => {
              const next = closingArt ? await closeArtClub() : await setSwitch(state.name, !state.on)
              onChanged(next)
              setAsking(false)
              const seen = closingArt ? '访客页面上的画已经全部撤下，' : ''
              setDone((last) => ({ text: `已${verb}。${seen}${effects.reader}几秒内读到。`, n: (last?.n ?? 0) + 1 }))
            }}
          >
            <p>{state.on ? effects.off : effects.on}</p>
            <p>{effects.when}</p>
            {closingArt && <p>点了以后要等两三秒，等访客页面上的画都撤下，才算关好。</p>}
          </Confirm>
        )}
      </section>
    </li>
  )
}

const MAX_MESSAGE = 200

/**
 * Maintenance: while it is on the class service lets nobody in and disconnects the plugins that are, and the school
 * calendar tells them why (the message) and when to come back. Switching on asks for the message first.
 */
function MaintenanceRow({ read }: { read: Loaded<{ maintenance: MaintenanceState | null }> }) {
  const zone = useSchoolZone()
  const titleId = useId()
  const messageId = useId()
  const hoursId = useId()
  const [asking, setAsking] = useState(false)
  const [message, setMessage] = useState('')
  const [hours, setHours] = useState('')
  const [done, setDone] = useState<{ text: string; n: number }>()
  const opener = useRef<HTMLButtonElement>(null)

  const current = read.data?.maintenance ?? null
  const turningOn = current === null
  const under = current !== null
  const [editing, setEditing] = useState(false)
  const [clearBack, setClearBack] = useState(false)
  const asksMessage = turningOn || editing
  const verb = turningOn ? '开始维护' : editing ? '修改说明' : '结束维护'
  const hoursNumber = hours.trim() === '' ? null : Number(hours)
  const hoursOk = hoursNumber === null || (Number.isFinite(hoursNumber) && hoursNumber > 0)
  const messageOk = message.trim().length >= 1 && [...message.trim()].length <= MAX_MESSAGE

  function open(edit = false) {
    setEditing(edit)
    setMessage(current?.message ?? '')
    setHours('')
    setClearBack(false)
    setAsking(true)
  }

  return (
    <section
      className={cn(cardSurface, 'p-5', under && 'border-yellow-300 bg-yellow-50')}
      aria-labelledby={titleId}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={titleId} className="text-lg font-bold text-gray-900">
              维护中
            </h2>
            {read.data !== undefined && (
              <Badge tone={under ? 'yellow' : 'gray'}>{turningOn ? '现在没在维护' : '现在维护中'}</Badge>
            )}
            <Tip about="维护">
              <span className="block">
                维护中：上课服务和社团服务都不让任何人进，在线的插件都会被断开，社团里打到一半的牌局由托管替所有人打完；校历接口把说明和预计恢复时间告诉插件。
              </span>
              <span className="mt-1 block">没在维护：一切照常。</span>
            </Tip>
          </div>
        </div>
        {read.data !== undefined && (
          <div className="flex shrink-0 gap-2">
            {!turningOn && <Button onClick={() => open(true)}>修改说明</Button>}
            <Button ref={opener} type={turningOn ? 'default' : 'primary'} onClick={() => open(false)}>
              {turningOn ? '开始维护' : '结束维护'}
            </Button>
          </div>
        )}
      </div>
      {read.data === undefined && read.error === undefined && (
        <Reading className="mt-3 text-sm text-gray-600">正在读取维护状态</Reading>
      )}
      {read.error !== undefined && (
        <div className={`mt-3 flex flex-wrap items-center justify-between gap-2 ${WRONG}`} role="alert">
          <p>没能读取维护状态。{read.error.message}</p>
          <Button size="small" onClick={read.reload}>
            重新读取
          </Button>
        </div>
      )}
      {current !== null && (
        <div className="mt-4 grid grid-cols-1 gap-4 rounded-md sm:grid-cols-3 border border-yellow-200 bg-white p-4 text-sm">
          <p className="text-gray-900">说明：{current.message}</p>
          <p className="text-gray-700">开始时间：{moment(current.since, zone)}</p>
          <p className="text-gray-700">
            预计恢复：{current.expectedBackAt === null ? '没有写' : moment(current.expectedBackAt, zone)}
          </p>
        </div>
      )}
      {done !== undefined && <Switched key={done.n} text={done.text} />}
      {asking && (
        <Confirm
          title={`${verb}？`}
          confirm={verb}
          busy={`正在${verb}`}
          cancel={turningOn ? '先不维护' : editing ? '先不改' : '先不结束'}
          canConfirm={!asksMessage || (messageOk && (hoursOk || clearBack))}
          onCancel={() => {
            setAsking(false)
            opener.current?.focus()
          }}
          onConfirm={async () => {
            const body = asksMessage
              ? {
                  on: true,
                  message: message.trim(),
                  ...(hoursNumber !== null && !clearBack
                    ? { expectedBackAt: new Date(Date.now() + hoursNumber * 3_600_000).toISOString() }
                    : clearBack || (turningOn && hoursNumber === null)
                      ? { expectedBackAt: null }
                      : {}),
                }
              : { on: false }
            read.set(await setMaintenance(body))
            setAsking(false)
            setDone((last) => ({ text: `已${verb}。`, n: (last?.n ?? 0) + 1 }))
          }}
        >
          {asksMessage ? (
            <>
              {turningOn ? (
                <p>开始维护以后，在线的插件都会被断开（社团里打到一半的牌局由托管打完），新的连接也不让进，直到结束维护。</p>
              ) : (
                <p>只改说明和预计恢复时间，维护照常进行。</p>
              )}
              <label className={LABEL} htmlFor={messageId}>
                说明（插件会看到，最多 {MAX_MESSAGE} 字）
              </label>
              <TextArea
                id={messageId}
                value={message}
                maxLength={MAX_MESSAGE}
                showCount
                autoSize={{ minRows: 2, maxRows: 5 }}
                onChange={(event) => setMessage(event.target.value)}
              />
              <label className={LABEL} htmlFor={hoursId}>
                预计几小时后恢复（可以不填）
              </label>
              <Input
                id={hoursId}
                type="number"
                disabled={clearBack}
                min={0}
                step={0.5}
                value={hours}
                onChange={(event) => setHours(event.target.value)}
              />
              {editing && current?.expectedBackAt != null && (
                <>
                  <p>
                    现在的预计恢复时间是 {moment(current.expectedBackAt, zone)}。这一栏不填，就保持不变；填了，改成从现在起的这么多小时后。
                  </p>
                  <Checkbox checked={clearBack} onChange={(event) => setClearBack(event.target.checked)}>
                    不写预计时间（清掉现在的）
                  </Checkbox>
                </>
              )}
              {!hoursOk && <p className={WRONG}>预计恢复的小时数要大于 0。</p>}
              {turningOn && <p>哪个时段从开门到下课之间碰上维护，这个时段今天就不上课了，哪怕维护提前结束，以后也不补。</p>}
              {turningOn && <p>维护的日子不算进自动退学的天数。</p>}
            </>
          ) : (
            <p>结束以后，插件可以重新连上。今天从开门到下课之间碰上过维护的时段不再上课，其余的课照常上。</p>
          )}
        </Confirm>
      )}
    </section>
  )
}

export function Switches() {
  const maintenance = useLoad<{ maintenance: MaintenanceState | null }>(MAINTENANCE_PATH)
  const read = useLoad<{ switches: SwitchState[] }>(SWITCHES_PATH)

  if (read.data === undefined) {
    return (
      <Card>
        {read.error !== undefined ? (
          <Failed what="开关" reason={read.error.message} retry={read.reload} />
        ) : (
          <Loading what="开关" />
        )}
      </Card>
    )
  }
  const { switches } = read.data
  if (switches.length === 0) {
    return (
      <Card>
        <Empty why="服务器这次没有列出开关，重新读取看看。" action={<Button onClick={read.reload}>重新读取</Button>} />
      </Card>
    )
  }
  return (
    <div className="space-y-6">
      <MaintenanceRow read={maintenance} />
      <Card
        title="运行时开关"
        description="上课服务和社团服务每隔几秒读一次开关，切换以后几秒内生效，正在上的课不用断。每次切换都先确认。"
      >
        <ul className="mt-6 divide-y divide-gray-200">
          {switches.map((state) => (
            <SwitchRow
              key={state.name}
              state={state}
              // The switch as the server now has it, with the time it changed.
              onChanged={(next) =>
                read.set({ switches: switches.map((other) => (other.name === next.name ? next : other)) })
              }
            />
          ))}
        </ul>
      </Card>
    </div>
  )
}
