import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { PlannedChain, PlannedPoemle, PoetryPlan } from '../api.js'
import { fail, fakeServer, ok, show } from '../test-api.js'
import { PoetryPlanCard } from './PoetryPlan.js'

const PLAN = 'GET api/clubs/poetry/plan'

const chain = (more: Partial<PlannedChain> = {}): PlannedChain => ({
  topic: '冬夜',
  form: 'jueju',
  chars: 7,
  cipai: null,
  lineChars: [7, 7, 7, 7],
  setByAdmin: false,
  kind: null,
  replaced: null,
  fixed: false,
  started: false,
  ...more,
})
const poemle = (more: Partial<PlannedPoemle> = {}): PlannedPoemle => ({ setByAdmin: false, line: null, picked: false, started: false, ...more })

function plan(days: { chain?: Partial<PlannedChain>; poemle?: Partial<PlannedPoemle> }[], bans: PoetryPlan['bans'] = []): PoetryPlan {
  return {
    today: '2026-12-01',
    days: days.map((day, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, chain: chain(day.chain), poemle: poemle(day.poemle) })),
    cipai: [
      { name: '忆江南', lineChars: [3, 5, 7, 7, 5] },
      { name: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5] },
    ],
    bans,
  }
}

async function openPoetry() {
  const user = userEvent.setup()
  show(<PoetryPlanCard />)
  return user
}

const rows = async () => within(await screen.findByRole('table', { name: '古诗词社排期' })).getAllByRole('row').slice(1)

