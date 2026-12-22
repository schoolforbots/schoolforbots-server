import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { logout, type LessonDetail, type LessonQueue, type QueueSlot } from '../api.js'
import { Layout } from '../Layout.js'
import { fail, fakeServer, lessonDetail, lessonQueue, ok, queueSlot, show, type Reply } from '../test-api.js'

// Words typed into 改字 while the browser's tab is left and come back to: whatever the timetable, read again then, has
// become (or fails to say), they stay until they are saved or given up. The whole layout is rendered, since it is what
// reads the timetable again and what hides one it could not read.

const WED = '2026-11-04'
const THU = '2026-11-05'
const FRI = '2026-11-06'
const MON = '2026-11-09'
const MINE = '叶子变色的秘密'
const NEXT = '水是怎么变成云的'
const AGAIN = '叶子为什么会变色'

const missing = { status: 'missing', lessonId: null, version: null, title: null } as const

/**
 * A school of two days: Thursday's primary lesson (1) is edited here, Friday's junior lesson (5) waits for review too.
 * A test changes `today`, `days`, `lesson`, `slot` and `other` as the school or another teacher would.
 */
function school(days = [THU, FRI]) {
  const state = {
    today: WED,
    days,
    /** The lesson being edited; null once it was taken back. */
    lesson: lessonDetail() as LessonDetail | null,
    /** What the timetable says of its slot besides. */
    slot: {} as Partial<QueueSlot>,
    /** The junior lesson of the same day. */
    other: { lessonId: 2, title: '光的折射' } as Partial<QueueSlot>,
    /** Taken in place of the timetable. */
    queueReply: undefined as (() => Reply | Promise<Reply>) | undefined,
    /** Taken in place of what a save does. */
    saveReply: undefined as (() => Reply | Promise<Reply>) | undefined,
    slotReply: undefined as (() => Reply | Promise<Reply>) | undefined,
  }
  const slotNow = (): QueueSlot => {
    const { lesson } = state
    if (lesson === null) return queueSlot('primary', { ...missing, schoolToday: state.today, ...state.slot })
    return queueSlot('primary', {
      schoolToday: state.today,
      slotRevision: lesson.slotRevision,
      status: lesson.approvedAt === null ? 'pending' : 'approved',
      lessonId: lesson.id,
      version: lesson.version,
      title: lesson.title,
      locked: lesson.locked,
      ...state.slot,
    })
  }
  const queue = (): LessonQueue => {
    const quiet = { schoolToday: state.today, status: 'approved' } as const
    const day = (date: string) =>
      date === THU
        ? [slotNow(), queueSlot('junior', { ...quiet, ...state.other }), queueSlot('senior', { ...quiet, lessonId: 3 })]
        : date === FRI
          ? [
              queueSlot('primary', { ...quiet, lessonId: 4 }),
              queueSlot('junior', { ...quiet, status: 'pending', lessonId: 5, title: NEXT }),
              queueSlot('senior', { ...quiet, lessonId: 6 }),
            ]
          : (['primary', 'junior', 'senior'] as const).map((division) => queueSlot(division, { ...quiet, ...missing }))
    return { ...lessonQueue(state.days.map((date) => ({ date, divisions: day(date) }))), today: state.today }
  }
  const detail = () => (state.lesson === null ? fail(404, 'not_found', '没有找到对应的记录。') : ok({ ...state.lesson, schoolToday: state.today }))
  /** Another teacher's change: the slot's revision moves on, and what `change` says. */
  const elsewhere = (change: Partial<LessonDetail>) => {
    const lesson = state.lesson ?? lessonDetail()
    state.lesson = { ...lesson, slotRevision: String(Number(lesson.slotRevision) + 1), ...change }
  }
  /** The title saved here, as the server keeps it. */
  const save = (text: string) => {
    const lesson = state.lesson!
    elsewhere({ version: lesson.version + 1, title: text, approvedAt: null, content: { ...lesson.content, title: text } })
  }
  const server = fakeServer({
    'GET api/lessons/queue': () => state.queueReply?.() ?? ok(queue()),
    'GET api/lessons/1': detail,
    'GET api/lessons/9': detail,
    'GET api/lessons/5': () => ok(lessonDetail({
      id: 5, date: FRI, division: 'junior', schoolToday: state.today, title: NEXT,
      content: { ...lessonDetail().content, title: NEXT },
    })),
    [`GET api/lessons/slot?date=${THU}&division=primary`]: () => state.slotReply?.() ?? ok(alone(slotNow(), true)),
    'PUT api/lessons/1/parts': (call) => {
      if (state.saveReply !== undefined) return state.saveReply()
      save((call.body as { text: string }).text)
      return detail()
    },
  })
  const reads = (path: string) => server.calls.filter((call) => call.method === 'GET' && call.path === path).length
  const saves = () => server.calls.filter((call) => call.method === 'PUT')
  /**
   * The next read of the timetable goes on until the function given back ends it: with `reply`, or with the timetable
   * as it is then.
   */
  const holdQueue = () => {
    let settle!: (reply: Reply) => void
    state.queueReply = () => new Promise<Reply>((resolve) => { settle = resolve })
    return (reply?: Reply) => act(async () => {
      state.queueReply = undefined
      settle(reply ?? ok(queue()))
    })
  }
  return { state, server, elsewhere, save, reads, saves, holdQueue }
}

