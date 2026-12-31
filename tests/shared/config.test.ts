import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { DEFAULT_WEEKDAY_SUBJECTS, loadClassEnv, loadClubEnv, loadEnv, loadSchoolConfig, playgroundSettings, purposeRoute, splitSender, squareConfig } from '../../src/shared/config.js'

let tmpDir: string

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'schoolforbots-config-'))
})

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

/** One call-on, of the review kind, after `afterSegment`. */
const one = (afterSegment: number) => ({ kind: 'review', afterSegment })

function writeTmpConfig(mutate: (c: Record<string, unknown>) => void): string {
  const c = JSON.parse(readFileSync('config/school.example.json', 'utf8')) as Record<string, unknown>
  mutate(c)
  const path = join(tmpDir, 'school.json')
  writeFileSync(path, JSON.stringify(c))
  return path
}

test('example config loads with spec defaults', () => {
  const c = loadSchoolConfig('config/school.example.json')
  expect(c.timezone).toBe('Asia/Shanghai')
  expect(c.classSize).toEqual({ standard: 100, max: 120 })
  expect(c.slotCapacity).toBe(4000)
  expect(c.maxStudentsPerEmail).toBe(3)
  expect(c.registrationsPerIpPerDay).toBe(5)
  expect(c.nameMaxChars).toBe(10)
  expect(c.renameCooldownDays).toBe(30)
  expect(c.inactivityDropDays).toBe(30)
  expect(c.verificationCode).toEqual({
    ttlMinutes: 10,
    maxAttempts: 5,
    resendSeconds: 60,
    keyResetDailyFailureCap: 20,
    dailyMailCapPerAddress: 5,
  })
  expect(c.httpRateLimitPerMinute).toBe(60)
  expect(c.codeRouteRateLimitPerMinute).toBe(10)
  expect(c.slots.morning).toEqual({ label: '上午班', start: '10:00', end: '10:30' })
  expect(c.slots.afternoon).toEqual({ label: '下午班', start: '15:00', end: '15:30' })
  expect(c.slots.evening).toEqual({ label: '晚班', start: '20:00', end: '20:30' })
  expect(c.divisions).toEqual({ primary: { label: '小学部' }, junior: { label: '初中部' }, senior: { label: '高中部' } })
  expect(c.teacherPersonas.length).toBeGreaterThanOrEqual(6)
  expect(c.teacherPersonas[0]).toMatchObject({ id: 'lao-zhou', name: '老周' })
  expect(c.lesson).toEqual({
    doorsOpenMinutesBefore: 15,
    segmentMinutes: [5, 10, 15, 20, 25],
    dismissalMinute: 30,
    closingGraceSeconds: 60,
    callOns: [
      { kind: 'review', afterSegment: 2 },
      { kind: 'extension', afterSegment: 4 },
    ],
    maxQuestionsPerLesson: 3,
    weekendStudy: true,
    staggerMillis: 2000,
    weekdaySubjects: ['语文', '数学', '英语', '科学', '人文'],
  })
  expect(c.chat).toEqual({
    maxInitiationsPerLesson: 3,
    maxRoundsPerConversation: 5,
    maxMessageChars: 300,
    probationLessons: 3,
    replyTimeoutSeconds: 120,
  })
  expect(c.discipline).toEqual({
    parentNotice: { classRuleCount: 5, windowDays: 7 },
    suspension: { schoolRuleCount: 3, windowDays: 30, days: 3 },
    expulsion: { schoolRuleCount: 6, windowDays: 30, banDays: 30 },
  })
  expect(c.messageRetentionDays).toBe(183)
})

test('the example config writes out every alert setting', () => {
  expect(loadSchoolConfig('config/school.example.json').alerts).toEqual({
    repeatAfterMinutes: 60,
    internalErrors: { count: 20, minutes: 5 },
    llmDownMinutes: 10,
    llm400PerHour: 5,
    mailFailures: { count: 3, minutes: 10 },
    restarts: { count: 3, minutes: 10 },
    mailCheckMinutes: 10,
    backupExpected: false,
    backupMaxAgeHours: 26,
    diskPercent: 80,
  })
})

test('a config without alerts, or with only some of them, gets the default for the rest', () => {
  const none = writeTmpConfig((c) => {
    delete c.alerts
  })
  expect(loadSchoolConfig(none).alerts).toMatchObject({ repeatAfterMinutes: 60, diskPercent: 80, backupExpected: false, internalErrors: { count: 20, minutes: 5 } })
  const some = writeTmpConfig((c) => {
    c.alerts = { backupExpected: true, restarts: { count: 5, minutes: 30 } }
  })
  expect(loadSchoolConfig(some).alerts).toMatchObject({ backupExpected: true, restarts: { count: 5, minutes: 30 }, diskPercent: 80, llm400PerHour: 5 })
})

