import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import { ObserverCurrent, ObserverError, ObserverFrame } from '../../src/protocol/registration/observer.js'
import { buildRegistrationApp } from '../../src/registration/app.js'
import { editionAt, editionJob, publishEdition, renewEdition } from '../../src/registration/observer-editions.js'
import { siteOriginsOf } from '../../src/shared/parent-site.js'
import { hashSecret } from '../../src/shared/secrets.js'
import { setSwitch } from '../../src/shared/switches.js'
import { buildTestApp, exampleModerator } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'

const NOW = Date.parse('2026-12-17T00:00:00+08:00')
const DAY_MS = 86_400_000
type Entered = Extract<Static<typeof ObserverCurrent>, { access: string }>
type Reveal = Extract<Static<typeof ObserverFrame>, { phase: 'reveal' }>

let t: Awaited<ReturnType<typeof buildTestApp>>
beforeEach(async () => {
  t = await buildTestApp()
  t.clock.set(new Date(NOW))
})
afterEach(async () => {
  await t.destroy()
})

interface Drawing {
  word: string
  aliases?: string[]
  /** How long before now it was revealed; null when it is not. */
  revealed?: number | null
  drawn?: Date
  date?: string
  removed?: boolean
}
let drawn = 0
/** A public drawing by a student of its own, drawn a few days ago and revealed an hour ago unless said. */
async function draw({ word, aliases = [], revealed = 3_600_000, drawn: at = new Date(NOW - 3 * DAY_MS), date = '2026-12-14', removed }: Drawing) {
  const { id: studentId } = await insertStudent(t.db, { status: 'active', aiName: `作者${++drawn}` })
  const { id } = await t.db.insertInto('artPictures').values({
    studentId, word, aliases: JSON.stringify(aliases), category: '用品', pixels: (drawn * 4099).toString(16).padStart(6, '0').repeat(256),
    date, createdAt: at, revealedAt: revealed === null ? null : new Date(NOW - revealed),
    ...(removed && { removedAt: new Date(NOW - 1000), removedBy: 'ops', removedReason: '不合适' }),
  }).returning('id').executeTakeFirstOrThrow()
  return id
}
const takeDown = (id: number) => t.db.updateTable('artPictures')
  .set({ removedAt: t.clock.now(), removedBy: 'ops', removedReason: '不合适' }).where('id', '=', id).execute()
const putBack = (id: number) => t.db.updateTable('artPictures')
  .set({ removedAt: null, removedBy: null, removedReason: null }).where('id', '=', id).execute()
const artClub = (on: boolean) => setSwitch(t.db, 'clubArt', on, t.clock.now())

type App = Pick<typeof t.app, 'inject'>
async function get(path: string, access?: string, app: App = t.app) {
  const response = await app.inject({ url: '/v1/observer/' + path, headers: access ? { 'x-observer-access': access } : {} })
  expect(response.headers['cache-control']).toBe('private, no-store')
  expect(response.headers['vary']).toBe('Origin')
  const schema = response.statusCode === 200 ? (path.startsWith('frame') ? ObserverFrame : ObserverCurrent) : ObserverError
  expect(Value.Check(schema, response.json()), response.body).toBe(true)
  return response
}
const codeOf = async (response: ReturnType<typeof get>) => {
  const { statusCode, json } = await response
  return [statusCode, json().error?.code]
}
async function enter(app: App = t.app) {
  const response = await get('current?format=2', undefined, app)
  expect(response.statusCode, response.body).toBe(200)
  const index: Entered = response.json()
  const query = `?format=2&episodeId=${index.episodeId}&revision=${index.revision}`
  return {
    index, query, body: response.body,
    frame: (at: number | string) => get(`frame${query}&atMs=${at}`, index.access, app),
    resume: () => get('current' + query, index.access, app),
  }
}
const deps = () => ({ db: t.db, config: t.config, clock: t.clock })
const editions = async () => (await t.db.selectFrom('observerEditions').select('id').execute()).length