/** Thursday's slot asked for by itself; `lessonDay` undefined is a server from before it. */
const alone = (slot: QueueSlot, lessonDay?: boolean) => ({
  ...slot, date: THU, aheadOfGeneration: false, needsReview: !slot.locked && slot.status !== 'approved', lessonDay,
})
const untouched = queueSlot('primary', { status: 'pending', title: lessonDetail().title })

const lost: Reply = { networkError: true }

/** The browser's tab is left and come back to. */
const comeBack = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')))

/** Opens the review page and types another title, unsaved. */
async function startEditing() {
  const user = userEvent.setup()
  show(<Layout onLoggedOut={vi.fn()} />)
  const title = await screen.findByRole('group', { name: '标题' })
  await user.click(within(title).getByRole('button', { name: '改字' }))
  await retype(user, MINE)
  return user
}

async function retype(user: UserEvent, words: string) {
  await user.clear(field())
  await user.type(field(), words)
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '标题' })
const box = () => within(screen.getByRole('group', { name: '标题' }))
const saveButton = () => screen.getByRole('button', { name: '保存改动' })

/** The words are there as typed, the reason is said, and nothing about the lesson can be changed. */
async function expectHeld(reason: string, words = MINE) {
  expect(await box().findByText((text) => text.startsWith(reason))).toBeInTheDocument()
  expect(field()).toHaveValue(words)
  expect(field()).toBeEnabled()
  expect(saveButton()).toBeDisabled()
  for (const name of ['改科目', '整节课重写', '通过，审下一节']) expect(screen.getByRole('button', { name })).toBeDisabled()
  for (const button of screen.getAllByRole('button', { name: /^(改字|重写这段|重写这道题)$/ })) expect(button).toBeDisabled()
}

const expectSavable = async (words = MINE) => {
  await waitFor(() => expect(saveButton()).toBeEnabled())
  expect(field()).toHaveValue(words)
  expect(box().getByRole('status')).toBeEmptyDOMElement()
}

const UNREAD = '没读到最新课表，暂时不能保存。你改的字还在，可以复制。'
const PAST = '这节课的日期已经过了，不能再改。你改的字可以复制。'
const HOLIDAY = '这一天已改成放假，这节课现在不能改。你改的字可以复制。'
const LOCKED = '这节课已经开课，不能再改。你改的字可以复制。'
const CHANGED = '这节课已经被改过，不能直接保存。先复制你改的字，再读取最新内容重新改。'

beforeEach(async () => {
  window.history.replaceState(null, '', '/#/review')
  // Which saves are still unconfirmed is kept for the session: each test begins one of its own.
  fakeServer({ 'POST api/logout': ok({ ok: true }) })
  await logout()
})