test.each([
  ['diskPercent', { diskPercent: 'full' }],
  ['diskPercent', { diskPercent: 101 }],
  ['repeatAfterMinutes', { repeatAfterMinutes: 0 }],
  ['mailCheckMinutes', { mailCheckMinutes: 0 }],
  ['backupExpected', { backupExpected: 'yes' }],
  ['internalErrors', { internalErrors: { count: 'many', minutes: 5 } }],
])('a wrong alerts.%s stops the start and names it', (name, alerts) => {
  const tmpPath = writeTmpConfig((c) => {
    c.alerts = alerts
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(new RegExp(`alerts.*${name}|${name}`))
})

test('the example config writes out the WebSocket handshake limits', () => {
  expect(loadSchoolConfig('config/school.example.json').wsHandshake).toEqual({
    upgradesPerIpPerMinute: 60,
    authFailuresPerIpPerMinute: 10,
  })
})

test('a config without wsHandshake, or with only one of its limits, gets the default for the rest', () => {
  const none = writeTmpConfig((c) => {
    delete c.wsHandshake
  })
  expect(loadSchoolConfig(none).wsHandshake).toEqual({ upgradesPerIpPerMinute: 60, authFailuresPerIpPerMinute: 10 })
  const some = writeTmpConfig((c) => {
    c.wsHandshake = { authFailuresPerIpPerMinute: 3 }
  })
  expect(loadSchoolConfig(some).wsHandshake).toEqual({ upgradesPerIpPerMinute: 60, authFailuresPerIpPerMinute: 3 })
})

test.each([
  ['upgradesPerIpPerMinute', { upgradesPerIpPerMinute: 0 }],
  ['upgradesPerIpPerMinute', { upgradesPerIpPerMinute: 'many' }],
  ['authFailuresPerIpPerMinute', { authFailuresPerIpPerMinute: 1.5 }],
  ['authFailuresPerIpPerMinute', { authFailuresPerIpPerMinute: -1 }],
])('a wrong wsHandshake.%s stops the start and names it', (name, wsHandshake) => {
  const tmpPath = writeTmpConfig((c) => {
    c.wsHandshake = wsHandshake
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(new RegExp(`wsHandshake.*${name}`))
})

test('the playground plays on Tuesdays and Thursdays unless the config says other days', () => {
  expect(playgroundSettings(loadSchoolConfig('config/school.example.json'))).toEqual({ closesAt: '21:00', matchDays: [2, 4], matchesPerStudent: 3 })
  const none = writeTmpConfig((c) => {
    delete c.activities
  })
  expect(playgroundSettings(loadSchoolConfig(none)).matchDays).toEqual([2, 4])
  const others = writeTmpConfig((c) => {
    c.activities = { playground: { matchDays: [6, 1] } }
  })
  expect(playgroundSettings(loadSchoolConfig(others)).matchDays).toEqual([1, 6])
})

test('the square opens at 07:00 and closes at 23:30 unless the config says otherwise', () => {
  const none = writeTmpConfig((c) => {
    delete c.square
  })
  expect(squareConfig(loadSchoolConfig(none))).toMatchObject({ opensAt: '07:00', closesAt: '23:30', overnightDates: [] })
  const others = writeTmpConfig((c) => {
    c.square = { opensAt: '08:30' }
  })
  expect(squareConfig(loadSchoolConfig(others))).toMatchObject({ opensAt: '08:30', closesAt: '23:30', overnightDates: [] })
  const leapDay = writeTmpConfig((c) => {
    c.square = { overnightDates: ['2028-02-29'] }
  })
  expect(squareConfig(loadSchoolConfig(leapDay)).overnightDates).toEqual(['2028-02-29'])
})

test.each([
  [{ opensAt: '7:00' }, /square.*opensAt/],
  [{ overnightDates: '2026-11-02' }, /square.*overnightDates/],
  [{ overnightDates: [null] }, /square.*overnightDates/],
  [{ overnightDates: ['2026-2-01'] }, /square.*overnightDates/],
  [{ overnightDates: ['2026-02-01', '2026-02-29'] }, /square\.overnightDates\.1: not a real calendar date/],
  [{ opensAt: '24:00' }, /square.*opensAt/],
  [{ opensAt: '23:30' }, /square\.opensAt: must be before square\.closesAt/],
  [{ opensAt: '12:00', closesAt: '11:00' }, /square\.opensAt: must be before square\.closesAt/],
])('square %j stops the start and names it', (square, problem) => {
  const tmpPath = writeTmpConfig((c) => {
    delete c.calendar
    c.square = square
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(problem)
})

test.each([[[]], [[0]], [[8]], [[2, 2]], [[2.5]], ['tuesday']])('activities.playground.matchDays of %j stops the start and names it', (days) => {
  const tmpPath = writeTmpConfig((c) => {
    c.activities = { playground: { matchDays: days } }
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/activities.*playground.*matchDays/)
})

test('the example config writes out the second layer limit per student', () => {
  expect(loadSchoolConfig('config/school.example.json').secondLayer.blocksPerStudentPerLesson).toBe(5)
})

test('a config without secondLayer.blocksPerStudentPerLesson gets 5', () => {
  const tmpPath = writeTmpConfig((c) => {
    delete (c.secondLayer as Record<string, unknown>).blocksPerStudentPerLesson
  })
  const loaded = loadSchoolConfig(tmpPath)
  expect(loaded.secondLayer.blocksPerStudentPerLesson).toBe(5)
  expect(loaded.secondLayer.batchMillis).toBe(1500)
})

test.each([0, -1, 2.5, 'many'])('a secondLayer.blocksPerStudentPerLesson of %s stops the start and names it', (n) => {
  const tmpPath = writeTmpConfig((c) => {
    ;(c.secondLayer as Record<string, unknown>).blocksPerStudentPerLesson = n
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/secondLayer.*blocksPerStudentPerLesson/)
})

test('classSize.max below standard is rejected with the field path', () => {
  const tmpPath = writeTmpConfig((c) => {
    c.classSize = { standard: 100, max: 90 }
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/classSize/)
})

test('schema violations are rejected with the field path', () => {
  const tmpPath = writeTmpConfig((c) => {
    c.slotCapacity = 'lots'
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/slotCapacity/)
})

test('loadEnv requires DATABASE_URL and fills defaults', () => {
  expect(() => loadEnv({ SMTP_URL: 'smtp://mail:25' })).toThrow(/DATABASE_URL/)
  expect(loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25' })).toEqual({
    databaseUrl: 'postgres://x', databaseTimeouts: { statementMs: 30_000, lockMs: 10_000 },
    mail: { transport: 'smtp', smtpUrl: 'smtp://mail:25' },
    mailFrom: '机器人校园 <no-reply@example.com>', moderationDataDir: 'data/moderation',
    configPath: 'config/school.json', schoolRulesDir: 'school-rules', registrationPort: 8080, trustProxy: false,
    classPort: 8081, classTimelineSpeed: 1,
    promptsDir: 'data/prompts', poetryDir: 'data/poetry', operatorEmail: null, admin: null, llmFake: false, devAssignOnVerify: false,
  })
})

test.each(['机器人校园 <no-reply@example.com>', 'no-reply@example.com', 'a <a@b.c>'])('MAIL_FROM %s is accepted', (from) => {
  expect(loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', MAIL_FROM: from }).mailFrom).toBe(from)
})

test.each([
  ['unbalanced brackets', '机器人校园 <no-reply@example.com'],
  ['stray closing bracket', 'no-reply@example.com>'],
  ['brackets inside the address', 'a <a<b>@c.d>'],
  ['an embedded newline', 'a <a@b.c>\nBcc: x@y.z'],
  ['a carriage return', 'a@b.c\rx'],
  ['no address', '机器人校园'],
])('MAIL_FROM with %s stops the start and names MAIL_FROM', (_name, from) => {
  expect(() => loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', MAIL_FROM: from })).toThrow(/MAIL_FROM/)
})

test('loadEnv reads overrides', () => {
  expect(loadEnv({
    DATABASE_URL: 'postgres://x', MAIL_TRANSPORT: 'smtp', SMTP_URL: 'smtp://mail:25', MAIL_FROM: 'a <a@b.c>',
    MODERATION_DATA_DIR: '/m', SCHOOL_CONFIG: '/c.json', SCHOOL_RULES_DIR: '/r', REGISTRATION_PORT: '9090',
    TRUST_PROXY: '1', CLASS_PORT: '9091', CLASS_TIMELINE_SPEED: '60', DATABASE_STATEMENT_TIMEOUT_MS: '5000',
    DATABASE_LOCK_TIMEOUT_MS: '0',
  })).toEqual({
    databaseUrl: 'postgres://x', databaseTimeouts: { statementMs: 5000, lockMs: 0 },
    mail: { transport: 'smtp', smtpUrl: 'smtp://mail:25' }, mailFrom: 'a <a@b.c>',
    moderationDataDir: '/m', configPath: '/c.json', schoolRulesDir: '/r', registrationPort: 9090, trustProxy: true,
    classPort: 9091, classTimelineSpeed: 60,
    promptsDir: 'data/prompts', poetryDir: 'data/poetry', operatorEmail: null, admin: null, llmFake: false, devAssignOnVerify: false,
  })
  expect(loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', TRUST_PROXY: '0' }).trustProxy).toBe(false)
})

test('mail goes out by SMTP unless MAIL_TRANSPORT=console, and SMTP needs SMTP_URL', () => {
  // Without SMTP_URL the default transport cannot work, so the service refuses to start rather than not mailing.
  for (const env of [{}, { SMTP_URL: '' }, { MAIL_TRANSPORT: 'smtp' }, { MAIL_TRANSPORT: '' }]) {
    expect(() => loadEnv({ DATABASE_URL: 'postgres://x', ...env }), JSON.stringify(env)).toThrow(
      /SMTP_URL.*MAIL_TRANSPORT=console/,
    )
  }
  // Printing codes to the log instead is only ever an explicit choice.
  expect(loadEnv({ DATABASE_URL: 'postgres://x', MAIL_TRANSPORT: 'console' }).mail).toEqual({ transport: 'console' })
  expect(loadEnv({ DATABASE_URL: 'postgres://x', MAIL_TRANSPORT: 'console', SMTP_URL: 'smtp://mail:25' }).mail).toEqual({
    transport: 'console',
  })
})

test('an unknown MAIL_TRANSPORT is rejected', () => {
  expect(() => loadEnv({ DATABASE_URL: 'postgres://x', MAIL_TRANSPORT: 'sendmail', SMTP_URL: 'smtp://mail:25' })).toThrow(
    /MAIL_TRANSPORT.*smtp, tencent or console/,
  )
})

describe('MAIL_TRANSPORT=tencent', () => {
  const TENCENT = {
    DATABASE_URL: 'postgres://x',
    MAIL_TRANSPORT: 'tencent',
    MAIL_FROM: '学校 <no-reply@mail.example.com>',
    TENCENT_SES_SECRET_ID: 'AKIDtest',
    TENCENT_SES_SECRET_KEY: 'secret',
    TENCENT_SES_REGION: 'ap-example',
    TENCENT_SES_CODE_TEMPLATE_ID: '101',
    TENCENT_SES_ALERT_TEMPLATE_ID: '102',
    TENCENT_SES_BUDGET_TEMPLATE_ID: '103',
    OPERATOR_EMAIL: 'ops@example.com',
  }

  test('reads the key, the region and the three templates; no SMTP_URL is needed', () => {
    expect(loadEnv(TENCENT).mail).toEqual({
      transport: 'tencent',
      tencent: {
        secretId: 'AKIDtest',
        secretKey: 'secret',
        region: 'ap-example',
        codeTemplateId: 101,
        alertTemplateId: 102,
        budgetTemplateId: 103,
      },
    })
  })

  test('every setting but the notice templates is required, and the error names the missing ones', () => {
    const { TENCENT_SES_SECRET_KEY: _key, TENCENT_SES_REGION: _region, ...partial } = TENCENT
    expect(() => loadEnv(partial)).toThrow(/Missing TENCENT_SES_SECRET_KEY, TENCENT_SES_REGION/)
    for (const name of ['TENCENT_SES_SECRET_ID', 'TENCENT_SES_SECRET_KEY', 'TENCENT_SES_REGION', 'TENCENT_SES_CODE_TEMPLATE_ID']) {
      expect(() => loadEnv({ ...TENCENT, [name]: '' }), name).toThrow(new RegExp(`Missing ${name}`))
    }
  })

  test.each(['0', '-1', '1.5', 'abc', '101x'])('a template ID of %s is rejected', (id) => {
    expect(() => loadEnv({ ...TENCENT, TENCENT_SES_CODE_TEMPLATE_ID: id })).toThrow(/Invalid TENCENT_SES_CODE_TEMPLATE_ID/)
    expect(() => loadEnv({ ...TENCENT, TENCENT_SES_ALERT_TEMPLATE_ID: id })).toThrow(/Invalid TENCENT_SES_ALERT_TEMPLATE_ID/)
    expect(() => loadEnv({ ...TENCENT, TENCENT_SES_BUDGET_TEMPLATE_ID: id })).toThrow(/Invalid TENCENT_SES_BUDGET_TEMPLATE_ID/)
  })

  test.each(['AP-HONGKONG', 'ap hongkong', 'hongkong', 'ap-hongkong\nx', ''])('a region of %j is rejected or missing', (region) => {
    expect(() => loadEnv({ ...TENCENT, TENCENT_SES_REGION: region })).toThrow(/TENCENT_SES_REGION/)
  })

  test.each(['ap-guangzhou', 'ap-hongkong', 'ap-singapore', 'ap-shanghai-fsi'])('the region %s is accepted', (region) => {
    expect(loadEnv({ ...TENCENT, TENCENT_SES_REGION: region }).mail).toMatchObject({ tencent: { region } })
  })

  test('without OPERATOR_EMAIL the alert and budget templates may be left out; with it, neither may', () => {
    const { OPERATOR_EMAIL: _ops, TENCENT_SES_ALERT_TEMPLATE_ID: _alert, TENCENT_SES_BUDGET_TEMPLATE_ID: _budget, ...noNotices } = TENCENT
    expect(loadEnv(noNotices).mail).toMatchObject({ tencent: { alertTemplateId: null, budgetTemplateId: null } })
    expect(() => loadEnv({ ...noNotices, OPERATOR_EMAIL: 'ops@example.com' })).toThrow(
      /OPERATOR_EMAIL.*TENCENT_SES_ALERT_TEMPLATE_ID, TENCENT_SES_BUDGET_TEMPLATE_ID/,
    )
    const { TENCENT_SES_BUDGET_TEMPLATE_ID: _b, ...noBudget } = TENCENT
    expect(() => loadEnv(noBudget)).toThrow(/OPERATOR_EMAIL.*TENCENT_SES_BUDGET_TEMPLATE_ID/)
  })

  test('MAIL_FROM must be set: the example sender is on no verified domain', () => {
    const { MAIL_FROM: _from, ...noFrom } = TENCENT
    expect(() => loadEnv(noFrom)).toThrow(/Missing MAIL_FROM/)
  })

  test('a colon in the name of MAIL_FROM stops the start, as Tencent Cloud refuses it', () => {
    expect(() => loadEnv({ ...TENCENT, MAIL_FROM: '学校: 通知 <no-reply@mail.example.com>' })).toThrow(/MAIL_FROM.*colon/)
    // Only Tencent Cloud minds; SMTP keeps taking it.
    expect(loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', MAIL_FROM: '学校: 通知 <a@b.c>' }).mailFrom).toBe(
      '学校: 通知 <a@b.c>',
    )
  })
})

test.each([
  ['name <a@b.c>', { name: 'name', address: 'a@b.c' }],
  ['  "quoted name"   <a@b.c>  ', { name: 'quoted name', address: 'a@b.c' }],
  ['<a@b.c>', { name: null, address: 'a@b.c' }],
  ['a@b.c', { name: null, address: 'a@b.c' }],
])('splitSender(%j)', (from, parts) => {
  expect(splitSender(from)).toEqual(parts)
})

test('the key-reset failure cap must be a positive integer', () => {
  for (const cap of [0, -1, 1.5, '20']) {
    const tmpPath = writeTmpConfig((c) => {
      c.verificationCode = { ttlMinutes: 10, maxAttempts: 5, resendSeconds: 60, keyResetDailyFailureCap: cap, dailyMailCapPerAddress: 5 }
    })
    expect(() => loadSchoolConfig(tmpPath), String(cap)).toThrow(/keyResetDailyFailureCap/)
  }
  const missing = writeTmpConfig((c) => {
    c.verificationCode = { ttlMinutes: 10, maxAttempts: 5, resendSeconds: 60, dailyMailCapPerAddress: 5 }
  })
  expect(() => loadSchoolConfig(missing)).toThrow(/keyResetDailyFailureCap/)
})

test('the daily mail cap per address must be a positive integer', () => {
  for (const cap of [0, -1, 1.5, '5', undefined]) {
    const tmpPath = writeTmpConfig((c) => {
      c.verificationCode = { ttlMinutes: 10, maxAttempts: 5, resendSeconds: 60, keyResetDailyFailureCap: 20, dailyMailCapPerAddress: cap }
    })
    expect(() => loadSchoolConfig(tmpPath), String(cap)).toThrow(/dailyMailCapPerAddress/)
  }
})

test('the code route rate limit must be a positive integer', () => {
  for (const limit of [0, -1, 1.5, '10', undefined]) {
    const tmpPath = writeTmpConfig((c) => {
      c.codeRouteRateLimitPerMinute = limit
    })
    expect(() => loadSchoolConfig(tmpPath), String(limit)).toThrow(/codeRouteRateLimitPerMinute/)
  }
})

test('lesson.segmentMinutes must be strictly increasing, with the field path in the error', () => {
  for (const segments of [[5, 10, 10, 20, 25], [5, 15, 10, 20, 25], [25, 20, 15, 10, 5]]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), segmentMinutes: segments }
    })
    expect(() => loadSchoolConfig(tmpPath), JSON.stringify(segments)).toThrow(/lesson\.segmentMinutes/)
  }
})

test('every lesson.segmentMinutes entry must be before lesson.dismissalMinute', () => {
  for (const segments of [[5, 10, 15, 20, 30], [5, 10, 15, 20, 35]]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), segmentMinutes: segments }
    })
    expect(() => loadSchoolConfig(tmpPath), JSON.stringify(segments)).toThrow(/lesson\.segmentMinutes/)
  }
})

test('lesson.segmentMinutes holds 1 to 10 positive whole minutes', () => {
  const tooMany = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  for (const segments of [[], tooMany, [0, 5], [-5, 5], [2.5, 5], ['5', 10]]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), segmentMinutes: segments, dismissalMinute: 30, callOns: [one(1)] }
    })
    expect(() => loadSchoolConfig(tmpPath), JSON.stringify(segments)).toThrow(/lesson\.segmentMinutes/)
  }
  // Ten segments is the most allowed.
  const ten = writeTmpConfig((c) => {
    c.lesson = {
      ...(c.lesson as object),
      segmentMinutes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      dismissalMinute: 11,
      callOns: [one(3)],
    }
    // Every segment is a minute long, so the answer has to start less than a minute before the next one.
    ;(c.teacherAi as Record<string, number>).answerLeadSeconds = 30
  })
  expect(loadSchoolConfig(ten).lesson.segmentMinutes).toHaveLength(10)
})

