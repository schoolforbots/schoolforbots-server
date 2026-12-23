import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import type {
  ChainLineRequest,
  ChainMakeupReminder,
  ChainMakeupResult,
  ChainPoem,
  ChainPoemDetail,
  ChainUnfinishedList,
  ChainUnfinishedPoem,
} from '../protocol/poetry.js'
import type { StudentRow } from '../shared/auth.js'
import type { SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, atLocalTime, localDate, localMoment } from '../shared/local-time.js'
import { type Db, lineCharsOf, lockChainStudent, POEM_COLUMNS, poemsOut, type PoemRow, wroteInDay } from './chain-poems.js'
import { nightClosedAt } from './hours.js'
import { hanOnly } from './poetry-bank.js'

// The chain poems a day ended before they were finished, and the lines students make up in them: a student who wrote
// nothing in any poem of that day may write the next line of one of them, one line a day, on top of the day's own
// line. Which poem, and what to write, is the student's own doing: nothing here writes, or suggests, a line.

/** Unfinished poems a page. */
const UNFINISHED_PAGE = 20

export interface MakeupDeps {
  db: Kysely<Database>
  config: SchoolConfig
  moderator: Pick<Moderator, 'check'>
}

/**
 * From when a student who made up a line on `today` may make up another: the next midnight, or, when the club is
 * closed then, the time it opens.
 */
function nextMakeupAt(config: SchoolConfig, today: string): Date {
  const midnight = atLocalTime(addDaysToDate(today, 1), '00:00', config.timezone)
  const night = nightClosedAt(config, midnight)
  return night.closed ? night.reopensAt : midnight
}

/** Whether the student made up a line on `today`, in whichever poem. */
async function madeUpOn(db: Db, studentId: number, today: string): Promise<boolean> {
  const line = await db.selectFrom('chainLines').select('poemId').where('studentId', '=', studentId).where('madeUpOn', '=', today).executeTakeFirst()
  return line !== undefined
}

/** A poem of the past with the line it needs next, while it is unfinished. */
export function withNextLine(poem: Static<typeof ChainPoem>): Static<typeof ChainPoemDetail> {
  if (poem.completedAt !== null) return poem
  return { ...poem, ...nextLineOf(poem.lineChars, poem.lines.length) }
}

const nextLineOf = (lineChars: readonly number[], written: number) => ({
  nextIndex: written + 1,
  nextChars: lineChars[written]!,
  remaining: lineChars.length - written,
})

async function poemDetail(deps: MakeupDeps, db: Db, row: PoemRow): Promise<Static<typeof ChainPoemDetail>> {
  const [poem] = await poemsOut(db, [row], false, { timezone: deps.config.timezone, viewer: null })
  return withNextLine(poem!)
}

/** The unfinished poems of days before `today` that the student wrote no line in any poem of the day of, as a query. */
const candidates = (db: Db, studentId: number, today: string) =>
  db
    .selectFrom('chainPoems as p')
    .where('p.completedAt', 'is', null)
    .where('p.date', '<', today)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('chainLines as mine')
            .innerJoin('chainPoems as same', 'same.id', 'mine.poemId')
            .select('mine.poemId')
            .where('mine.studentId', '=', studentId)
            .whereRef('same.date', '=', 'p.date'),
        ),
      ),
    )
    // The fewest lines left first, then the earliest day.
    .orderBy(sql`p.line_count - (select count(*) from chain_lines l where l.poem_id = p.id)`)
    .orderBy('p.date')
    .orderBy('p.id')

// ---- The list ----

const POEM_ID_MAX = 2_147_483_647

/** The poems the pages before gave, which the next one leaves out; see `cursorOf`. */
function idsOfCursor(cursor: string | undefined): number[] {
  if (cursor === undefined) return []
  if (!/^[0-9a-z]{1,6}(\.[0-9a-z]{1,6})*$/.test(cursor)) throw new ApiError(400, 'invalid_request')
  const ids = cursor.split('.').map((id) => parseInt(id, 36))
  if (ids.some((id) => id < 1 || id > POEM_ID_MAX)) throw new ApiError(400, 'invalid_request')
  return ids
}

/**
 * The cursor of the next page: every poem given so far. A line written between two pages moves a poem in the order, so
 * a place in the order would give one twice or miss one. There is at most one unfinished poem a day, so it stays short.
 */
const cursorOf = (ids: readonly number[]) => ids.map((id) => id.toString(36)).join('.')

