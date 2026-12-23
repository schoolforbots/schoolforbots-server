import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { Type } from 'typebox'
import { isReview, sourceQuery, sourcesOf } from '../lessons/review.js'
import { LessonFormatError } from '../lessons/format.js'
import { acceptPasted, regenerate, setTopic, TopicRefused, type GeneratorDeps } from '../lessons/generator.js'
import { buildLessonPrompt, lessonById, NotALessonDay } from '../lessons/prompts.js'
import {
  approve,
  changeSubject,
  confirmCallOn,
  contentOf,
  dayDecided,
  editPart,
  LessonHasFlags,
  LessonLocked,
  LessonNotFound,
  markFalsePositive,
  restoreVersion,
  setDaySubject,
  StaleLessonVersion,
  slotRevision,
} from '../lessons/store.js'
import { decideSubject, SPECIAL_SUBJECT, SubjectRefused } from '../lessons/subjects.js'
import type { Llm } from '../llm/client.js'
import { LlmContentRefused, LlmTruncated, LlmUnavailable } from '../llm/provider.js'
import { ApiError, LARGE_BODY_LIMIT } from '../shared/errors.js'
import { isLessonDay, nextSchoolDay } from '../shared/calendar.js'
import type { Division, SchoolConfig } from '../shared/config.js'
import { addDaysToDate, isDateText, localDate } from '../shared/local-time.js'
import type { Database } from '../shared/schema.js'
import { recordAction } from './actions.js'
import type { AdminDeps } from './app.js'

// The lesson review: the lessons of the days ahead and where each stands, one lesson with its versions, the changes a
// reviewer makes to it, the prompts to copy out and the replies pasted back in, and the topics and subjects given for
// single days.
// The lesson modules keep the rules; here their refusals become answers the page can show as they are, in Chinese.
// The log names lessons and actions only: never a lesson's text, a prompt, a reason or what was pasted.

const DIVISIONS: readonly Division[] = ['primary', 'junior', 'senior']

/** The largest value of an `integer` column: a larger id or version could not name a row. */
const MAX_INT = 2_147_483_647

/** A topic is said in a sentence; it goes into the prompt and the teacher's opening. */
const MAX_TOPIC_CHARS = 60
const MAX_REASON_CHARS = 1000
/** A whole lesson and the words a tool puts around it fit many times over. */
const MAX_PASTED_CHARS = 100_000

export type QueueStatus = 'approved' | 'flagged' | 'pending' | 'missing'

/** Where the lesson of one day and division stands. */
export interface QueueSlot {
  schoolToday: string
  slotRevision: string
  needsReview: boolean
  division: Division
  label: string
  /** `missing`: no lesson yet, to be made by the model or, in `manual` mode, pasted in. */
  status: QueueStatus
  /** The red marks the lesson has (0 without a lesson). */
  flags: number
  reviewState?: 'changed' | 'waiting' | 'study'
  lessonId: number | null
  version: number | null
  /** The topic given for the day, which the lesson is made about. */
  topic: string | null
  /**
   * The subject of the day's lesson: the lesson's own, or with no lesson yet, the one it will be made for (see
   * `subjectOfDay`).
   */
  subject: string | null
  /** The subject set for the day in the admin, or null: the day follows the config (or its topic). */
  subjectSet: string | null
  /** The title of the lesson made for the day (`null` with no lesson): what is taught, given a topic or not. */
  title: string | null
  /** The last failure to make the lesson, while it has not been made. */
  generationFailed: { attempts: number; lastError: string } | null
  /**
   * A class of the division has begun the day, with this lesson or a study hall: the first class decides for the
   * day, so the lesson can no longer be taught, or changed, for it.
   */
  locked: boolean
}

export interface QueueDay {
  date: string
  /**
   * Past the days the model makes lessons for (`lessonGeneration.horizonDays`): a lesson missing here is not late, it
   * is made when the day comes within them, or pasted in before that.
   */
  aheadOfGeneration: boolean
  divisions: QueueSlot[]
}

type ReadDeps = Pick<AdminDeps, 'db' | 'config' | 'clock'>

function queueDates(config: SchoolConfig, today: string): string[] {
  const dates = isLessonDay(today, config) ? [today] : []
  let cursor = today
  for (let count = 0; count < 10; count++) {
    const next = nextSchoolDay(addDaysToDate(cursor, 1), config, false)
    if (!next) break
    dates.push(next)
    cursor = next
  }
  return dates
}