describe('the poetry club plan', () => {
  it('lists the days, what is set, what is left to the school and what is begun', async () => {
    fakeServer({
      [PLAN]: ok(
        plan([
          { chain: { fixed: true, started: true }, poemle: { picked: true, started: true } },
          { chain: { topic: '江南', form: 'ci', chars: null, cipai: '忆江南', lineChars: [3, 5, 7, 7, 5], setByAdmin: true, kind: 'insert', fixed: true }, poemle: { setByAdmin: true, line: { sentence: '墙角数枝梅，凌寒独自开', title: '梅花', author: '王安石' } } },
          { chain: { topic: '显卡', setByAdmin: true, kind: 'replace', replaced: '归途', fixed: true } },
          {},
        ]),
      ),
    })
    await openPoetry()

    expect((await rows()).map((row) => row.textContent)).toEqual([
      '12 月 1 日（周二）今天《冬夜》（七言绝句）已开写，不能改已有人猜，不能改',
      '12 月 2 日（周三）《忆江南·江南》指定·插题改取消指定墙角数枝梅，凌寒独自开（王安石《梅花》）指定改取消指定',
      '12 月 3 日（周四）《显卡》（七言绝句）指定·换题换掉了《归途》改取消指定当天随机挑指定',
      '12 月 4 日（周五）《冬夜》（七言绝句）按轮换指定当天随机挑指定',
    ])
    expect(screen.getByText('还没有。用“换掉这天的题目”指定时，被换掉的题目会列在这里。')).toBeInTheDocument()
  })

  it('sets a ci for a day, its tune from the table, once the way is chosen', async () => {
    const set: { chain: Partial<PlannedChain> } = {
      chain: { topic: '相思', form: 'ci', chars: null, cipai: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5], setByAdmin: true, kind: 'insert', fixed: true },
    }
    const server = fakeServer({
      [PLAN]: ok(plan([{}, {}])),
      'POST api/clubs/poetry/plan/2026-12-02/chain/preview': ok(plan([{}, set])),
      'PUT api/clubs/poetry/plan/2026-12-02/chain': ok(plan([{}, set])),
    })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '指定 12 月 2 日（周三） 的接龙题目' }))
    const dialog = within(screen.getByRole('dialog', { name: '指定 12 月 2 日（周三） 的接龙题目' }))
    expect(dialog.getByRole('button', { name: '指定' })).toBeDisabled()
    await user.type(dialog.getByRole('textbox', { name: '题目' }), '相思')
    await user.click(dialog.getByRole('radio', { name: '词' }))
    await user.selectOptions(dialog.getByRole('combobox', { name: '词牌' }), '长相思')
    expect(dialog.getByText('共 8 句，每句的字数：3、3、7、5、3、3、7、5。')).toBeInTheDocument()
    // No way chosen yet: it cannot be set.
    expect(dialog.getByRole('button', { name: '指定' })).toBeDisabled()
    await user.click(dialog.getByRole('radio', { name: '这天插一个题目' }))
    expect(dialog.getByText('这天本来轮到的《冬夜》和后面的题目都往后推一天，照样会出。')).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '指定' }))

    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', body: { topic: '相思', form: 'ci', cipai: '长相思', kind: 'insert' } })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect((await rows())[1]).toHaveTextContent('《长相思·相思》指定·插题')
  })

  it('sets a Poemle line, and says when the day was begun meanwhile', async () => {
    const server = fakeServer({
      [PLAN]: ok(plan([{}])),
      'PUT api/clubs/poetry/plan/2026-12-01/poemle': fail(409, 'poetry_day_started', '这一天已经有人开始写或者猜了，不能再改。'),
    })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '指定 12 月 1 日（周二） 的诗乐' }))
    const dialog = within(screen.getByRole('dialog', { name: '指定 12 月 1 日（周二） 的诗乐' }))
    await user.type(dialog.getByRole('textbox', { name: '诗句' }), '山中无甲子，寒尽不知年')
    await user.type(dialog.getByRole('textbox', { name: '诗题' }), '答人')
    await user.type(dialog.getByRole('textbox', { name: '作者' }), '太上隐者')
    await user.click(dialog.getByRole('button', { name: '指定' }))

    expect(server.calls.at(-1)).toMatchObject({ body: { sentence: '山中无甲子，寒尽不知年', title: '答人', author: '太上隐者' } })
    expect(await dialog.findByRole('alert')).toHaveTextContent('这一天已经有人开始写或者猜了，不能再改。')
  })

  it('clears a day set by hand after asking', async () => {
    const server = fakeServer({
      [PLAN]: ok(plan([{ poemle: { setByAdmin: true, line: { sentence: '墙角数枝梅，凌寒独自开', title: '梅花', author: '王安石' } } }])),
      'DELETE api/clubs/poetry/plan/2026-12-01/poemle': ok(plan([{}])),
    })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '取消 12 月 1 日（周二） 指定的诗乐' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消指定' }))
    expect(server.calls.at(-1)?.method).toBe('DELETE')
    expect((await rows())[0]).toHaveTextContent('当天随机挑')
  })

  it('shows the first week, and the rest when asked', async () => {
    fakeServer({ [PLAN]: ok(plan(Array.from({ length: 10 }, () => ({})))) })
    const user = await openPoetry()
    expect(await rows()).toHaveLength(7)
    await user.click(screen.getByRole('button', { name: '看全部 10 天' }))
    expect(await rows()).toHaveLength(10)
    await user.click(screen.getByRole('button', { name: '只看最近 7 天' }))
    expect(await rows()).toHaveLength(7)
  })

  it('says what failed, and reads again', async () => {
    let up = false
    fakeServer({ [PLAN]: () => (up ? ok(plan([{}])) : { networkError: true }) })
    const user = await openPoetry()
    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取古诗词社排期。')
    up = true
    await user.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await rows()).toHaveLength(1)
  })

  it('shows what each way would do to the days after before it is set', async () => {
    const before = plan([{}, { chain: { topic: '江南' } }, { chain: { topic: '初雪' } }])
    const server = fakeServer({
      [PLAN]: ok(before),
      'POST api/clubs/poetry/plan/2026-12-02/chain/preview': (call) =>
        ok(
          (call.body as { kind: string }).kind === 'replace'
            ? plan([{}, { chain: { topic: '显卡', setByAdmin: true, kind: 'replace', replaced: '江南' } }, { chain: { topic: '初雪' } }], [{ topic: '江南', date: '2026-12-02' }])
            : plan([{}, { chain: { topic: '显卡', setByAdmin: true, kind: 'insert' } }, { chain: { topic: '江南' } }]),
        ),
      'PUT api/clubs/poetry/plan/2026-12-02/chain': ok(
        plan([{}, { chain: { topic: '显卡', setByAdmin: true, kind: 'replace', replaced: '江南', fixed: true } }, { chain: { topic: '初雪' } }], [{ topic: '江南', date: '2026-12-02' }]),
      ),
    })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '指定 12 月 2 日（周三） 的接龙题目' }))
    const dialog = within(screen.getByRole('dialog', { name: '指定 12 月 2 日（周三） 的接龙题目' }))
    await user.type(dialog.getByRole('textbox', { name: '题目' }), '显卡')
    expect(dialog.getByText('写好题目、选好方式后，这里列出这天起 8 天的题目。')).toBeInTheDocument()

    await user.click(dialog.getByRole('radio', { name: '这天插一个题目' }))
    const inserted = await dialog.findByRole('list', { name: '指定以后的题目' })
    expect(within(inserted).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '12 月 2 日（周三） 《显卡》（七言绝句），原来是《江南》（七言绝句）',
      '12 月 3 日（周四） 《江南》（七言绝句），原来是《初雪》（七言绝句）',
    ])

    await user.click(dialog.getByRole('radio', { name: '换掉这天的题目' }))
    expect(dialog.getByText('这天本来轮到的《江南》以后都不再出（不管什么体裁），后面的日子题目不变。不再出的题目列在排期下面，可以恢复。')).toBeInTheDocument()
    await dialog.findByText('12 月 3 日（周四）')
    await vi.waitFor(() =>
      expect(within(dialog.getByRole('list', { name: '指定以后的题目' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        '12 月 2 日（周三） 《显卡》（七言绝句），原来是《江南》（七言绝句）',
        '12 月 3 日（周四） 《初雪》（七言绝句）',
      ]),
    )
    // Nothing is kept by a preview.
    expect(server.calls.filter((call) => call.method === 'PUT')).toEqual([])
    await user.click(dialog.getByRole('button', { name: '指定' }))
    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', body: { topic: '显卡', kind: 'replace' } })
    expect((await rows())[1]).toHaveTextContent('《显卡》（七言绝句）指定·换题换掉了《江南》')
  })

  it('opens a day set already with the way it was set', async () => {
    fakeServer({
      [PLAN]: ok(plan([{ chain: { topic: '显卡', setByAdmin: true, kind: 'replace', replaced: '归途', fixed: true } }])),
      'POST api/clubs/poetry/plan/2026-12-01/chain/preview': ok(plan([{}])),
    })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '指定 12 月 1 日（周二） 的接龙题目' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('radio', { name: '换掉这天的题目' })).toBeChecked()
    expect(dialog.getByRole('textbox', { name: '题目' })).toHaveValue('显卡')
    expect(dialog.getByText(/这天本来轮到的《归途》以后都不再出/)).toBeInTheDocument()
  })

  it('lists the topics put aside, and gives one back after asking', async () => {
    const server = fakeServer({
      [PLAN]: ok(plan([{}], [{ topic: '归途', date: '2026-12-03' }, { topic: '一二三四五六七八九十一二三四五六七八九十', date: '2026-12-02' }])),
      [`DELETE api/clubs/poetry/topic-bans/${encodeURIComponent('归途')}`]: ok(plan([{}], [{ topic: '一二三四五六七八九十一二三四五六七八九十', date: '2026-12-02' }])),
    })
    const user = await openPoetry()
    const bans = await screen.findByRole('table', { name: '不再出的题目' })
    expect(within(bans).getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      '《归途》12 月 3 日（周四）恢复',
      '《一二三四五六七八九十一二三四五六七八九十》12 月 2 日（周三）恢复',
    ])
    await user.click(screen.getByRole('button', { name: '恢复《归途》' }))
    const dialog = within(screen.getByRole('dialog', { name: '恢复《归途》' }))
    expect(dialog.getByText('恢复以后，还没定下的日子按轮换又会轮到它，后面几天的题目可能会变。已经定下的日子不变。')).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '恢复' }))
    expect(server.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `api/clubs/poetry/topic-bans/${encodeURIComponent('归途')}` })
    await vi.waitFor(() => expect(within(screen.getByRole('table', { name: '不再出的题目' })).getAllByRole('row')).toHaveLength(2))
    expect(screen.queryByRole('button', { name: '恢复《归途》' })).not.toBeInTheDocument()
  })

  it('says a cleared replace gives its topic back', async () => {
    fakeServer({ [PLAN]: ok(plan([{ chain: { topic: '显卡', setByAdmin: true, kind: 'replace', replaced: '归途', fixed: true } }])) })
    const user = await openPoetry()
    await rows()
    await user.click(screen.getByRole('button', { name: '取消 12 月 1 日（周二） 指定的接龙题目' }))
    expect(within(screen.getByRole('dialog')).getByText(/被换掉的《归途》也恢复，又会按轮换出。/)).toBeInTheDocument()
  })
})
