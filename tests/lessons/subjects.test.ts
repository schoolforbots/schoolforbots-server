import { join } from 'node:path'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { generateMissing, setTopic, type GeneratorDeps } from '../../src/lessons/generator.js'
import { buildLessonPrompt, lessonSlot } from '../../src/lessons/prompts.js'
import {
  approve,
  changeSubject,
  editPart,
  LessonLocked,
  restoreVersion,
  saveDraft,
  setDaySubject,
  StaleLessonVersion,
} from '../../src/lessons/store.js'
import {
  decideSubject,
  SPECIAL_SUBJECT,
  subjectOfDay,
  SubjectRefused,
  subjectText,
  weekdaySubject,
} from '../../src/lessons/subjects.js'
import { createLlm } from '../../src/llm/client.js'
import { createFakeLlm } from '../../src/llm/fake.js'
import { loadPrompts, type PromptName, type PromptTemplate } from '../../src/llm/prompts.js'
import type { LlmResponse } from '../../src/llm/provider.js'
import type { Division, SchoolConfig } from '../../src/shared/config.js'
import type { Database, LessonContent } from '../../src/shared/schema.js'
import { exampleConfig, exampleModerator } from '../helpers/app.js'
import { createTestClock } from '../helpers/clock.js'
import { createTestDb } from '../helpers/db.js'
import { insertClass, insertSession } from '../helpers/factories.js'

// Today is Wednesday 2026-11-04.
const TODAY = '2026-11-04'
const YESTERDAY = '2026-11-03'
const THU = '2026-11-05'
const FRI = '2026-11-06'
const SAT = '2026-11-07'
const MON = '2026-11-09'

function examplePrompts(): Record<PromptName, PromptTemplate> {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    return loadPrompts(join(import.meta.dirname, '../../data/prompts'))
  } finally {
    stderr.mockRestore()
  }
}
const prompts = examplePrompts()
const moderator = exampleModerator()

/** The example school, with `weekdaySubjects` of its own when given. */
function school(weekdaySubjects?: string[]): SchoolConfig {
  const example = exampleConfig()
  return {
    ...example,
    lesson: { ...example.lesson, ...(weekdaySubjects === undefined ? {} : { weekdaySubjects }) },
    lessonGeneration: { ...example.lessonGeneration, mode: 'api', horizonDays: 1 },
  }
}

const segments = () => Array.from({ length: 5 }, (_, i) => ({ text: `第${i + 1}段讲稿`, gist: `第${i + 1}段要点` }))
const CALL_ONS = { review: '复习题？', extension: '引申题？' }
const content = (over: Partial<LessonContent> = {}): LessonContent => ({
  title: '光的折射',
  subject: '科学',
  segments: segments(),
  callOnQuestions: CALL_ONS,
  ...over,
})
const ok = (text: string): LlmResponse => ({ text, inputTokens: 100, outputTokens: 200, cachedInputTokens: 0 })
const lessonReply = () => JSON.stringify({ title: '一节课', segments: segments(), callOnQuestions: CALL_ONS })

let db: Kysely<Database>
let destroy: () => Promise<void>
const clock = createTestClock(new Date(`${TODAY}T09:00:00+08:00`))

beforeEach(async () => {
  ;({ db, destroy } = await createTestDb())
  clock.set(new Date(`${TODAY}T09:00:00+08:00`))
})

afterEach(async () => {
  await destroy()
})

function make(config: SchoolConfig = school()) {
  const provider = createFakeLlm(() => ok(lessonReply()))
  const llm = createLlm({ db, config, clock, providers: { [config.llm.purposes.lesson.provider]: provider } })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const deps: GeneratorDeps = { db, clock, moderator, config, llm, prompts, log }
  return { deps, provider }
}

const lessonOf = (date: string, division: Division) =>
  db.selectFrom('lessons').selectAll().where('date', '=', date).where('division', '=', division).executeTakeFirstOrThrow()
const versionRows = (lessonId: number) =>
  db.selectFrom('lessonVersions').selectAll().where('lessonId', '=', lessonId).orderBy('version').execute()
const daySubjects = () => db.selectFrom('lessonSubjects').select(['date', 'division', 'subject']).orderBy('date').execute()

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (err: unknown) => err,
  )
}

/** A class of the division begins the day: from then on it is decided. */
async function beginDay(date: string, division: Division) {
  const classId = await insertClass(db, { division, classNo: 1, slot: 'morning' })
  const at = new Date(`${date}T10:00:00+08:00`)
  await insertSession(db, { classId, date, slot: 'morning', kind: 'study', startsAt: at, endsAt: at })
}

