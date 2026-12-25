import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as nap } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { sql } from 'kysely'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { createPictureReader } from '../../src/registration/portrait-reader.js'
import { buildTestApp } from '../helpers/app.js'
import { insertStudent } from '../helpers/factories.js'
import { anyPicture, goodPng, handIn, keptOf, outcome, setPortraitsOpen, signIn, SITE } from '../helpers/portraits.js'

// A parent's picture coming in over a real connection, as slowly as the test likes.

let t: Awaited<ReturnType<typeof buildTestApp>>
afterEach(() => t.destroy())

async function start(overrides: Parameters<typeof buildTestApp>[0] = {}) {
  t = await buildTestApp({ pictures: anyPicture(), config: { codeRouteRateLimitPerMinute: 100, httpRateLimitPerMinute: 10_000 }, ...overrides })
  await setPortraitsOpen(t.db, true)
  await t.app.listen({ port: 0, host: '127.0.0.1' })
  return parent('mum@example.com')
}

/** Five parents: one more than are taken in at once. */
async function five() {
  const parents: Awaited<ReturnType<typeof parent>>[] = []
  // One after the other: the code to sign in with is that of the last mail.
  for (const n of [1, 2, 3, 4, 5]) parents.push(await parent(`parent${n}@example.com`))
  return parents
}

/** A parent signed in, and their student. */
async function parent(email: string) {
  const { id } = await insertStudent(t.db, { email, status: 'active', createdAt: new Date('2026-10-01T12:00:00+08:00') })
  return { id, cookie: await signIn(t, email) }
}

/** A picture on its way: `length` promised, or none, and what comes of it. */
function upload(id: number, cookie: string, length?: number) {
  const { port } = t.app.server.address() as AddressInfo
  const req = request({
    port,
    host: '127.0.0.1',
    method: 'POST',
    path: `/v1/parent/students/${id}/portraits?key=${randomUUID()}&agreed=true`,
    headers: { origin: SITE, cookie, 'content-type': 'application/octet-stream', ...(length !== undefined && { 'content-length': length }) },
  })
  const answer = new Promise<{ res: IncomingMessage; code: string | undefined }>((resolve, reject) => {
    req.on('error', reject)
    req.on('response', (res) => {
      let body = ''
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => resolve({ res, code: JSON.parse(body).error?.code }))
    })
  })
  // Looked at only by the tests that wait for it.
  answer.catch(() => undefined)
  return { req, answer }
}

const receiving = () => t.app.inject('/healthz').then(() => nap(150))