test('an edition gives each drawing 13 seconds, and the answer in its last four only', async () => {
  // Ids that nothing else in an answer can be taken for.
  await sql`alter sequence art_pictures_id_seq restart 700001`.execute(t.db)
  await sql`alter sequence students_id_seq restart 800001`.execute(t.db)
  await draw({ word: '茶杯', aliases: ['杯子'] })
  await draw({ word: '水壶', aliases: ['Kettle'], revealed: 60_000 })
  expect(await publishEdition(deps())).toBe(true)
  const { index, body, frame, resume } = await enter()
  const segments = (from: number) => [
    { phase: 'look', startMs: from, endMs: from + 3000 },
    { phase: 'question', startMs: from + 3000, endMs: from + 9000 },
    { phase: 'reveal', startMs: from + 9000, endMs: from + 13000 },
  ]
  expect(index).toEqual({
    schemaVersion: 2, status: 'ready', serverNow: NOW, episodeId: expect.any(String), revision: expect.any(String),
    access: expect.any(String), windowEndsAt: NOW + 180_000, durationMs: 26_000,
    groups: [0, 13_000].map((from) => ({ groupId: expect.any(String), startMs: from, endMs: from + 13_000, segments: segments(from) })),
  })
  const { access, ...rest } = index
  expect((await resume()).json()).toEqual(rest)
  expect(access).not.toBe(index.revision)

  const early: string[] = [body, (await resume()).body]
  for (const [at, phase, from, until] of [
    [0, 'look', 0, 3000], [2999, 'look', 0, 3000], [3000, 'question', 3000, 9000], [8999, 'question', 3000, 9000],
    [9000, 'reveal', 9000, 13_000], [12_999, 'reveal', 9000, 13_000], [13_000, 'look', 13_000, 16_000],
    [21_999, 'question', 16_000, 22_000], [22_000, 'reveal', 22_000, 26_000], [25_999, 'reveal', 22_000, 26_000],
  ] as const) {
    const response = await frame(at)
    expect(response.json()).toMatchObject({
      schemaVersion: 2, episodeId: index.episodeId, revision: index.revision, serverNow: NOW, validUntil: NOW + 2000,
      renewAfterMs: 1000, groupId: index.groups[at < 13_000 ? 0 : 1]!.groupId, phase, atMs: at, startMs: from, endMs: until,
      createdOn: '2026-12-14', eventAt: NOW - (at < 13_000 ? 60_000 : 3_600_000),
    })
    if (phase !== 'reveal') early.push(response.body)
    else expect(response.json().answer).toBe(at < 13_000 ? '水壶' : '茶杯')
  }
  // The latest reveal is played first. Nothing before a reveal has a word, another name for it, or whose it is.
  const ids = await t.db.selectFrom('artPictures').select(['id', 'studentId']).execute()
  for (const text of early) {
    expect(text).not.toMatch(/茶杯|杯子|水壶|kettle|作者|answer|pictureId|studentId|author/i)
    for (const { id, studentId } of ids) expect(text).not.toMatch(new RegExp(`${id}|${studentId}`))
  }
  // A part looks the same each time it is renewed.
  const first = (await frame(9000)).json() as Reveal
  t.clock.advance(1000)
  expect((await frame(9000)).json()).toEqual({ ...first, serverNow: NOW + 1000, validUntil: NOW + 3000 })
})

test.each([0, 1, 2, 3])('with %i drawings to choose from, at most two are played', async (count) => {
  const words = ['茶杯', '水壶', '雨伞']
  for (let i = 0; i < count; i++) await draw({ word: words[i]!, revealed: (count - i) * 60_000 })
  expect(await publishEdition(deps())).toBe(count > 0)
  if (count === 0) {
    expect((await get('current?format=2')).json()).toEqual({
      schemaVersion: 2, status: 'no_program', reason: 'no_eligible_material', serverNow: NOW })
    return
  }
  const { index, frame } = await enter()
  expect(index.groups).toHaveLength(Math.min(count, 2))
  expect(index.durationMs).toBe(13_000 * Math.min(count, 2))
  expect((await frame(9000)).json().answer).toBe(words[count - 1])
  if (count > 1) expect((await frame(22_000)).json().answer).toBe(words[count - 2])
})