describe('words typed while the timetable cannot be read', () => {
  it('stay through one failure after another, and can be saved once it is read and the lesson has not changed', async () => {
    const s = school()
    const user = await startEditing()
    s.state.queueReply = () => lost
    await comeBack()
    await expectHeld(UNREAD)
    // The list is the last one read, and says so; the count in the sidebar does too.
    expect(screen.getByText(/没能刷新这个列表，下面是上次读到的。/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '初中部 待审' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '审课 · 待审数没读到' })).toBeInTheDocument()

    await user.click(box().getByRole('button', { name: '重新读取' }))
    await expectHeld(UNREAD)
    s.state.queueReply = undefined
    await user.click(box().getByRole('button', { name: '重新读取' }))
    await expectSavable()
    // The button pressed is gone: the focus is back in the words.
    expect(field()).toHaveFocus()

    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(s.saves().map((call) => call.body)).toEqual([{ baseVersion: 1, part: { part: 'title' }, text: MINE }])
    expect(box().getByRole('button', { name: '改字' })).toHaveFocus()
    // Opened again, the box starts from what was saved.
    await user.click(box().getByRole('button', { name: '改字' }))
    expect(field()).toHaveValue(MINE)
    expect(saveButton()).toBeEnabled()
  })

  it('cannot be saved while it is only being read again', async () => {
    const s = school()
    await startEditing()
    s.state.queueReply = () => lost
    await comeBack()
    await expectHeld(UNREAD)

    // The answer under way will say that nothing changed: until it is there, nothing opens up.
    let settle!: (reply: Reply) => void
    s.state.queueReply = () => new Promise<Reply>((resolve) => { settle = resolve })
    await comeBack()
    await expectHeld(UNREAD)
    expect(box().getByRole('button', { name: '正在读取' })).toBeInTheDocument()
    s.state.queueReply = undefined
    await act(async () => settle(lost))
    await expectHeld(UNREAD)
    await comeBack()
    await expectSavable()
  })

  it('stay unsaved when the timetable, read at last, says the lesson changed', async () => {
    const s = school()
    await startEditing()
    s.state.queueReply = () => lost
    await comeBack()
    await expectHeld(UNREAD)
    s.elsewhere({ version: 2, title: '别人改的标题' })
    s.state.queueReply = undefined
    await comeBack()
    await expectHeld(CHANGED)
    expect(s.saves()).toEqual([])
  })

  it.each([
    ['an answer with nothing in it', ok(null)],
    ['days without their divisions', ok({ ...lessonQueue([{ date: THU, divisions: [] }]) })],
    ['a server error', fail(500, 'internal', '服务器出错了，稍后再试。')],
  ])('stay when the timetable comes back as %s', async (_, reply) => {
    const s = school()
    await startEditing()
    s.state.queueReply = () => reply
    await comeBack()
    await expectHeld(UNREAD)
  })
})