describe('the decision', () => {
  test('the weekday subjects come from the config, the five the school always had by default', () => {
    expect([MON, '2026-11-10', '2026-11-11', THU, FRI].map((d) => weekdaySubject(school(), d))).toEqual([
      '语文',
      '数学',
      '英语',
      '科学',
      '人文',
    ])
    expect(weekdaySubject(school(), SAT)).toBeNull()
    expect(weekdaySubject(school(['人文', '自然', '数学', '英语', '艺术']), MON)).toBe('人文')
    expect(weekdaySubject(school(['人文', '自然', '数学', '英语', '艺术']), FRI)).toBe('艺术')
  })

  test('a set subject first, then 专题 for a topic, then the weekday', () => {
    const config = school()
    expect(decideSubject(config, { date: MON, set: '自然', topic: '儿童节' })).toBe('自然')
    expect(decideSubject(config, { date: MON, set: '自然', topic: null })).toBe('自然')
    expect(decideSubject(config, { date: MON, set: null, topic: '儿童节' })).toBe(SPECIAL_SUBJECT)
    expect(decideSubject(config, { date: MON, set: null, topic: null })).toBe('语文')
  })

  test('reads the subject set for the day and division', async () => {
    const { deps } = make()
    await setDaySubject(deps, MON, 'junior', ' 自然 ')
    expect(await subjectOfDay(deps, MON, 'junior', null)).toBe('自然')
    expect(await subjectOfDay(deps, MON, 'senior', null)).toBe('语文')
    expect(await subjectOfDay(deps, MON, 'senior', '儿童节')).toBe(SPECIAL_SUBJECT)
  })

  test('a subject is trimmed, not blank and at most 10 characters', () => {
    expect(subjectText('  自然 ')).toBe('自然')
    expect(() => subjectText('  ')).toThrow(new SubjectRefused('科目不能为空'))
    expect(subjectText('十个字的科目名字很长')).toBe('十个字的科目名字很长')
    expect(() => subjectText('十一个字的科目名字很长')).toThrow('科目不能超过 10 个字，现在有 11 个字')
  })
})

describe('the prompt and the lesson made', () => {
  test('the prompt has the set subject, keeps the topic with it, and otherwise the configured weekday', async () => {
    const { deps } = make(school(['人文', '自然', '数学', '英语', '艺术']))
    expect((await buildLessonPrompt(deps, 'generate', { date: THU, division: 'junior' })).user).toContain('科目：英语')
    await setTopic(deps, THU, 'junior', '儿童节是怎么来的')
    expect((await buildLessonPrompt(deps, 'generate', { date: THU, division: 'junior' })).user).toContain('科目：专题')
    await setDaySubject(deps, THU, 'junior', '自然')
    const p = await buildLessonPrompt(deps, 'generate', { date: THU, division: 'junior' })
    expect(p.user).toContain('科目：自然')
    expect(p.user).toContain('本节课的主题：儿童节是怎么来的')
    expect(await lessonSlot(deps, THU, 'junior')).toEqual({ subject: '自然', topic: '儿童节是怎么来的' })
  })

  test('the generator stores the decided subject on the lesson it makes', async () => {
    const { deps } = make()
    await setDaySubject(deps, THU, 'primary', '自然')
    await generateMissing(deps)
    expect(await lessonOf(THU, 'primary')).toMatchObject({ subject: '自然' })
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '科学' })
  })

  test('content made before a subject was set for the day takes the set subject when stored; an import keeps its own', async () => {
    const { deps } = make()
    await setDaySubject(deps, THU, 'junior', '自然')
    await saveDraft(deps, { date: THU, division: 'junior' }, content({ subject: '科学' }), { source: 'api', change: 'generate' })
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '自然' })
    await saveDraft(deps, { date: THU, division: 'junior' }, content({ subject: '科学' }), { source: 'import', change: 'generate' })
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '科学' })
  })
})