const UNFIT: [string, Drawing][] = [
  ['not revealed', { word: '水壶', revealed: null }],
  ['revealed later', { word: '水壶', revealed: -1000 }],
  ['taken down', { word: '水壶', removed: true }],
  ['of a day that does not fit when it was drawn', { word: '水壶', date: '2026-12-01' }],
  ['drawn after it was revealed', { word: '水壶', drawn: new Date(NOW - 60_000), date: '2026-12-16' }],
  ['with the same answer', { word: ' 茶 杯。' }],
  ['with another name in common', { word: '马克杯', aliases: ['杯 子'] }],
  ['whose answer is in what is said', { word: '画' }],
  ['whose other name is in what is said', { word: '谜题', aliases: ['答案'] }],
]
test.each(UNFIT)('a drawing %s is left out, and does not keep out one that fits', async (_why, unfit) => {
  await draw({ word: '茶杯', aliases: ['杯子'], revealed: 60_000 })
  await draw({ revealed: 120_000, ...unfit })
  await publishEdition(deps())
  const alone = await enter()
  expect(alone.index.durationMs).toBe(13_000)
  expect((await alone.frame(9000)).json().answer).toBe('茶杯')
  await draw({ word: '雨伞', revealed: 180_000 })
  await publishEdition(deps())
  const { index, frame } = await enter()
  expect(index.durationMs).toBe(26_000)
  expect((await frame(22_000)).json().answer).toBe('雨伞')
})

test('only unfit drawings are no programme, and only the latest sixty are looked through', async () => {
  for (const [, unfit] of UNFIT.slice(0, 5)) await draw(unfit)
  expect(await publishEdition(deps())).toBe(false)
  expect((await get('current?format=2')).json().status).toBe('no_program')
  await draw({ word: '茶杯', revealed: 10_000_000 })
  // Two of those above were looked through as well.
  for (let i = 0; i < 57; i++) await draw({ word: '画', revealed: 1_000_000 + i })
  expect(await publishEdition(deps())).toBe(true)
  await draw({ word: '画', revealed: 1_000_057 })
  expect(await publishEdition(deps())).toBe(false)
})

test('a new edition is made with under 90 seconds left, and the old one goes on to its own end', async () => {
  await draw({ word: '茶杯' })
  await draw({ word: '水壶' })
  await renewEdition(deps())
  const old = await enter()
  t.clock.advance(90_000)
  await renewEdition(deps())
  expect((await enter()).index.episodeId).toBe(old.index.episodeId)
  t.clock.advance(1)
  await renewEdition(deps())
  const next = await enter()
  expect(next.index.windowEndsAt).toBe(NOW + 270_001)
  // Nothing ties the two together.
  const opaque = ({ index }: typeof old) => [index.episodeId, index.revision, index.access, ...index.groups.map((g) => g.groupId)]
  expect(new Set([...opaque(old), ...opaque(next)]).size).toBe(10)
  // Each keeps to its own: one's token does not open the other.
  expect(await codeOf(get(`current${old.query}`, next.index.access))).toEqual([410, 'EPISODE_EXPIRED'])

  t.clock.set(new Date(NOW + 179_000))
  expect((await old.resume()).json()).toMatchObject({ episodeId: old.index.episodeId, windowEndsAt: NOW + 180_000 })
  expect((await old.frame(9000)).json()).toMatchObject({ validUntil: NOW + 180_000, renewAfterMs: 500 })
  t.clock.set(new Date(NOW + 180_000))
  for (const cleared of [false, true]) {
    if (cleared) await renewEdition(deps())
    expect(await codeOf(old.resume())).toEqual([410, 'EPISODE_EXPIRED'])
    expect(await codeOf(old.frame(9000))).toEqual([410, 'EPISODE_EXPIRED'])
    expect((await next.frame(9000)).statusCode).toBe(200)
  }
  expect(await t.db.selectFrom('observerEditions').select('episodeId').execute()).toEqual([{ episodeId: next.index.episodeId }])
})

test('the end of the edition comes before the end of a group, and a group ends on its own', async () => {
  await draw({ word: '茶杯' })
  await draw({ word: '水壶' })
  await publishEdition(deps(), 60_000, [10_000])
  const { index, frame, resume } = await enter()
  t.clock.set(new Date(NOW + 9000))
  expect((await frame(0)).json()).toMatchObject({ validUntil: NOW + 10_000, renewAfterMs: 500 })
  expect((await frame(13_000)).json()).toMatchObject({ validUntil: NOW + 11_000, renewAfterMs: 1000 })
  t.clock.set(new Date(NOW + 10_000))
  const gone = await frame(9000)
  expect(gone.statusCode).toBe(410)
  expect(gone.json()).toEqual({ error: { code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000, nextMs: 13_000 } })
  // Only the place of a group still open is listed, and it has not moved.
  expect((await resume()).json()).toMatchObject({ durationMs: 26_000, groups: [index.groups[1]] })
  t.clock.set(new Date(NOW + 60_000))
  for (const at of [0, 13_000]) expect(await codeOf(frame(at))).toEqual([410, 'EPISODE_EXPIRED'])
})