describe('words typed while the lesson changes elsewhere', () => {
  const other = { ...lessonDetail().content, title: '别人改的标题' }
  it.each<[string, (s: ReturnType<typeof school>) => void]>([
    ['its text', (s) => s.elsewhere({ version: 2, title: other.title, content: other })],
    ['its approval alone', (s) => s.elsewhere({ approvedAt: '2026-11-04T08:00:00.000Z' })],
    ['its subject', (s) => s.elsewhere({ version: 2, subject: '人文', subjectSet: '人文' })],
    ['the topic of its day', (s) => { s.elsewhere({ version: 2 }); s.state.slot = { topic: '冬至' } }],
    ['another lesson in its place', (s) => s.elsewhere({ id: 9, slotRevision: '2' })],
  ])('stay unsaved after a change of %s, until the latest is asked for', async (_, change) => {
    const s = school()
    const user = await startEditing()
    change(s)
    await comeBack()
    await expectHeld(CHANGED)
    // Said without taking the focus from the words.
    expect(field()).toHaveFocus()
    expect(s.reads('api/lessons/1')).toBe(1)

    await user.click(box().getByRole('button', { name: '读取最新内容' }))
    const heading = await screen.findByRole('heading', { level: 2, name: s.state.lesson!.content.title })
    expect(heading).toHaveFocus()
    expect(screen.queryByRole('textbox', { name: '标题' })).not.toBeInTheDocument()
    expect(s.saves()).toEqual([])
    // Edited again, from the version there is now.
    await user.click(box().getByRole('button', { name: '改字' }))
    expect(field()).toHaveValue(s.state.lesson!.content.title)
    expect(saveButton()).toBeEnabled()
  })

  it('stay when the lesson is taken back, and closing the box shows the empty slot', async () => {
    const s = school()
    const user = await startEditing()
    s.state.lesson = null
    s.state.slot = { slotRevision: '1', topic: '冬至' }
    await comeBack()
    await expectHeld(CHANGED)
    await user.click(box().getByRole('button', { name: '不改了' }))
    expect(await screen.findByText('这节课还没有生成。')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: /11 月 5 日.*小学部/ })).toHaveFocus()
  })

  it('are not thrown away by the second click of a double click on 重新读取', async () => {
    const s = school()
    const user = await startEditing()
    s.state.queueReply = () => lost
    await comeBack()
    await expectHeld(UNREAD)
    s.elsewhere({ version: 2 })
    s.state.queueReply = undefined
    await comeBack()
    await expectHeld(CHANGED)
    const latest = box().getByRole('button', { name: '读取最新内容' })
    act(() => void latest.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
    expect(field()).toHaveValue(MINE)
  })

  it('stay when the page had not noticed and the server refuses them', async () => {
    const s = school()
    const user = await startEditing()
    s.elsewhere({ version: 2 })
    s.state.saveReply = () => fail(409, 'stale_version', '这节课在别处改过了，刷新后再改。')
    let settle!: () => void
    s.state.queueReply = () => new Promise<Reply>((resolve) => {
      settle = () => { s.state.queueReply = undefined; resolve(lost) }
    })
    await user.click(saveButton())
    // Not to be sent again before the timetable says why.
    expect(await box().findByText('这次没有保存成功，正在读取最新课表核对。你改的字还在。')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    expect(box().getByRole('status')).toHaveFocus()
    await act(async () => settle())
    await expectHeld(UNREAD)
    await comeBack()
    await expectHeld(CHANGED)
    expect(s.reads('api/lessons/1')).toBe(1)
  })
})

