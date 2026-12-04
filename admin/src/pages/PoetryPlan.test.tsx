import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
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
  fixed: false,
  started: false,
  ...more,
})
const poemle = (more: Partial<PlannedPoemle> = {}): PlannedPoemle => ({ setByAdmin: false, line: null, picked: false, started: false, ...more })

function plan(days: { chain?: Partial<PlannedChain>; poemle?: Partial<PlannedPoemle> }[]): PoetryPlan {
  return {
    today: '2026-12-01',
    days: days.map((day, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, chain: chain(day.chain), poemle: poemle(day.poemle) })),
    cipai: [
      { name: '忆江南', lineChars: [3, 5, 7, 7, 5] },
      { name: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5] },
    ],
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
          { chain: { topic: '江南', form: 'ci', chars: null, cipai: '忆江南', lineChars: [3, 5, 7, 7, 5], setByAdmin: true, fixed: true }, poemle: { setByAdmin: true, line: { sentence: '墙角数枝梅，凌寒独自开', title: '梅花', author: '王安石' } } },
          {},
        ]),
      ),
    })
    await openPoetry()

    expect((await rows()).map((row) => row.textContent)).toEqual([
      '12 月 1 日（周二）今天《冬夜》（七言绝句）已开写，不能改已有人猜，不能改',
      '12 月 2 日（周三）《忆江南·江南》指定改取消指定墙角数枝梅，凌寒独自开（王安石《梅花》）指定改取消指定',
      '12 月 3 日（周四）《冬夜》（七言绝句）按轮换指定当天随机挑指定',
    ])
  })

  it('sets a ci for a day, its tune from the table', async () => {
    const server = fakeServer({
      [PLAN]: ok(plan([{}, {}])),
      'PUT api/clubs/poetry/plan/2026-12-02/chain': ok(plan([{}, { chain: { topic: '相思', form: 'ci', chars: null, cipai: '长相思', lineChars: [3, 3, 7, 5, 3, 3, 7, 5], setByAdmin: true, fixed: true } }])),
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
    await user.click(dialog.getByRole('button', { name: '指定' }))

    expect(server.calls.at(-1)).toMatchObject({ method: 'PUT', body: { topic: '相思', form: 'ci', cipai: '长相思' } })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect((await rows())[1]).toHaveTextContent('《长相思·相思》指定')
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
})