// Each asks for a part while it may still be shown, and time passes before the answer is sent.
const over = { code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000 }
test.each([
  ['the group is over', { group: [10_000], asked: 9000, passes: 1000 }, 410, { ...over, nextMs: 13_000 }],
  ['the group and the two seconds are over', { group: [10_000], asked: 9000, passes: 5000 }, 410, { ...over, nextMs: 13_000 }],
  ['a millisecond is left', { group: [10_000], asked: 9000, passes: 999 }, 200, undefined],
  ['only the two seconds are over', { group: [10_000], asked: 5000, passes: 2000 }, 503, { code: 'POLICY_UNKNOWN' }],
  ['the edition is over, and the group with it', { group: [], asked: 59_500, passes: 500 }, 410, { code: 'EPISODE_EXPIRED' }],
  ['the edition is over, and the group was before', { group: [59_900], asked: 59_500, passes: 500 }, 410, { code: 'EPISODE_EXPIRED' }],
  ['the last group is over', { at: 22_000, group: [60_000, 10_000], asked: 9000, passes: 1000 }, 410,
    { ...over, startMs: 13_000, endMs: 26_000, nextMs: null }],
  ['the next group is over too', { group: [10_000, 9500], asked: 9000, passes: 1000 }, 410, { ...over, nextMs: null }],
  ['the group is over and the next was taken down', { group: [10_000], asked: 9000, passes: 1000, removed: true }, 410, { ...over, nextMs: null }],
] as [string, { at?: number; group: number[]; asked: number; passes: number; removed?: boolean }, number, object | undefined][])(
  'by the time an answer is sent %s', async (_what, { at = 9000, group, asked, passes, removed }, status, error) => {
    const next = await draw({ word: '茶杯' })
    await draw({ word: '水壶', revealed: 60_000 })
    await publishEdition(deps(), 60_000, group)
    let pass = 0
    const app = buildRegistrationApp({
      db: t.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          t.clock.advance(pass)
          pass = 0
          return result
        },
      }),
      config: t.config, clock: t.clock, mailer: t.mailer, maintenance: t.maintenance, schoolRules: t.schoolRules,
      moderator: exampleModerator(), trustProxy: false,
    })
    try {
      const { frame } = await enter(app)
      if (removed) await takeDown(next)
      t.clock.set(new Date(NOW + asked))
      expect((await frame(at)).statusCode).toBe(200)
      pass = passes
      const answer = await frame(at)
      expect(t.clock.now().getTime()).toBe(NOW + asked + passes)
      expect(answer.statusCode).toBe(status)
      if (error) expect(answer.json()).toEqual({ error })
      else expect(answer.json()).toMatchObject({ answer: '水壶', validUntil: NOW + group[0]! })
    } finally {
      await app.close()
    }
  })

test('a drawing taken down is gone from every edition for good, and says where to go on', async () => {
  const last = await draw({ word: '茶杯' })
  const first = await draw({ word: '水壶', revealed: 60_000 })
  await publishEdition(deps())
  const { frame, resume, index } = await enter()
  await takeDown(first)
  for (const at of [0, 3000, 9000, 12_999]) {
    const gone = await frame(at)
    expect(gone.statusCode).toBe(410)
    expect(gone.json()).toEqual({ error: { code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000, nextMs: 13_000 } })
  }
  // The other is all there is now: it is played in its own place, and no edition is made just to move it.
  for (let i = 0; i < 3; i++) {
    expect((await enter()).index).toMatchObject({ episodeId: index.episodeId, groups: [index.groups[1]] })
    await renewEdition(deps())
  }
  expect(await editions()).toBe(1)
  await putBack(first)
  expect(await codeOf(frame(0))).toEqual([410, 'CONTENT_UNAVAILABLE'])
  await takeDown(last)
  expect((await frame(0)).json().error.nextMs).toBeNull()
  expect((await frame(13_000)).json().error).toEqual({ code: 'CONTENT_UNAVAILABLE', startMs: 13_000, endMs: 26_000, nextMs: null })
  expect((await resume()).json()).toMatchObject({ status: 'ready', groups: [], durationMs: 26_000 })
  // The drawing put back is as public as before, in an edition of its own.
  expect(await codeOf(get('current?format=2'))).toEqual([503, 'PROGRAM_PENDING'])
  await renewEdition(deps())
  const next = await enter()
  expect(next.index.durationMs).toBe(13_000)
  expect((await next.frame(9000)).json().answer).toBe('水壶')
  expect(await codeOf(frame(0))).toEqual([410, 'CONTENT_UNAVAILABLE'])
  // With none left there is nothing to wait for.
  await takeDown(first)
  for (let i = 0; i < 2; i++) {
    expect((await get('current?format=2')).json().status).toBe('no_program')
    await renewEdition(deps())
  }
  expect(await editions()).toBe(2)
})