// One instant and one snapshot, including the sources of any review lessons.
function snapshot<T>(deps: ReadDeps, work: (view: ReadDeps, today: string) => Promise<T>) {
  return deps.db.transaction().setIsolationLevel('repeatable read').execute(db => {
    const now = deps.clock.now()
    return work({ ...deps, db, clock: { now: () => now } }, localDate(now, deps.config.timezone))
  })
}

export function reviewQueue(deps: ReadDeps) {
  return snapshot(deps, (view, today) => readDays(view, today, queueDates(view.config, today)))
}

// Statistics have a separate calendar-day horizon; changing the editor must not change reminders.
export function reminderQueue(deps: ReadDeps) {
  return snapshot(deps, (view, today) => {
    const { reviewDays, horizonDays } = view.config.lessonGeneration
    const dates = Array.from({ length: (reviewDays ?? horizonDays) + 1 }, (_, i) => addDaysToDate(today, i))
    return readDays(view, today, dates.filter(date => isLessonDay(date, view.config)))
  })
}

async function readDays(deps: ReadDeps, today: string, dates: string[]): Promise<QueueDay[]> {
  const { db, config } = deps
  if (dates.length === 0) return []
  const lastGenerated = addDaysToDate(today, config.lessonGeneration.horizonDays)

  const lessons = await db
    .selectFrom('lessons as l')
    .select(['l.id', 'l.date', 'l.division', 'l.version', 'l.approvedAt', 'l.title', 'l.subject', 'l.reviewSources'])
    .select(sql<number>`jsonb_array_length(l.flags)`.as('flagCount'))
    .where('l.date', 'in', dates)
    .execute()
  const begun = await db
    .selectFrom('classSessions as s')
    .innerJoin('classes as c', 'c.id', 's.classId')
    .select(['s.date', 'c.division'])
    .distinct()
    .where('s.date', 'in', dates)
    .execute()
  const topics = await db
    .selectFrom('lessonTopics')
    .select(['date', 'division', 'topic'])
    .where('date', 'in', dates)
    .execute()
  const subjects = await db
    .selectFrom('lessonSubjects')
    .select(['date', 'division', 'subject'])
    .where('date', 'in', dates)
    .execute()
  const failures = await db
    .selectFrom('lessonGeneration')
    .select(['date', 'division', 'attempts', 'lastError'])
    .where('date', 'in', dates)
    .execute()

  const find = <T extends { date: string; division: Division }>(rows: T[], date: string, division: Division) =>
    rows.find((r) => r.date === date && r.division === division)
  const revisions = await db.selectFrom('lessonRevisions').selectAll().where('date', 'in', dates).execute()
  const sources = await sourceQuery(deps, addDaysToDate(dates[0]!, -4), dates[dates.length - 1]!).execute()
  return dates.map((date) => ({
    date,
    aheadOfGeneration: date > lastGenerated,
    divisions: DIVISIONS.map((division): QueueSlot => {
      const lesson = find(lessons, date, division)
      const failure = find(failures, date, division)
      const topic = find(topics, date, division)?.topic ?? null
      const subjectSet = find(subjects, date, division)?.subject ?? null
      const subject = lesson?.subject ?? decideSubject(config, { date, set: subjectSet, topic })
      let reviewState: QueueSlot['reviewState']
      if (isReview(date, subject)) {
        const { key } = sourcesOf(config, sources, date, division)
        if (!key) reviewState = date === today ? 'study' : 'waiting'
        else if (lesson && key !== lesson.reviewSources) reviewState = 'changed'
      }
      let status: QueueStatus = 'missing'
      if (lesson !== undefined) {
        status = lesson.approvedAt !== null ? 'approved' : lesson.flagCount > 0 ? 'flagged' : 'pending'
      }
      const locked = find(begun, date, division) !== undefined
      const needsReview = !locked && reviewState !== 'waiting' && reviewState !== 'study'
        && (status !== 'approved' || reviewState === 'changed') && !(date > lastGenerated && status === 'missing')
      return {
        schoolToday: today,
        slotRevision: find(revisions, date, division)?.revision ?? '0',
        needsReview,
        division,
        label: config.divisions[division].label,
        status,
        flags: lesson?.flagCount ?? 0,
        lessonId: lesson?.id ?? null,
        version: lesson?.version ?? null,
        topic,
        subject,
        ...(reviewState && { reviewState }),
        subjectSet,
        title: lesson?.title ?? null,
        generationFailed: failure === undefined ? null : { attempts: failure.attempts, lastError: failure.lastError },
        locked,
      }
    }),
  }))
}