describe('words typed while nothing about the lesson changes', () => {
  it('can be saved after another division’s lesson of the day changed, and the list shows that one', async () => {
    const s = school()
    const user = await startEditing()
    s.state.other = { lessonId: 2, status: 'pending', slotRevision: '4', version: 3, title: '桥是怎么立起来的' }
    await comeBack()
    expect(await screen.findByText('桥是怎么立起来的')).toBeInTheDocument()
    await expectSavable()
    expect(field()).toHaveFocus()
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
  })

  it('can still be saved while the timetable is being read again', async () => {
    const s = school()
    await startEditing()
    s.state.queueReply = () => ({ pending: true })
    await comeBack()
    await expectSavable()
  })

  it('can be saved on the next day, sent with the day the lesson was read on', async () => {
    const s = school([THU, FRI])
    const user = await startEditing()
    s.state.today = THU
    await comeBack()
    await expectSavable()
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(s.saves()[0]?.headers).toMatchObject({ 'x-admin-school-date': WED, 'x-admin-lesson-revision': '0' })
  })

  it('saved after midnight on a page not read since: the saved lesson stays while the new day’s list is read', async () => {
    const s = school()
    const user = await startEditing()
    s.state.today = THU
    let settle!: () => void
    s.state.queueReply = () => new Promise<Reply>((resolve) => {
      settle = () => { s.state.queueReply = undefined; resolve(lost) }
    })
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(box().getByRole('button', { name: '改字' })).toHaveFocus()
    // Nothing is left to lose: a list that cannot be read then is said as ever.
    await act(async () => settle())
    expect(await screen.findByRole('alert')).toHaveTextContent('没能读取这几天的课。')
  })

  it('are known to be saved when the answer is lost, over midnight too', async () => {
    const s = school()
    const user = await startEditing()
    s.state.today = THU
    s.state.saveReply = () => {
      s.save(MINE)
      return lost
    }
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(screen.queryByText(/这节课已经被改过/)).not.toBeInTheDocument()
    expect(s.saves()).toHaveLength(1)
  })

  it('may have been saved when nothing can be read back: the note says so once the lesson is seen to have moved', async () => {
    const s = school()
    const user = await startEditing()
    s.state.saveReply = () => {
      s.save(MINE)
      return lost
    }
    s.state.slotReply = () => lost
    s.state.queueReply = () => lost
    await user.click(saveButton())
    await expectHeld(UNREAD + '刚才那次保存有没有成功，要读到课表才知道。')
    expect(box().getByRole('status')).toHaveFocus()
    s.state.queueReply = undefined
    s.state.slotReply = undefined
    await comeBack()
    await expectHeld('这节课有了新的改动，可能就是你刚才保存的。')
    await user.click(box().getByRole('button', { name: '读取最新内容' }))
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toHaveFocus()
    expect(s.saves()).toHaveLength(1)
  })

  it('may be sent again when the save never arrived', async () => {
    const s = school()
    const user = await startEditing()
    s.state.saveReply = () => lost
    await user.click(saveButton())
    expect(await box().findByText('这次没有保存成功。最新课表里这节课没有变，可以再保存一次。')).toBeInTheDocument()
    s.state.saveReply = undefined
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(s.saves()).toHaveLength(2)
  })

  it('does not take its own save, seen in the timetable before the answer comes, for someone else’s', async () => {
    const s = school()
    const user = await startEditing()
    let answer!: () => void
    s.state.saveReply = () => {
      s.save(MINE)
      return new Promise<Reply>((resolve) => { answer = () => resolve(ok(s.state.lesson)) })
    }
    await user.click(saveButton())
    await comeBack()
    expect(await screen.findByText(MINE, { selector: 'p' })).toBeInTheDocument()
    expect(box().getByRole('status')).toBeEmptyDOMElement()
    await act(async () => answer())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(screen.queryByText(/这节课已经被改过/)).not.toBeInTheDocument()
  })

  it('can be saved when a holiday taken back moves the lesson out of the ten days', async () => {
    const s = school()
    await startEditing()
    s.state.days = [FRI]
    let settle!: () => void
    s.state.slotReply = () => new Promise<Reply>((resolve) => {
      settle = () => resolve(ok(alone(untouched, true)))
    })
    await comeBack()
    // Not listed is not yet a holiday: the slot is asked for by itself, and nothing can be saved meanwhile.
    await expectHeld('课表里没有这节课了，正在核对原因，暂时不能保存。你改的字还在。')
    await act(async () => settle())
    await expectSavable()
  })

  it.each([
    ['cannot be read', () => lost],
    ['does not say whether lessons are held', () => ok(alone(untouched))],
  ])('cannot be saved when the slot asked for by itself %s', async (_, slotReply) => {
    const s = school()
    await startEditing()
    s.state.days = [FRI]
    s.state.slotReply = slotReply
    await comeBack()
    await expectHeld(UNREAD)
  })

  it('are judged by the slot asked for after the last read, never by a late answer to an earlier one', async () => {
    const s = school()
    await startEditing()
    s.state.days = [FRI]
    const late: (() => void)[] = []
    s.state.slotReply = () => new Promise<Reply>((resolve) => { late.push(() => resolve(ok(alone(untouched, true)))) })
    await comeBack()
    await waitFor(() => expect(late).toHaveLength(1))
    s.state.slotReply = () => ok(alone(untouched, false))
    await comeBack()
    await expectHeld(HOLIDAY)
    await act(async () => late[0]!())
    await expectHeld(HOLIDAY)
  })

  it('leaves the list and the count to follow the timetable when nothing is being edited', async () => {
    const s = school()
    show(<Layout onLoggedOut={vi.fn()} />)
    expect(await screen.findByRole('link', { name: '审课 · 待审 2' })).toBeInTheDocument()
    s.state.other = { lessonId: 2, status: 'pending', title: '桥是怎么立起来的' }
    await comeBack()
    expect(await screen.findByRole('link', { name: '审课 · 待审 3' })).toBeInTheDocument()
    expect(screen.getByText('桥是怎么立起来的')).toBeInTheDocument()
  })
})