test.each([1, 2])('with %i of four drawings taken down, whoever comes in next is shown two of the others', async (count) => {
  const words = ['茶杯', '水壶', '雨伞', '台灯']
  const ids: number[] = []
  for (const [i, word] of words.entries()) ids.push(await draw({ word, revealed: (i + 1) * 60_000 }))
  await renewEdition(deps())
  const old = await enter()
  for (const id of ids.slice(0, count)) await takeDown(id)
  // Neither an empty programme nor half of one, however long the next takes.
  expect(await codeOf(get('current?format=2'))).toEqual([503, 'PROGRAM_PENDING'])
  await renewEdition(deps())
  const next = await enter()
  expect(next.index).toMatchObject({ windowEndsAt: NOW + 180_000, durationMs: 26_000 })
  expect(next.index.groups).toHaveLength(2)
  expect((await next.frame(9000)).json().answer).toBe(words[count])
  expect((await next.frame(22_000)).json().answer).toBe(words[count + 1])
  // Made once. Who was watching stays with what is left of theirs.
  await renewEdition(deps())
  expect((await enter()).index.episodeId).toBe(next.index.episodeId)
  expect((await old.resume()).json()).toMatchObject({ episodeId: old.index.episodeId, groups: old.index.groups.slice(count) })
  expect(await codeOf(old.frame(0))).toEqual([410, 'CONTENT_UNAVAILABLE'])
})

test('a second drawing revealed during an edition of one is in the next, made at once', async () => {
  await draw({ word: '茶杯' })
  await renewEdition(deps())
  const old = await enter()
  await draw({ word: '水壶', revealed: 0 })
  // Nothing was withdrawn, so the edition is as good as before until then.
  expect((await enter()).index.episodeId).toBe(old.index.episodeId)
  await renewEdition(deps())
  const next = await enter()
  expect(next.index.durationMs).toBe(26_000)
  expect((await next.frame(9000)).json().answer).toBe('水壶')
  expect((await old.frame(9000)).json().answer).toBe('茶杯')
})

test('closing the art club withdraws the editions going on, and opening it again does not bring them back', async () => {
  await draw({ word: '茶杯' })
  await artClub(false)
  await artClub(true)
  await publishEdition(deps())
  const { frame } = await enter()
  expect((await frame(0)).statusCode).toBe(200)
  await artClub(false)
  const gone = { error: { code: 'CONTENT_UNAVAILABLE', startMs: 0, endMs: 13_000, nextMs: null } }
  expect((await frame(0)).json()).toEqual(gone)
  for (let i = 0; i < 2; i++) {
    expect((await get('current?format=2')).json().status).toBe('no_program')
    await renewEdition(deps())
  }
  // At the same moment by the school's clock, too.
  await artClub(true)
  expect((await frame(0)).json()).toEqual(gone)
  expect(await codeOf(get('current?format=2'))).toEqual([503, 'PROGRAM_PENDING'])
  await renewEdition(deps())
  expect((await (await enter()).frame(9000)).json().answer).toBe('茶杯')
  expect((await frame(0)).json()).toEqual(gone)
})

test('a club closed while an edition is being made withdraws it', async () => {
  await draw({ word: '茶杯' })
  let results = 0
  const db = t.db.withPlugin({
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      // Right after the first read (the lock comes before it), which fixes what the edition is made from.
      if (++results === 2) {
        await artClub(false)
        await artClub(true)
      }
      return result
    },
  })
  expect(await publishEdition({ ...deps(), db })).toBe(true)
  // Open again by now, so there is a drawing to show, but not in this edition.
  expect(await codeOf(get('current?format=2'))).toEqual([503, 'PROGRAM_PENDING'])
  await renewEdition(deps())
  expect((await (await enter()).frame(9000)).json().answer).toBe('茶杯')
})