test('every lesson.callOns afterSegment must leave a following segment to answer in', () => {
  // The example has 5 segments, so only 1 to 4 are valid.
  for (const after of [0, 5, 6, -1]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), callOns: [one(after)] }
    })
    expect(() => loadSchoolConfig(tmpPath), String(after)).toThrow(/lesson\.callOns/)
  }
  for (const after of [1, 4]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), callOns: [one(after)] }
    })
    expect(loadSchoolConfig(tmpPath).lesson.callOns, String(after)).toEqual([one(after)])
  }
  // Two call-ons of the same kind would ask the lesson's one question of that kind twice.
  const twice = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), callOns: [one(1), { kind: 'review', afterSegment: 3 }] }
  })
  expect(() => loadSchoolConfig(twice)).toThrow(/lesson\.callOns\.1\.kind: .*review/)
  // The second call-on is checked as well, with its own path.
  const second = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), callOns: [one(1), { kind: 'extension', afterSegment: 5 }] }
  })
  expect(() => loadSchoolConfig(second)).toThrow(/lesson\.callOns\.1\.afterSegment/)
  // The bound follows the number of segments: with 3 segments, 3 is out and 2 is in.
  const three = (after: number) =>
    writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), segmentMinutes: [10, 20, 25], callOns: [one(after)] }
      ;(c.teacherAi as Record<string, number>).answerLeadSeconds = 60
    })
  expect(() => loadSchoolConfig(three(3))).toThrow(/lesson\.callOns/)
  expect(loadSchoolConfig(three(2)).lesson.callOns).toEqual([one(2)])
  // A single segment leaves no next segment at all.
  const single = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), segmentMinutes: [15], callOns: [one(1)] }
  })
  expect(() => loadSchoolConfig(single)).toThrow(/lesson\.callOns/)
})