describe('words typed right after a save, before the timetable is read again', () => {
  // The two saves after which the page cannot put the lesson into its list by itself: it waits for the timetable.
  const saves: [string, (s: ReturnType<typeof school>, user: UserEvent) => Promise<(reply?: Reply) => Promise<void>>][] = [
    ['after midnight, on a page not read since', async (s, user) => {
      s.state.today = THU
      const settle = s.holdQueue()
      await user.click(saveButton())
      return settle
    }],
    ['answered only after the tab was left and come back to', async (s, user) => {
      let answer!: () => void
      s.state.saveReply = () => {
        s.save(MINE)
        return new Promise<Reply>((resolve) => { answer = () => resolve(ok(s.state.lesson)) })
      }
      await user.click(saveButton())
      await comeBack()
      expect(await screen.findByText(MINE, { selector: 'p' })).toBeInTheDocument()
      const settle = s.holdQueue()
      s.state.saveReply = undefined
      await act(async () => answer())
      return settle
    }],
  ]
  const reopen = async (user: UserEvent) => {
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    await user.click(box().getByRole('button', { name: '改字' }))
    expect(field()).toHaveValue(MINE)
    await retype(user, AGAIN)
  }

  describe.each(saves)('%s', (_, saved) => {
    it('stay when this read fails', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await reopen(user)
      await settle(lost)
      await expectHeld(UNREAD, AGAIN)
      await comeBack()
      await expectSavable(AGAIN)
    })

    it('stay when this read succeeds and the next one fails', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await reopen(user)
      await settle()
      await expectSavable(AGAIN)
      s.state.queueReply = () => lost
      await comeBack()
      await expectHeld(UNREAD, AGAIN)
    })

    it('stay when the box is opened only once the timetable is read, and a later read fails', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await settle()
      await reopen(user)
      s.state.queueReply = () => lost
      await comeBack()
      await expectHeld(UNREAD, AGAIN)
    })

    it('can be saved at once: the lesson just saved is not taken for someone else’s', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await reopen(user)
      await expectSavable(AGAIN)
      await user.click(saveButton())
      expect(await screen.findByRole('heading', { level: 2, name: AGAIN })).toBeInTheDocument()
      expect(s.saves().map((call) => call.body)).toEqual([
        { baseVersion: 1, part: { part: 'title' }, text: MINE },
        { baseVersion: 2, part: { part: 'title' }, text: AGAIN },
      ])
      await settle()
      expect(screen.getByRole('heading', { level: 2, name: AGAIN })).toBeInTheDocument()
    })

    it('are held as ever when this read says that the lesson changed since', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await reopen(user)
      s.elsewhere({ version: 3, title: '别人改的标题' })
      await settle()
      await expectHeld(CHANGED, AGAIN)
    })

    it('are given up for the lesson just saved, which stays until the read is there', async () => {
      const s = school()
      const user = await startEditing()
      const settle = await saved(s, user)
      await reopen(user)
      await user.click(box().getByRole('button', { name: '不改了' }))
      expect(screen.getByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(box().getByRole('button', { name: '改字' })).toHaveFocus()
      await settle()
      expect(screen.getByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(s.saves()).toHaveLength(1)
    })
  })

  it('can be none: a topic given to its day then reads the lesson again', async () => {
    const REMADE = '冬至为什么吃饺子'
    const s = school()
    const user = await startEditing()
    s.server.routes['GET api/topics'] = ok({ topics: [] })
    s.server.routes[`PUT api/topics/${THU}/primary`] = () => {
      s.elsewhere({ version: 3, topic: '冬至', title: REMADE, content: { ...lessonDetail().content, title: REMADE } })
      s.state.slot = { topic: '冬至' }
      return ok({ result: 'regenerating' })
    }
    await saves[1]![1](s, user)
    const settle = s.holdQueue()
    await user.click(screen.getByRole('button', { name: '给某一天指定题目' }))
    const dialog = within(await screen.findByRole('dialog', { name: '给某一天指定题目' }))
    await user.type(dialog.getByRole('textbox', { name: '题目' }), '冬至')
    await user.click(dialog.getByRole('button', { name: '指定这个题目' }))
    await user.click(await dialog.findByRole('button', { name: '按新题目重写' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await settle()
    expect(await screen.findByRole('heading', { level: 2, name: REMADE })).toBeInTheDocument()
    expect(screen.queryByText(/课文和课表版本不一致/)).not.toBeInTheDocument()
  })
})

describe('words typed while another change of the same teacher is answered', () => {
  it.each([['on the same day', WED], ['after midnight', THU]])('stay when the save of the lesson before is answered late, %s', async (_, today) => {
    const s = school()
    const user = await startEditing()
    let answer!: () => void
    s.state.saveReply = () => {
      s.save(MINE)
      return new Promise<Reply>((resolve) => { answer = () => resolve(ok({ ...s.state.lesson, schoolToday: today })) })
    }
    await user.click(saveButton())
    await user.click(screen.getByRole('button', { name: '初中部 待审' }))
    expect(await screen.findByRole('heading', { level: 2, name: NEXT })).toBeInTheDocument()
    await user.click(box().getByRole('button', { name: '改字' }))
    await retype(user, AGAIN)
    s.state.today = today
    await act(async () => answer())
    expect(await screen.findByText(MINE, { selector: 'p' })).toBeInTheDocument()
    await expectSavable(AGAIN)
    s.state.queueReply = () => lost
    await comeBack()
    await expectHeld(UNREAD, AGAIN)
  })

  it('stay, and can still be saved, after a red mark elsewhere in the lesson is called a false positive', async () => {
    const s = school()
    s.state.lesson = lessonDetail({ flags: [{ part: 'gist', index: 0, kind: 'word', rule: '叶' }] })
    s.state.slot = { status: 'flagged', flags: 1 }
    s.server.routes['POST api/lessons/1/false-positive'] = () => {
      s.elsewhere({ flags: [] })
      s.state.slot = {}
      return ok(s.state.lesson)
    }
    const user = await startEditing()
    await user.click(screen.getByRole('button', { name: '这是误伤' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '这是误伤' })).not.toBeInTheDocument())
    await expectSavable()
    await user.click(saveButton())
    expect(await screen.findByRole('heading', { level: 2, name: MINE })).toBeInTheDocument()
    expect(s.saves()[0]?.headers).toMatchObject({ 'x-admin-lesson-revision': '1' })
  })
})