/** The unfinished poems the student may make up a line of, a page at a time. */
export async function unfinishedPoems(
  deps: MakeupDeps,
  studentId: number,
  cursor: string | undefined,
  now: Date,
): Promise<Static<typeof ChainUnfinishedList>> {
  const given = idsOfCursor(cursor)
  const today = localDate(now, deps.config.timezone)
  // One snapshot: the order, the lines and what is left of each poem agree with one another.
  return deps.db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      const rows = await candidates(trx, studentId, today)
        .select(POEM_COLUMNS.map((c) => `p.${c}` as const))
        .where(sql<boolean>`p.id <> all(${given}::int[])`)
        .limit(UNFINISHED_PAGE + 1)
        .execute()
      const page = rows.slice(0, UNFINISHED_PAGE)
      const poems = await poemsOut(trx, page, false, { timezone: deps.config.timezone, viewer: null })
      const done = await madeUpOn(trx, studentId, today)
      return {
        poems: poems.map(({ id, date, topic, form, chars, cipai, lineChars, lines }): Static<typeof ChainUnfinishedPoem> => ({
          id,
          date,
          topic,
          form,
          chars,
          cipai,
          lineChars,
          lines,
          ...nextLineOf(lineChars, lines.length),
        })),
        nextCursor: rows.length > UNFINISHED_PAGE ? cursorOf([...given, ...page.map((p) => p.id)]) : null,
        makeup: { canWrite: !done, nextAt: done ? nextMakeupAt(deps.config, today).toISOString() : null },
      }
    })
}

// ---- A line ----

/**
 * Takes a line of a day before the one `now` falls on. A line the student had written already (the reply to it was
 * lost, or it crossed midnight on its way) is answered as written, whoever sends it. Any other is a line made up, for
 * a request that says it makes them up (`makeup`); without it, or for a poem that was still to be started, that day is
 * over. What stands in the way is answered in this order: the student took part that day, made up a line today, the
 * poem moved on, the line itself.
 *
 * All of it in one transaction, on its own connection only, with the student locked and then the poem: two lines of
 * one student, or of two students for one place, are looked at one after the other.
 */
export async function writePastLine(
  deps: MakeupDeps,
  student: StudentRow,
  body: Static<typeof ChainLineRequest> & { date: string },
  now: Date,
): Promise<Static<typeof ChainMakeupResult>> {
  const { timezone } = deps.config
  const today = localDate(now, timezone)
  const text = hanOnly(body.text)

  return deps.db.transaction().execute(async (trx) => {
    await lockChainStudent(trx, student.id)
    const poem = await poemOfLine(trx, student.id, body, text)
    if (poem === null) throw new ApiError(409, 'chain_day_over', { date: today })
    const lines = await trx
      .selectFrom('chainLines')
      .select(['index', 'text', 'studentId', 'madeUpOn'])
      .where('poemId', '=', poem.id)
      .orderBy('index')
      .execute()
    const doneToday = await madeUpOn(trx, student.id, today)
    const nextAt = nextMakeupAt(deps.config, today)

    const own = lines.find((l) => l.index === body.index && l.studentId === student.id && l.text === text)
    if (own !== undefined) {
      return {
        makeup: {
          already: true,
          index: own.index,
          madeUpOn: own.madeUpOn,
          poem: await poemDetail(deps, trx, poem),
          nextAt: doneToday ? nextAt.toISOString() : null,
        },
      }
    }

    if (body.makeup !== true) throw new ApiError(409, 'chain_day_over', { date: today })
    const again = `${localMoment(nextAt, timezone)} 以后才能再补。`
    if (await wroteInDay(trx, student.id, poem.date)) {
      const tookPart = '你参加过那天的接龙，不能再补那天的诗。这一句没有写进去。'
      if (!doneToday) throw new ApiError(409, 'chain_took_part', { date: poem.date }, tookPart)
      throw new ApiError(409, 'chain_took_part', { date: poem.date, retryAt: nextAt.toISOString() }, `${tookPart}今天也已经补写过一句了，${again}`)
    }
    if (doneToday) {
      throw new ApiError(409, 'chain_makeup_limit', { retryAt: nextAt.toISOString() }, `今天已经补写过一句了，一天只能补一句，${again}`)
    }
    if (poem.completedAt !== null || body.index !== lines.length + 1) {
      throw new ApiError(409, 'chain_line_taken', { poem: await poemDetail(deps, trx, poem) })
    }

    const want = lineCharsOf(poem)[lines.length]!
    if (text === null || [...text].length !== want) {
      const what = poem.cipai === null ? `这首诗是${poem.chars}言` : `这首填的是《${poem.cipai}》，第 ${body.index} 句`
      throw new ApiError(422, 'chain_line_invalid', { chars: want }, `${what}，这一句要 ${want} 个字，只能有汉字和标点。`)
    }
    if (deps.moderator.check(text).verdict === 'blocked') throw new ApiError(422, 'chain_line_blocked')
    const same = lines.find((l) => l.text === text)
    if (same !== undefined) throw new ApiError(422, 'chain_line_repeated', { index: same.index })

    await trx
      .insertInto('chainLines')
      .values({ poemId: poem.id, index: body.index, studentId: student.id, text, writtenAt: now, madeUpOn: today })
      .execute()
    const completedAt = body.index === poem.lineCount ? now : null
    if (completedAt !== null) await trx.updateTable('chainPoems').set({ completedAt }).where('id', '=', poem.id).execute()
    return {
      makeup: {
        already: false,
        index: body.index,
        madeUpOn: today,
        poem: await poemDetail(deps, trx, { ...poem, completedAt }),
        nextAt: nextAt.toISOString(),
      },
    }
  })
}