test('each request that cannot be answered says why', async () => {
  const entry = 'current?format=2'
  await draw({ word: '茶杯' })
  expect(await codeOf(get(entry))).toEqual([503, 'PROGRAM_PENDING'])
  await publishEdition(deps())
  const { index, query, frame } = await enter()
  const { access } = index
  // The format first, whatever else is wrong.
  for (const path of ['current', 'current?format=1', 'current?format=2&format=2', 'current?format=&supportsLegend=1',
    'frame', `frame${query.replace('format=2&', '')}&atMs=-1`]) {
    expect(await codeOf(get(path, access)), path).toEqual([406, 'UNSUPPORTED_FORMAT'])
  }
  for (const at of [-1, 13_000, '1.5', '1e2', '', '0x1', '5&atMs=0', '5&supportsLegend=1', '9'.repeat(400)]) {
    expect(await codeOf(frame(at)), String(at)).toEqual([400, 'INVALID_POSITION'])
  }
  expect(await codeOf(get('frame' + query, access))).toEqual([400, 'INVALID_POSITION'])
  expect(await codeOf(get(entry + '&supportsLegend=1'))).toEqual([400, 'INVALID_POSITION'])
  for (const [path, token] of [
    [entry, access], ['current' + query, undefined], ['current' + query, randomUUID()], [`${entry}&episodeId=${index.episodeId}`, access],
    [`${entry}&episodeId=${randomUUID()}&revision=${index.revision}`, access], [`${entry}&episodeId=x&revision=${index.revision}`, access],
    [`frame${query}&atMs=0`, undefined],
  ] as const) {
    expect(await codeOf(get(path, token)), path).toEqual([410, 'EPISODE_EXPIRED'])
  }
  expect(await codeOf(get(`${entry}&episodeId=${index.episodeId}&revision=${randomUUID()}`, access))).toEqual([409, 'REVISION_CHANGED'])
  expect((await t.app.inject({ url: '/v1/observer/canvas-validity' + query, headers: { 'x-observer-access': access } })).statusCode).toBe(404)
  expect((await t.app.inject({ method: 'HEAD', url: '/v1/observer/' + entry })).statusCode).toBe(404)

  // What cannot be read is never taken for an empty programme or a withdrawal.
  await sql`update observer_editions set groups = '[]'`.execute(t.db)
  expect(await codeOf(get(entry))).toEqual([503, 'PROGRAM_UNAVAILABLE'])
  expect(await codeOf(frame(0))).toEqual([503, 'POLICY_UNKNOWN'])
  expect(await codeOf(get('current' + query, access))).toEqual([503, 'POLICY_UNKNOWN'])
})

test('the school makes the editions itself: ready for the first visitor, and a failure is not an empty programme', async () => {
  await draw({ word: '茶杯' })
  let away = false
  const errors = vi.fn()
  const db = t.db.withPlugin({
    transformQuery: ({ node }) => {
      if (away) throw new Error('away')
      return node
    },
    transformResult: async ({ result }) => result,
  })
  const job = editionJob({ ...deps(), db }, errors)
  const app = buildRegistrationApp({
    db: t.db, config: t.config, clock: t.clock, mailer: t.mailer, maintenance: t.maintenance, schoolRules: t.schoolRules,
    moderator: exampleModerator(), trustProxy: false, observerEditions: job,
  })
  try {
    await app.ready()
    const { index } = await enter(app)
    // Wait for the job, not by repeatedly entering: the request limit uses real time, not the school's clock.
    t.clock.advance(100_000)
    await vi.waitFor(async () => {
      expect((await editionAt(t.db, t.clock.now().getTime()))?.endsAt).toBe(NOW + 280_000)
    }, { timeout: 5000 })
    expect((await enter(app)).index.windowEndsAt).toBe(NOW + 280_000)
    expect(index.windowEndsAt).toBe(NOW + 180_000)
    away = true
    t.clock.advance(200_000)
    await vi.waitFor(() => expect(job.failed()).toBe(true), { timeout: 5000 })
    expect(await codeOf(get('current?format=2', undefined, app))).toEqual([503, 'PROGRAM_BUILD_FAILED'])
    await new Promise((resolve) => setTimeout(resolve, 2200))
    expect(errors).toHaveBeenCalledTimes(1)
    away = false
    await vi.waitFor(() => expect(job.failed()).toBe(false), { timeout: 5000 })
    expect((await enter(app)).index.windowEndsAt).toBe(NOW + 480_000)
  } finally {
    await app.close()
  }
})

test('advancing the school clock does not refill the real-minute allowance for current', async () => {
  const current = () => get('current?format=2')
  for (let i = 1; i <= 60; i++) expect((await current()).statusCode, String(i)).toBe(200)
  t.clock.advance(300_000)
  const limited = await current()
  expect([limited.statusCode, limited.json()]).toEqual([429, { error: { code: 'RATE_LIMITED' } }])
  expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
})