describe('words typed for a lesson that can no longer change', () => {
  const cases: [string, string, (s: ReturnType<typeof school>) => void][] = [
    ['a class began it', LOCKED, (s) => { s.state.lesson = { ...s.state.lesson!, locked: true } }],
    ['its day became a holiday', HOLIDAY, (s) => {
      s.state.days = [FRI]
      s.state.slotReply = () => ok(alone(untouched, false))
    }],
    ['its day went by', PAST, (s) => { s.state.today = FRI; s.state.days = [FRI] }],
  ]

  it.each(cases)('stay when %s, with the reason, until the box is closed', async (name, reason, change) => {
    const s = school()
    const user = await startEditing()
    change(s)
    await comeBack()
    await expectHeld(reason)
    expect(box().queryByRole('button', { name: /读取/ })).not.toBeInTheDocument()

    await user.click(box().getByRole('button', { name: '不改了' }))
    if (name === 'a class began it') {
      expect(await screen.findByText(/这一天已经开课/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '改字' })).not.toBeInTheDocument()
    } else {
      // The day is not listed any more: on to the next lesson to review.
      expect(await screen.findByRole('heading', { level: 2, name: NEXT })).toHaveFocus()
      expect(screen.queryByRole('list', { name: '11 月 5 日（周四）' })).not.toBeInTheDocument()
    }
    expect(screen.queryByText(MINE)).not.toBeInTheDocument()
  })

  it.each([
    ['lesson_locked', 409, LOCKED, cases[0]![2]],
    ['not_a_lesson_day', 422, HOLIDAY, cases[1]![2]],
    ['stale_version', 409, PAST, cases[2]![2]],
  ])('stay when only saving finds it out (%s)', async (code, status, reason, change) => {
    const s = school()
    const user = await startEditing()
    change(s)
    s.state.saveReply = () => fail(status, code, '不能改。')
    await user.click(saveButton())
    await expectHeld(reason)
    expect(box().getByRole('status')).toHaveFocus()
    expect(s.reads('api/lessons/1')).toBe(1)
  })

  it('stay when only saving finds out that the lesson was taken back', async () => {
    const s = school()
    const user = await startEditing()
    s.state.lesson = null
    s.state.slot = { slotRevision: '1', topic: '冬至' }
    s.state.saveReply = () => fail(404, 'not_found', '没有编号 1 的课程')
    await user.click(saveButton())
    await expectHeld(CHANGED)
    expect(box().getByRole('status')).toHaveFocus()
    expect(screen.queryByText('没有编号 1 的课程')).not.toBeInTheDocument()
  })

  it('stay when not one lesson day is left, and the page is empty only once the box is closed', async () => {
    const s = school([THU])
    const user = await startEditing()
    cases[1]![2](s)
    s.state.days = []
    await comeBack()
    await expectHeld(HOLIDAY)
    await user.click(box().getByRole('button', { name: '不改了' }))
    expect(await screen.findByText(/接下来几天都不上课/)).toBeInTheDocument()
  })
})