/**
 * The poem a line of an earlier day is for, locked. A line that was to start one (`poemId` null) names none: it is for
 * the one the student did start that day with this very line, or for none (null).
 */
async function poemOfLine(
  trx: Db,
  studentId: number,
  body: Static<typeof ChainLineRequest> & { date: string },
  text: string | null,
): Promise<PoemRow | null> {
  if (body.poemId !== null) {
    const poem = await trx.selectFrom('chainPoems').select(POEM_COLUMNS).where('id', '=', body.poemId).forUpdate().executeTakeFirst()
    if (poem === undefined) throw new ApiError(404, 'not_found')
    if (poem.date !== body.date) throw new ApiError(400, 'invalid_request')
    return poem
  }
  if (body.index !== 1 || text === null) return null
  const started = await trx
    .selectFrom('chainPoems as p')
    .innerJoin('chainLines as l', 'l.poemId', 'p.id')
    .select(POEM_COLUMNS.map((c) => `p.${c}` as const))
    .where('p.date', '=', body.date)
    .where('l.index', '=', 1)
    .where('l.studentId', '=', studentId)
    .where('l.text', '=', text)
    .orderBy('p.id')
    .forUpdate('p')
    .executeTakeFirst()
  return started ?? null
}

// ---- The reminder ----

/** The sentence a student is given, with the year when the poem is of another year than `today`. */
function reminderText(poem: { date: string; topic: string; remaining: number }, today: string): string {
  const [year, month, day] = poem.date.split('-').map(Number)
  const when = `${poem.date.slice(0, 4) === today.slice(0, 4) ? '' : `${year} 年 `}${month} 月 ${day} 日`
  return `${when}的接龙诗《${poem.topic}》还差 ${poem.remaining} 句没写完，你没参加过那天，可以补一句。补不补由你自己决定。`
}

/**
 * Picks a poem to remind the student of, and writes down that it did before it answers: each poem once for a student,
 * and one a day at most, so a reminder is never given twice (a reply that is lost is not given again). None to a
 * student who made up a line today.
 */
export async function claimMakeupReminder(deps: MakeupDeps, studentId: number, now: Date): Promise<Static<typeof ChainMakeupReminder>> {
  const today = localDate(now, deps.config.timezone)
  return deps.db.transaction().execute(async (trx) => {
    await lockChainStudent(trx, studentId)
    const reminded = await trx
      .selectFrom('chainMakeupReminders')
      .select('poemId')
      .where('studentId', '=', studentId)
      .where('remindedOn', '=', today)
      .executeTakeFirst()
    if (reminded !== undefined || (await madeUpOn(trx, studentId, today))) return { date: today, reminder: null }

    for (;;) {
      const next = await candidates(trx, studentId, today)
        .select('p.id')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb.selectFrom('chainMakeupReminders as r').select('r.poemId').where('r.studentId', '=', studentId).whereRef('r.poemId', '=', 'p.id'),
            ),
          ),
        )
        .limit(1)
        .executeTakeFirst()
      if (next === undefined) return { date: today, reminder: null }

      // Nobody writes in the poem while it is held, so what the sentence says is true when it is given. One finished
      // just before is no candidate any more: the next is looked for.
      const poem = await trx.selectFrom('chainPoems').select(POEM_COLUMNS).where('id', '=', next.id).forShare().executeTakeFirstOrThrow()
      if (poem.completedAt !== null) continue
      const written = await trx
        .selectFrom('chainLines')
        .select(sql<string>`count(*)`.as('n'))
        .where('poemId', '=', poem.id)
        .executeTakeFirstOrThrow()
      const remaining = poem.lineCount - Number(written.n)

      await trx.insertInto('chainMakeupReminders').values({ studentId, poemId: poem.id, remindedOn: today, remindedAt: now }).execute()
      const { id, date, topic } = poem
      return { date: today, reminder: { poemId: id, date, topic, remaining, text: reminderText({ date, topic, remaining }, today) } }
    }
  })
}