/** A lesson as the review page shows it: its content, red marks and false positives, and its versions, newest first. */
function lessonDetail(deps: ReadDeps, lessonId: number) {
  return snapshot(deps, ({ db }, today) => readDetail(db, today, lessonId))
}

async function readDetail(db: Kysely<Database>, schoolToday: string, lessonId: number) {
  const row = await lessonById(db, lessonId)
  const versions = await db
    .selectFrom('lessonVersions')
    .select(['version', 'change', 'reason', 'segmentIndex', 'createdAt'])
    .where('lessonId', '=', lessonId)
    .orderBy('version', 'desc')
    .execute()
  const set = await db
    .selectFrom('lessonSubjects')
    .select('subject')
    .where('date', '=', row.date)
    .where('division', '=', row.division)
    .executeTakeFirst()
  return {
    schoolToday,
    slotRevision: await slotRevision(db, row),
    id: row.id,
    date: row.date,
    division: row.division,
    subject: row.subject,
    subjectSet: set?.subject ?? null,
    title: row.title,
    topic: row.topic,
    source: row.source,
    version: row.version,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    locked: await dayDecided(db, row.date, row.division),
    content: contentOf(row),
    flags: row.flags,
    falsePositives: row.falsePositives,
    callOnChecks: row.callOnChecks,
    versions: versions.map((v) => ({ ...v, createdAt: v.createdAt.toISOString() })),
  }
}

const CONTENT_REFUSED = '大模型以内容为由拒绝了这次重写，换个说法写理由再试，或者改用手动粘贴。'

const TRUNCATED = '大模型的回复太长，被截断了，可以再试一次，或者改用手动粘贴。'

/** A lesson module's refusal as the answer the page shows; anything else goes on as it is. */
function answerFor(err: unknown): unknown {
  if (err instanceof StaleLessonVersion) return new ApiError(409, 'stale_version')
  if (err instanceof LessonLocked) return new ApiError(409, 'lesson_locked')
  if (err instanceof LessonHasFlags) return new ApiError(409, 'lesson_has_flags', {}, err.message)
  if (err instanceof LessonFormatError) return new ApiError(422, 'lesson_format', {}, err.message)
  if (err instanceof TopicRefused) return new ApiError(422, 'topic_refused', {}, err.message)
  if (err instanceof SubjectRefused) return new ApiError(422, 'subject_refused', {}, err.message)
  if (err instanceof NotALessonDay) return new ApiError(422, 'not_a_lesson_day', {}, err.message)
  if (err instanceof LessonNotFound) return new ApiError(404, 'not_found', {}, err.message)
  if (err instanceof LlmContentRefused) return new ApiError(503, 'llm_unavailable', {}, CONTENT_REFUSED)
  if (err instanceof LlmTruncated) return new ApiError(503, 'llm_unavailable', {}, TRUNCATED)
  if (err instanceof LlmUnavailable) return new ApiError(503, 'llm_unavailable')
  return err
}

/** Runs `work`; a lesson module's refusal comes out as its answer (see `answerFor`). */
async function answering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    throw answerFor(err)
  }
}

/**
 * In place of the model when none is set up for this run: pasting needs none, and a topic's lesson made in the
 * background fails as the model being out of reach (recorded like any failure). A rewrite is refused before this.
 */
const NO_MODEL: Llm = {
  async call() {
    throw new LlmUnavailable('No model is set up')
  },
  async recordManual() {},
}

/** A lesson number from a path; anything else names no lesson. */
function lessonIdOf(text: string): number {
  const id = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : NaN
  if (!(id <= MAX_INT)) throw new ApiError(404, 'not_found')
  return id
}

/** A whole number from a query value already checked against `Count` (or missing); 400 when too large. */
function countOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const n = Number(text)
  if (n > MAX_INT) throw new ApiError(400, 'invalid_request')
  return n
}

function checkDate(date: string): void {
  if (!isDateText(date)) throw new ApiError(400, 'invalid_request')
}

/** The days a write is checked by: the school's today as the page last read it, as it is now, and the lesson's own. */
type DayRule = (days: { page: string; school: string; lesson: string }, config: SchoolConfig) => void

/** For every write but a text edit: the page was read today, and the lesson's day has not gone by. */
const sameDay: DayRule = ({ page, school, lesson }) => {
  if (page !== school || lesson < school) throw new StaleLessonVersion(null)
}

/**
 * For a text edit alone, whose words took time to write: the page may have been read on an earlier day. Whether the
 * lesson's day has gone by is judged by the school's today, never the page's, and a day turned into a holiday since
 * takes no edit.
 */
