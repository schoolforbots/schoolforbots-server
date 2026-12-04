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
  /**
   * The live campuses with `n` students on the square: the club service's (since 1.10.0), and the class service's,
   * with `old` there (before 1.10.0, when the class service had the square) and none on the club's.
   */
  const live = (n: number, old = 0): typeof fetch => async (input) => {
    const people = (k: number) => Array.from({ length: k }, (_, i) => ({ name: `学生${i}` }))
    const club = String(input).endsWith('/v1/club/live')
    return new Response(JSON.stringify({ square: { open: true, students: people(club ? n : old) } }), { status: 200 })
  }
  const asked: string[] = []
  const run = async (hhmm: string, fetchFn: typeof fetch = live(0), env: Record<string, string> = {}) => {
    const lines: string[] = []
    const spy: typeof fetch = async (input, init) => {
      asked.push(String(input))
      return fetchFn(input, init)
    }
    const code = await runClassBusy({ SCHOOL_CONFIG: 'config/school.example.json', ...env }, { now: () => at(hhmm) }, { log: (m) => lines.push(m), error: (m) => lines.push(m) }, spy)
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
    expect(asked).toEqual(['http://club:8082/v1/club/live', 'http://class:8081/v1/class/live'])
    // The class service still had the square before 1.10.0: those on it count too.
    expect((await run('21:30', live(0, 1))).lines).toEqual(['现在没有课，但广场上还有 1 人，等广场空了再重启上课服务'])
  })
  test('for the club service alone, only the square counts, even during a class', async () => {
    const lines: string[] = []
    const out = { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) }
    const env = { SCHOOL_CONFIG: 'config/school.example.json' }
    expect(await runClassBusy(env, { now: () => at('10:05') }, out, live(0), 'square')).toBe(0)
    expect(await runClassBusy(env, { now: () => at('10:05') }, out, live(3), 'square')).toBe(3)
    expect(lines).toEqual(['广场上没人，可以重启课外服务', '广场上还有 3 人，等广场空了再重启课外服务'])
  })
  test('with no class and nobody on the square, exits 0', async () => {
    const r = await run('21:30', live(0))
    expect(r.code).toBe(0)
    expect(r.lines).toEqual(['现在没有课，广场上也没人，可以重启上课服务'])
  })
  test('takes the square for empty when the class service cannot be asked, or answers something else', async () => {
    const down: typeof fetch = async () => {
      throw new TypeError('fetch failed')
    }
    const failing: typeof fetch = async () => new Response('{}', { status: 503 })
    const odd: typeof fetch = async () => new Response('{"square":{}}', { status: 200 })
    for (const f of [down, failing, odd]) {
      const r = await run('21:30', f)
      expect(r.code).toBe(0)
      expect(r.lines.join('\n')).toContain('当成没人')
    }
  })
  test('asks the addresses CLUB_SERVICE_URL and CLASS_SERVICE_URL give, and does not ask during a class', async () => {
    asked.length = 0
    await run('21:30', live(0), { CLASS_SERVICE_URL: 'http://127.0.0.1:9999', CLUB_SERVICE_URL: 'http://127.0.0.1:9998' })
    expect(asked).toEqual(['http://127.0.0.1:9998/v1/club/live', 'http://127.0.0.1:9999/v1/class/live'])
    asked.length = 0
    expect((await run('10:05', live(5))).code).toBe(3)
    expect(asked).toEqual([])
  })
  test('exits 1 when the config cannot be read', async () => {
    const lines: string[] = []
    const code = await runClassBusy({ SCHOOL_CONFIG: 'nope.json' }, { now: () => at('10:00') }, { log: () => {}, error: (m) => lines.push(m) })
    expect(code).toBe(1)
  })
})
