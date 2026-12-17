import { describe, expect, test } from 'vitest'
import { loadSchoolConfig, type SchoolConfig } from '../../src/shared/config.js'
import { classBusy, runClassBusy } from '../../src/tools/class-busy.js'

const base = loadSchoolConfig('config/school.example.json')
const withBreak = (): SchoolConfig => ({
  ...base,
  calendar: { ...base.calendar, breaks: [{ from: '2026-11-09', reopensOn: '2026-11-16', name: '假期' }] },
})

// 2026-11-10 is a Tuesday; the school's clock is UTC+8, so 10:00 there is 02:00 UTC.
const at = (hhmm: string, date = '2026-11-10') => new Date(`${date}T${hhmm}:00+08:00`)
// The example config spreads the classes' steps, their closes too, over 2 seconds after the timetable.
const STAGGER_MS = 2000
const later = (d: Date, ms: number) => new Date(d.getTime() + ms)

describe('classBusy', () => {
  test('is free well before a class opens (20 minutes)', () => {
    expect(classBusy(base, at('09:40'))).toEqual({ busy: false })
  })
  test('is busy 10 minutes before a class opens, and says when it is free', () => {
    const r = classBusy(base, at('09:50'))
    expect(r.busy).toBe(true)
    // Dismissal at minute 30, plus the closing grace of one minute, plus the window of the classes' closes.
    if (r.busy) expect(r.freeAt).toEqual(later(at('10:31'), STAGGER_MS))
  })
  test('is busy during class', () => {
    expect(classBusy(base, at('10:12')).busy).toBe(true)
    expect(classBusy(base, at('20:29')).busy).toBe(true)
  })
  test('is free after class ends', () => {
    expect(classBusy(base, at('10:45'))).toEqual({ busy: false })
    expect(classBusy(base, at('23:00'))).toEqual({ busy: false })
  })
  test('is free all day on a day of break', () => {
    const config = withBreak()
    expect(classBusy(config, at('10:10'))).toEqual({ busy: false })
    expect(classBusy(config, at('09:50', '2026-11-10'))).toEqual({ busy: false })
  })
  test('on a weekend with study halls the school is busy too; without them it is free', () => {
    expect(classBusy(base, at('10:10', '2026-11-14')).busy).toBe(true)
    const noWeekend = { ...base, lesson: { ...base.lesson, weekendStudy: false } }
    expect(classBusy(noWeekend, at('10:10', '2026-11-14'))).toEqual({ busy: false })
  })
  test('joins windows that run into each other', () => {
    const config = {
      ...base,
      slots: { ...base.slots, afternoon: { label: '下午班', start: '10:40', end: '11:10' } },
    }
    const r = classBusy(config, at('10:20'))
    expect(r.busy).toBe(true)
    if (r.busy) expect(r.freeAt).toEqual(later(at('11:11'), STAGGER_MS))
  })
})

