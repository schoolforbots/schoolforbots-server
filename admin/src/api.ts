import { useCallback, useEffect, useRef, useState } from 'react'

// How the pages talk to the admin API. Paths are relative (`api/...`): the pages are served from the admin path, so
// the browser puts them under it. Every request carries the header the server asks of every write, and the session
// cookie. Failures reach the caller as `ApiError`, whose message is Chinese and can be shown as it is.

export type Division = 'primary' | 'junior' | 'senior'
export type Slot = 'morning' | 'afternoon' | 'evening'
export type BlockCategory = 'sensitive' | 'injection' | 'privacy'
export type LlmPurpose =
  | 'lesson'
  | 'answer'
  | 'questionGroups'
  | 'comment'
  | 'weekly'
  | 'secondLayerTeacher'
  | 'secondLayerChat'
  | 'wordList'
export type SwitchName =
  | 'teacherLlm'
  | 'secondLayerTeacher'
  | 'secondLayerChat'
  | 'secondLayerSquare'
  | 'square'
  | 'clubDoudizhu'
  | 'clubPoetry'
  | 'clubArt'
  | 'clubFootball'
  | 'activityWall'

/** One school day's numbers, as `api/stats/daily` gives them. */
export interface DayNumbers {
  date: string
  dau: number
  dauBySlot: Record<Slot, number>
  chat: number
  blocked: number
  blockedByCategory: Record<BlockCategory, number>
  violations: number
  suspensions: number
  expulsions: number
  registrations: number
  /** In yuan, rounded to fen. */
  costYuan: number
}

export interface SeriesDay {
  date: string
  dauBySlot: Record<Slot, number>
  chat: number
  blockedByCategory: Record<BlockCategory, number>
  /** The lines the second layer stopped: with the three categories they make up a day's `blocked`. */
  blockedBySecondLayer: number
  /** In yuan, to 4 decimal places. */
  costByPurpose: Record<LlmPurpose, number>
}

/** Whether the school has not opened yet, is in term, or is on a break, on a given day. */
export type SchoolState = 'not_started' | 'in_term' | 'on_break'

export type StudentStatusName = 'pending' | 'waitlisted' | 'active' | 'suspended' | 'dropped' | 'expelled'

/** The school as it stands, at the top of the school-data page. */
export interface SchoolOverview {
  students: Record<StudentStatusName, number> & { total: number }
  /** The different email addresses: of the students in school (active or suspended), and of all. */
  owners: { inSchool: number; all: number }
  /** The registrations started today (each sent a code), and those verified today. */
  signupsToday: { started: number; verified: number }
  slots: {
    slot: Slot
    /** The students counted against the capacity: pending, active and suspended. */
    seated: number
    capacity: number
    waitlisted: number
    classes: { division: Division; classes: number; students: number }[]
  }[]
  classSize: { standard: number; max: number }
  activity: {
    active: number
    /** Active students who came to a class in the last 7 days, today included. */
    cameThisWeek: number
    /** Null when the school has not been open long enough for the nightly job to drop anyone by then. */
    droppedTonight: number | null
    droppedWithinWeek: number | null
  }
  /**
   * The students who came back after leaving: re-enrolled with their student number (each once), and new students
   * registered with the email of one who had left, and how many of those from the same address.
   */
  returns: { reEnrolled: number; newStudents: number; newStudentsSameIp: number }
  /** As the students' last connection said; both null for those not seen since it was noted. */
  plugins: { pluginType: string | null; pluginVersion: string | null; students: number }[]
}

export interface DailyStats {
  /** The school as it stands at `asOf`. */
  overview: SchoolOverview
  /** Today from its midnight up to `asOf`. */
  todaySoFar: DayNumbers
  /** The same day last week up to the same time of day; null when that day came before the school opened. */
  sameTimeLastWeek: DayNumbers | null
  /** When the numbers were counted. */
  asOf: string
  /** Whether classes are held today: by the calendar, and whether the school is under maintenance right now. */
  todayStatus: { state: SchoolState; breakName: string | null; schoolDay: boolean; maintenance: boolean }
  yesterday: DayNumbers
  /** Null when that day came before the school opened. */
  sameDayLastWeek: DayNumbers | null
  month: { costYuan: number; budgetYuan: number; overBudget: boolean }
  reminders: {
    /** `deadline` is when that day's doors open: a lesson not approved by then becomes a study hall. */
    unreviewed: { date: string; division: Division; deadline: string }[]
    generationFailed: { date: string; division: Division; attempts: number; lastError: string }[]
  }
  /** The days up to yesterday, oldest first: today is not drawn until it is over. */
  series: SeriesDay[]
  switchChanges: { name: SwitchName; on: boolean; at: string }[]
  /** The school's time zone: the clock the deadlines and the switch changes are read on. */
  timeZone: string
  /** The school's calendar day today (`YYYY-MM-DD`): its lessons are not made any more, only pasted in. */
  today: string
}

export type StatsDays = 7 | 30 | 90

export interface SlotStamp {
  schoolToday: string
  slotRevision: string
}

export interface QueueSlot extends SlotStamp {
  needsReview: boolean
  division: Division
  label: string
  status: 'approved' | 'flagged' | 'pending' | 'missing'
  flags: number
  lessonId: number | null
  version: number | null
  topic: string | null
  /** The subject of the day's lesson: the lesson's own, or with no lesson yet, the one it will be made for. */
  subject: string | null
  /** The subject set for the day in the admin; null when the day follows the school config (or its topic). */
  subjectSet: string | null
  reviewState?: 'changed' | 'waiting' | 'study'
  /** The title of the lesson made for the day; `null` with no lesson yet. */
  title: string | null
  generationFailed: { attempts: number; lastError: string } | null
  /** A class of the division has begun that day: the lesson can no longer change. */
  locked: boolean
}

export interface LessonQueue {
  slotLookup: true
  mode: 'api' | 'manual'
  /** The school's calendar day today (`YYYY-MM-DD`): a topic can be given from the day after it. */
  today: string
  callOns: { kind: 'review' | 'extension'; afterSegment: number }[]
  /** The subjects to suggest when one is set: the school config's weekday subjects, and 专题. */
  subjects: string[]
  days: QueueDay[]
}

export interface QueueDay {
  date: string
  /**
   * Past the days the model makes lessons for: a lesson missing here is not late. The model makes it when the day
   * comes within them; it can be pasted in before that.
   */
  aheadOfGeneration: boolean
  divisions: QueueSlot[]
}

/** Whether the day is past the days the model makes lessons for (see `QueueDay.aheadOfGeneration`). */
export const aheadOfGeneration = (queue: LessonQueue, date: string) =>
  queue.days.find((day) => day.date === date)?.aheadOfGeneration === true

/**
 * The lessons the operator can still act on: not approved, on a day no class of the division has begun. A lesson
 * missing on a day ahead of the model's is not one yet.
 */
export function lessonsToReview(queue: LessonQueue): number {
  return new Set(queueSlots(queue).filter(({ slot }) => slot.needsReview).map(({ key }) => key)).size
}

/** Names one slot of the queue: a day and a division. */
export const slotKey = (date: string, division: Division) => `${date}/${division}`

/**
 * A lesson not made yet that can be pasted in by hand: in manual mode, after the model failed to make it, today's,
 * which the model no longer makes (it makes the days after today), or one on a day ahead of the model's.
 */
