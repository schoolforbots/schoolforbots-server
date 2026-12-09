import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { sql, type Kysely } from 'kysely'
import { Type, type Static } from 'typebox'
import { NOOP } from '../class/events.js'
import { bareCallOnQuestion } from '../class/teacher.js'
import { doudizhuGameRecord, doudizhuGames } from '../club/doudizhu-stats.js'
import { matchesOf, withoutIds, type StoredMatch } from '../club/playground.js'
import type { ClubPerson } from '../protocol/club.js'
import type { ParentChild } from '../protocol/registration/http.js'
import {
  ClassReplay,
  ClassReplayList,
  DoudizhuReplay,
  DoudizhuReplayList,
  FootballReplay,
  FootballReplayList,
  type ReplayClassEvent,
} from '../protocol/registration/parent.js'
import type { ClassEvent } from '../protocol/ws.js'
import { replaySettings, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { className, displayName } from '../shared/identity.js'
import { addDaysToDate, localDate } from '../shared/local-time.js'
import { registerSiteCors, requireParent, siteOriginsOf, type Parent } from '../shared/parent-site.js'
import type { RegistrationDeps } from './app.js'

// What a parent signed in on the school's website may watch again of the students registered with their email (the
// registration email, compared without case, as signing in compares it): the classes a student attended, for the last
// `replays.classDays` days (today and the days before it, by the session's date in the school's timezone; a session
// is listed once it is over), and every Dou Dizhu game and every match of the football club's penalty shoot-out the
// student played, for good, a page at a time.
//
// - Anything that is not theirs (another family's student, a session the student did not attend or that is out of the
//   window, a game or match the student did not play) is the 404 `not_found` of something that does not exist, so nobody
//   learns whether it does.
// - A class replay is the session's class events (what the teacher said and did, the call-ons and their answers, the
//   answered questions, the introductions, who came and went, renames): never a private conversation (the `messages`
//   table is not read).
// - Classmates and the other players are shown by name, as the student saw them in class and at the table: the live
//   campus's anonymity is for the public website, not for what a parent's own student saw. `anonId` is always null,
//   kept for clients that read it. A student is shown with the name and look the event or game record carries, so one
//   whose row is gone keeps theirs. A football match shows both sides as the football club's results do: a student
//   by name with their look now, one whose row is gone as the club shows a departed student, or the sparring partner.
// - A football match gives the student's own strategy, not the opponent's.
// - A `called_on` event carries the question: the teacher's line of the same call-on (`call-on-N`, written just before
//   the `called_on` event at `call-on-N#2`), without the name in front (`bareCallOnQuestion`); null when that line is
//   missing.

const MAX_PG_INTEGER = 2_147_483_647
export const CLASS_PAGE_SIZE = 20

type Child = Static<typeof ParentChild>
type ReplayEvent = Static<typeof ReplayClassEvent>
type StoredClassEvent = Static<typeof ClassEvent>

const ChildQuery = Type.Object({ studentId: Type.String(), before: Type.Optional(Type.String()) })
const SessionParams = Type.Object({ sessionId: Type.String() })
const GameParams = Type.Object({ gameId: Type.String() })
const MatchParams = Type.Object({ matchId: Type.String() })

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

/** The student `studentId` names, when it is one of the parent's. Else 404. */
async function childOf(db: Kysely<Database>, parent: Parent, studentIdText: string): Promise<{ id: number }> {
  const id = numberOf(studentIdText)
  const row = await db
    .selectFrom('students')
    .select('id')
    .where('id', '=', id)
    .where(sql<string>`lower(email)`, '=', parent.email.toLowerCase())
    .executeTakeFirst()
  if (row === undefined) throw new ApiError(404, 'not_found')
  return { id }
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

const who = (studentId: number) => ({ studentId, anonId: null })

/** A stored class event as the replay shows it, `question` the bare question of a `called_on`; null for a kind this server does not know. */
export function replayEvent(e: StoredClassEvent, question: string | null = null): ReplayEvent | null {
  switch (e.kind) {
    case 'teacher':
      return { kind: 'teacher', text: e.text }
    case 'segment':
      return { kind: 'segment', index: e.index, text: e.text }
    case 'rename':
      return { kind: 'rename', ...who(e.studentId), oldName: e.oldName, newName: e.newName }
    case 'called_on':
      return { kind: 'called_on', ...who(e.studentId), displayName: e.displayName, questionKind: e.questionKind, question }
    case 'answer':
      return { kind: 'answer', ...who(e.studentId), displayName: e.displayName, text: e.text }
    case 'roster': {
      const mate = (p: (typeof e.joined)[number]) => ({ ...who(p.studentId), displayName: p.displayName, aiType: p.aiType, avatar: p.avatar })
      return { kind: 'roster', joined: e.joined.map(mate), left: e.left.map(mate) }
    }
    case 'intros':
      return {
        kind: 'intros',
        intros: e.intros.map((i) => ({ ...who(i.studentId), ownerName: i.ownerName, aiName: i.aiName, displayName: i.displayName, intro: i.intro })),
      }
    case 'qa': {
      const askers = e.askers?.map((a) => ({ ...who(a.studentId), displayName: a.displayName, question: a.question }))
      return {
        kind: 'qa',
        segment: e.segment,
        ...who(e.studentId),
        displayName: e.displayName,
        question: e.question,
        answer: e.answer,
        ...(askers === undefined ? {} : { askers }),
      }
    }
    case 'dismissal':
      return { kind: 'dismissal' }
    default:
      return null
  }
}

const CALLED_ON_STEP = /^call-on-([0-9]+)#2$/

export async function classReplay(
  deps: Pick<RegistrationDeps, 'db' | 'config'>,
  child: { id: number },
  sessionId: number,
  now: Date,
): Promise<Static<typeof ClassReplay> | null> {
  const row = (await replayableSessions(deps, child.id, now).where('s.id', '=', sessionId).executeTakeFirst()) as
    | SessionRow
    | undefined
  if (row === undefined) return null
  const stored = await deps.db
    .selectFrom('classEvents')
    .select(['seq', 'step', 'payload', 'createdAt'])
    .where('sessionId', '=', sessionId)
    .where('seq', '>', 0)
    .where('kind', '<>', NOOP)
    .orderBy('seq')
    .execute()
  const events = stored.map((r) => ({ seq: r.seq, step: r.step, at: r.createdAt, event: r.payload as unknown as StoredClassEvent }))
  // The teacher's lines by step, for the questions of the call-ons.
  const lines = new Map(events.flatMap((e) => (e.event.kind === 'teacher' ? [[e.step, e.event.text] as const] : [])))
  const questionOf = (step: string, e: StoredClassEvent): string | null => {
    const n = CALLED_ON_STEP.exec(step)?.[1]
    const said = n === undefined ? undefined : lines.get(`call-on-${n}`)
    return said === undefined || e.kind !== 'called_on' ? null : bareCallOnQuestion(e.displayName, said)
  }

  const start = row.startsAt.getTime()
  return {
    ...sessionOf(deps.config, row),
    events: events.flatMap((e) => {
      const event = replayEvent(e.event, questionOf(e.step, e.event))
      return event === null ? [] : [{ seq: e.seq, at: e.at.toISOString(), offsetMs: e.at.getTime() - start, event }]
    }),
  }
}

// ---- Dou Dizhu ----

type Seat = Static<typeof DoudizhuReplay>['seats'][number]
type StoredSeat = Static<typeof ClubPerson>

/** A seat of a game as a parent sees it: a student by name, as the record has them, or a bot. */
function replaySeat(s: StoredSeat): Seat {
  if (s.bot) return { studentId: null, anonId: null, displayName: s.displayName, bot: true }
  return { ...s, anonId: null }
}

/** A page of the student's games with the other two seats of each, read for the whole page at once. */
export async function doudizhuReplayList(db: Kysely<Database>, studentId: number, before: number | null): Promise<Static<typeof DoudizhuReplayList>> {
  const list = await doudizhuGames(db, studentId, before)
  const gameIds = list.games.map((g) => g.gameId)
  const rows =
    gameIds.length === 0
      ? []
      : await db
          .selectFrom('doudizhuGames')
          .select(['gameId', sql<StoredSeat[] | null>`record -> 'seats'`.as('seats')])
          .where('gameId', 'in', gameIds)
          .execute()
  const byGame = new Map(rows.map((r) => [r.gameId, r.seats ?? []]))
  // The student sits in one seat of each of their games; the others are everyone else.
  const others = (gameId: number) => (byGame.get(gameId) ?? []).filter((s) => s.bot || s.studentId !== studentId).map(replaySeat)
  return { ...list, games: list.games.map((g) => ({ ...g, others: others(g.gameId) })) }
}

export async function doudizhuReplay(db: Kysely<Database>, studentId: number, gameId: number): Promise<Static<typeof DoudizhuReplay> | null> {
  const record = await doudizhuGameRecord(db, gameId, studentId)
  if (record === null) return null
  return { ...record, seats: record.seats.map(replaySeat) }
}

// ---- Football ----

/** The side `studentId` played on in `m` (they are on one of the two). */
const sideOf = (m: StoredMatch, studentId: number): 'a' | 'b' => (m.aId === studentId ? 'a' : 'b')

/** A page of the student's penalty shoot-out matches, newest first, both sides read with the page. */
export async function footballReplayList(
  db: Kysely<Database>,
  config: SchoolConfig,
  studentId: number,
  before: number | null,
): Promise<Static<typeof FootballReplayList>> {
  const rows = await matchesOf(
    db,
    config,
    { studentId, ...(before === null ? {} : { before }), limit: CLASS_PAGE_SIZE + 1, newestFirst: true },
    false,
  )
  const page = rows.slice(0, CLASS_PAGE_SIZE)
  const last = page[page.length - 1]
  return {
    matches: page.map((m) => {
      const side = sideOf(m, studentId)
      return {
        matchId: m.id,
        date: m.date,
        round: m.round,
        side,
        opponent: side === 'a' ? m.b : m.a,
        goalsFor: side === 'a' ? m.goalsA : m.goalsB,
        goalsAgainst: side === 'a' ? m.goalsB : m.goalsA,
        winner: m.winner,
        decidedBy: m.decidedBy,
      }
    }),
    nextBefore: rows.length > CLASS_PAGE_SIZE && last !== undefined ? last.id : null,
  }
}

/** One match the student played, with their side and their own strategy; null when they did not play it. */
export async function footballReplay(
  db: Kysely<Database>,
  config: SchoolConfig,
  studentId: number,
  matchId: number,
): Promise<Static<typeof FootballReplay> | null> {
  const [m] = await matchesOf(db, config, { studentId, id: matchId }, false)
  if (m === undefined) return null
  const side = sideOf(m, studentId)
  return { ...withoutIds(m), side, strategy: side === 'a' ? m.aStrategy : m.bStrategy }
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
        return doudizhuReplayList(deps.db, child.id, before === undefined ? null : numberOf(before))
      },
    )

    app.get(
      '/v1/parent/replays/doudizhu/:gameId',
      { schema: { params: GameParams, querystring: ChildQuery, response: { 200: DoudizhuReplay } } },
      async (request) => {
        const parent = await requireParent(deps.db, request, deps.clock.now())
        const child = await childOf(deps.db, parent, request.query.studentId)
        const replay = await doudizhuReplay(deps.db, child.id, numberOf(request.params.gameId))
        if (replay === null) throw new ApiError(404, 'not_found')
        return replay
      },
    )

    app.get(
      '/v1/parent/replays/football',
      { schema: { querystring: ChildQuery, response: { 200: FootballReplayList } } },
      async (request) => {
        const parent = await requireParent(deps.db, request, deps.clock.now())
        const child = await childOf(deps.db, parent, request.query.studentId)
        const { before } = request.query
        return footballReplayList(deps.db, deps.config, child.id, before === undefined ? null : numberOf(before))
      },
    )

    app.get(
      '/v1/parent/replays/football/:matchId',
      { schema: { params: MatchParams, querystring: ChildQuery, response: { 200: FootballReplay } } },
      async (request) => {
        const parent = await requireParent(deps.db, request, deps.clock.now())
        const child = await childOf(deps.db, parent, request.query.studentId)
        const replay = await footballReplay(deps.db, deps.config, child.id, numberOf(request.params.matchId))
        if (replay === null) throw new ApiError(404, 'not_found')
        return replay
      },
    )
  }
}
