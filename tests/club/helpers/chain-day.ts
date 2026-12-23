import { bankOf, jueju, poetryClub, type Pupil } from './poetry-club.js'

// Two days of the chain as the students of one kind of client play them, and every reply they get.

/**
 * What the client sends with a line besides `poemId`, `index` and `text`:
 * - `plain`: nothing, as plugins that ask for the topic right before each line do;
 * - `hinted`: `X-School-Hints: 1`, and the `date` and `topic` of the chain it read last, as the hints say;
 * - `dated`: the `date` it read, and `makeup`, as a plugin that makes up lines does.
 */
export type ChainClient = 'plain' | 'hinted' | 'dated'
export const CHAIN_CLIENTS: readonly ChainClient[] = ['plain', 'hinted', 'dated']

export interface Reply {
  step: string
  url: string
  status: number
  body: unknown
}

const BANK = bankOf(jueju('冬夜'), { topic: '江南', chars: null, form: 'ci', cipai: '忆江南', lineChars: [3, 5, 7, 7, 5] })
/** Lines of each length, none twice. */
const TEXTS: Record<number, string[]> = {
  3: ['江南好', '江南忆'],
  5: ['寒灯照窗纱', '夜雪落空山', '炉火温旧酒', '孤鸿过远川', '同窗话三更', '风景旧曾谙', '能不忆江南'],
  7: ['日出江花红胜火', '春来江水绿如蓝', '一夜北风吹雪急', '半窗明月照书灯'],
}

export async function chainDays(client: ChainClient): Promise<Reply[]> {
  const c = await poetryClub({ bank: BANK, start: '2026-12-22T12:00:00' })
  try {
    const replies: Reply[] = []
    const texts = structuredClone(TEXTS)
    const headers: Record<string, string> = client === 'hinted' ? { 'x-school-hints': '1' } : {}
    let read: { date: string; topic: string; lineChars: number[]; poem: { id: number } | null } | undefined

    const note = (step: string, url: string, res: { statusCode: number; json<T>(): T }) => {
      replies.push({ step, url, status: res.statusCode, body: res.json() })
      return res
    }
    const get = async (step: string, url: string, s?: Pupil) => note(step, url, await c.call('GET', url, s?.key, undefined, s === undefined ? {} : headers))
    const look = async (step: string, s: Pupil) => {
      const res = await get(step, '/v1/me/clubs/poetry/chain', s)
      if (res.statusCode === 200) read = res.json()
    }
    const write = async (step: string, s: Pupil, poemId: number | null, index: number, text: string) => {
      const more = client === 'plain' ? {} : client === 'hinted' ? { date: read!.date, topic: read!.topic } : { date: read!.date, makeup: true }
      const url = '/v1/me/clubs/poetry/chain/lines'
      return note(step, url, await c.call('POST', url, s.key, { poemId, index, text, ...more }, headers))
    }
    const next = (index: number) => texts[read!.lineChars[index - 1]!]!.shift()!

    const names = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛']
    const s: Pupil[] = []
    for (const n of names) s.push(await c.member({ ownerName: `阿${n}`, aiName: `小${n}` }))
    const outsider = await c.pupil({ ownerName: '阿外', aiName: '小外' })
    const suspended = await c.member({ ownerName: '阿停', aiName: '小停' })
    await c.db.updateTable('students').set({ status: 'suspended' }).where('id', '=', suspended.id).execute()
    await c.db.updateTable('students').set({ liveAnonymous: true }).where('id', '=', s[1]!.id).execute()

    for (const day of ['2026-12-22', '2026-12-23']) {
      c.at(`${day}T12:00:00`)
      await look(`${day} read, nothing written`, s[0]!)
      const chars = read!.lineChars
      await write('a line too long', s[0]!, null, 1, '寒灯照窗纱夜雪落空山')
      await write('not Han characters', s[0]!, null, 1, 'abcde')
      if (chars[0] === 5) await write('a blocked line', s[0]!, null, 1, '示例违禁词')
      const first = next(1)
      const start = await write('start a poem', s[0]!, null, 1, first)
      const poemId = start.json<{ poem: { id: number } }>().poem.id
      c.clock.advance(60_000)
      await look('read, one line written', s[1]!)
      await write('start another while one is open', s[1]!, null, 1, texts[chars[0]!]![0]!)
      await write('a line written already', s[1]!, poemId, 1, texts[chars[0]!]![0]!)
      await write('a line past the next', s[1]!, poemId, 3, texts[chars[2]!]![0]!)
      await write('a line past the end', s[1]!, poemId, 9, '寒灯照窗纱')
      await write('no such poem', s[1]!, 999, 2, texts[chars[1]!]![0]!)
      if (chars[1] === chars[0]) await write('the same line again', s[1]!, poemId, 2, first)
      await write('not a member', outsider, poemId, 2, texts[chars[1]!]![0]!)
      await write('suspended', suspended, poemId, 2, texts[chars[1]!]![0]!)
      await write('the second line', s[1]!, poemId, 2, next(2))
      await write('the first line sent again', s[0]!, poemId, 1, first)
      await write('a second line in a day', s[0]!, poemId, 3, texts[chars[2]!]![0]!)
      for (let i = 3; i < chars.length; i++) {
        c.clock.advance(60_000)
        await write(`line ${i}`, s[i - 1]!, poemId, i, next(i))
      }
      // The first day's poem is finished and a second begun; the second day's is left unfinished.
      if (day === '2026-12-22') {
        c.clock.advance(60_000)
        await write('the last line', s[6]!, poemId, chars.length, next(chars.length))
        await look('read, one finished', s[7]!)
        await write('start the second poem', s[7]!, null, 1, texts[chars[0]!]!.shift() ?? '江南忆')
      }
      await get('my poems', '/v1/me/clubs/poetry/chain/poems', s[0]!)
      await get('the poems of the past', '/v1/clubs/poetry/chain/poems')
      await get('a poem of the past', `/v1/clubs/poetry/chain/poems/${poemId}`)
      await get('the poems of the day by likes', `/v1/clubs/poetry/chain/poems?date=2026-12-22&sort=likes`)
      await get('the chain in public', '/v1/clubs/poetry/chain')
      await get('Poemle', '/v1/me/clubs/poetry/poemle', s[0]!)
      const guess = '/v1/me/clubs/poetry/poemle/guesses'
      note('a guess', guess, await c.call('POST', guess, s[0]!.key, { guess: '黄河入海流白日依山尽', attempt: 1, date: day }, headers))
      note('solved', guess, await c.call('POST', guess, s[0]!.key, { guess: '白日依山尽黄河入海流', attempt: 2, date: day }, headers))
      await get('the activities', '/v1/me/activities', s[2]!)
      c.at(`${day}T23:45:00`)
      await get('read at night', '/v1/me/clubs/poetry/chain', s[0]!)
      await write('write at night', s[0]!, null, 1, '寒灯照窗纱')
      if (day === '2026-12-22' && client === 'plain') {
        // The half poem of yesterday, by a client that says no day.
        c.at('2026-12-23T08:00:00')
        const half = await c.db.selectFrom('chainPoems').select(['id', 'lineChars']).where('completedAt', 'is', null).executeTakeFirstOrThrow()
        await write('the half poem of yesterday', s[0]!, half.id, 2, '夜雪落空山')
      }
    }
    return replies
  } finally {
    await c.close()
  }
}