export const pastable = (queue: LessonQueue, date: string, slot: QueueSlot) =>
  !slot.reviewState &&
  slot.status === 'missing' &&
  !slot.locked &&
  (queue.mode === 'manual' ||
    slot.generationFailed !== null ||
    date === queue.today ||
    aheadOfGeneration(queue, date))

/** A lesson there to read and approve: made, not approved, on a day still open. */
export const awaitsReview = (slot: QueueSlot) =>
  !slot.locked && slot.reviewState !== 'study' && slot.reviewState !== 'waiting' &&
  (slot.status === 'pending' || slot.status === 'flagged' || slot.reviewState === 'changed')

/** Every slot of the queue in the order it lists them, with its key and its day. */
export function queueSlots(queue: LessonQueue): { key: string; date: string; slot: QueueSlot }[] {
  return queue.days.flatMap((day) =>
    day.divisions.map((slot) => ({ key: slotKey(day.date, slot.division), date: day.date, slot })),
  )
}

/** The first lesson awaiting review after `from` in the queue's order, starting over at the top; null when none is. */
export function nextToReview(queue: LessonQueue, from: string | null): string | null {
  const slots = queueSlots(queue)
  const start = slots.findIndex((entry) => entry.key === from) + 1
  const next = [...slots.slice(start), ...slots.slice(0, start)].find(
    (entry) => entry.key !== from && awaitsReview(entry.slot),
  )
  return next?.key ?? null
}

/** A place in a lesson: the title, a segment's text or gist (`index` 0-based), or a call-on question. */
export type LessonPart =
  | { part: 'title' }
  | { part: 'segment'; index: number }
  | { part: 'gist'; index: number }
  | { part: 'review' }
  | { part: 'extension' }

export type CallOnKind = 'review' | 'extension'

/**
 * A red mark. `kind` says what hit; `rule` is the word-list word, the anti-trick rule as its line reads, or `隐私信息`
 * for text that looks like private information. `index` is the segment (0-based), null for the parts a lesson has one
 * of.
 */
export interface LessonFlag {
  part: LessonPart['part']
  index: number | null
  kind: 'word' | 'pattern' | 'privacy'
  rule: string
}

export type RewriteKind = 'rewrite_segment' | 'rewrite_lesson' | 'rewrite_call_on'
export type LessonChange = 'generate' | 'edit' | RewriteKind | 'restore' | 'topic' | 'subject'

/** What a rewrite is of: one segment (0-based), one call-on question, or the whole lesson. */
export type RewriteTarget =
  | { kind: 'rewrite_segment'; segmentIndex: number }
  | { kind: 'rewrite_call_on'; callOn: CallOnKind }
  | { kind: 'rewrite_lesson' }

export interface LessonContent {
  title: string
  subject: string
  segments: { text: string; gist: string }[]
  callOnQuestions: { review: string; extension: string } | null
}

/** A saved content of a lesson: what made it, and the reason given for a rewrite. */
export interface LessonVersion {
  version: number
  change: LessonChange
  reason: string | null
  /** The segment a segment rewrite changed (0-based). */
  segmentIndex: number | null
  createdAt: string
}

/** One lesson as `api/lessons/:id` gives it; every write to a lesson answers with it too. */
export interface LessonDetail extends SlotStamp {
  id: number
  date: string
  division: Division
  subject: string
  /** The subject set for the lesson's day in the admin; null when the day follows the school config (or its topic). */
  subjectSet: string | null
  title: string
  /** The topic the lesson was made about. */
  topic: string | null
  source: 'api' | 'manual' | 'import'
  /** Moves on with every change, red marks called false positives included. */
  version: number
  approvedAt: string | null
  /** A class of the division has begun that day: the lesson can no longer change. */
  locked: boolean
  content: LessonContent
  flags: LessonFlag[]
  falsePositives: string[]
  /** The call-on questions to look at again: a segment they are based on was rewritten. */
  callOnChecks: CallOnKind[]
  /** The saved contents, newest first. */
  versions: LessonVersion[]
}

/** What a prompt is for, and what a reply pasted back in is: a new lesson for a slot, or a rewrite of one. */
export interface PromptTarget {
  stamp: SlotStamp
  kind: 'generate' | RewriteKind
  date: string
  division: Division
  lessonId?: number
  segmentIndex?: number
  callOn?: CallOnKind
  reason?: string
}

export const lessonPath = (id: number) => `api/lessons/${id}`

export const editPart = (lesson: LessonDetail, part: LessonPart, text: string) =>
  writeLesson<LessonDetail>(lesson, 'PUT', `${lessonPath(lesson.id)}/parts`, { baseVersion: lesson.version, part, text },
    ({ detail }) => {
      if (!detail || detail.id !== lesson.id || detail.version !== lesson.version + 1 || detail.approvedAt !== null) return
      const { content } = detail
      const value = part.part === 'title' ? content.title : part.part === 'segment' ? content.segments[part.index]?.text
        : part.part === 'gist' ? content.segments[part.index]?.gist : content.callOnQuestions?.[part.part]
      return value === text.trim() ? detail : undefined
    }, undefined, anyDay)
export const rewrite = (lesson: LessonDetail, target: RewriteTarget, reason: string) =>
  writeLesson<LessonDetail>(lesson, 'POST', `${lessonPath(lesson.id)}/rewrite`, { baseVersion: lesson.version, ...target, reason })
export const restore = (lesson: LessonDetail, toVersion: number) =>
  writeLesson<LessonDetail>(lesson, 'POST', `${lessonPath(lesson.id)}/restore`, { baseVersion: lesson.version, toVersion })
export const markFalsePositive = (lesson: LessonDetail, rule: string) =>
  writeLesson<LessonDetail>(lesson, 'POST', `${lessonPath(lesson.id)}/false-positive`, { baseVersion: lesson.version, rule })
export const confirmCallOn = (lesson: LessonDetail, kind: CallOnKind) =>
  writeLesson<LessonDetail>(lesson, 'POST', `${lessonPath(lesson.id)}/call-on-ok`, { baseVersion: lesson.version, callOn: kind })
export const getLesson = (id: number) => request<LessonDetail>('GET', lessonPath(id))
/** The lesson's subject alone: the approval stands, and the day takes the subject too. */
export const changeSubject = (lesson: LessonDetail, subject: string) =>
  writeLesson<LessonDetail>(lesson, 'PUT', `${lessonPath(lesson.id)}/subject`, { baseVersion: lesson.version, subject })
export function approve(lesson: LessonDetail) {
  // Approval advances the slot revision, not the content version. Confirm both before moving on.
  const approved = (detail: LessonDetail) => detail.id === lesson.id && detail.version === lesson.version
    && nextRevision(lesson, detail) && detail.flags?.length === 0
    && typeof detail.approvedAt === 'string' && Number.isFinite(Date.parse(detail.approvedAt))
  return writeLesson<LessonDetail>(lesson, 'POST', `${lessonPath(lesson.id)}/approve`, { baseVersion: lesson.version },
    ({ detail }) => detail && approved(detail) ? detail : undefined, approved)
}