test('an edition that cannot be made up for says so, and no drawing at all is still no programme', async () => {
  const app = buildRegistrationApp({
    db: t.db, config: t.config, clock: t.clock, mailer: t.mailer, maintenance: t.maintenance, schoolRules: t.schoolRules,
    moderator: exampleModerator(), trustProxy: false,
    observerEditions: { start: async () => {}, stop: async () => {}, failed: () => true },
  })
  try {
    const ids = [await draw({ word: '茶杯' }), await draw({ word: '水壶' }), await draw({ word: '雨伞' })]
    await publishEdition(deps())
    await enter(app)
    await takeDown(ids[2]!)
    expect(await codeOf(get('current?format=2', undefined, app))).toEqual([503, 'PROGRAM_BUILD_FAILED'])
    // Down to one, which the edition still has.
    await takeDown(ids[0]!)
    expect((await enter(app)).index.groups).toHaveLength(1)
    await takeDown(ids[1]!)
    expect((await get('current?format=2', undefined, app)).json().status).toBe('no_program')
  } finally {
    await app.close()
  }
})

test('preflights and credentials never sign in or touch a parent session', async () => {
  await draw({ word: '茶杯' })
  await publishEdition(deps())
  const { index, query } = await enter()
  const token = randomUUID()
  const prior = new Date(NOW - DAY_MS)
  await t.db.insertInto('parentSessions').values({
    tokenHash: hashSecret(token), email: 'sample@example.invalid', createdAt: prior, lastUsedAt: prior, expiresAt: new Date(NOW + DAY_MS),
  }).execute()
  const origin = siteOriginsOf(t.config)[0]!
  for (const url of ['/v1/observer/current?format=2', `/v1/observer/frame${query}&atMs=0`]) {
    const preflight = await t.app.inject({ method: 'OPTIONS', url, headers: { origin,
      'access-control-request-method': 'GET', 'access-control-request-headers': 'x-observer-access' } })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers).toMatchObject({
      'access-control-allow-origin': origin, 'access-control-allow-headers': 'X-Observer-Access',
      'access-control-allow-methods': 'GET', 'access-control-max-age': '600', 'cache-control': 'private, no-store', vary: 'Origin',
    })
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined()
    const foreign = await t.app.inject({ url, headers: { origin: 'https://example.invalid', 'x-observer-access': index.access } })
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined()
    for (const headers of [{ cookie: 'sfb_parent=' + token }, { authorization: 'Bearer ' + token }]) {
      const refused = await t.app.inject({ url, headers: { ...headers, 'x-observer-access': index.access } })
      expect([refused.statusCode, refused.json().error.code]).toEqual([410, 'EPISODE_EXPIRED'])
      expect(refused.headers['set-cookie']).toBeUndefined()
    }
  }
  expect(await t.db.selectFrom('parentSessions').select('lastUsedAt').execute()).toEqual([{ lastUsedAt: prior }])
})

/** A page playing the whole edition: each part has one address, asked again as told, its preflight kept for ten minutes. */
async function watch(app: App, remoteAddress: string, startsAt: number) {
  const count = { current: 1, frame: 0, preflight: 0, limited: 0 }
  const seen = new Set<string>()
  const index: Entered = (await app.inject({ url: '/v1/observer/current?format=2', remoteAddress })).json()
  const headers = { origin: siteOriginsOf(t.config)[0]!, 'x-observer-access': index.access }
  const plan: { at: number; url: string }[] = []
  for (const { segments } of index.groups) {
    for (const { startMs, endMs } of segments) {
      const url = `/v1/observer/frame?format=2&episodeId=${index.episodeId}&revision=${index.revision}&atMs=${startMs}`
      for (let at = startMs; at < endMs; at += 1000) plan.push({ at: startsAt + at, url })
    }
  }
  return { count, plan, async ask(url: string) {
    if (!seen.has(url)) {
      seen.add(url)
      count.frame++
      count.preflight++
      if ((await app.inject({ method: 'OPTIONS', url, remoteAddress, headers })).statusCode === 429) count.limited++
    }
    count.frame++
    if ((await app.inject({ url, remoteAddress, headers })).statusCode === 429) count.limited++
  } }
}