const dayStillAhead: DayRule = ({ page, school, lesson }, config) => {
  if (page > school || lesson < school) throw new StaleLessonVersion(null)
  if (!isLessonDay(lesson, config)) {
    throw new ApiError(422, 'not_a_lesson_day', {}, `${lesson} 现在不上课，这节课不能改`)
  }
}

const DivisionName = Type.Union([Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])
// The shape only; whether it is a real day is checked with `checkDate`.
const DateText = Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' })
const Version = Type.Integer({ minimum: 1, maximum: MAX_INT })
const Index = Type.Integer({ minimum: 0, maximum: MAX_INT })
const LessonId = Type.Integer({ minimum: 1, maximum: MAX_INT })
const CallOn = Type.Union([Type.Literal('review'), Type.Literal('extension')])
const Reason = Type.String({ maxLength: MAX_REASON_CHARS })
const RewriteKind = Type.Union([
  Type.Literal('rewrite_segment'),
  Type.Literal('rewrite_lesson'),
  Type.Literal('rewrite_call_on'),
])
const PromptKindName = Type.Union([Type.Literal('generate'), RewriteKind])
// A query value is text: a whole number is written in plain digits.
const Count = Type.String({ pattern: '^(0|[1-9][0-9]{0,9})$' })

const noMore = { additionalProperties: false } as const
const Part = Type.Union([
  Type.Object({ part: Type.Literal('title') }, noMore),
  Type.Object({ part: Type.Literal('segment'), index: Index }, noMore),
  Type.Object({ part: Type.Literal('gist'), index: Index }, noMore),
  Type.Object({ part: Type.Literal('review') }, noMore),
  Type.Object({ part: Type.Literal('extension') }, noMore),
])

const PartsBody = Type.Object({ baseVersion: Version, part: Part, text: Type.String() }, noMore)
const RewriteBody = Type.Object(
  {
    baseVersion: Version,
    kind: RewriteKind,
    segmentIndex: Type.Optional(Index),
    callOn: Type.Optional(CallOn),
    reason: Reason,
  },
  noMore,
)
const RestoreBody = Type.Object({ baseVersion: Version, toVersion: Version }, noMore)
const FalsePositiveBody = Type.Object({ baseVersion: Version, rule: Type.String({ minLength: 1 }) }, noMore)
const CallOnOkBody = Type.Object({ baseVersion: Version, callOn: CallOn }, noMore)
const ApproveBody = Type.Object({ baseVersion: Version }, noMore)
const PasteBody = Type.Object(
  {
    date: DateText,
    division: DivisionName,
    kind: PromptKindName,
    lessonId: Type.Optional(LessonId),
    segmentIndex: Type.Optional(Index),
    callOn: Type.Optional(CallOn),
    reason: Type.Optional(Reason),
    baseVersion: Type.Optional(Version),
    reviewSources: Type.Optional(Type.String({ maxLength: 128 })),
    pasted: Type.String({ maxLength: MAX_PASTED_CHARS }),
  },
  noMore,
)
const PromptQuery = Type.Object({
  kind: PromptKindName,
  date: DateText,
  division: DivisionName,
  lessonId: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,9}$' })),
  segmentIndex: Type.Optional(Count),
  callOn: Type.Optional(CallOn),
  reason: Type.Optional(Reason),
})
const TopicParams = Type.Object({ date: DateText, division: DivisionName })
const TopicBody = Type.Object({ topic: Type.Union([Type.String(), Type.Null()]) }, noMore)
// The length is checked by `subjectText`, which says it in Chinese; this only keeps a body from being huge.
const SubjectText = Type.String({ maxLength: MAX_REASON_CHARS })
const LessonSubjectBody = Type.Object({ baseVersion: Version, subject: SubjectText }, noMore)
const DaySubjectBody = Type.Object({ subject: Type.Union([SubjectText, Type.Null()]) }, noMore)

