import { readFileSync } from 'node:fs'
import type { Static } from 'typebox'
import { describe, expect, test } from 'vitest'
import type { ActivityList } from '../../src/protocol/activities.js'
import { CHAIN_CLIENTS, chainDays, type Reply } from './helpers/chain-day.js'

// The chain of the day, before and after lines could be made up in the poems of other days: two days of it, as three
// kinds of clients play them, get the very replies recorded with the version before (tests/fixtures/chain-day-replies.json,
// with a client that sends nothing new). What may differ is named here, and nothing else does.

const LINES = '/v1/me/clubs/poetry/chain/lines'
const CHAIN = '/v1/me/clubs/poetry/chain'
const before = JSON.parse(readFileSync(new URL('../fixtures/chain-day-replies.json', import.meta.url), 'utf8')) as {
  hints: Record<string, string>
  replies: Reply[]
}

/** The shared activities list now describes standing football strategies. Keep the recorded replies intact. */
function withStandingStrategyCopy(reply: Reply): Reply {
  if (reply.url !== '/v1/me/activities' || reply.status !== 200) return reply
  const body = structuredClone(reply.body) as Static<typeof ActivityList>
  const football = body.activities.find((a) => a.id === 'football')!
  const submit = football.routes.find((r) => r.method === 'POST' && r.path === '/v1/me/clubs/football/strategy')!
  const oldRule = '策略什么时候都能交（可以改），交的是下一个比赛日的；21:00 截止后全校社员一起两两配对'
  expect(football.description).toContain(oldRule)
  expect(submit.what).toBe('交下一个比赛日的策略，或者改掉已经交的')
  football.description = football.description.replace(
    oldRule,
    '策略交一次就能持续参赛。每场用截止前最近一次交成功的适用策略，没交过就不参赛。仍在读且是社员才会参赛。21:00 截止后全校参赛者一起两两配对',
  )
  submit.what = '交一份从下个比赛日起沿用的策略，或更新已有策略'
  return { ...reply, body }
}

/** The lists and poems of the past say of each line when it was made up: null on all of these. Taken out. */
function withoutMadeUp(reply: Reply): Reply {
  if (!reply.url.includes('/chain/poems') || reply.status !== 200) return reply
  const body = structuredClone(reply.body) as { poems?: { lines: Record<string, unknown>[] }[]; lines?: Record<string, unknown>[] }
  for (const poem of body.poems ?? [body as { lines: Record<string, unknown>[] }]) {
    for (const line of poem.lines) {
      expect(line).toHaveProperty('madeUpOn', null)
      delete line.madeUpOn
    }
  }
  return { ...reply, body }
}

describe('two days of the chain get the replies of the version before', () => {
  test.concurrent.each(CHAIN_CLIENTS)('a client that is %s', async (client) => {
    // `madeUpOn` is in no reply of the day itself: compared as they are, below.
    const replies = (await chainDays(client)).map(withoutMadeUp)
    // Nothing told to a client of the day, its hints and errors too, speaks of making up lines or names its routes.
    expect(JSON.stringify(replies)).not.toMatch(/makeup|unfinished|补/)
    const expected = before.replies
      .filter((r) => client === 'plain' || r.step !== 'the half poem of yesterday')
      .map(withStandingStrategyCopy)

    if (client !== 'hinted') {
      expect(replies).toEqual(expected)
      return
    }
    const hints: Record<string, Set<string>> = {}
    const plain = replies.map((r) => {
      const { hints: text, ...body } = r.body as { hints?: string }
      if (text !== undefined) (hints[r.url] ??= new Set()).add(text)
      return { ...r, body }
    })
    expect(plain).toEqual(expected.map((r) => ({ ...r, body: Object.fromEntries(Object.entries(r.body as object).filter(([k]) => k !== 'hints')) })))
    // The chain's hints ask for the date and the topic now, to be copied from the reply; the rest is as it was.
    const added = [', "date": 这次回复里的 date, "topic": 这次回复里的 topic', '，date 和 topic 照抄这次回复里的']
    for (const [url, texts] of Object.entries(hints)) {
      if (before.hints[url] === undefined) continue
      for (const text of texts) {
        if (url === CHAIN || url === LINES) for (const words of added) expect(text).toContain(words)
        expect(added.reduce((t, words) => t.replace(words, ''), text), url).toBe(before.hints[url])
      }
    }
    expect(Object.keys(hints)).toEqual(expect.arrayContaining(Object.keys(before.hints)))
  })
})