// Measured in a browser, with the website's own page, it is about 36.
test('renewing on the second takes 32 requests for a whole edition, and sixteen visitors behind one address fit the limit', async () => {
  await draw({ word: '茶杯' })
  await draw({ word: '水壶' })
  await publishEdition(deps())
  const timer = vi.spyOn(Date, 'now').mockImplementation(() => t.clock.now().getTime())
  try {
    const visitors = []
    for (let i = 0; i < 16; i++) visitors.push(await watch(t.app, '192.0.2.1', NOW + i * 60))
    const steps = visitors.flatMap((visitor) => visitor.plan.map((step) => ({ ...step, visitor }))).sort((a, b) => a.at - b.at)
    for (const { at, url, visitor } of steps) {
      t.clock.set(new Date(at))
      await visitor.ask(url)
    }
    for (const { count } of visitors) expect(count).toEqual({ current: 1, frame: 32, preflight: 6, limited: 0 })
    // Preflights count too: 512 are used, so the 601st request in the 30 seconds is the first refused.
    const { index, query } = await enter()
    const url = `/v1/observer/frame${query}&atMs=0`
    const send = (method: 'GET' | 'OPTIONS', remoteAddress: string) => t.app.inject({ method, url, remoteAddress,
      headers: { 'x-observer-access': index.access, 'x-forwarded-for': randomUUID() } })
    for (let i = 513; i <= 600; i++) expect((await send(i % 2 ? 'OPTIONS' : 'GET', '192.0.2.1')).statusCode, String(i)).toBeLessThan(300)
    const limited = await send('GET', '192.0.2.1')
    expect([limited.statusCode, limited.json()]).toEqual([429, { error: { code: 'RATE_LIMITED' } }])
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    expect((await send('OPTIONS', '192.0.2.1')).statusCode).toBe(429)
    expect((await send('GET', '192.0.2.2')).statusCode).toBe(200)
    expect((await t.app.inject({ url: '/v1/school-calendar', remoteAddress: '192.0.2.1' })).statusCode).toBe(200)
  } finally {
    timer.mockRestore()
  }
})

test.each([['current', 60], ['frame', 600]] as const)('addresses of one IPv6 network share the limit of %s', async (route, max) => {
  await draw({ word: '茶杯' })
  await publishEdition(deps())
  const { index, query } = await enter()
  const url = '/v1/observer/' + (route === 'frame' ? `frame${query}&atMs=0` : 'current?format=2')
  const headers = route === 'frame' ? { 'x-observer-access': index.access } : {}
  const ask = async (remoteAddress: string, method: 'GET' | 'OPTIONS' = 'GET') =>
    (await t.app.inject({ method, url, remoteAddress, headers })).statusCode
  const from = (host: number) => `2001:db8:0:1:${host.toString(16)}::${host.toString(16)}`
  for (let i = 1; i <= max; i++) expect(await ask(from(i), i % 2 ? 'GET' : 'OPTIONS'), String(i)).toBeLessThan(300)
  for (let i = max + 1; i <= max + 3; i++) expect(await ask(from(i))).toBe(429)
  expect(await ask('2001:db8:0:2::1')).toBe(200)
  expect(await ask('192.0.2.1')).toBe(200)
})

test('nothing about a request is left in the logs', async () => {
  let logs = ''
  await draw({ word: '茶杯' })
  await publishEdition(deps())
  const app = buildRegistrationApp({
    db: t.db, config: { ...t.config, httpRateLimitPerMinute: 2 }, clock: t.clock, mailer: t.mailer, maintenance: t.maintenance,
    schoolRules: t.schoolRules, moderator: exampleModerator(), trustProxy: false,
    logger: { level: 'trace', stream: { write: (chunk: string) => { logs += chunk } } },
  })
  try {
    const { index, frame, resume } = await enter(app)
    expect((await frame(11_111)).statusCode).toBe(200)
    expect((await frame(-1)).statusCode).toBe(400)
    expect((await resume()).statusCode).toBe(200)
    expect((await resume()).statusCode).toBe(429)
    await app.inject({ url: '/v1/observer/missing?token=privateQuery', headers: { 'x-observer-access': 'privateHeader' } })
    expect(logs).not.toMatch(/127\.0\.0\.1|observer|11111|privateQuery|privateHeader/i)
    for (const secret of [index.access, index.revision, index.episodeId]) expect(logs).not.toContain(secret)
    await app.inject('/v1/school-calendar')
    expect(logs).toContain('/v1/school-calendar')
  } finally {
    await app.close()
  }
})