describe('a picture on its way', () => {
  test('that has not all come in time is told so, on a connection that is closed; nothing is kept or counted', async () => {
    const { id, cookie } = await start({ receivePictureMs: 400 })
    const { req, answer } = upload(id, cookie, 1000)
    req.write(Buffer.alloc(100))
    const { res, code } = await answer
    expect([res.statusCode, code]).toEqual([408, 'portrait_slow'])
    expect(res.headers).toMatchObject({ connection: 'close', 'access-control-allow-origin': SITE })
    await expect.poll(() => req.socket?.destroyed).toBe(true)
    expect(await keptOf(t.db, id)).toEqual([])
    // The parent's turn is free again.
    expect(outcome(await handIn(t.app, cookie, id))).toEqual([201])
  })

  test('begun at 23:59 and all there after midnight counts for the new day', async () => {
    const { id, cookie } = await start()
    t.clock.set(new Date('2026-11-02T23:59:00+08:00'))
    for (let i = 0; i < 5; i++) expect(outcome(await handIn(t.app, cookie, id))).toEqual([201])
    expect(outcome(await handIn(t.app, cookie, id))).toEqual([429, 'portrait_daily_limit'])
    const { req, answer } = upload(id, cookie, 8)
    req.write('half')
    await receiving()
    t.clock.set(new Date('2026-11-03T00:00:05+08:00'))
    req.end('more')
    expect((await answer).res.statusCode).toBe(201)
    const last = await t.db.selectFrom('portraits').select(['receivedAt', 'receivedOn']).orderBy('id', 'desc').executeTakeFirstOrThrow()
    expect(last).toEqual({ receivedAt: new Date('2026-11-03T00:00:05+08:00'), receivedOn: '2026-11-03' })
  })

  test('that came before midnight counts for that day, however long it is looked at', async () => {
    let look: () => void = () => undefined
    const looked = new Promise<void>((resolve) => (look = resolve))
    const slow = { ...anyPicture(), read: async (file: Buffer) => (await looked, anyPicture().read(file)) }
    const { id, cookie } = await start({ pictures: slow })
    t.clock.set(new Date('2026-11-02T23:59:59+08:00'))
    const res = handIn(t.app, cookie, id)
    await nap(200)
    t.clock.set(new Date('2026-11-03T00:00:10+08:00'))
    look()
    expect(outcome(await res)).toEqual([201])
    expect((await t.db.selectFrom('portraits').select('receivedOn').executeTakeFirstOrThrow()).receivedOn).toBe('2026-11-02')
  })

  test('longer than 5 MB is refused, whether it says so first or not', async () => {
    const { id, cookie } = await start()
    const promised = upload(id, cookie, 5 * 1024 * 1024 + 1)
    promised.req.flushHeaders()
    expect(await promised.answer).toMatchObject({ code: 'payload_too_large', res: { statusCode: 413 } })
    // Sent in pieces, without a length.
    const { req, answer } = upload(id, cookie)
    req.on('error', () => undefined)
    for (let i = 0; i < 81; i++) {
      req.write(Buffer.alloc(64 * 1024))
      await nap(1)
    }
    expect(await answer).toMatchObject({ code: 'payload_too_large', res: { statusCode: 413 } })
    expect(await keptOf(t.db, id)).toEqual([])
    expect(outcome(await handIn(t.app, cookie, id))).toEqual([201])
  })

  test('that breaks off leaves nothing, and the parent may try again', async () => {
    const { id, cookie } = await start()
    const { req } = upload(id, cookie, 1000)
    req.write(Buffer.alloc(100))
    await receiving()
    expect(outcome(await handIn(t.app, cookie, id))).toEqual([503, 'portrait_busy'])
    req.destroy()
    await expect.poll(async () => outcome(await handIn(t.app, cookie, id))).toEqual([201])
    expect(await keptOf(t.db, id)).toHaveLength(1)
  })

  test.each([0, 2, 5, 20, 100])('that breaks off %i ms after its beginning holds up nobody: neither its parent nor another', async (ms) => {
    await start()
    const parents = await five()
    await Promise.all(
      parents.slice(0, 4).map(async ({ id, cookie }) => {
        const { req } = upload(id, cookie, 1000)
        req.write('abc')
        await once(req, 'socket').then(([socket]) => (socket.connecting ? once(socket, 'connect') : undefined))
        await nap(ms)
        req.destroy()
      }),
    )
    for (const { id, cookie } of [...parents].reverse()) {
      await expect.poll(async () => outcome(await handIn(t.app, cookie, id)), { timeout: 2000 }).toEqual([201])
    }
  })

  test('that breaks off while its student is looked up holds up nobody', async () => {
    await start()
    const parents = await five()
    // Nothing is read of the students until every one of the four has gone.
    const gone: Promise<unknown>[] = []
    t.app.server.on('request', (request: IncomingMessage) => gone.push(new Promise((resolve) => request.on('close', resolve))))
    await t.db.transaction().execute(async (trx) => {
      await sql`lock table students in access exclusive mode`.execute(trx)
      const sent = parents.slice(0, 4).map(({ id, cookie }) => upload(id, cookie, 1000).req)
      for (const req of sent) req.write('abc')
      await expect.poll(() => gone.length).toBe(4)
      await nap(200)
      for (const req of sent) req.destroy()
      await Promise.all(gone)
    })
    for (const { id, cookie } of [...parents].reverse()) {
      await expect.poll(async () => outcome(await handIn(t.app, cookie, id)), { timeout: 2000 }).toEqual([201])
    }
  })

  test('does not hold up a stop of the service: its page is told to try again', async () => {
    const { id, cookie } = await start()
    const { req, answer } = upload(id, cookie, 1000)
    req.write(Buffer.alloc(100))
    await receiving()
    const from = performance.now()
    const closed = t.app.close()
    expect(await answer).toMatchObject({ code: 'portrait_busy', res: { statusCode: 503 } })
    await closed
    expect(performance.now() - from).toBeLessThan(5000)
  })
})

describe('the school goes on, and takes the next picture, when the program that reads one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portrait-upload-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test.each([
    ['runs out of memory', 'const hold = []; for (;;) hold.push(new Array(1e6).fill(hold.length))'],
    ['hangs', 'setInterval(() => {}, 1000)'],
    ['crashes', 'process.abort()'],
  ])('%s', async (name, source) => {
    const program = join(dir, `${name.replaceAll(' ', '-')}.mjs`)
    writeFileSync(program, source)
    const good = createPictureReader()
    const bad = createPictureReader({ worker: pathToFileURL(program), workMs: name === 'hangs' ? 1000 : 15_000 })
    let reader = bad
    const { id, cookie } = await start({ pictures: { read: (file) => reader.read(file), close: () => (good.close(), bad.close()) } })
    const file = await goodPng()
    let answered = false
    const sent = handIn(t.app, cookie, id, { file }).finally(() => (answered = true))
    let asked = 0
    while (!answered) {
      expect((await t.app.inject('/healthz')).statusCode).toBe(200)
      asked++
      await nap(20)
    }
    expect(asked).toBeGreaterThan(0)
    expect(outcome(await sent)).toEqual([503, 'portrait_busy'])
    expect(await keptOf(t.db, id)).toEqual([])
    reader = good
    expect(outcome(await handIn(t.app, cookie, id, { file }))).toEqual([201])
    expect((await t.app.inject('/healthz')).statusCode).toBe(200)
  })
})
