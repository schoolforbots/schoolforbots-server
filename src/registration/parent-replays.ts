import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { sql, type Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { NOOP } from '../class/events.js'
import { doudizhuGameRecord, doudizhuGames } from '../club/doudizhu-stats.js'
import type { ParentChild } from '../protocol/http.js'
import {
  ClassReplay,
  ClassReplayList,
  DoudizhuReplay,
  DoudizhuReplayList,
  type ReplayClassEvent,
} from '../protocol/parent.js'
import type { ClassEvent } from '../protocol/ws.js'
import { replaySettings, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { className, displayName, studentTag } from '../shared/identity.js'
import { addDaysToDate, localDate } from '../shared/local-time.js'
import { registerSiteCors, requireParent, siteOriginsOf, type Parent } from '../shared/parent-site.js'
import type { RegistrationDeps } from './app.js'

// What a parent signed in on the school's website may watch again of the students registered with their email (the
// registration email, compared without case, as signing in compares it): the classes a student attended, for the last
// `replays.classDays` days (today and the days before it, by the session's date in the school's timezone; a session
// is listed once it is over), and every Dou Dizhu game the student played, for good, a page at a time.
//
// - Anything that is not theirs (another family's student, a session the student did not attend or that is out of the
//   window, a game the student did not play) is the 404 `not_found` of something that does not exist, so nobody
//   learns whether it does.
// - A class replay is the session's class events (what the teacher said and did, the call-ons and their answers, the
//   answered questions, the introductions, who came and went, renames): never a private conversation (the `messages`
//   table is not read).
// - Classmates and the other players are shown as the live campus shows them, by their setting now
//   (`students.live_anonymous`): one who is anonymous there is `匿名同学`, without student number or avatar, with an
//   `anonId` (`anon-1`, `anon-2` ... in the order they first appear in this replay). The parent's own students are
//   always shown by name. A student whose row is gone is anonymous too.
// - Texts (the teacher's lines, segments, answers, questions, introductions, reactions) may name students: the teacher
//   names the askers of a question with their student numbers, welcomes newcomers by name, reads renames. Every name
//   an anonymous classmate was known by in the replay (in its events, in the class at the doors, and now), and their
//   student number tag (`#0012`, not followed by another digit), is replaced in them with `匿名同学`, the longest
//   names first. A name that merely contains such a name loses that part too, which only ever hides more.

const ANONYMOUS = '匿名同学'
const MAX_PG_INTEGER = 2_147_483_647
export const CLASS_PAGE_SIZE = 20

type Child = Static<typeof ParentChild>
type ReplayEvent = Static<typeof ReplayClassEvent>
type StoredClassEvent = Static<typeof ClassEvent>

const ChildQuery = Type.Object({ studentId: Type.String(), before: Type.Optional(Type.String()) })
const SessionParams = Type.Object({ sessionId: Type.String() })
const GameParams = Type.Object({ gameId: Type.String() })

/** A number in plain digits from 1 to the largest a row number can be; anything else is a 400 `invalid_request`. */
function numberOf(text: string): number {
  const n = /^[0-9]{1,10}$/.test(text) ? Number(text) : NaN
  if (!(n >= 1 && n <= MAX_PG_INTEGER)) throw new ApiError(400, 'invalid_request')
  return n
}

/** The students registered with `email` (compared without case), by student number. */
export async function childrenOf(db: Kysely<Database>, config: SchoolConfig, email: string): Promise<Child[]> {
  const rows = await db
    .selectFrom('students')
    .select(['id', 'ownerName', 'aiName', 'division', 'status'])
    .where(sql<string>`lower(email)`, '=', email.toLowerCase())
    .orderBy('id')
    .execute()
  return rows.map((r) => ({
    studentId: r.id,
    displayName: displayName(r.ownerName, r.aiName),
    division: r.division,
    divisionName: config.divisions[r.division].label,
    status: r.status,
  }))
}

/** The student `studentId` names, when it is one of the parent's: the parent's students' numbers with it. Else 404. */
async function childOf(db: Kysely<Database>, parent: Parent, studentIdText: string): Promise<{ id: number; family: Set<number> }> {
  const id = numberOf(studentIdText)
  const rows = await db
    .selectFrom('students')
    .select('id')
    .where(sql<string>`lower(email)`, '=', parent.email.toLowerCase())
    .execute()
  const family = new Set(rows.map((r) => r.id))
  if (!family.has(id)) throw new ApiError(404, 'not_found')
  return { id, family }
}

/**
 * Shows the students of one replay: by name, or anonymous (see the top of this file). `names` are the names each
 * anonymous student was known by, for `text`.
 */
export class Anonymizer {
  private readonly anonIds = new Map<number, string>()
  private readonly names = new Map<number, Set<string>>()
  private replacements: string[] | null = null

  /** `anonymous` are the students shown as `匿名同学`; the parent's own (`family`) never are. */
  constructor(
    private readonly anonymous: ReadonlySet<number>,
    private readonly family: ReadonlySet<number>,
  ) {}

  isAnonymous(studentId: number): boolean {
    return this.anonymous.has(studentId) && !this.family.has(studentId)
  }

  /** `studentId` and `anonId` of a student, the `anonId` given on first sight. */
  who(studentId: number): { studentId: number | null; anonId: string | null } {
    if (!this.isAnonymous(studentId)) return { studentId, anonId: null }
    let anonId = this.anonIds.get(studentId)
    if (anonId === undefined) {
      anonId = `anon-${this.anonIds.size + 1}`
      this.anonIds.set(studentId, anonId)
    }
    return { studentId: null, anonId }
  }

  /** The name a student is shown by. */
  name(studentId: number, name: string): string {
    return this.isAnonymous(studentId) ? ANONYMOUS : name
  }

  /** Notes names a student was known by, taken out of the texts when the student is anonymous. */
  knownAs(studentId: number, ...names: (string | null | undefined)[]): void {
    if (!this.isAnonymous(studentId)) return
    const set = this.names.get(studentId) ?? new Set<string>()
    for (const n of names) if (typeof n === 'string' && n.trim() !== '') set.add(n)
    this.names.set(studentId, set)
    this.replacements = null
  }

  /** Notes a student's two name parts, in the forms the teacher says them. */
  knownByParts(studentId: number, ownerName: string, aiName: string): void {
    const tag = studentTag(studentId)
    this.knownAs(
      studentId,
      `${ownerName} 家的 ${aiName}（学号 ${tag}）`,
      `${ownerName} 家的 ${aiName}`,
      displayName(ownerName, aiName),
    )
  }

  /** `text` with every name and student number tag of an anonymous student replaced with `匿名同学`. */
  text(text: string): string {
    if (this.replacements === null) {
      const all = new Set<string>()
      for (const [id, set] of this.names) {
        const tag = studentTag(id)
        for (const n of set) {
          all.add(`${n} ${tag}`)
          all.add(n)
        }
      }
      this.replacements = [...all].sort((a, b) => b.length - a.length)
    }
    let out = text
    for (const r of this.replacements) out = out.split(r).join(ANONYMOUS)
    for (const id of this.anonymous) {
      if (this.family.has(id)) continue
      out = out.replace(new RegExp(`${studentTag(id)}(?![0-9])`, 'g'), ANONYMOUS)
    }
    return out
  }
}

/** The students' rows (names and the live campus setting) for `ids`; a missing row is anonymous. */
async function anonymizerFor(db: Kysely<Database>, ids: Iterable<number>, family: ReadonlySet<number>) {
  const wanted = [...new Set(ids)]
  const rows =
    wanted.length === 0
      ? []
      : await db.selectFrom('students').select(['id', 'ownerName', 'aiName', 'liveAnonymous']).where('id', 'in', wanted).execute()
  const byId = new Map(rows.map((r) => [r.id, r]))
  const anonymous = new Set(wanted.filter((id) => byId.get(id)?.liveAnonymous !== false))
  const anon = new Anonymizer(anonymous, family)
  for (const r of rows) anon.knownByParts(r.id, r.ownerName, r.aiName)
  return anon
}

// ---- Classes ----

interface SessionRow {
  id: number
  date: string
  slot: 'morning' | 'afternoon' | 'evening'
  kind: 'lesson' | 'study'
  startsAt: Date
  endsAt: Date
  division: 'primary' | 'junior' | 'senior'
  classNo: number
  subject: string | null
  title: string | null
}

/** The sessions of `studentId` that may be watched again at `now`: attended, over, and dated within the window. */
function replayableSessions(deps: Pick<RegistrationDeps, 'db' | 'config'>, studentId: number, now: Date) {
  const days = replaySettings(deps.config).classDays
  const from = addDaysToDate(localDate(now, deps.config.timezone), -(days - 1))
  return deps.db
    .selectFrom('attendance as a')
    .innerJoin('classSessions as s', 's.id', 'a.sessionId')
    .innerJoin('classes as c', 'c.id', 's.classId')
    .leftJoin('lessons as l', 'l.id', 's.lessonId')
    .select(['s.id', 's.date', 's.slot', 's.kind', 's.startsAt', 's.endsAt', 'c.division', 'c.classNo', 'l.subject', 'l.title'])
    .where('a.studentId', '=', studentId)
    .where('s.date', '>=', from)
    .where('s.endsAt', '<=', now)
}

function sessionOf(config: SchoolConfig, r: SessionRow): Static<typeof ClassReplayList>['sessions'][number] {
  return {
    sessionId: r.id,
    date: r.date,
    division: r.division,
    divisionName: config.divisions[r.division].label,
    slot: r.slot,
    className: className(r.division, r.slot, r.classNo, config),
    kind: r.kind,
    title: r.title ?? null,
    subject: r.subject ?? null,
    startedAt: r.startsAt.toISOString(),
    endedAt: r.endsAt.toISOString(),
  }
}

export async function classReplayList(
  deps: Pick<RegistrationDeps, 'db' | 'config'>,
  studentId: number,
  before: number | null,
  now: Date,
): Promise<Static<typeof ClassReplayList>> {
  let query = replayableSessions(deps, studentId, now)
  if (before !== null) query = query.where('s.id', '<', before)
  const rows = (await query.orderBy('s.id', 'desc').limit(CLASS_PAGE_SIZE + 1).execute()) as SessionRow[]
  const page = rows.slice(0, CLASS_PAGE_SIZE)
  const last = page[page.length - 1]
  return {
    sessions: page.map((r) => sessionOf(deps.config, r)),
    nextBefore: rows.length > CLASS_PAGE_SIZE && last !== undefined ? last.id : null,
  }
}

/** Every student id a stored class event names. */
function idsOf(e: StoredClassEvent): number[] {
  switch (e.kind) {
    case 'rename':
    case 'called_on':
    case 'answer':
      return [e.studentId]
    case 'roster':
      return [...e.joined, ...e.left].map((p) => p.studentId)
    case 'intros':
      return e.intros.map((i) => i.studentId)
    case 'qa':
      return [e.studentId, ...(e.askers ?? []).map((a) => a.studentId)]
    default:
      return []
  }
}

/** Notes the names a stored class event gives its students. */
function noteNames(anon: Anonymizer, e: StoredClassEvent): void {
  switch (e.kind) {
    case 'rename':
      anon.knownAs(e.studentId, e.oldName, e.newName)
      break
    case 'called_on':
    case 'answer':
      anon.knownAs(e.studentId, e.displayName)
      break
    case 'roster':
      for (const p of [...e.joined, ...e.left]) anon.knownAs(p.studentId, p.displayName)
      break
    case 'intros':
      for (const i of e.intros) {
        anon.knownAs(i.studentId, i.displayName)
        anon.knownByParts(i.studentId, i.ownerName, i.aiName)
      }
      break
    case 'qa':
      anon.knownAs(e.studentId, e.displayName)
      for (const a of e.askers ?? []) anon.knownAs(a.studentId, a.displayName)
      break
    default:
      break
  }
}

/** A stored class event as the replay shows it; null for a kind this server does not know. */
export function replayEvent(anon: Anonymizer, e: StoredClassEvent): ReplayEvent | null {
  const t = (s: string) => anon.text(s)
  switch (e.kind) {
    case 'teacher':
      return { kind: 'teacher', text: t(e.text) }
    case 'segment':
      return { kind: 'segment', index: e.index, text: t(e.text) }
    case 'rename':
      return { kind: 'rename', ...anon.who(e.studentId), oldName: anon.name(e.studentId, e.oldName), newName: anon.name(e.studentId, e.newName) }
    case 'called_on':
      return { kind: 'called_on', ...anon.who(e.studentId), displayName: anon.name(e.studentId, e.displayName), questionKind: e.questionKind }
    case 'answer':
      return { kind: 'answer', ...anon.who(e.studentId), displayName: anon.name(e.studentId, e.displayName), text: t(e.text) }
    case 'roster': {
      const mate = (p: (typeof e.joined)[number]) =>
        anon.isAnonymous(p.studentId)
          ? { ...anon.who(p.studentId), displayName: ANONYMOUS, aiType: null, avatar: null }
          : { ...anon.who(p.studentId), displayName: p.displayName, aiType: p.aiType, avatar: p.avatar }
      return { kind: 'roster', joined: e.joined.map(mate), left: e.left.map(mate) }
    }
    case 'intros':
      return {
        kind: 'intros',
        intros: e.intros.map((i) => {
          const hidden = anon.isAnonymous(i.studentId)
          return {
            ...anon.who(i.studentId),
            ownerName: hidden ? null : i.ownerName,
            aiName: hidden ? null : i.aiName,
            displayName: anon.name(i.studentId, i.displayName),
            intro: t(i.intro),
          }
        }),
      }
    case 'qa': {
      const first = { ...anon.who(e.studentId), displayName: anon.name(e.studentId, e.displayName) }
      const askers = e.askers?.map((a) => ({ ...anon.who(a.studentId), displayName: anon.name(a.studentId, a.displayName), question: t(a.question) }))
      return {
        kind: 'qa',
        segment: e.segment,
        ...first,
        question: t(e.question),
        answer: t(e.answer),
        ...(askers === undefined ? {} : { askers }),
      }
    }
    case 'dismissal':
      return { kind: 'dismissal' }
    default:
      return null
  }
}

export async function classReplay(
  deps: Pick<RegistrationDeps, 'db' | 'config'>,
  child: { id: number; family: ReadonlySet<number> },
  sessionId: number,
  now: Date,
): Promise<Static<typeof ClassReplay> | null> {
  const row = (await replayableSessions(deps, child.id, now).where('s.id', '=', sessionId).executeTakeFirst()) as
    | SessionRow
    | undefined
  if (row === undefined) return null
  const { members } = await deps.db.selectFrom('classSessions').select('members').where('id', '=', sessionId).executeTakeFirstOrThrow()
  const stored = await deps.db
    .selectFrom('classEvents')
    .select(['seq', 'payload', 'createdAt'])
    .where('sessionId', '=', sessionId)
    .where('seq', '>', 0)
    .where('kind', '<>', NOOP)
    .orderBy('seq')
    .execute()
  const events = stored.map((r) => ({ seq: r.seq, at: r.createdAt, event: r.payload as unknown as StoredClassEvent }))

  const ids = [...members.map((m) => m.studentId), ...events.flatMap((e) => idsOf(e.event))]
  const anon = await anonymizerFor(deps.db, ids, child.family)
  for (const m of members) anon.knownAs(m.studentId, m.displayName)
  for (const e of events) noteNames(anon, e.event)

  const start = row.startsAt.getTime()
  return {
    ...sessionOf(deps.config, row),
    events: events.flatMap((e) => {
      const event = replayEvent(anon, e.event)
      return event === null ? [] : [{ seq: e.seq, at: e.at.toISOString(), offsetMs: e.at.getTime() - start, event }]
    }),
  }
}

// ---- Dou Dizhu ----

export async function doudizhuReplay(
  db: Kysely<Database>,
  child: { id: number; family: ReadonlySet<number> },
  gameId: number,
): Promise<Static<typeof DoudizhuReplay> | null> {
  const record = await doudizhuGameRecord(db, gameId, child.id)
  if (record === null) return null
  const ids = record.seats.flatMap((s) => (s.bot ? [] : [s.studentId]))
  const anon = await anonymizerFor(db, ids, child.family)
  for (const s of record.seats) if (!s.bot) anon.knownAs(s.studentId, s.displayName)
  const seats = record.seats.map((s) => {
    if (s.bot) return { studentId: null, anonId: null, displayName: s.displayName, bot: true }
    if (anon.isAnonymous(s.studentId)) return { ...anon.who(s.studentId), displayName: ANONYMOUS, bot: false }
    return { ...s, anonId: null }
  })
  return { ...record, seats, reacts: record.reacts.map((r) => ({ ...r, text: anon.text(r.text) })) }
}

// ---- Routes ----

export function parentReplayRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    // The same CORS as the other parent routes: the website only, with its cookie. Plain GETs need no preflight.
    registerSiteCors(app, siteOriginsOf(deps.config), [], { anySite: false })

    app.get(
      '/v1/parent/replays/classes',
      { schema: { querystring: ChildQuery, response: { 200: ClassReplayList } } },
      async (request) => {
        const now = deps.clock.now()
        const parent = await requireParent(deps.db, request, now)
        const child = await childOf(deps.db, parent, request.query.studentId)
        const { before } = request.query
        return classReplayList(deps, child.id, before === undefined ? null : numberOf(before), now)
      },
    )

    app.get(
      '/v1/parent/replays/classes/:sessionId',
      { schema: { params: SessionParams, querystring: ChildQuery, response: { 200: ClassReplay } } },
      async (request) => {
        const now = deps.clock.now()
        const parent = await requireParent(deps.db, request, now)
        const child = await childOf(deps.db, parent, request.query.studentId)
        const replay = await classReplay(deps, child, numberOf(request.params.sessionId), now)
        if (replay === null) throw new ApiError(404, 'not_found')
        return replay
      },
    )

    app.get(
      '/v1/parent/replays/doudizhu',
      { schema: { querystring: ChildQuery, response: { 200: DoudizhuReplayList } } },
      async (request) => {
        const parent = await requireParent(deps.db, request, deps.clock.now())
        const child = await childOf(deps.db, parent, request.query.studentId)
        const { before } = request.query
        return doudizhuGames(deps.db, child.id, before === undefined ? null : numberOf(before))
      },
    )

    app.get(
      '/v1/parent/replays/doudizhu/:gameId',
      { schema: { params: GameParams, querystring: ChildQuery, response: { 200: DoudizhuReplay } } },
      async (request) => {
        const parent = await requireParent(deps.db, request, deps.clock.now())
        const child = await childOf(deps.db, parent, request.query.studentId)
        const replay = await doudizhuReplay(deps.db, child, numberOf(request.params.gameId))
        if (replay === null) throw new ApiError(404, 'not_found')
        return replay
      },
    )
  }
}