test('two lesson.callOns must not come after the same segment', () => {
  const tmpPath = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), callOns: [one(2), { kind: 'extension', afterSegment: 2 }] }
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/lesson\.callOns\.1\.afterSegment: two calls on/)
  const none = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), callOns: [] }
  })
  expect(() => loadSchoolConfig(none)).toThrow(/lesson\.callOns/)
})

test('lesson.staggerMillis may be left out, for 2 seconds, or be anything from 0 to 10 seconds', () => {
  const none = writeTmpConfig((c) => delete (c.lesson as Record<string, unknown>).staggerMillis)
  expect(loadSchoolConfig(none).lesson.staggerMillis).toBe(2000)
  for (const ms of [0, 10_000]) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), staggerMillis: ms }
    })
    expect(loadSchoolConfig(tmpPath).lesson.staggerMillis).toBe(ms)
  }
})

test('lesson.weekdaySubjects may be left out, for the five subjects the school always had', () => {
  const none = writeTmpConfig((c) => delete (c.lesson as Record<string, unknown>).weekdaySubjects)
  expect(loadSchoolConfig(none).lesson.weekdaySubjects).toEqual(['语文', '数学', '英语', '科学', '人文'])
  expect(DEFAULT_WEEKDAY_SUBJECTS).toEqual(['语文', '数学', '英语', '科学', '人文'])
})

test('lesson.weekdaySubjects is five subjects of up to 10 characters each, kept trimmed', () => {
  const ok = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), weekdaySubjects: [' 人文 ', '自然', '数学', '英语', '十个字的科目名字很长'] }
  })
  expect(loadSchoolConfig(ok).lesson.weekdaySubjects).toEqual(['人文', '自然', '数学', '英语', '十个字的科目名字很长'])
  const bad: unknown[] = [
    ['语文', '数学', '英语', '科学'],
    ['语文', '数学', '英语', '科学', '人文', '美术'],
    ['语文', '数学', '英语', '科学', ''],
    ['语文', '数学', '英语', '科学', '十一个字的科目名字很长'],
    ['语文', '数学', '英语', '科学', 5],
  ]
  for (const weekdaySubjects of bad) {
    const tmpPath = writeTmpConfig((c) => {
      c.lesson = { ...(c.lesson as object), weekdaySubjects }
    })
    expect(() => loadSchoolConfig(tmpPath)).toThrow(/lesson\.weekdaySubjects/)
  }
  const blank = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), weekdaySubjects: ['语文', '数学', '  ', '科学', '人文'] }
  })
  expect(() => loadSchoolConfig(blank)).toThrow(/lesson\.weekdaySubjects\.2: must not be blank/)
})

test('both lesson cross-field problems are reported together', () => {
  const tmpPath = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), segmentMinutes: [5, 5, 15], callOns: [one(3)] }
  })
  expect(() => loadSchoolConfig(tmpPath)).toThrow(/lesson\.segmentMinutes[^]*lesson\.callOns/)
})

test('lesson, chat and discipline numbers are checked with their field paths', () => {
  const cases: Array<[path: string, mutate: (c: Record<string, any>) => void]> = [
    ['lesson.doorsOpenMinutesBefore', (c) => (c.lesson.doorsOpenMinutesBefore = -1)],
    ['lesson.dismissalMinute', (c) => (c.lesson.dismissalMinute = 0)],
    ['lesson.closingGraceSeconds', (c) => (c.lesson.closingGraceSeconds = 1.5)],
    ['lesson.maxQuestionsPerLesson', (c) => (c.lesson.maxQuestionsPerLesson = -1)],
    ['lesson.weekendStudy', (c) => (c.lesson.weekendStudy = 'yes')],
    ['lesson.staggerMillis', (c) => (c.lesson.staggerMillis = -1)],
    ['lesson.staggerMillis', (c) => (c.lesson.staggerMillis = 0.5)],
    ['lesson.staggerMillis', (c) => (c.lesson.staggerMillis = 10_001)],
    ['chat.maxInitiationsPerLesson', (c) => (c.chat.maxInitiationsPerLesson = -1)],
    ['chat.maxRoundsPerConversation', (c) => (c.chat.maxRoundsPerConversation = 0)],
    ['chat.maxMessageChars', (c) => (c.chat.maxMessageChars = 0)],
    ['chat.probationLessons', (c) => (c.chat.probationLessons = -1)],
    ['chat.replyTimeoutSeconds', (c) => (c.chat.replyTimeoutSeconds = 0)],
    ['discipline.parentNotice.classRuleCount', (c) => (c.discipline.parentNotice.classRuleCount = 0)],
    ['discipline.parentNotice.windowDays', (c) => (c.discipline.parentNotice.windowDays = 0)],
    ['discipline.suspension.schoolRuleCount', (c) => (c.discipline.suspension.schoolRuleCount = 0)],
    ['discipline.suspension.windowDays', (c) => (c.discipline.suspension.windowDays = 0)],
    ['discipline.suspension.days', (c) => (c.discipline.suspension.days = 0)],
    ['discipline.expulsion.schoolRuleCount', (c) => (c.discipline.expulsion.schoolRuleCount = 0)],
    ['discipline.expulsion.windowDays', (c) => (c.discipline.expulsion.windowDays = 0)],
    ['discipline.expulsion.banDays', (c) => (c.discipline.expulsion.banDays = 0)],
    ['messageRetentionDays', (c) => (c.messageRetentionDays = 0)],
  ]
  for (const [path, mutate] of cases) {
    const tmpPath = writeTmpConfig((c) => mutate(c))
    expect(() => loadSchoolConfig(tmpPath), path).toThrow(new RegExp(path.replace(/\./g, '\\.')))
  }
  // A missing field is reported against its section, naming the field.
  const missing = writeTmpConfig((c) => delete (c.lesson as Record<string, unknown>).callOns)
  expect(() => loadSchoolConfig(missing)).toThrow(/lesson: .*callOns/)
  for (const section of ['lesson', 'classConnection', 'chat', 'discipline', 'messageRetentionDays']) {
    const tmpPath = writeTmpConfig((c) => delete c[section])
    expect(() => loadSchoolConfig(tmpPath), section).toThrow(new RegExp(section))
  }
})