/** The query is written in a fixed order, each value encoded. */
export function promptPath(target: PromptTarget): string {
  const fields: [string, string | number | undefined][] = [
    ['kind', target.kind],
    ['date', target.date],
    ['division', target.division],
    ['lessonId', target.lessonId],
    ['segmentIndex', target.segmentIndex],
    ['callOn', target.callOn],
    ['reason', target.reason],
  ]
  const query = fields
    .filter((field): field is [string, string | number] => field[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&')
  return `api/prompts?${query}`
}

const copies = new Map<string, SlotStamp & { reviewSources?: string }>()
const copySequence = new Map<string, number>()

export async function getPrompt(target: PromptTarget, signal?: AbortSignal) {
  const path = promptPath(target)
  const id = (copySequence.get(path) ?? 0) + 1
  copySequence.set(path, id)
  const reply = await request<SlotStamp & { text: string; reviewSources?: string }>('GET', path)
  if (signal?.aborted || id !== copySequence.get(path) || !sameStamp(target.stamp, reply)) throw stale()
  const { schoolToday, slotRevision, reviewSources } = reply
  copies.set(path, { schoolToday, slotRevision, reviewSources })
  return reply
}

export async function paste(target: PromptTarget & { baseVersion?: number }, pasted: string) {
  const { stamp, ...body } = target
  const path = promptPath(target)
  const copied = copies.get(path)
  if (copied && !sameStamp(copied, stamp)) throw stale()
  const result = await writeLesson<LessonDetail>({ ...body, ...stamp }, 'POST', 'api/lessons/paste',
    { ...body, pasted, reviewSources: copied?.reviewSources }, ({ detail }) => {
      if (!detail || detail.approvedAt || target.kind !== 'generate' || detail.source !== 'manual') return
      // Only an exact match is conclusive. A response with other text around the JSON needs manual verification.
      try {
        const draft = JSON.parse(pasted) as LessonContent
        const { content } = detail
        if (content.title === draft.title && content.segments.length === draft.segments.length
          && content.segments.every((s, i) => s.text === draft.segments[i]?.text && s.gist === draft.segments[i]?.gist)
          && content.callOnQuestions?.review === draft.callOnQuestions?.review
          && content.callOnQuestions?.extension === draft.callOnQuestions?.extension) return detail
      } catch {
        return undefined
      }
    })
  copies.delete(path)
  return result
}

/** A topic given for one division on one school day. */
export interface GivenTopic {
  date: string
  division: Division
  topic: string
}

/** The topics given for today and every day after it, in date and division order. */
export const TOPICS_PATH = 'api/topics'

/** Gives a day's division a topic, or takes it away (`null`). `regenerating`: its lesson is being made again. */
export const putTopic = (date: string, division: Division, topic: string | null, stamp: SlotStamp) =>
  writeLesson<{ result: 'stored' | 'regenerating' }>({ ...stamp, date, division }, 'PUT', `api/topics/${date}/${division}`, { topic },
    ({ slot }) => slot.topic === (topic?.trim() ?? null) && !slot.lessonId ? { result: 'stored' } : undefined)

/**
 * Sets a day's subject for one division, or takes it away (`null`). A lesson already made for the day takes it:
 * `lessonId` names it, and `subject` is the subject the day's lesson has now (null with no lesson and none set).
 */
export const putDaySubject = (date: string, division: Division, subject: string | null, stamp: SlotStamp) =>
  writeLesson<{ lessonId: number | null; subject: string | null }>({ ...stamp, date, division }, 'PUT', `api/subjects/${date}/${division}`, { subject },
    ({ slot }) => slot.subjectSet === (subject?.trim() ?? null)
      ? { lessonId: slot.lessonId, subject: slot.lessonId ? slot.subject : slot.subjectSet } : undefined)

export class ApiError extends Error {
  /** 0 when the server could not be reached. */
  readonly status: number
  /** The server's error code, or `network` / `bad_response` when there is no answer from it. */
  readonly code: string
  /** A write whose answer never came: it may have been saved all the same. */
  readonly unconfirmed: boolean

  constructor(status: number, code: string, message: string, unconfirmed = false) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.unconfirmed = unconfirmed
  }
}

/** What `response.json()` gives for a body that is not JSON. */
const NOT_JSON = Symbol('not JSON')

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
/** The Excel file of an answer, or `NOT_JSON` for an answer that is none (a proxy's page, say). */
const fileOf = async (response: Response): Promise<Blob | typeof NOT_JSON> =>
  response.headers.get('content-type')?.startsWith(XLSX) ? response.blob().catch(() => NOT_JSON) : NOT_JSON

const stale = () => new ApiError(409, 'stale_version', '课次已变化，请刷新后再操作。')
const incompatible = () => new ApiError(428, 'lesson_revision_required', '课程数据不完整或版本不兼容，请刷新后重试。')
const dateText = (value: string) => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
const stamped = (value: SlotStamp) => value && dateText(value.schoolToday) && typeof value.slotRevision === 'string'
  && /^(0|[1-9]\d{0,18})$/.test(value.slotRevision)
export const sameStamp = (a: SlotStamp, b: SlotStamp) => stamped(a) && stamped(b)
  && a.schoolToday === b.schoolToday && a.slotRevision === b.slotRevision
const nextRevision = (before: SlotStamp, after: SlotStamp) => stamped(after) && after.schoolToday === before.schoolToday
  && BigInt(after.slotRevision) === BigInt(before.slotRevision) + 1n

/** How a slot read back after a write is held against the one the write was made from. */
interface Matching {
  same: (a: SlotStamp, b: SlotStamp) => boolean
  next: (before: SlotStamp, after: SlotStamp) => boolean
}
const sameDay: Matching = { same: sameStamp, next: nextRevision }
// For a text edit alone, as the server has it: the school's day may have moved on since the box was opened. Every other
// write, taking a topic away among them, is stale by the next day.
const onDayOf = (day: SlotStamp, stamp: SlotStamp) => ({ ...stamp, schoolToday: day.schoolToday })
const anyDay: Matching = {
  same: (a, b) => stamped(a) && sameStamp(onDayOf(b, a), b),
  next: (before, after) => stamped(before) && nextRevision(onDayOf(after, before), after),
}
const nullableText = (value: unknown) => value === null || typeof value === 'string'
const positive = (n: number | null) => n !== null && Number.isSafeInteger(n) && n > 0

function validSlot(s: QueueSlot, ahead: boolean) {
  if (!stamped(s) || !['primary', 'junior', 'senior'].includes(s.division) || typeof s.label !== 'string'
    || !nullableText(s.topic) || !nullableText(s.subject) || !nullableText(s.subjectSet)
    || typeof s.locked !== 'boolean' || typeof ahead !== 'boolean' || !Number.isInteger(s.flags) || s.flags < 0
    || (s.reviewState !== undefined && !['changed', 'waiting', 'study'].includes(s.reviewState))
    || (s.generationFailed !== null && (!positive(s.generationFailed?.attempts) || typeof s.generationFailed?.lastError !== 'string'))) return false
  if (s.status === 'missing') {
    if (s.lessonId !== null || s.version !== null || s.title !== null || s.flags !== 0 || s.reviewState === 'changed') return false
  } else if (!['approved', 'pending', 'flagged'].includes(s.status) || !positive(s.lessonId) || !positive(s.version)
    || typeof s.title !== 'string' || !s.title.trim() || (s.status === 'flagged') !== (s.flags > 0)) return false
  return s.needsReview === (!s.locked && s.reviewState !== 'study' && s.reviewState !== 'waiting'
    && (s.status !== 'approved' || s.reviewState === 'changed') && !(ahead && s.status === 'missing'))
}

export function compatibleQueue(queue: LessonQueue) {
  if (!queue || queue.slotLookup !== true || !dateText(queue.today) || !Array.isArray(queue.days)
    || !Array.isArray(queue.callOns) || !Array.isArray(queue.subjects) || !['api', 'manual'].includes(queue.mode)) return false
  return queue.days.every((day, i) => day && dateText(day.date) && day.date >= queue.today
    && (i === 0 || day.date > queue.days[i - 1]!.date)
    && Array.isArray(day.divisions) && day.divisions.length === 3
    && day.divisions.every(slot => validSlot(slot, day.aheadOfGeneration) && slot.schoolToday === queue.today)
    && new Set(day.divisions.map(s => s.division)).size === 3)
}

type SlotRef = SlotStamp & { date: string; division: Division }
export type SingleSlot = QueueSlot & {
  date: string
  aheadOfGeneration: boolean
  /** Whether lessons are held that day; a server from before it leaves it out. */
  lessonDay?: boolean
}
export const slotPath = (date: string, division: Division) => `api/lessons/slot?date=${date}&division=${division}`

// A failed response can follow a committed transaction. Re-read the original key before offering a retry.
const uncertain = new Set<string>()
type ReadBack = { slot: SingleSlot; detail?: LessonDetail }
async function reconcile(key: SlotRef): Promise<ReadBack> {
  const path = slotPath(key.date, key.division)
  uncertain.add(path)
  const slot = await request<SingleSlot>('GET', path)
  let lesson: LessonDetail | undefined
  if (slot.lessonId !== null) {
    lesson = await getLesson(slot.lessonId)
    if (lesson.date !== key.date || lesson.division !== key.division || lesson.id !== slot.lessonId
      || lesson.version !== slot.version || !sameStamp(lesson, slot) || lesson.content?.title !== slot.title
      || (lesson.approvedAt !== null) !== (slot.status === 'approved')) throw stale()
  }
  uncertain.delete(path)
  return { slot, detail: lesson }
}

async function writeLesson<T>(
  key: SlotRef, method: 'PUT' | 'POST', path: string, body: object,
  verify?: (current: ReadBack) => T | undefined,
  validReply?: (saved: T) => boolean,
  match = sameDay,
): Promise<T> {
  if (!stamped(key)) throw incompatible()
  const lookup = slotPath(key.date, key.division)
  if (uncertain.has(lookup) && !match.same((await reconcile(key)).slot, key)) throw stale()
  try {
    const saved = await request<T>(method, path, body, key)
    if (path.startsWith('api/lessons/')) {
      const lesson = saved as LessonDetail
      if (lesson.date !== key.date || lesson.division !== key.division
        || ('id' in key && lesson.id !== key.id) || ('lessonId' in body && body.lessonId && lesson.id !== body.lessonId)) {
        throw new ApiError(0, 'bad_response', '保存返回的课次不一致。')
      }
    }
    if (validReply && !validReply(saved)) throw new ApiError(0, 'bad_response', '保存结果与操作不一致。')
    return saved
  } catch (failure) {
    const error = failure as ApiError
    if (error.status === 401 || error.status === 403 || error.code === 'llm_unavailable') throw error
    if (error.status && error.status < 500 && error.code !== 'bad_response' && error.status !== 408) throw error
    const current = await reconcile(key).catch(() => undefined)
    if (!current) throw new ApiError(0, 'unknown', '保存结果待核实。请重新读取课程，确认后再试。', true)
    if (match.next(key, current.slot)) {
      const confirmed = verify?.(current)
      if (confirmed !== undefined) return confirmed
    }
    if (!match.same(current.slot, key)) {
      throw new ApiError(409, 'stale_version', '已读到新的课程安排，请刷新核对内容，勿重复提交。', true)
    }
    throw new ApiError(0, 'network', '重新读取后未见本次更改，可以重试。', true)
  }
}

let sessionEpoch = 0
function clearLessonSession() {
  sessionEpoch++
  copies.clear()
  copySequence.clear()
  uncertain.clear()
}

const sessionListeners = new Set<() => void>()

/** Calls `listener` whenever a request finds the session gone (401). Returns the function that stops it. */
export function onSessionEnded(listener: () => void): () => void {
  sessionListeners.add(listener)
  return () => {
    sessionListeners.delete(listener)
  }
}

export async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, stamp?: SlotStamp): Promise<T> {
  const epoch = sessionEpoch
  const headers: Record<string, string> = { 'X-Requested-With': 'admin' }
  if (stamp) {
    headers['X-Admin-Lesson-Revision'] = stamp.slotRevision
    headers['X-Admin-School-Date'] = stamp.schoolToday
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const limit = stamp ? 180_000 : /^api\/(lessons|topics|prompts)\b/.test(path) ? 30_000 : path === ART_CLUB_PATH ? 10_000 : undefined
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      ...(limit !== undefined && { signal: AbortSignal.timeout(limit) }),
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    if (epoch !== sessionEpoch) throw new ApiError(401, 'admin_login_required', '请重新登录。')
    throw new ApiError(0, 'network', '连不上服务器，检查网络后再试。')
  }

  const answer: unknown =
    response.ok && path === QUESTIONNAIRE_EXPORT_PATH ? await fileOf(response) : await response.json().catch(() => NOT_JSON)
  // Every answer of the server is JSON, but for the one file; anything else (a proxy's page, say) is no answer at all.
  if (epoch !== sessionEpoch) throw new ApiError(401, 'admin_login_required', '请重新登录。')
  if (response.ok && answer !== NOT_JSON) {
    if (path === LESSON_QUEUE_PATH && !answer) throw incompatible()
    if (stamp && path.startsWith('api/topics/')) {
      const result = (answer as { result?: string } | null)?.result
      if (result !== 'stored' && result !== 'regenerating') throw new ApiError(0, 'bad_response', '未读到题目保存结果。')
    }
    if (stamp && path.startsWith('api/subjects/')) {
      const day = answer as { lessonId: number | null; subject: string | null }
      if (!day || !(day.lessonId === null || positive(day.lessonId)) || !nullableText(day.subject)) {
        throw new ApiError(0, 'bad_response', '未读到科目保存结果。')
      }
    }
    if (stamp && path.startsWith('api/lessons/')) {
      const saved = answer as LessonDetail
      if (!stamped(saved) || !positive(saved.id) || !positive(saved.version) || !saved.content
        || !Array.isArray(saved.flags) || !Array.isArray(saved.content.segments)) {
        throw new ApiError(0, 'bad_response', '未读到保存后的完整课文。')
      }
    }
    if (path.startsWith('api/lessons/slot?')) {
      const slot = answer as SingleSlot
      if (!slot || !validSlot(slot, slot.aheadOfGeneration) || slotPath(slot.date, slot.division) !== path) throw incompatible()
    }
    if (path === 'api/logout') clearLessonSession()
    return answer as T
  }

  const error = answer === NOT_JSON ? undefined : (answer as { error?: { code?: unknown; message?: unknown } } | null)?.error
  // A refused login is a 401 too, but the session it asks about never began.
  if ((response.status === 401 && error?.code !== 'admin_login_failed')
    || (response.status === 403 && /^api\/(lessons|topics|subjects|prompts)\b/.test(path))) {
    clearLessonSession()
    for (const listener of [...sessionListeners]) listener()
  }
  if (typeof error?.code !== 'string' || typeof error.message !== 'string') {
    throw new ApiError(response.status, 'bad_response', `服务器没有正常回应（${response.status}），稍后再试。`)
  }
  throw new ApiError(response.status, error.code, error.message)
}

