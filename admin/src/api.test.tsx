import { describe, expect, it, vi } from 'vitest'
import { approve, compatibleQueue, editPart, getPrompt, getSession, lessonsToReview, paste, putTopic, slotPath, login, logout, onSessionEnded, request } from './api.js'
import { fail, fakeServer, lessonDetail, lessonQueue, ok, queueSlot } from './test-api.js'

describe('the api client', () => {
  it('sends the admin header and the cookie with every request, to paths under the page', async () => {
    const server = fakeServer({
      'GET api/session': ok({ expiresAt: '2026-11-04T12:00:00.000Z' }),
      'POST api/logout': ok({ ok: true }),
    })

    await getSession()
    await logout()

    expect(server.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET api/session', 'POST api/logout'])
    for (const call of server.calls) {
      expect(call.headers['x-requested-with']).toBe('admin')
      expect(call.credentials).toBe('same-origin')
    }
  })

  it('sends a body as JSON', async () => {
    const server = fakeServer({ 'POST api/login': ok({ expiresAt: '2026-11-04T12:00:00.000Z' }) })

    await login('admin', 'a long password', '123456')

    expect(server.calls[0]?.headers['content-type']).toBe('application/json')
    expect(server.calls[0]?.body).toEqual({ account: 'admin', password: 'a long password', code: '123456' })
  })

  it.each([409, 422, 503])('hands the server’s reason for a %i to the caller', async (status) => {
    fakeServer({ 'PUT api/lessons/7/parts': fail(status, 'stale_version', '这节课在别处改过了，刷新后再改。') })

    await expect(request('PUT', 'api/lessons/7/parts', { baseVersion: 1 })).rejects.toMatchObject({
      status,
      code: 'stale_version',
      message: '这节课在别处改过了，刷新后再改。',
    })
  })

  it('says in Chinese when the server cannot be reached', async () => {
    fakeServer({ 'GET api/session': { networkError: true } })

    await expect(getSession()).rejects.toMatchObject({ status: 0, message: '连不上服务器，检查网络后再试。' })
  })

  it('says so when the answer is not one of the server’s own', async () => {
    fakeServer({ 'GET api/session': { status: 502, raw: '<html>Bad Gateway</html>' } })

    await expect(getSession()).rejects.toMatchObject({
      status: 502,
      message: '服务器没有正常回应（502），稍后再试。',
    })
  })

  it('says so when a 200 answer is not JSON, instead of handing on nothing', async () => {
    fakeServer({ 'GET api/session': { status: 200, raw: '<html>Login to the proxy</html>' } })

    await expect(getSession()).rejects.toMatchObject({
      status: 200,
      code: 'bad_response',
      message: '服务器没有正常回应（200），稍后再试。',
    })
  })

  it('tells the app when the session has ended, but not when a login is refused', async () => {
    fakeServer({
      'GET api/stats/daily?days=7': fail(401, 'admin_login_required', '请先登录。'),
      'POST api/login': fail(401, 'admin_login_failed', '密码或验证码不对。'),
    })
    const ended = vi.fn()
    const stop = onSessionEnded(ended)

    await expect(login('admin', 'a long password', '123456')).rejects.toMatchObject({ message: '密码或验证码不对。' })
    expect(ended).not.toHaveBeenCalled()

    await expect(request('GET', 'api/stats/daily?days=7')).rejects.toMatchObject({ status: 401 })
    expect(ended).toHaveBeenCalledTimes(1)

    stop()
    await expect(request('GET', 'api/stats/daily?days=7')).rejects.toMatchObject({ status: 401 })
    expect(ended).toHaveBeenCalledTimes(1)
  })
})

describe('review conditions', () => {
  const date = '2026-11-05'
  const lookup = 'GET ' + slotPath(date, 'primary')
  const empty = { ...queueSlot('primary', { status: 'missing', lessonId: null, version: null }), date, aheadOfGeneration: true }

  it.each([{ slotRevision: '0' }, { approvedAt: null }, { division: 'junior' as const }, { version: 2 }])(
    'only accepts a contradictory approval after reading back the approved lesson (%j)', async mismatch => {
      const saved = lessonDetail({ slotRevision: '1', approvedAt: '2026-11-04T03:00:00Z' })
      const server = fakeServer({
        'POST api/lessons/1/approve': ok({ ...saved, ...mismatch }),
        [lookup]: ok({ ...queueSlot('primary', { slotRevision: '1', title: saved.title }), date, aheadOfGeneration: false }),
        'GET api/lessons/1': ok(saved),
      })
      await expect(approve(lessonDetail())).resolves.toEqual(saved)
      expect(server.calls.map(c => c.method)).toEqual(['POST', 'GET', 'GET'])
    },
  )

  it('rejects older or contradictory data and counts review tasks once per slot', () => {
    const flagged = queueSlot('junior', { status: 'flagged', flags: 3 })
    const queue = lessonQueue([{ date, aheadOfGeneration: true, divisions: [empty, flagged, queueSlot('senior')] }])
    expect(compatibleQueue(queue)).toBe(true)
    expect(lessonsToReview(queue)).toBe(1)
    expect(lessonsToReview({ ...queue, days: [...queue.days, ...queue.days] })).toBe(1)
    expect(compatibleQueue({ ...queue, slotLookup: undefined } as unknown as typeof queue)).toBe(false)
    for (const bad of [{ slotRevision: null }, { schoolToday: '2026-12-01' }, { lessonId: 5 }, { needsReview: true }]) {
      const malformed = structuredClone(queue)
      Object.assign(malformed.days[0]!.divisions[0]!, bad)
      expect(compatibleQueue(malformed)).toBe(false)
    }
  })

  it('uses the original school date and revision and reads back the slot before retrying a timeout', async () => {
    let writes = 0
    const server = fakeServer({
      'PUT api/topics/2026-11-05/primary': () => ++writes === 1 ? { networkError: true } : ok({ result: 'stored' }),
      [lookup]: ok(empty),
    })
    const send = () => putTopic(date, 'primary', '种子', empty)
    await expect(send()).rejects.toMatchObject({ code: 'network' })
    await expect(send()).resolves.toEqual({ result: 'stored' })
    expect(server.calls.map(c => c.method)).toEqual(['PUT', 'GET', 'PUT'])
    for (const c of server.calls.filter(c => c.method === 'PUT')) {
      expect(c.headers).toMatchObject({ 'x-admin-lesson-revision': '0', 'x-admin-school-date': '2026-11-04' })
    }
  })

  it('does not report success for a malformed topic response or a different lesson', async () => {
    const server = fakeServer({
      'PUT api/topics/2026-11-05/primary': ok({}),
      'POST api/lessons/paste': ok(lessonDetail({ division: 'junior', slotRevision: '1' })),
      [lookup]: ok(empty),
    })
    await expect(putTopic(date, 'primary', '种子', empty)).rejects.toMatchObject({ code: 'network' })
    await expect(paste({ kind: 'generate', date, division: 'primary', stamp: empty }, '{}')).rejects.toMatchObject({ code: 'network' })
    expect(server.calls.map(c => c.method)).toEqual(['PUT', 'GET', 'POST', 'GET'])
  })

  it('checks the saved body after a lost response and never replays a different edit', async () => {
    const before = lessonDetail()
    const after = lessonDetail({ version: 2, slotRevision: '1' })
    after.content.segments[0]!.text = '新讲稿'
    const server = fakeServer({
      'PUT api/lessons/1/parts': { networkError: true },
      [lookup]: ok({ ...queueSlot('primary', { status: 'pending', needsReview: true, title: after.title, version: 2,
        slotRevision: '1' }), date, aheadOfGeneration: false }),
      'GET api/lessons/1': ok(after),
    })
    const save = (text: string) => editPart(before, { part: 'segment', index: 0 }, text)
    await expect(save('新讲稿')).resolves.toEqual(after)
    expect(server.calls.map(c => c.method)).toEqual(['PUT', 'GET', 'GET'])
    await expect(save('另一份')).rejects.toMatchObject({ code: 'stale_version' })
    expect(server.calls.filter(c => c.method === 'PUT')).toHaveLength(2)
  })

  it('confirms a text edit saved over midnight after a lost response, and no other write', async () => {
    const before = { ...lessonDetail(), slotRevision: '4' }
    const path = slotPath(before.date, before.division)
    const nextDay = { schoolToday: before.date, slotRevision: '5' }
    const saved = { ...before, ...nextDay, version: 2, content: { ...before.content, title: '改过的标题' } }
    const server = fakeServer({
      'PUT api/lessons/1/parts': { networkError: true },
      'POST api/lessons/1/approve': { networkError: true },
      [`GET ${path}`]: ok({
        ...queueSlot('primary', { ...nextDay, status: 'pending', version: 2, title: '改过的标题', needsReview: true }),
        date: before.date, aheadOfGeneration: false, lessonDay: true,
      }),
      'GET api/lessons/1': ok(saved),
    })
    await expect(editPart(before, { part: 'title' }, '改过的标题')).resolves.toMatchObject({ version: 2, ...nextDay })
    // Another title, or the next revision but one, is not this save.
    await expect(editPart(before, { part: 'title' }, '别的标题')).rejects.toMatchObject({ code: 'stale_version', unconfirmed: true })
    await expect(editPart({ ...before, slotRevision: '3' }, { part: 'title' }, '改过的标题')).rejects.toMatchObject({ code: 'stale_version' })
    await expect(approve(before)).rejects.toMatchObject({ code: 'stale_version' })

    // A topic taken away with nothing changed but the day: the slot as it was is a day late, not there to try again.
    server.routes[`GET ${path}`] = ok({
      ...queueSlot('primary', { status: 'missing', lessonId: null, version: null, topic: '冬至', schoolToday: before.date, slotRevision: '4', needsReview: true }),
      date: before.date, aheadOfGeneration: false, lessonDay: true,
    })
    server.routes[`PUT api/topics/${before.date}/primary`] = { networkError: true }
    await expect(putTopic(before.date, 'primary', null, before)).rejects.toMatchObject({ code: 'stale_version' })
  })

  it('never pairs a copied prompt with a later revision and clears it when access is revoked', async () => {
    const target = { date, division: 'primary', kind: 'generate', stamp: empty } as const
    const server = fakeServer({
      'GET api/prompts?kind=generate&date=2026-11-05&division=primary': ok({ ...empty, text: '示例', reviewSources: '1:1' }),
      [lookup]: fail(403, 'admin_forbidden', '无权限'),
      'POST api/lessons/paste': ok(lessonDetail({ slotRevision: '2' })),
    })
    await getPrompt(target)
    const changed = { ...target, stamp: { ...empty, slotRevision: '1' } }
    await expect(paste(changed, '{}')).rejects.toMatchObject({ code: 'stale_version' })
    expect(server.calls).toHaveLength(1)
    const ended = vi.fn()
    const stop = onSessionEnded(ended)
    await expect(request('GET', slotPath(date, 'primary'))).rejects.toMatchObject({ status: 403 })
    expect(ended).toHaveBeenCalledOnce()
    stop()
    await paste(changed, '{}')
    expect(server.calls.at(-1)?.body).not.toHaveProperty('reviewSources')
  })
})