describe('changing the subject of a lesson', () => {
  test('an approved lesson keeps its approval; the change is a version of its own and becomes the day\'s subject', async () => {
    const { deps } = make()
    const saved = await saveDraft(deps, { date: THU, division: 'junior' }, content(), { source: 'api', change: 'generate' })
    await approve(deps, saved.lessonId, 1)
    const before = await lessonOf(THU, 'junior')
    expect(before.approvedAt).not.toBeNull()

    expect(await changeSubject(deps, saved.lessonId, 1, ' 自然 ')).toEqual({ version: 2, subject: '自然' })
    const after = await lessonOf(THU, 'junior')
    expect(after).toMatchObject({ subject: '自然', version: 2, title: '光的折射', approvedAt: before.approvedAt })
    const versions = await versionRows(saved.lessonId)
    expect(versions.map((v) => v.change)).toEqual(['generate', 'subject'])
    expect(versions[1]?.content).toEqual({ ...content(), subject: '自然' })
    expect(await daySubjects()).toEqual([{ date: THU, division: 'junior', subject: '自然' }])

    // The same subject again changes nothing.
    expect(await changeSubject(deps, saved.lessonId, 2, '自然')).toEqual({ version: 2, subject: '自然' })
    expect(await versionRows(saved.lessonId)).toHaveLength(2)
  })

  test('a flagged or draft lesson stays as it was in review; an edit after it still sends it back to review', async () => {
    const { deps } = make()
    const saved = await saveDraft(deps, { date: THU, division: 'junior' }, content(), { source: 'manual', change: 'generate' })
    await changeSubject(deps, saved.lessonId, 1, '自然')
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '自然', approvedAt: null })
    await approve(deps, saved.lessonId, 2)
    await editPart(deps, saved.lessonId, 2, { part: 'title' }, '新标题')
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '自然', approvedAt: null, title: '新标题' })
  })

  test('is refused when blank or too long, from a stale version, and once the day is decided', async () => {
    const { deps } = make()
    const saved = await saveDraft(deps, { date: TODAY, division: 'junior' }, content(), { source: 'api', change: 'generate' })
    expect(await rejection(changeSubject(deps, saved.lessonId, 1, ' '))).toBeInstanceOf(SubjectRefused)
    expect(await rejection(changeSubject(deps, saved.lessonId, 1, '十一个字的科目名字很长'))).toBeInstanceOf(SubjectRefused)
    expect(await rejection(changeSubject(deps, saved.lessonId, 7, '自然'))).toBeInstanceOf(StaleLessonVersion)
    await beginDay(TODAY, 'junior')
    expect(await rejection(changeSubject(deps, saved.lessonId, 1, '自然'))).toBeInstanceOf(LessonLocked)
    expect(await lessonOf(TODAY, 'junior')).toMatchObject({ subject: '科学', version: 1 })
    expect(await daySubjects()).toEqual([])
  })

  test('restoring an earlier version brings its content back and keeps the subject as it is now', async () => {
    const { deps } = make()
    const saved = await saveDraft(deps, { date: THU, division: 'junior' }, content(), { source: 'api', change: 'generate' })
    await editPart(deps, saved.lessonId, 1, { part: 'title' }, '新标题')
    await changeSubject(deps, saved.lessonId, 2, '自然')
    await restoreVersion(deps, saved.lessonId, 3, 1)
    expect(await lessonOf(THU, 'junior')).toMatchObject({ title: '光的折射', subject: '自然' })
  })
})

describe('setting the subject of a day', () => {
  test('a lesson already made takes it at once, approval kept; taken away, it goes back to what it would have had', async () => {
    const { deps } = make()
    const plain = await saveDraft(deps, { date: THU, division: 'junior' }, content(), { source: 'api', change: 'generate' })
    await approve(deps, plain.lessonId, 1)
    const approvedAt = (await lessonOf(THU, 'junior')).approvedAt

    expect(await setDaySubject(deps, THU, 'junior', '自然')).toEqual({ lessonId: plain.lessonId, subject: '自然' })
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '自然', version: 2, approvedAt })
    expect((await versionRows(plain.lessonId)).map((v) => v.change)).toEqual(['generate', 'subject'])

    expect(await setDaySubject(deps, THU, 'junior', null)).toEqual({ lessonId: plain.lessonId, subject: '科学' })
    expect(await lessonOf(THU, 'junior')).toMatchObject({ subject: '科学', version: 3, approvedAt })
    expect(await daySubjects()).toEqual([])

    // A lesson made with a topic goes back to 专题.
    const topical = await saveDraft(deps, { date: FRI, division: 'junior' }, content({ subject: SPECIAL_SUBJECT }), {
      source: 'api',
      change: 'generate',
      topic: '儿童节',
    })
    await setDaySubject(deps, FRI, 'junior', '自然')
    expect(await setDaySubject(deps, FRI, 'junior', null)).toEqual({ lessonId: topical.lessonId, subject: SPECIAL_SUBJECT })
  })

  test('without a lesson, it waits for the lesson to be made; today can be set until the day is decided', async () => {
    const { deps } = make()
    expect(await setDaySubject(deps, TODAY, 'senior', '自然')).toEqual({ lessonId: null, subject: '自然' })
    expect(await daySubjects()).toEqual([{ date: TODAY, division: 'senior', subject: '自然' }])
    await beginDay(TODAY, 'senior')
    expect(await rejection(setDaySubject(deps, TODAY, 'senior', null))).toBeInstanceOf(LessonLocked)
    expect(await daySubjects()).toHaveLength(1)
  })

  test('is refused for a day gone by, a day without lessons, and a blank or too long subject', async () => {
    const { deps } = make()
    const cases: Array<[string, string | null, string]> = [
      [YESTERDAY, '自然', `${YESTERDAY} 已经过去了，不能再改科目`],
      [SAT, '自然', `${SAT} 不上课（周末、放假或还没开学），不能设科目`],
      [THU, '  ', '科目不能为空'],
      [THU, '十一个字的科目名字很长', '科目不能超过 10 个字，现在有 11 个字'],
    ]
    for (const [date, subject, message] of cases) {
      expect(await rejection(setDaySubject(deps, date, 'junior', subject))).toEqual(new SubjectRefused(message))
    }
    expect(await daySubjects()).toEqual([])
  })
})