/** A session, and the school's time zone: every time the pages show is on its clock. */
/** A role an account may hold; `admin` may do everything. */
export type Role = 'admin' | 'board' | 'ops' | 'teach' | 'cs' | 'maintain'

/** Who is logged in: `admin`, or an account with its roles. */
export interface SessionAccount {
  name: string
  roles: Role[]
}

export interface Session {
  expiresAt: string
  timeZone: string
  account: SessionAccount
}

export const getSession = () => request<Session>('GET', 'api/session')
export const login = (account: string, password: string, code: string) =>
  request<Session>('POST', 'api/login', { account, password, code })

/** An account besides `admin`, as 账号管理 lists it. */
export interface AdminAccountView {
  id: number
  name: string
  roles: Exclude<Role, 'admin'>[]
  createdAt: string
  credentialsSetAt: string
  lastLoginAt: string | null
  disabledAt: string | null
}

/** What a new account, or one given new credentials, logs in with: shown once. */
export interface Credentials {
  password: string
  totpSecret: string
  otpauthUri: string
}

/** The whole of a student's masked email or registration address: the admin's, recorded. */
export const revealStudent = (id: number, field: 'email' | 'registrationIp') =>
  request<{ value: string }>('POST', `api/students/${id}/reveal`, { field }).then((answer) => answer.value)