describe('runClassBusy', () => {
  const live = (n: number, hhmm = '21:30'): typeof fetch => async () => {
    const students = Array.from({ length: n }, (_, i) => ({ name: `学生${i}` }))
    return Response.json({ generatedAt: at(hhmm).toISOString(), square: { open: true, students } })
  }
  const asked: string[] = []
  const run = async (hhmm: string, fetchFn: typeof fetch = live(0, hhmm), env: Record<string, string> = {}, probe = 'club-live-v1') => {
    const lines: string[] = []
    const spy: typeof fetch = async (input, init) => {
      asked.push(String(input))
      return fetchFn(input, init)
    }
    const out = { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) }
    const code = await runClassBusy(
      { SCHOOL_CONFIG: 'config/school.example.json', ...env }, { now: () => at(hhmm) }, out, spy, 'class', probe,
    )
    return { code, lines }
  }
  test('exits 0 when free and 3 with the earliest free time when busy', async () => {
    expect((await run('12:00')).code).toBe(0)
    const busy = await run('10:05')
    expect(busy.code).toBe(3)
    expect(busy.lines.join('\n')).toContain('11月10日 10:31')
  })
  test('with no class, is busy while anyone is on the square, and says how many but not who', async () => {
    asked.length = 0
    const r = await run('21:30', live(2))
    expect(r.code).toBe(3)
    expect(r.lines).toEqual(['现在没有课，但广场上还有 2 人，等广场空了再重启上课服务'])
    expect(r.lines.join('\n')).not.toContain('学生')
    expect(asked).toEqual(['http://club:8082/v1/club/live'])
  })
  test('for the club service alone, only the square counts, even during a class', async () => {
    const lines: string[] = []
    const out = { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) }
    const env = { SCHOOL_CONFIG: 'config/school.example.json' }
    expect(await runClassBusy(env, { now: () => at('10:05') }, out, live(0, '10:05'), 'square')).toBe(0)
    expect(await runClassBusy(env, { now: () => at('10:05') }, out, live(3, '10:05'), 'square')).toBe(3)
    expect(lines).toEqual(['广场上没人，可以重启课外服务', '广场上还有 3 人，等广场空了再重启课外服务'])
  })
  test('with no class and nobody on the square, exits 0', async () => {
    const r = await run('21:30', live(0))
    expect(r.code).toBe(0)
    expect(r.lines).toEqual(['现在没有课，广场上也没人，可以重启上课服务'])
  })
  test('stops on an unreadable square, including when the old class stub still reports zero', async () => {
    const down: typeof fetch = async () => {
      throw new TypeError('fetch failed')
    }
    const failing: typeof fetch = async () => new Response('{}', { status: 503 })
    const odd: typeof fetch = async () => new Response('{"square":{}}', { status: 200 })
    const stub: typeof fetch = async (url) => String(url).endsWith('/v1/class/live') ? live(0)(url) : down(url)
    for (const f of [down, failing, odd, stub]) {
      const r = await run('21:30', f)
      expect(r.code).toBe(1)
    }
  })
  test('uses only the selected source on a mixed deployment', async () => {
    const versions = { CLUB_SERVICE_URL: 'http://127.0.0.1:9998' }
    asked.length = 0
    expect((await run('21:30', live(0), versions)).code).toBe(0)
    expect(asked).toEqual(['http://127.0.0.1:9998/v1/club/live'])
    asked.length = 0
    expect((await run('10:05', live(5))).code).toBe(3)
    expect(asked).toEqual([])
  })
  test('ignores the public list when the running club has a dedicated counter', async () => {
    const env = { SQUARE_COUNT_URL: 'http://club:8092', SQUARE_COUNT_TOKEN: 'test-only' }
    const count = (n: number, age = 0, version = 1): typeof fetch => async (_url, init) => {
      if (new Headers(init?.headers).get('authorization') !== 'Bearer test-only') return new Response(null, { status: 401 })
      return Response.json({ version, sampledAt: later(at('21:30'), -age).toISOString(), count: n })
    }
    asked.length = 0
    expect((await run('21:30', count(0), env, 'count-v1')).code).toBe(0)
    expect((await run('21:30', count(2), env, 'count-v1')).code).toBe(3)
    for (const f of [count(0, 5001), count(0, -1001), count(-1), count(0.5), count(0, 0, 2), live(0)]) {
      expect((await run('21:30', f, env, 'count-v1')).code).toBe(1)
    }
    expect(new Set(asked)).toEqual(new Set(['http://club:8092/internal/v1/square-count']))
    asked.length = 0
    expect((await run('21:30', count(0), {}, 'count-v1')).code).toBe(1)
    expect((await run('21:30', live(0), env, 'unknown')).code).toBe(1)
    expect(asked).toEqual([])
  })
  test('a verified fresh install still waits for a class window and never needs a club endpoint', async () => {
    asked.length = 0
    expect((await run('10:05', live(0), {}, 'fresh')).code).toBe(3)
    expect((await run('21:30', live(0), {}, 'fresh')).code).toBe(0)
    expect(asked).toEqual([])
  })
  test('a stale cached club response cannot clear a restart', async () => {
    const stale = async () => Response.json({ generatedAt: at('21:29').toISOString(), square: { students: [] } })
    expect((await run('21:30', stale)).code).toBe(1)
  })
  test('exits 1 when the config cannot be read', async () => {
    const lines: string[] = []
    const code = await runClassBusy({ SCHOOL_CONFIG: 'nope.json' }, { now: () => at('10:00') }, { log: () => {}, error: (m) => lines.push(m) })
    expect(code).toBe(1)
  })
})