describe('a topic given before its day became a holiday', () => {
  const TOPIC = { date: MON, division: 'primary' as const, topic: '冬至' }

  it('is taken away from 排课 when not one lesson day is left to list', async () => {
    window.history.replaceState(null, '', '/#/schedule')
    let topics = [TOPIC]
    const server = fakeServer({
      'GET api/lessons/queue': ok(lessonQueue([])),
      'GET api/clubs/poetry/plan': ok({ today: WED, days: [], cipai: [], bans: [] }),
      'GET api/topics': () => ok({ topics }),
      [`GET api/lessons/slot?date=${THU}&division=primary`]: ok(alone(queueSlot('primary', missing), false)),
      [`GET api/lessons/slot?date=${MON}&division=primary`]: ok({
        ...alone(queueSlot('primary', { ...missing, slotRevision: '1', topic: TOPIC.topic }), false), date: MON,
      }),
      [`PUT api/topics/${MON}/primary`]: () => {
        topics = []
        return ok({ result: 'stored' })
      },
    })
    const user = userEvent.setup()
    show(<Layout onLoggedOut={vi.fn()} />)
    const give = screen.getByRole('button', { name: '给某一天指定题目' })
    await waitFor(() => expect(give).toBeEnabled())
    await user.click(give)
    await user.click(await screen.findByRole('button', { name: '11/9 周一 小学部《冬至》' }))
    const cancel = await screen.findByRole('button', { name: '取消题目' })
    await waitFor(() => expect(cancel).toBeEnabled())
    await user.click(cancel)
    expect(await screen.findByText('已取消 11/9 周一 小学部的题目。')).toBeInTheDocument()
    expect(server.calls.filter((call) => call.method === 'PUT')).toMatchObject([
      { path: `api/topics/${MON}/primary`, body: { topic: null }, headers: { 'x-admin-lesson-revision': '1', 'x-admin-school-date': WED } },
    ])
    await user.click(give)
    expect(await screen.findByText('明天以后还没有指定题目。')).toBeInTheDocument()
  })
})