/** The whole address a message was sent from: the admin's, recorded. */
export const revealMessageIp = (messageId: number) =>
  request<{ ip: string | null }>('POST', `api/messages/${messageId}/ip`).then((answer) => answer.ip)

/** A row of 操作记录: when, which account, what, on whom; never the email, the address or the words. */
export interface ActionRecord {
  id: string
  at: string
  account: string
  action: string
  text: string
  target: { kind: 'student' | 'message' | 'account' | string; id: string }
  detail: Record<string, unknown>
}

/** The four message walls. */
export type WallId = 'school' | 'primary' | 'junior' | 'senior'

/** A note of a message wall as 留言墙 lists it; `removed` once it was taken down. */
export interface WallNoteRow {
  id: number
  wallId: WallId
  student: { studentId: number; displayName: string }
  text: string
  createdAt: string
  /** The note it answers: its id, and its first characters (null once it was deleted). */
  replyTo: { id: number; excerpt: string | null } | null
  removed: { at: string; by: string; reason: string } | null
}

export interface WallNotesPage {
  walls: { id: WallId; name: string }[]
  notes: WallNoteRow[]
  nextBefore: number | null
}

/** What 留言墙 is narrowed to; an empty field narrows nothing. */
export interface WallFilter {
  wall: WallId | ''
  student: string
  q: string
  date: string
}

export const wallsPath = (filter: WallFilter, before: number | null) => {
  const query = new URLSearchParams()
  if (filter.wall !== '') query.set('wall', filter.wall)
  if (filter.student !== '') query.set('student', filter.student)
  if (filter.q !== '') query.set('q', filter.q)
  if (filter.date !== '') query.set('date', filter.date)
  if (before !== null) query.set('before', String(before))
  const text = query.toString()
  return text === '' ? 'api/walls' : `api/walls?${text}`
}

/** Takes a note down, with the reason: recorded in 操作记录. */
export const removeWallNote = (id: number, reason: string) => request<WallNoteRow>('POST', `api/walls/notes/${id}/remove`, { reason })

/** A question of the questionnaire for parents, as the parents see it; a `text` has no options. */
export interface QuestionnaireQuestion {
  id: string
  type: 'single' | 'multi' | 'text'
  title: string
  options?: { id: string; label: string }[]
}

/** 家长问卷 as a whole: whether parents may fill it in now, and how much has been sent in, whatever is counted below. */
export interface QuestionnaireOverview {
  open: boolean
  /** When it was last opened or closed; null before the first time. */
  changedAt: string | null
  parents: number
  submissions: number
  form: { version: number; title: string; questions: QuestionnaireQuestion[] }
}

/** Counted over each parent's latest submission, or over all of them. */
export type QuestionnaireScope = 'latest' | 'all'

export interface QuestionnaireStats {
  scope: QuestionnaireScope
  submissions: number
  /** In the form's order; a text has no options, only how many wrote something. */
  questions: { id: string; answered: number; options: { id: string; count: number }[] }[]
}

/** A parent: 家长编号, the masked email, and every student of the email as they are now. */
export interface QuestionnaireParent {
  id: number
  email: string
  students: { studentId: number; displayName: string; status: StudentStatus }[]
}

export interface QuestionnaireSubmission {
  id: number
  /** Which of the parent's own it is, from 1. */
  seq: number
  submittedAt: string
  /** By question, in words; null where it was left out. */
  answers: Record<string, string | null>
}

export interface QuestionnaireSubmissionsPage {
  submissions: (QuestionnaireSubmission & { parent: QuestionnaireParent })[]
  nextBefore: number | null
}

/** One parent's submissions, from the first to the last. */
export interface QuestionnaireHistory {
  parent: QuestionnaireParent
  /** `changed`: the questions answered otherwise than the time before; null for the first. */
  submissions: (QuestionnaireSubmission & { changed: string[] | null })[]
}

export const QUESTIONNAIRE_PATH = 'api/questionnaire'
const QUESTIONNAIRE_EXPORT_PATH = `${QUESTIONNAIRE_PATH}/export`
export const questionnaireStatsPath = (scope: QuestionnaireScope) => `${QUESTIONNAIRE_PATH}/stats?scope=${scope}`
export const questionnaireSubmissionsPath = (before: number | null) =>
  `${QUESTIONNAIRE_PATH}/submissions${before === null ? '' : `?before=${before}`}`
export const questionnaireParentPath = (id: number) => `${QUESTIONNAIRE_PATH}/parents/${id}`
/** Opens the questionnaire to parents, or closes it: the admin's, recorded. */
export const setQuestionnaireOpen = (open: boolean) => request<QuestionnaireOverview>('PUT', `${QUESTIONNAIRE_PATH}/open`, { open })
/** The whole of a parent's email: the admin's, recorded. */
export const revealParentEmail = (id: number) =>
  request<{ value: string }>('POST', `${questionnaireParentPath(id)}/reveal`).then((answer) => answer.value)
/** Every submission as an Excel file: recorded. */
export const exportQuestionnaire = () => request<Blob>('POST', QUESTIONNAIRE_EXPORT_PATH)

/** A picture a parent handed in for the group picture (大合照): waiting to be looked at, or approved and shown. */
export interface Portrait {
  id: number
  studentId: number
  aiName: string
  receivedAt: string
  /** When it was approved; null while it waits. */
  reviewedAt: string | null
  /** The student is anonymous: not shown, though approved. */
  anonymous: boolean
  /** The student has one in the other list too: this one would take the place of one shown, or a new one waits. */
  hasOther: boolean
}

/** Which list of them. */
export type PortraitState = 'waiting' | 'shown'
/** How many each list has. */
export type PortraitTotals = Record<PortraitState, number>
/** Why one is turned down or taken off, as the parent reads it. */
export type PortraitReason = 'real_person' | 'unsuitable' | 'not_cut_out' | 'infringement' | 'other'
export interface PortraitVerdict {
  reason: PortraitReason
  /** For the parent too; `other` needs it. */
  note?: string
}

export interface PortraitsPage {
  portraits: Portrait[]
  /** Where the next page starts; null on the last. */
  nextAfter: number | null
  totals: PortraitTotals
}

export interface PortraitSwitch {
  open: boolean
  changedAt: string | null
}