export function lessonRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db } = deps

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    const generator: GeneratorDeps = {
      db,
      config: deps.config,
      clock: deps.clock,
      moderator: deps.moderator,
      prompts: deps.prompts,
      llm: deps.llm ?? NO_MODEL,
      log: app.log,
    }

    // Bind the condition to this request, never to the shared generator. A rewrite can outlive its session.
    // `dayRule` checks the page's day and the lesson's against the school's today, under the same lock as the rest.
    function writer(request: FastifyRequest, dayRule: DayRule = sameDay): GeneratorDeps {
      const revision = request.headers['x-admin-lesson-revision']
      const today = request.headers['x-admin-school-date']
      if (typeof revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(revision)
        || typeof today !== 'string' || !isDateText(today)) throw new ApiError(428, 'lesson_revision_required')
      const { config, clock } = deps
      return { ...generator, guard: {
        config, revision,
        async check(trx, key) {
          const session = request.adminSession
          if (!session) throw new ApiError(401, 'admin_login_required')
          if (session.id !== null) {
            const account = await trx.selectFrom('adminAccounts').select(['roles', 'disabledAt'])
              .where('id', '=', session.id).forShare().executeTakeFirst()
            if (!account || account.disabledAt) throw new ApiError(401, 'admin_login_required')
            if (!account.roles.includes('teach')) throw new ApiError(403, 'admin_forbidden')
          }
          const active = await trx.selectFrom('adminSessions').select('expiresAt')
            .where('tokenHash', '=', session.tokenHash).forShare().executeTakeFirst()
          const now = clock.now()
          if (!active || active.expiresAt <= now) throw new ApiError(401, 'admin_login_required')
          dayRule({ page: today, school: localDate(now, config.timezone), lesson: key.date }, config)
        },
      } }
    }

    /** Runs a change to lesson `lessonId`, notes it in the log and answers with the lesson as it is now. */
    async function change(log: FastifyBaseLogger, lessonId: number, action: string, work: () => Promise<unknown>) {
      await answering(work)
      const lesson = await answering(() => lessonDetail(deps, lessonId))
      log.info({ lessonId, action, version: lesson.version }, 'lesson review')
      return lesson
    }

    // `today` is the school's calendar day: topics can be given from the day after it. `subjects` are the ones to
    // suggest when a subject is set: the configured weekdays' and the topic lessons'.
    app.get('/lessons/slot', { schema: { querystring: TopicParams } }, async (request) => {
      const { date, division } = request.query
      checkDate(date)
      return snapshot(deps, async (view, today) => {
        const [day] = await readDays(view, today, [date])
        return {
          date,
          lessonDay: isLessonDay(date, view.config),
          aheadOfGeneration: day!.aheadOfGeneration,
          ...day!.divisions.find(s => s.division === division)!,
        }
      })
    })

    app.get('/lessons/queue', async () => snapshot(deps, async (view, today) => ({
      slotLookup: true,
      mode: deps.config.lessonGeneration.mode,
      today,
      callOns: deps.config.lesson.callOns.map((c) => ({ kind: c.kind, afterSegment: c.afterSegment })),
      subjects: [...new Set([...deps.config.lesson.weekdaySubjects, SPECIAL_SUBJECT])],
      days: await readDays(view, today, queueDates(view.config, today)),
    })))

    app.get('/lessons/:id', async (request) => {
      const { id } = request.params as { id: string }
      return answering(() => lessonDetail(deps, lessonIdOf(id)))
    })

    app.put('/lessons/:id/parts', { bodyLimit: LARGE_BODY_LIMIT, schema: { body: PartsBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      const { baseVersion, part, text } = request.body
      return change(request.log, lessonId, 'edit', () =>
        editPart(writer(request, dayStillAhead), lessonId, baseVersion, part, text),
      )
    })

    // The subject alone: the approval stands. It becomes the day's subject too.
    app.put('/lessons/:id/subject', { schema: { body: LessonSubjectBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      const { baseVersion, subject } = request.body
      return change(request.log, lessonId, 'subject', () =>
        changeSubject(writer(request), lessonId, baseVersion, subject, async (trx, done) => {
          if (done.subject === done.before) return
          const detail = { subject: done.subject, before: done.before }
          await recordAction(trx, request, deps.clock.now(), 'change_lesson_subject', { kind: 'lesson', id: lessonId }, detail)
        }),
      )
    })

    app.post('/lessons/:id/rewrite', { schema: { body: RewriteBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      if (deps.llm === null) throw new ApiError(503, 'llm_unavailable')
      const { kind, ...target } = request.body
      return change(request.log, lessonId, kind, () => regenerate(writer(request), kind, { lessonId, ...target }))
    })

    app.post('/lessons/:id/restore', { schema: { body: RestoreBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      const { baseVersion, toVersion } = request.body
      return change(request.log, lessonId, 'restore', () => restoreVersion(writer(request), lessonId, baseVersion, toVersion))
    })

    app.post('/lessons/:id/false-positive', { schema: { body: FalsePositiveBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      const { baseVersion, rule } = request.body
      return change(request.log, lessonId, 'false_positive', () =>
        markFalsePositive(writer(request), lessonId, baseVersion, rule),
      )
    })

    app.post('/lessons/:id/call-on-ok', { schema: { body: CallOnOkBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      const { baseVersion, callOn } = request.body
      return change(request.log, lessonId, 'call_on_ok', () => confirmCallOn(writer(request), lessonId, baseVersion, callOn))
    })

    app.post('/lessons/:id/approve', { schema: { body: ApproveBody } }, async (request) => {
      const lessonId = lessonIdOf((request.params as { id: string }).id)
      return change(request.log, lessonId, 'approve', () => approve(writer(request), lessonId, request.body.baseVersion))
    })

    app.post('/lessons/paste', { bodyLimit: LARGE_BODY_LIMIT, schema: { body: PasteBody } }, async (request) => {
      const { pasted, ...target } = request.body
      checkDate(target.date)
      await answering(() => acceptPasted(writer(request), target, pasted))
      // A new lesson is the day's; a rewrite is of the lesson it names.
      let lessonId = target.lessonId
      if (target.kind === 'generate') {
        const row = await db
          .selectFrom('lessons')
          .select('id')
          .where('date', '=', target.date)
          .where('division', '=', target.division)
          .executeTakeFirst()
        lessonId = row?.id
      }
      if (lessonId === undefined) throw new ApiError(404, 'not_found')
      const lesson = await answering(() => lessonDetail(deps, lessonId))
      request.log.info({ lessonId, action: `paste_${target.kind}`, version: lesson.version }, 'lesson review')
      return lesson
    })

    app.get('/prompts', { schema: { querystring: PromptQuery } }, async (request) => {
      const { kind, lessonId, segmentIndex, ...rest } = request.query
      checkDate(rest.date)
      const target = { ...rest, lessonId: countOf(lessonId), segmentIndex: countOf(segmentIndex) }
      return answering(() => snapshot(deps, async (view, schoolToday) => {
        if (target.lessonId !== undefined) {
          const lesson = await lessonById(view.db, target.lessonId)
          if (lesson.date !== target.date || lesson.division !== target.division) throw new StaleLessonVersion(lesson.id)
        }
        const prompt = await buildLessonPrompt({ ...generator, ...view }, kind, target)
        return { text: `${prompt.system}\n\n${prompt.user}`, reviewSources: prompt.reviewSources,
          schoolToday, slotRevision: await slotRevision(view.db, target) }
      }))
    })

    // The topics given for today and the days after it, any number of days ahead: the queue shows only its own days.
    app.get('/topics', async () => {
      const today = localDate(deps.clock.now(), deps.config.timezone)
      const rows = await db
        .selectFrom('lessonTopics')
        .select(['date', 'division', 'topic'])
        .where('date', '>=', today)
        .execute()
      const order = (r: { date: string; division: Division }) => `${r.date}/${DIVISIONS.indexOf(r.division)}`
      return { topics: rows.sort((a, b) => order(a).localeCompare(order(b))) }
    })

    app.put('/topics/:date/:division', { schema: { params: TopicParams, body: TopicBody } }, async (request) => {
      const { date, division } = request.params
      checkDate(date)
      const { topic } = request.body
      if (topic !== null) {
        const chars = [...topic.trim()].length
        if (chars > MAX_TOPIC_CHARS) {
          throw new ApiError(422, 'topic_refused', {}, `题目不能超过 ${MAX_TOPIC_CHARS} 个字，现在有 ${chars} 个字`)
        }
      }
      const result = await answering(() => setTopic(writer(request), date, division, topic))
      request.log.info({ date, division, result }, 'lesson topic')
      return { result }
    })

    // The subject of a day and division, set or taken away (null); a lesson already made for the day takes it.
    app.put('/subjects/:date/:division', { schema: { params: TopicParams, body: DaySubjectBody } }, async (request) => {
      const { date, division } = request.params
      checkDate(date)
      const result = await answering(() =>
        setDaySubject(writer(request), date, division, request.body.subject, async (trx, done) => {
          const action = done.subject === null ? 'clear_day_subject' : 'set_day_subject'
          const detail = { date, division, subject: done.subject, lessonId: done.lessonId }
          await recordAction(trx, request, deps.clock.now(), action, { kind: 'lesson_day', id: `${date}/${division}` }, detail)
        }),
      )
      request.log.info({ date, division, lessonId: result.lessonId }, 'lesson subject')
      return result
    })
  }
}