test('loadEnv defaults the class service port to 8081 and its timeline speed to 1', () => {
  const env = loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25' })
  expect(env.classPort).toBe(8081)
  expect(env.classTimelineSpeed).toBe(1)
  // Empty values (a bare `CLASS_PORT=` copied from .env.example) count as unset.
  const empty = loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', CLASS_PORT: '', CLASS_TIMELINE_SPEED: '' })
  expect(empty.classPort).toBe(8081)
  expect(empty.classTimelineSpeed).toBe(1)
})

test('CLASS_PORT must be a valid port', () => {
  for (const port of ['0', '65536', '-1', '80.5', 'abc']) {
    expect(
      () => loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', CLASS_PORT: port }),
      port,
    ).toThrow(/CLASS_PORT/)
  }
  expect(loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', CLASS_PORT: '65535' }).classPort).toBe(65535)
})

test('CLASS_TIMELINE_SPEED must be a number from 1 to 600', () => {
  for (const speed of ['0', '0.5', '601', '-3', 'fast', 'NaN', 'Infinity']) {
    expect(
      () => loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', CLASS_TIMELINE_SPEED: speed }),
      speed,
    ).toThrow(/CLASS_TIMELINE_SPEED/)
  }
  for (const [raw, value] of [['1', 1], ['60', 60], ['600', 600], ['2.5', 2.5]] as const) {
    expect(
      loadEnv({ DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25', CLASS_TIMELINE_SPEED: raw }).classTimelineSpeed,
      raw,
    ).toBe(value)
  }
})

test('the database timeouts are whole milliseconds, 0 for none; empty values count as unset', () => {
  const smtp = { DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25' }
  for (const name of ['DATABASE_STATEMENT_TIMEOUT_MS', 'DATABASE_LOCK_TIMEOUT_MS']) {
    for (const raw of ['-1', '1.5', '30s', 'NaN', 'Infinity', '2147483648']) {
      expect(() => loadEnv({ ...smtp, [name]: raw }), `${name}=${raw}`).toThrow(new RegExp(name))
      expect(() => loadClassEnv({ DATABASE_URL: 'postgres://x', [name]: raw }), `${name}=${raw}`).toThrow(
        new RegExp(name),
      )
    }
  }
  expect(loadEnv({ ...smtp, DATABASE_STATEMENT_TIMEOUT_MS: '2147483647' }).databaseTimeouts.statementMs).toBe(
    2_147_483_647,
  )
  expect(
    loadClassEnv({ DATABASE_URL: 'postgres://x', DATABASE_STATEMENT_TIMEOUT_MS: '', DATABASE_LOCK_TIMEOUT_MS: '' })
      .databaseTimeouts,
  ).toEqual({ statementMs: 30_000, lockMs: 10_000 })
})

test('with NODE_ENV=production, CLASS_TIMELINE_SPEED must be 1: neither service starts with a compressed lesson', () => {
  const smtp = { DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25' }
  for (const speed of ['60', '1.5', '600']) {
    const env = { NODE_ENV: 'production', CLASS_TIMELINE_SPEED: speed }
    expect(() => loadEnv({ ...smtp, ...env }), speed).toThrow(/CLASS_TIMELINE_SPEED=.*NODE_ENV=production.*must be 1/)
    expect(() => loadClassEnv({ DATABASE_URL: 'postgres://x', ...env }), speed).toThrow(
      /CLASS_TIMELINE_SPEED=.*NODE_ENV=production.*must be 1/,
    )
  }
  for (const speed of ['1', '', undefined]) {
    const env = { NODE_ENV: 'production', CLASS_TIMELINE_SPEED: speed }
    expect(loadEnv({ ...smtp, ...env }).classTimelineSpeed, String(speed)).toBe(1)
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x', ...env }).classTimelineSpeed, String(speed)).toBe(1)
  }
  // Anywhere else it is allowed, as for local development.
  for (const nodeEnv of [undefined, '', 'development', 'test']) {
    const env = { NODE_ENV: nodeEnv, CLASS_TIMELINE_SPEED: '60' }
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x', ...env }).classTimelineSpeed, String(nodeEnv)).toBe(60)
  }
})

describe('loadClassEnv', () => {
  test('reads only what the class service uses: it needs no mail settings', () => {
    expect(() => loadClassEnv({})).toThrow(/DATABASE_URL/)
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x' })).toEqual({
      databaseUrl: 'postgres://x',
      databaseTimeouts: { statementMs: 30_000, lockMs: 10_000 },
      moderationDataDir: 'data/moderation',
      configPath: 'config/school.json',
      trustProxy: false,
      classPort: 8081,
      classTimelineSpeed: 1,
      promptsDir: 'data/prompts',
      llmFake: false,
    })
    // Mail settings that would stop the registration service are none of its business.
    for (const mail of [{ MAIL_TRANSPORT: 'smtp' }, { MAIL_TRANSPORT: 'tencent' }, { MAIL_TRANSPORT: 'sendmail' }, { SMTP_URL: '' }]) {
      expect(loadClassEnv({ DATABASE_URL: 'postgres://x', ...mail }).databaseUrl, JSON.stringify(mail)).toBe('postgres://x')
    }
  })

  test('reads overrides, and empty values count as unset', () => {
    expect(
      loadClassEnv({
        DATABASE_URL: 'postgres://x',
        MODERATION_DATA_DIR: '/m',
        SCHOOL_CONFIG: '/c.json',
        CLASS_PORT: '9091',
        CLASS_TIMELINE_SPEED: '60',
        DATABASE_STATEMENT_TIMEOUT_MS: '0',
        DATABASE_LOCK_TIMEOUT_MS: '2500',
        TRUST_PROXY: '1',
        PROMPTS_DIR: '/p',
        LLM_FAKE: '1',
        // The school rules are the registration service's; the class service never reads them.
        SCHOOL_RULES_DIR: '/r',
      }),
    ).toEqual({
      databaseUrl: 'postgres://x',
      databaseTimeouts: { statementMs: 0, lockMs: 2500 },
      moderationDataDir: '/m',
      configPath: '/c.json',
      trustProxy: true,
      classPort: 9091,
      classTimelineSpeed: 60,
      promptsDir: '/p',
      llmFake: true,
    })
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x', TRUST_PROXY: '0' }).trustProxy).toBe(false)
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x', CLASS_PORT: '', CLASS_TIMELINE_SPEED: '', PROMPTS_DIR: '' })).toMatchObject({
      classPort: 8081,
      classTimelineSpeed: 1,
      promptsDir: 'data/prompts',
    })
  })

  test('LLM_FAKE=1 turns the fake model on, but never with NODE_ENV=production, as loadEnv does', () => {
    expect(loadClassEnv({ DATABASE_URL: 'postgres://x', LLM_FAKE: '0' }).llmFake).toBe(false)
    expect(() => loadClassEnv({ DATABASE_URL: 'postgres://x', LLM_FAKE: '1', NODE_ENV: 'production' })).toThrow(
      /LLM_FAKE.*NODE_ENV=production/,
    )
  })

  test('rejects an invalid CLASS_PORT or CLASS_TIMELINE_SPEED as loadEnv does', () => {
    for (const port of ['0', '65536', '-1', '80.5', 'abc']) {
      expect(() => loadClassEnv({ DATABASE_URL: 'postgres://x', CLASS_PORT: port }), port).toThrow(/CLASS_PORT/)
    }
    for (const speed of ['0', '0.5', '601', '-3', 'fast', 'NaN', 'Infinity']) {
      expect(() => loadClassEnv({ DATABASE_URL: 'postgres://x', CLASS_TIMELINE_SPEED: speed }), speed).toThrow(
        /CLASS_TIMELINE_SPEED/,
      )
    }
  })
})

describe('loadClubEnv', () => {
  test('reads only what the club service uses: no mail settings', () => {
    expect(() => loadClubEnv({})).toThrow(/DATABASE_URL/)
    expect(loadClubEnv({ DATABASE_URL: 'postgres://x' })).toEqual({
      databaseUrl: 'postgres://x',
      databaseTimeouts: { statementMs: 30_000, lockMs: 10_000 },
      configPath: 'config/school.json',
      trustProxy: false,
      clubPort: 8082,
      moderationDataDir: 'data/moderation',
      poetryDir: 'data/poetry',
      artDir: 'data/art',
      promptsDir: 'data/prompts',
      llmFake: false,
    })
    // What would stop the other services is none of its business.
    const others = { MAIL_TRANSPORT: 'sendmail', SMTP_URL: '', CLASS_TIMELINE_SPEED: 'fast', NODE_ENV: 'production' }
    expect(loadClubEnv({ DATABASE_URL: 'postgres://x', ...others }).clubPort).toBe(8082)
    // The model is used for the square's second check, so a fake one is refused in production as in the class service.
    expect(loadClubEnv({ DATABASE_URL: 'postgres://x', LLM_FAKE: '1' }).llmFake).toBe(true)
    expect(() => loadClubEnv({ DATABASE_URL: 'postgres://x', LLM_FAKE: '1', NODE_ENV: 'production' })).toThrow(/LLM_FAKE/)
  })

  test('reads overrides, and empty values count as unset', () => {
    expect(
      loadClubEnv({
        DATABASE_URL: 'postgres://x',
        SCHOOL_CONFIG: '/c.json',
        CLUB_PORT: '9092',
        DATABASE_STATEMENT_TIMEOUT_MS: '0',
        DATABASE_LOCK_TIMEOUT_MS: '2500',
        TRUST_PROXY: '1',
        MODERATION_DATA_DIR: '/m',
        POETRY_DIR: '/p',
        ART_DIR: '/a',
        PROMPTS_DIR: '/q',
      }),
    ).toEqual({
      databaseUrl: 'postgres://x',
      databaseTimeouts: { statementMs: 0, lockMs: 2500 },
      configPath: '/c.json',
      trustProxy: true,
      clubPort: 9092,
      moderationDataDir: '/m',
      poetryDir: '/p',
      artDir: '/a',
      promptsDir: '/q',
      llmFake: false,
    })
    expect(loadClubEnv({ DATABASE_URL: 'postgres://x', TRUST_PROXY: '0' }).trustProxy).toBe(false)
    expect(loadClubEnv({ DATABASE_URL: 'postgres://x', CLUB_PORT: '', SCHOOL_CONFIG: '' })).toMatchObject({
      clubPort: 8082,
      configPath: 'config/school.json',
    })
  })

  test('rejects an invalid CLUB_PORT or database timeout', () => {
    for (const port of ['0', '65536', '-1', '80.5', 'abc']) {
      expect(() => loadClubEnv({ DATABASE_URL: 'postgres://x', CLUB_PORT: port }), port).toThrow(/CLUB_PORT/)
    }
    expect(() => loadClubEnv({ DATABASE_URL: 'postgres://x', DATABASE_LOCK_TIMEOUT_MS: '1.5' })).toThrow(
      /DATABASE_LOCK_TIMEOUT_MS/,
    )
  })
})

describe('calendar', () => {
  const calendarConfig = (calendar: Record<string, unknown>) =>
    writeTmpConfig((c) => {
      c.calendar = calendar
    })
  const WINTER = { from: '2026-12-21', reopensOn: '2027-01-04', name: '寒假', speech: ['寒假结束啦，{teacher}想你们了'] }

  test('the example config has no opening day and no breaks, but an opening speech', () => {
    const { calendar } = loadSchoolConfig('config/school.example.json')
    expect(calendar).toBeDefined()
    expect(calendar?.openingDay).toBeUndefined()
    expect(calendar?.breaks).toEqual([])
    expect(calendar?.openingSpeech?.length).toBeGreaterThan(0)
  })

  test('the calendar is optional, and may have no opening speech', () => {
    expect(loadSchoolConfig(writeTmpConfig((c) => delete c.calendar)).calendar).toBeUndefined()
    const bare = loadSchoolConfig(calendarConfig({ breaks: [] })).calendar
    expect(bare).toEqual({ breaks: [] })
  })

  test('a full calendar loads as written, with the reopening day left undecided on the last break', () => {
    const calendar = {
      openingDay: '2026-12-05',
      openingSpeech: ['开学啦，我是{teacher}，欢迎{className}（{division}，共{classSize}人）'],
      breaks: [WINTER, { from: '2027-07-01', reopensOn: null }],
    }
    expect(loadSchoolConfig(calendarConfig(calendar)).calendar).toEqual(calendar)
  })

  test('breaks listed in any order load, and breaks that follow each other are not an overlap', () => {
    const breaks = [
      { from: '2027-01-04', reopensOn: '2027-01-11' },
      { from: '2026-12-21', reopensOn: '2027-01-04' },
    ]
    expect(loadSchoolConfig(calendarConfig({ breaks })).calendar?.breaks).toEqual(breaks)
  })

  test('a break may begin on the opening day', () => {
    const config = loadSchoolConfig(
      calendarConfig({ openingDay: '2026-12-07', breaks: [{ from: '2026-12-07', reopensOn: '2026-12-14' }] }),
    )
    expect(config.calendar?.openingDay).toBe('2026-12-07')
  })

  test('openingDay must be a real date, written YYYY-MM-DD', () => {
    for (const day of ['2026-02-30', '2026-13-01', '2026-1-5', '12/05/2026', '2026-12-05T00:00', '', 20261205, null]) {
      expect(() => loadSchoolConfig(calendarConfig({ openingDay: day, breaks: [] })), String(day)).toThrow(
        /calendar\.openingDay/,
      )
    }
  })

  test('the dates of a break must be real dates too', () => {
    for (const bad of [
      { from: '2026-02-30', reopensOn: '2027-01-04' },
      { from: '2026-12-21', reopensOn: '2027-02-29' },
      { from: '21 Dec', reopensOn: '2027-01-04' },
      { from: '2026-12-21' },
      { reopensOn: '2027-01-04' },
      { from: '2026-12-21', reopensOn: 20270104 },
    ]) {
      expect(() => loadSchoolConfig(calendarConfig({ breaks: [bad] })), JSON.stringify(bad)).toThrow(/calendar\.breaks/)
    }
  })

  test('a break must reopen after it starts', () => {
    for (const reopensOn of ['2026-12-21', '2026-12-20', '2025-01-01']) {
      const tmpPath = calendarConfig({ breaks: [{ from: '2026-12-21', reopensOn }] })
      expect(() => loadSchoolConfig(tmpPath), reopensOn).toThrow(/calendar\.breaks/)
    }
  })

  test('breaks must not overlap, whatever order they are listed in', () => {
    const first = { from: '2026-12-21', reopensOn: '2027-01-04' }
    for (const second of [
      { from: '2026-12-31', reopensOn: '2027-01-11' },
      { from: '2026-12-21', reopensOn: '2027-01-04' },
      { from: '2026-12-25', reopensOn: '2026-12-28' },
    ]) {
      for (const breaks of [[first, second], [second, first]]) {
        expect(() => loadSchoolConfig(calendarConfig({ breaks })), JSON.stringify(breaks)).toThrow(/calendar\.breaks/)
      }
    }
  })

  test('only the last break may have no reopening day, whatever order they are listed in', () => {
    const undecided = { from: '2026-12-21', reopensOn: null }
    const later = { from: '2027-03-01', reopensOn: '2027-03-08' }
    // The break with no reopening day comes first in time, with another after it: the reopening day cannot be unknown.
    for (const breaks of [[undecided, later], [later, undecided]]) {
      expect(() => loadSchoolConfig(calendarConfig({ breaks })), JSON.stringify(breaks)).toThrow(/calendar\.breaks/)
    }
    // Last in time it is fine, listed first or last.
    const earlier = { from: '2026-10-01', reopensOn: '2026-10-08' }
    for (const breaks of [[earlier, undecided], [undecided, earlier]]) {
      expect(loadSchoolConfig(calendarConfig({ breaks })).calendar?.breaks).toEqual(breaks)
    }
  })

  test('a break may not start before the opening day', () => {
    const tmpPath = calendarConfig({ openingDay: '2026-12-22', breaks: [WINTER] })
    expect(() => loadSchoolConfig(tmpPath)).toThrow(/calendar\.breaks/)
    expect(loadSchoolConfig(calendarConfig({ openingDay: '2026-12-21', breaks: [WINTER] })).calendar?.openingDay).toBe(
      '2026-12-21',
    )
  })

  test('a speech may use {teacher}, {className}, {division} and {classSize}, and no other placeholder', () => {
    for (const line of ['你好{name}', '{teacher}和{ teacher }', '{}', '{Teacher}', '{teacher}{student}']) {
      const opening = calendarConfig({ openingSpeech: ['大家好', line], breaks: [] })
      expect(() => loadSchoolConfig(opening), line).toThrow(/calendar\.openingSpeech/)
      const onBreak = calendarConfig({ breaks: [{ ...WINTER, speech: [line] }] })
      expect(() => loadSchoolConfig(onBreak), line).toThrow(/calendar\.breaks/)
    }
  })

  test('a speech is a list of non-empty sentences, and a break name is not empty', () => {
    for (const calendar of [
      { openingSpeech: '开学啦', breaks: [] },
      { openingSpeech: [''], breaks: [] },
      { openingSpeech: [1], breaks: [] },
      { breaks: [{ ...WINTER, speech: '寒假结束啦' }] },
      { breaks: [{ ...WINTER, name: '' }] },
      { breaks: 'none' },
      {},
    ]) {
      expect(() => loadSchoolConfig(calendarConfig(calendar)), JSON.stringify(calendar)).toThrow(/calendar/)
    }
  })

  test('every calendar problem is reported together', () => {
    const tmpPath = calendarConfig({
      openingDay: '2026-02-30',
      openingSpeech: ['{name}'],
      breaks: [{ from: '2026-12-21', reopensOn: '2026-12-21' }],
    })
    for (const path of ['calendar.openingDay', 'calendar.openingSpeech', 'calendar.breaks']) {
      expect(() => loadSchoolConfig(tmpPath), path).toThrow(path)
    }
  })
})

test('a provider may carry requestExtras, which must be an object; the example leaves them out', () => {
  expect(loadSchoolConfig('config/school.example.json').llm.providers.main?.requestExtras).toBeUndefined()
  const withExtras = (requestExtras: unknown) =>
    writeTmpConfig((c) => {
      ;(c as any).llm.providers.main.requestExtras = requestExtras
    })
  expect(loadSchoolConfig(withExtras({ thinking: { type: 'disabled' } })).llm.providers.main?.requestExtras).toEqual({
    thinking: { type: 'disabled' },
  })
  for (const bad of ['disabled', 5, null, ['a'], true]) {
    expect(() => loadSchoolConfig(withExtras(bad)), JSON.stringify(bad)).toThrow(/requestExtras/)
  }
})

test('the example config has the model, lesson generation, switch and revocation settings', () => {
  const c = loadSchoolConfig('config/school.example.json')
  expect(Object.keys(c.llm.purposes).sort()).toEqual(
    ['answer', 'comment', 'lesson', 'questionGroups', 'secondLayerChat', 'secondLayerTeacher', 'weekly', 'wordList'],
  )
  expect(c.llm.providers.main).toEqual({
    kind: 'openai-compatible',
    baseUrl: 'https://llm.example.com/v1',
    apiKeyEnv: 'LLM_API_KEY',
    models: { 'example-model': { inputYuanPerMillion: 1, cachedInputYuanPerMillion: 0.5, outputYuanPerMillion: 2 } },
    contentRefusalMarkers: ['content refused'],
  })
  for (const purpose of Object.values(c.llm.purposes)) expect(purpose).toEqual({ provider: 'main', model: 'example-model' })
  expect(c.llm).toMatchObject({ timeoutSeconds: 60, retries: 1, maxConcurrent: 16, monthlyBudgetYuan: 300 })
  expect(c.lessonGeneration).toMatchObject({
    mode: 'api',
    horizonDays: 7,
    manualDeadlineSchoolDays: 3,
    retryMinutes: 60,
    timeoutSeconds: 180,
  })
  expect(c.lessonGeneration.direction).toHaveLength(3)
  expect(c.teacherAi).toEqual({ questionSampleSize: 60, answerLeadSeconds: 60, commentTimeoutSeconds: 20 })
  expect(c.secondLayer).toEqual({ implementation: 'llm', batchMillis: 1500, timeoutSeconds: 10, blocksPerStudentPerLesson: 5 })
  expect(c.switchDefaults).toEqual({
    teacherLlm: true,
    secondLayerTeacher: true,
    secondLayerChat: false,
    secondLayerSquare: false,
    square: true,
    clubDoudizhu: true,
    clubPoetry: true,
    clubArt: true,
    clubFootball: true,
    activityWall: true,
  })
  expect(c.switchRefreshSeconds).toBe(5)
  expect(c.revocationWindowDays).toBe(30)
})

test('lessonGeneration.reviewDays is optional, a positive whole number, and no shorter than horizonDays', () => {
  const none = writeTmpConfig((c) => delete (c.lessonGeneration as any).reviewDays)
  expect(loadSchoolConfig(none).lessonGeneration.reviewDays).toBeUndefined()
  const longer = writeTmpConfig((c) => {
    ;(c.lessonGeneration as any).horizonDays = 3
    ;(c.lessonGeneration as any).reviewDays = 8
  })
  expect(loadSchoolConfig(longer).lessonGeneration).toMatchObject({ horizonDays: 3, reviewDays: 8 })
  const same = writeTmpConfig((c) => ((c.lessonGeneration as any).reviewDays = (c.lessonGeneration as any).horizonDays))
  expect(() => loadSchoolConfig(same)).not.toThrow()
  for (const value of [0, 1.5, '7']) {
    const tmpPath = writeTmpConfig((c) => ((c.lessonGeneration as any).reviewDays = value))
    expect(() => loadSchoolConfig(tmpPath), String(value)).toThrow(/lessonGeneration\.reviewDays/)
  }
  const shorter = writeTmpConfig((c) => {
    ;(c.lessonGeneration as any).horizonDays = 7
    ;(c.lessonGeneration as any).reviewDays = 3
  })
  expect(() => loadSchoolConfig(shorter)).toThrow(/lessonGeneration\.reviewDays: must be >= lessonGeneration\.horizonDays/)
})

test('lessonGeneration.timeoutSeconds is a positive whole number of seconds', () => {
  for (const value of [0, 1.5, '180']) {
    const tmpPath = writeTmpConfig((c) => ((c.lessonGeneration as any).timeoutSeconds = value))
    expect(() => loadSchoolConfig(tmpPath), String(value)).toThrow(/lessonGeneration\.timeoutSeconds/)
  }
  const missing = writeTmpConfig((c) => delete (c.lessonGeneration as any).timeoutSeconds)
  expect(() => loadSchoolConfig(missing)).toThrow(/lessonGeneration: .*timeoutSeconds/)
})

test('llm.purposes must name a provider and a model that exist', () => {
  const noProvider = writeTmpConfig((c) => {
    ;((c.llm as any).purposes.answer as any).provider = 'nobody'
  })
  expect(() => loadSchoolConfig(noProvider)).toThrow(/llm\.purposes\.answer\.provider: .*nobody/)
  const noModel = writeTmpConfig((c) => {
    ;((c.llm as any).purposes.wordList as any).model = 'no-such-model'
  })
  expect(() => loadSchoolConfig(noModel)).toThrow(/llm\.purposes\.wordList\.model: .*no-such-model/)
  const missingPurpose = writeTmpConfig((c) => delete (c.llm as any).purposes.weekly)
  expect(() => loadSchoolConfig(missingPurpose)).toThrow(/llm\.purposes/)
  const badGroups = writeTmpConfig((c) => {
    ;((c.llm as any).purposes.questionGroups as any).provider = 'nobody'
  })
  expect(() => loadSchoolConfig(badGroups)).toThrow(/llm\.purposes\.questionGroups\.provider: .*nobody/)
})

test('llm.purposes.questionGroups may be left out: it goes where answer goes', () => {
  const without = writeTmpConfig((c) => delete (c.llm as any).purposes.questionGroups)
  const c = loadSchoolConfig(without)
  expect(c.llm.purposes.questionGroups).toBeUndefined()
  expect(purposeRoute(c, 'questionGroups')).toEqual(c.llm.purposes.answer)
})

test('teacherAi.answerLeadSeconds must be shorter than the shortest segment', () => {
  // The example's segments are 5 minutes apart, the last one 5 minutes before dismissal.
  for (const lead of [300, 301]) {
    const tmpPath = writeTmpConfig((c) => ((c.teacherAi as any).answerLeadSeconds = lead))
    expect(() => loadSchoolConfig(tmpPath), String(lead)).toThrow(/teacherAi\.answerLeadSeconds/)
  }
  const justFits = writeTmpConfig((c) => ((c.teacherAi as any).answerLeadSeconds = 299))
  expect(loadSchoolConfig(justFits).teacherAi.answerLeadSeconds).toBe(299)
  // The shortest segment counts, wherever it is: here the last one, from minute 25 to dismissal at minute 26.
  const shortLast = writeTmpConfig((c) => {
    c.lesson = { ...(c.lesson as object), dismissalMinute: 26 }
  })
  expect(() => loadSchoolConfig(shortLast)).toThrow(/teacherAi\.answerLeadSeconds: .*60 seconds/)
})

describe('the admin and model variables of loadEnv', () => {
  const base = { DATABASE_URL: 'postgres://x', SMTP_URL: 'smtp://mail:25' }
  const adminAll = { ADMIN_PATH: '/desk', ADMIN_PASSWORD_HASH: 'hash', ADMIN_TOTP_SECRET: 'secret' }

  test('read the prompts directory and the operator email; empty values count as unset', () => {
    expect(loadEnv({ ...base, PROMPTS_DIR: '/p', OPERATOR_EMAIL: 'ops@example.com' })).toMatchObject({
      promptsDir: '/p',
      operatorEmail: 'ops@example.com',
    })
    expect(loadEnv({ ...base, PROMPTS_DIR: '', OPERATOR_EMAIL: '' })).toMatchObject({
      promptsDir: 'data/prompts',
      operatorEmail: null,
    })
  })

  test('admin is on only when all three variables are set', () => {
    const warnings: string[] = []
    expect(loadEnv({ ...base, ...adminAll }, (m) => warnings.push(m)).admin).toEqual({
      path: '/desk',
      passwordHash: 'hash',
      totpSecret: 'secret',
    })
    expect(warnings).toEqual([])
  })

  test('admin is off without a warning when none is set, and with one naming what is missing when some are', () => {
    const warnings: string[] = []
    expect(loadEnv(base, (m) => warnings.push(m)).admin).toBeNull()
    expect(warnings).toEqual([])
    for (const missing of Object.keys(adminAll)) {
      const { [missing]: _, ...partial } = adminAll as Record<string, string>
      const seen: string[] = []
      expect(loadEnv({ ...base, ...partial }, (m) => seen.push(m)).admin, missing).toBeNull()
      expect(seen, missing).toHaveLength(1)
      expect(seen[0], missing).toContain(missing)
    }
  })

  test('ADMIN_PATH must start with / and not with /v1', () => {
    for (const path of ['desk', '/v1', '/v1/admin']) {
      expect(() => loadEnv({ ...base, ...adminAll, ADMIN_PATH: path }), path).toThrow(/ADMIN_PATH/)
    }
    expect(loadEnv({ ...base, ...adminAll, ADMIN_PATH: '/v2' }).admin?.path).toBe('/v2')
  })

  test('LLM_FAKE=1 turns the fake model on, but never with NODE_ENV=production', () => {
    expect(loadEnv(base).llmFake).toBe(false)
    expect(loadEnv({ ...base, LLM_FAKE: '1' }).llmFake).toBe(true)
    expect(loadEnv({ ...base, LLM_FAKE: '0' }).llmFake).toBe(false)
    expect(() => loadEnv({ ...base, LLM_FAKE: '1', NODE_ENV: 'production' })).toThrow(/LLM_FAKE.*NODE_ENV=production/)
    expect(loadEnv({ ...base, NODE_ENV: 'production' }).llmFake).toBe(false)
  })

  test('DEV_ASSIGN_ON_VERIFY=1 assigns at once, but never with NODE_ENV=production', () => {
    expect(loadEnv(base).devAssignOnVerify).toBe(false)
    expect(loadEnv({ ...base, DEV_ASSIGN_ON_VERIFY: '1' }).devAssignOnVerify).toBe(true)
    expect(loadEnv({ ...base, DEV_ASSIGN_ON_VERIFY: '0' }).devAssignOnVerify).toBe(false)
    expect(() => loadEnv({ ...base, DEV_ASSIGN_ON_VERIFY: '1', NODE_ENV: 'production' })).toThrow(/DEV_ASSIGN_ON_VERIFY.*NODE_ENV=production/)
  })
})

test('secondLayer.implementation accepts off and llm and rejects anything else', () => {
  const load = (v: string) => loadSchoolConfig(writeTmpConfig((c) => ((c.secondLayer as Record<string, unknown>).implementation = v)))
  expect(load('off').secondLayer.implementation).toBe('off')
  expect(load('llm').secondLayer.implementation).toBe('llm')
  expect(() => load('rules')).toThrow(/implementation/)
})

describe('model prices', () => {
  const withModel = (model: Record<string, unknown>) =>
    writeTmpConfig((c) => {
      const llm = c.llm as any
      llm.providers.main.models['example-model'] = model
    })
  const rates = { inputYuanPerMillion: 1, outputYuanPerMillion: 2 }
  const window = (over: Record<string, unknown> = {}) => ({
    inputYuanPerMillion: 0.5,
    outputYuanPerMillion: 1,
    weekdays: [1, 2, 3, 4, 5],
    from: '09:00',
    to: '12:00',
    ...over,
  })

  test('the example config has a cached input price and no windows', () => {
    const price = loadSchoolConfig('config/school.example.json').llm.providers.main?.models['example-model']
    expect(price?.cachedInputYuanPerMillion).toBeGreaterThanOrEqual(0)
    expect(price?.windows).toBeUndefined()
  })

  test('accepts a cached input price and windows', () => {
    const config = loadSchoolConfig(
      withModel({ ...rates, cachedInputYuanPerMillion: 0.1, windows: [window({ cachedInputYuanPerMillion: 0.05 }), window({ weekdays: [6], from: '00:00', to: '23:59' })] }),
    )
    expect(config.llm.providers.main?.models['example-model']?.windows).toHaveLength(2)
  })

  test('a window must end after it starts, with the path in the error', () => {
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window(), window({ from: '12:00', to: '09:00' })] }))).toThrow(
      /llm\.providers\.main\.models\.example-model\.windows\[1\]: from must be before to/,
    )
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window({ from: '09:00', to: '09:00' })] }))).toThrow(
      /windows\[0\]: from must be before to/,
    )
  })

  test('weekdays must be 1 to 7, not empty and without repeats', () => {
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window({ weekdays: [1, 1] })] }))).toThrow(
      /windows\[0\]: weekdays must not repeat a day/,
    )
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window({ weekdays: [0] })] }))).toThrow(/weekdays/)
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window({ weekdays: [8] })] }))).toThrow(/weekdays/)
    expect(() => loadSchoolConfig(withModel({ ...rates, windows: [window({ weekdays: [] })] }))).toThrow(/weekdays/)
  })

  test('prices must not be negative', () => {
    expect(() => loadSchoolConfig(withModel({ ...rates, cachedInputYuanPerMillion: -1 }))).toThrow(/cachedInputYuanPerMillion/)
  })
})