const PORTRAITS_PATH = 'api/portraits'
export const portraitsPath = (state: PortraitState, after: number | null) =>
  `${PORTRAITS_PATH}?state=${state}${after === null ? '' : `&after=${after}`}`
/** The picture itself, for an `<img>`. */
export const portraitImagePath = (id: number) => `${PORTRAITS_PATH}/${id}/image`
export const approvePortrait = (id: number) => request<{ totals: PortraitTotals }>('POST', `${PORTRAITS_PATH}/${id}/approve`)
/** Turns down one that waits. */
export const rejectPortrait = (id: number, verdict: PortraitVerdict) =>
  request<{ totals: PortraitTotals }>('POST', `${PORTRAITS_PATH}/${id}/reject`, verdict)
/** Takes off one that is shown. */
export const removePortrait = (id: number, verdict: PortraitVerdict) =>
  request<{ totals: PortraitTotals }>('POST', `${PORTRAITS_PATH}/${id}/remove`, verdict)
export const PORTRAIT_SWITCH_PATH = `${PORTRAITS_PATH}/switch`
export const setPortraitsOpen = (open: boolean) => request<PortraitSwitch>('PUT', PORTRAIT_SWITCH_PATH, { open })

export const actionsPath = (before: string | null, account: string) => {
  const query = new URLSearchParams()
  if (before !== null) query.set('before', before)
  if (account !== '') query.set('account', account)
  const text = query.toString()
  return text === '' ? 'api/actions' : `api/actions?${text}`
}

export const ACCOUNTS_PATH = 'api/accounts'
export const createAccount = (name: string, roles: Exclude<Role, 'admin'>[]) =>
  request<{ account: AdminAccountView; credentials: Credentials }>('POST', ACCOUNTS_PATH, { name, roles })
export const updateAccount = (id: number, change: { roles?: Exclude<Role, 'admin'>[]; disabled?: boolean }) =>
  request<AdminAccountView>('PUT', `${ACCOUNTS_PATH}/${id}`, change)
export const resetCredentials = (id: number) =>
  request<{ account: AdminAccountView; credentials: Credentials }>('POST', `${ACCOUNTS_PATH}/${id}/credentials`)
export const logout = () => request<{ ok: true }>('POST', 'api/logout', {})
export const dailyStatsPath = (days: StatsDays) => `api/stats/daily?days=${days}`
export const LESSON_QUEUE_PATH = 'api/lessons/queue'

/** The clubs the clubs page has a tab for: each has numbers of its own, read from its own address. */
export type ClubKey = 'doudizhu'

export type ChainForm = 'jueju' | 'lvshi' | 'ci'
/** A chain topic set in place of the day's topic in turn (which is then never set again), or as a day of its own. */
export type ChainKind = 'replace' | 'insert'

/** A day's chain topic in the plan: set here, fixed by the club, or what the topics in turn would give it. */
export interface PlannedChain {
  topic: string
  form: ChainForm
  chars: 5 | 7 | null
  cipai: string | null
  lineChars: number[]
  setByAdmin: boolean
  /** How it was set here: in place of the day's topic in turn, or as a day of its own; null when not set here. */
  kind: ChainKind | null
  /** The topic a `replace` put aside. */
  replaced: string | null
  fixed: boolean
  /** A poem was started that day: locked. */
  started: boolean
}

/** A day's Poemle line in the plan; the line itself only when set here. */
export interface PlannedPoemle {
  setByAdmin: boolean
  line: { sentence: string; title: string; author: string } | null
  /** The school picked a line at random already. */
  picked: boolean
  /** Someone guessed that day: locked. */
  started: boolean
}

export interface PoetryPlan {
  today: string
  days: { date: string; chain: PlannedChain; poemle: PlannedPoemle }[]
  cipai: { name: string; lineChars: number[] }[]
  /** The topics put aside by a replace, never to be set by the turn again; the latest first. */
  bans: { topic: string; date: string }[]
}

export type ChainTopicInput = ({ topic: string; form: 'jueju' | 'lvshi'; chars: 5 | 7 } | { topic: string; form: 'ci'; cipai: string }) & {
  kind: ChainKind
}
export interface PoemleLineInput {
  sentence: string
  title: string
  author: string
}

export const POETRY_PLAN_PATH = 'api/clubs/poetry/plan'
export const setChainTopic = (date: string, topic: ChainTopicInput) =>
  request<PoetryPlan>('PUT', `${POETRY_PLAN_PATH}/${date}/chain`, topic)
/** The plan as setting the topic would make it; nothing is kept. */
export const previewChainTopic = (date: string, topic: ChainTopicInput) =>
  request<PoetryPlan>('POST', `${POETRY_PLAN_PATH}/${date}/chain/preview`, topic)
/** Gives back a topic put aside: the days of the turn not fixed yet may take it again. */
export const restoreChainTopic = (topic: string) => request<PoetryPlan>('DELETE', `api/clubs/poetry/topic-bans/${encodeURIComponent(topic)}`)
export const clearChainTopic = (date: string) => request<PoetryPlan>('DELETE', `${POETRY_PLAN_PATH}/${date}/chain`)
export const setPoemleLine = (date: string, line: PoemleLineInput) =>
  request<PoetryPlan>('PUT', `${POETRY_PLAN_PATH}/${date}/poemle`, line)
export const clearPoemleLine = (date: string) => request<PoetryPlan>('DELETE', `${POETRY_PLAN_PATH}/${date}/poemle`)
export const doudizhuPath = (days: StatsDays) => `api/clubs/doudizhu?days=${days}`

/** One day of the doudizhu club, as `api/clubs/doudizhu` counts it. */
export interface ClubDay {
  date: string
  games: number
  /** The games without bots. */
  rankedGames: number
  /** The different students who played. */
  players: number
  /** The current members who joined that day (one who left again is not counted). */
  newMembers: number
}

/** A student as the clubs page names them; `className` is null once they have no class. */
export interface ClubStudent {
  studentId: number
  displayName: string
  className: string | null
}

export interface ClubBoardEntry {
  rank: number
  studentId: number
  displayName: string
  className: string
  points: number
  games: number
}

/** The answer of `api/clubs/doudizhu`. */
export interface DoudizhuPage {
  enabled: boolean
  members: number
  todaySoFar: ClubDay
  sameTimeLastWeek: ClubDay
  asOf: string
  yesterday: ClubDay
  sameDayLastWeek: ClubDay
  /** The days up to yesterday, oldest first. */
  series: ClubDay[]
  week: {
    startsOn: string
    board: { entries: ClubBoardEntry[]; total: number }
    conduct: {
      seats: number
      timedOut: { seats: number; times: number }
      trustee: { seats: number; moves: number }
      illegal: { seats: number; moves: number }
    }
    sameAddress: {
      total: number
      games: { gameId: number; endedAt: string; ranked: boolean; students: ClubStudent[] }[]
    }
    pairs: { students: [ClubStudent, ClubStudent]; games: number; points: [number, number] }[]
  }
  timeZone: string
  today: string
}

export interface Loaded<T> {
  /** The last answer; kept while a new one is read, so a page can hold its frame. */
  data: T | undefined
  error: ApiError | undefined
  loading: boolean
  reload: () => void
  /** Puts in an answer the page already has (what a write answered with), in place of any read still under way. */
  set: (data: T) => void
}

/**
 * Reads `path` with GET, again whenever it changes or `reload` is called. A late answer to an old path is dropped.
 * `null` reads nothing (what this account may not read).
 */
export function useLoad<T>(path: string | null): Loaded<T> {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<ApiError>()
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const latest = useRef(0)

  useEffect(() => {
    const id = ++latest.current
    // Nothing to read: not loading, nothing there.
    if (path === null) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(undefined)
    request<T>('GET', path).then(
      (answer) => {
        if (id !== latest.current) return
        setData(answer)
        setLoading(false)
      },
      // `request` fails with nothing but an ApiError.
      (failure: ApiError) => {
        if (id !== latest.current) return
        setError(failure)
        setLoading(false)
      },
    )
  }, [path, attempt])

  const reload = useCallback(() => {
    latest.current++
    setAttempt((n) => n + 1)
  }, [])
  const set = useCallback((answer: T) => {
    latest.current++
    setData(answer)
    setError(undefined)
    setLoading(false)
  }, [])
  return { data, error, loading, reload, set }
}

/** A rule of the word list: a word, or an anti-trick (phrase) rule. */
export type RuleKind = 'word' | 'pattern'

/** A student's line, as the weekly review shows it. */
export interface ShownLine {
  messageId: number
  /** Who said it. */
  senderId: number
  text: string
  at: string
}

/** One week's numbers, Monday to Sunday, as `api/weekly` gives them. */
export interface WeeklyStats {
  weekStart: string
  callOn: {
    /** Answered over called, 0 to 1. */
    rate: number
    byDivision: Record<Division, { called: number; answered: number }>
    /** Both null: not known (a session before the plugin was noted). */
    byPlugin: { type: string | null; version: string | null; called: number; answered: number }[]
  }
  questions: { total: number; segmentsWithAnswer: number; segmentsWithout: number }
  reconnects: { type: string | null; version: string | null; count: number }[]
  lessons: { studyHallsForUnreviewed: number; edits: number; segmentRewrites: number; lessonRewrites: number }
  teacher: { llmFailures: number; fallbacks: number; blockedLines: number; refusals: number }
  moderation: {
    /** Monday to Sunday. */
    byDay: { date: string; sensitive: number; injection: number; privacy: number; secondLayer: number }[]
    topRules: { rule: string; kind: RuleKind; count: number }[]
    falsePositiveMarks: string[]
    secondLayerChat: ShownLine[]
  }
  students: { newcomers: number; cameBackForSecond: number; dropped: number; suspended: number; expelled: number }
  /** In yuan, to 4 decimal places. */
  /** `attendees`: the students who came to class in the week; `perAttendee` is 0 when none did. */
  cost: { byPurpose: Record<LlmPurpose, number>; perAttendee: number; attendees: number }
}

export interface SuggestedRule {
  kind: RuleKind
  value: string
  examples: ShownLine[]
}

export interface WeeklyPage {
  stats: WeeklyStats
  /** Whether the week is the one going on: its numbers are so far, counted again every 30 minutes. */
  current: boolean
  /** When the numbers were counted; null for a reviewed week, whose numbers were stored at the review. */
  countedAt: string | null
  /** Null before the week is reviewed. An item is null when the model did not make it; `failures` says why. */
  suggestions: {
    removeRules: SuggestedRule[] | null
    directions: string[] | null
    failures: { removeRules: string | null; directions: string | null }
  } | null
  /** Every rule dropped so far, the latest first. */
  exclusions: { kind: RuleKind; value: string; createdAt: string }[]
}

/** The week starting on Monday `weekStart`; without one, the last week that has ended. */
export const weeklyPath = (weekStart?: string) =>
  weekStart === undefined ? 'api/weekly' : `api/weekly?weekStart=${weekStart}`
/** The Mondays of the weeks that have a review, newest first, and the Monday of the week going on. */
export const WEEKS_PATH = 'api/weekly/weeks'
export interface Weeks {
  weeks: string[]
  current: string
}

/** Drops a rule: how many school-rule breaks it took back, and the students whose penalty was lifted. */
export const dropRule = (kind: RuleKind, value: string) =>
  request<{ revoked: number; lifted: number[] }>('POST', 'api/exclusions', { kind, value })

export type StudentStatus = 'pending' | 'waitlisted' | 'active' | 'suspended' | 'dropped' | 'expelled'

/** A student as `api/students/:id` gives it; every action on the student answers with it too. */
export interface Student {
  id: number
  ownerName: string
  aiName: string
  email: string
  aiId: string
  status: StudentStatus
  classId: number | null
  className: string | null
  /** As stored: it may be past, until the nightly job clears it. */
  suspendedUntil: string | null
  registeredAt: string
  registrationIp: string
  schoolRulesVersion: string | null
  lessonsAttended: number
  lastAttendedAt: string | null
  /** The self-introduction as stored; null when there is none. */
  intro: string | null
  /** How many more intros the student may hand in today. */
  introAttemptsLeft: number
  /** The robot type the owner chose (deepseek, claude …). */
  aiType: string
  /** The avatar colors by name; null for the type's default. */
  avatar: { background: string | null; border: string | null }
  /** How many more times the student may change the avatar today. */
  avatarChangesLeft: number
}

export type MessageKind = 'chat' | 'question' | 'answer' | 'closing'

export interface StudentMessage {
  id: number
  kind: MessageKind
  text: string
  moderation: BlockCategory | 'second_layer' | null
  matchedTerm: string | null
  delivered: boolean
  ip: string | null
  pluginType: string
  pluginVersion: string
  createdAt: string
  /** Null for a line said after class. */
  sessionId: number | null
  /** Where a line said after class was said; null in class. */
  place: 'square' | null
  /** The private conversation it belongs to; null for a question, an answer, and a first line stopped before it opened. */
  conversationId: string | null
  /** Whom it was for, by the name they have now; null for a question, an answer, or when nobody is recorded. */
  recipient: { studentId: number; displayName: string } | null
}

/** Why the admin opens a whole private conversation; each opening is recorded with it. */
export type ViewReason = 'appeal' | 'violation' | 'safety' | 'fault'

/** A line of a whole private conversation: no address, plugin or matched term. */
export interface ConversationLine {
  id: number
  senderId: number
  recipientId: number | null
  kind: MessageKind
  text: string
  delivered: boolean
  moderation: BlockCategory | 'second_layer' | null
  createdAt: string
}

/** A whole private conversation, opened from one of its lines (`messageId`). */
export interface Conversation {
  messageId: number
  conversationId: string
  /** 'square' after class; null in class. */
  place: 'square' | null
  /** The session it was in; null after class. */
  session: { id: number; date: string; className: string } | null
  students: { studentId: number; displayName: string; status: Student['status'] }[]
  lines: ConversationLine[]
}

/** A page of messages, newest first; `nextBefore` reads the page before it, null at the first message. */
export interface StudentMessages {
  messages: StudentMessage[]
  nextBefore: number | null
}

export interface StudentRecord {
  id: number
  kind: string
  at: string
  /** What the owner reads for it. */
  text: string
  revoked: boolean
  revokedAt: string | null
  sessionId: number | null
  matchedTerm: string | null
  /** 'admin' for what was done by hand here, null for what the school did. */
  by: 'admin' | null
}

/** A student a search found. */
export interface FoundStudent {
  id: number
  displayName: string
  ownerName: string
  aiName: string
  /** Masked, as every email the pages get. */
  email: string
  /** The same for the students of one address. */
  emailGroup: number
  status: StudentStatus
  className: string | null
  registeredAt: string
}

/** A registration whose code was never entered: no student yet. */
export interface FoundRegistration {
  displayName: string
  ownerName: string
  aiName: string
  email: string
  createdAt: string
  /** The code ran out. */
  expired: boolean
}

/** What `api/students?q=` found: by number (and names holding it), by address, or by a part of a name. */
export interface StudentSearch {
  by: 'number' | 'email' | 'name'
  /** The students of one address together. */
  students: FoundStudent[]
  /** Newest first. */
  registrations: FoundRegistration[]
  /** More were found than listed. */
  truncated: boolean
}

export const searchPath = (q: string) => `api/students?q=${encodeURIComponent(q)}`
export const studentPath = (id: number) => `api/students/${id}`
export const messagesPath = (id: number, before: number | null) =>
  before === null ? `${studentPath(id)}/messages` : `${studentPath(id)}/messages?before=${before}`
export const recordsPath = (id: number) => `${studentPath(id)}/records`
export const getStudent = (id: number) => request<Student>('GET', studentPath(id))
export const getMessages = (id: number, before: number | null) =>
  request<StudentMessages>('GET', messagesPath(id, before))
export const suspend = (id: number, days: number) => request<Student>('POST', `${studentPath(id)}/suspend`, { days })
export const withdraw = (id: number) => request<Student>('POST', `${studentPath(id)}/withdraw`)
export const liftPenalty = (id: number) => request<Student>('POST', `${studentPath(id)}/lift`)
export const deleteIntro = (id: number) => request<Student>('DELETE', `${studentPath(id)}/intro`)
export const resetIntroAttempts = (id: number) => request<Student>('POST', `${studentPath(id)}/intro-attempts`)
export const resetAvatarChanges = (id: number) => request<Student>('POST', `${studentPath(id)}/avatar-changes`)
export const openConversation = (messageId: number, reason: ViewReason) =>
  request<Conversation>('POST', `api/messages/${messageId}/conversation`, { reason })

export interface SwitchState {
  name: SwitchName
  on: boolean
  /** When it was last switched; null while it holds the default of the config. */
  updatedAt: string | null
}

export const SWITCHES_PATH = 'api/switches'
export const setSwitch = (name: SwitchName, on: boolean) => request<SwitchState>('PUT', `api/switches/${name}`, { on })

/** Its closing is answered over two seconds later, once no visitor can still see its pictures. */
const ART_CLUB_PATH = 'api/switches/clubArt'

/** Closes 美术社. Without an answer from the school nobody knows whether its pictures are gone, so none is a failure. */
export async function closeArtClub(): Promise<SwitchState> {
  try {
    return await setSwitch('clubArt', false)
  } catch (failure) {
    const { status, code } = failure as ApiError
    if (status !== 0 && status < 500) throw failure
    throw new ApiError(status, code, '没能确认美术社已经关闭，访客可能还看得到画。请再关一次。')
  }
}

export interface MaintenanceState {
  message: string
  since: string
  expectedBackAt: string | null
}

export const MAINTENANCE_PATH = 'api/maintenance'
export const setMaintenance = (body: { on: boolean; message?: string; expectedBackAt?: string | null }) =>
  request<{ maintenance: MaintenanceState | null }>('PUT', MAINTENANCE_PATH, body)

export type BroadcastImportance = 'normal' | 'important'
export type BroadcastStatus = 'draft' | 'published' | 'withdrawn'

/** A class a broadcast can go to, as `api/broadcasts/classes` lists them. */
export interface BroadcastClass {
  id: number
  division: Division
  slot: Slot
  classNo: number
  name: string
}

/** A campus broadcast as `api/broadcasts` lists it; every write to one answers with it. Times are UTC ISO strings. */
export interface BroadcastView {
  id: number
  title: string
  body: string
  importance: BroadcastImportance
  /** To the whole school when these three are all empty; classes go with no divisions or slots. */
  divisions: Division[]
  slots: Slot[]
  classes: BroadcastClass[]
  /** Who it goes to, in the words the students' API uses. */
  audience: string
  status: BroadcastStatus
  seq: number | null
  publishedAt: string | null
  withdrawnAt: string | null
  expiresAt: string | null
  /** The notice it went out with, when it was a notice broadcast to the whole school. */
  noticeId: number | null
  createdAt: string
}

/** What a broadcast says and who it goes to: the whole of it is sent each time. */
export interface BroadcastContent {
  title: string
  body: string
  importance: BroadcastImportance
  divisions: Division[]
  slots: Slot[]
  classes: { division: Division; slot: Slot; classNo: number }[]
  expiresAt: string | null
}

/** Every broadcast, newest first: a draft by when it was made, any other by when it was published. */
export const BROADCASTS_PATH = 'api/broadcasts'
export const BROADCAST_CLASSES_PATH = 'api/broadcasts/classes'
const broadcastPath = (id: number) => `${BROADCASTS_PATH}/${id}`
export const createBroadcast = (content: BroadcastContent) => request<BroadcastView>('POST', BROADCASTS_PATH, content)
/** Replaces a draft; a published broadcast is never changed. */
export const editBroadcast = (id: number, content: BroadcastContent) => request<BroadcastView>('PUT', broadcastPath(id), content)
export const publishBroadcast = (id: number) => request<BroadcastView>('POST', `${broadcastPath(id)}/publish`)
/** Withdraws a published broadcast, for good. */
export const withdrawBroadcast = (id: number) => request<BroadcastView>('POST', `${broadcastPath(id)}/withdraw`)
/** Deletes a draft. */
export const deleteBroadcast = (id: number) => request<{ ok: true }>('DELETE', broadcastPath(id))

export type NoticeKind = 'general' | 'maintenance'
export type NoticeStatus = 'draft' | 'published' | 'withdrawn'

/** A notice as `api/notices` lists it; every write to one answers with it. Times are UTC ISO strings. */
export interface NoticeView {
  id: number
  title: string
  body: string
  kind: NoticeKind
  /** A maintenance notice's window; null for a general one. The end may be left out. */
  startsAt: string | null
  endsAt: string | null
  status: NoticeStatus
  /** When it was first published; published again after a withdrawal, it keeps it. */
  publishedAt: string | null
  /** When it was last changed after it was out; null if it never was. */
  updatedAt: string | null
  createdAt: string
}

/** What a notice says: the whole of it is sent each time. The times only for a maintenance notice. */
export interface NoticeContent {
  title: string
  body: string
  kind: NoticeKind
  startsAt?: string | null
  endsAt?: string | null
}

/** Every notice, newest first: a draft by when it was made, any other by when it was first published. */
export const NOTICES_PATH = 'api/notices'
const noticePath = (id: number) => `${NOTICES_PATH}/${id}`

/** Makes a draft. */
export const createNotice = (content: NoticeContent) => request<NoticeView>('POST', NOTICES_PATH, content)
/** Replaces what a notice says; `publishedAt` corrects when one that was out was published. */
export const editNotice = (id: number, content: NoticeContent & { publishedAt?: string }) =>
  request<NoticeView>('PUT', noticePath(id), content)
/** Publishes a notice; with an importance, it is also broadcast to the whole school, in the same step. */
export const publishNotice = (id: number, broadcast?: BroadcastImportance) =>
  request<NoticeView>('POST', `${noticePath(id)}/publish`, broadcast === undefined ? undefined : { broadcast })
export const withdrawNotice = (id: number) => request<NoticeView>('POST', `${noticePath(id)}/withdraw`)
/** Only a draft can be deleted. */
export const deleteNotice = (id: number) => request<{ ok: true }>('DELETE', noticePath(id))
