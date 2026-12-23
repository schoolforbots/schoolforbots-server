import { sql } from 'kysely'
import type { SwitchName } from '../../../src/shared/switches.js'
import { createClubService, type ClubService } from '../../../src/club/service.js'
import { poemTopic, type ChainTopic, type PoetryBank } from '../../../src/club/poetry-bank.js'
import { buildTestApp, exampleModerator, type ConfigOverrides } from '../../helpers/app.js'
import { insertClass, insertStudent } from '../../helpers/factories.js'
import { fakeGame } from './fake-game.js'
import { exampleWordLists } from './parts.js'

// The registration service, where a student joins the poetry club, and the club service, which serves the club's
// routes, on one database and one clock, for the tests of the chain.

const REGISTERED = new Date('2026-10-01T12:00:00+08:00')

export const jueju = (topic: string): ChainTopic => poemTopic(topic, 5, 'jueju')

/** A bank whose topics are `topics`; its one Poemle line is the usual one. */
export const bankOf = (...topics: ChainTopic[]): PoetryBank => ({
  poemle: [{ sentence: '白日依山尽，黄河入海流', title: '登鹳雀楼', author: '王之涣' }],
  topics,
})

export interface Pupil {
  id: number
  key: string
}

export type PoetryClub = Awaited<ReturnType<typeof poetryClub>>

/** The two services with `bank`, the clock at `start` (school time), and `config` over the example one. */
export async function poetryClub(opts: { bank?: PoetryBank; config?: ConfigOverrides; start?: string } = {}) {
  const t = await buildTestApp({ config: opts.config })
  if (opts.start !== undefined) t.clock.set(new Date(`${opts.start}+08:00`))
  const switchedOff = new Set<SwitchName>()
  const bank = opts.bank ?? bankOf(jueju('冬夜'))
  const build = async () => {
    const service = createClubService({
      db: t.db,
      config: t.config,
      clock: t.clock,
      game: fakeGame(),
      wordLists: exampleWordLists,
      switches: { isOn: (name) => !switchedOff.has(name) },
      poetry: { poetry: bank, moderator: exampleModerator() },
      activities: { moderator: exampleModerator() },
    })
    await service.app.ready()
    return service
  }
  let club: ClubService = await build()
  let classNo = 0

  /** A student in school who is no member of the club. */
  const pupil = async (p: { ownerName?: string; aiName?: string; createdAt?: Date } = {}): Promise<Pupil> => {
    const classId = await insertClass(t.db, { classNo: ++classNo })
    const at = p.createdAt ?? REGISTERED
    return insertStudent(t.db, { status: 'active', classId, assignedAt: at, ...p, createdAt: at })
  }
  const join = async (s: Pupil) => {
    const res = await t.app.inject({ method: 'POST', url: '/v1/me/clubs/poetry', headers: { authorization: `Bearer ${s.key}` } })
    if (res.statusCode !== 200) throw new Error(`could not join: ${res.body}`)
  }

  return {
    ...t,
    switchedOff,
    get club() {
      return club
    },
    pupil,
    join,
    async member(p: { ownerName?: string; aiName?: string; createdAt?: Date } = {}): Promise<Pupil> {
      const s = await pupil(p)
      await join(s)
      return s
    },
    /** Sets the clock to a school time, as `2026-12-23T09:00:00`. */
    at(time: string) {
      t.clock.set(new Date(`${time}+08:00`))
    },
    /** The club service stopped and started again: what it kept in memory is gone. */
    async restart() {
      await club.app.close()
      club = await build()
    },
    call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, key?: string, payload?: unknown, headers: Record<string, string> = {}) {
      return club.app.inject({
        method,
        url,
        headers: { ...(key === undefined ? {} : { authorization: `Bearer ${key}` }), ...headers },
        ...(payload === undefined ? {} : { payload: payload as object }),
      })
    },
    async close() {
      await club.app.close()
      await t.destroy()
    },
  }
}

/** Lines of 5 characters that pass the word lists, none twice. */
export const FIVE = ['寒灯照窗纱', '夜雪落空山', '炉火温旧酒', '孤鸿过远川', '同窗话三更', '风景旧曾谙', '能不忆江南', '明月照书灯']

/**
 * A poem of `date`, straight into the database, with a line by each of `writers`, at noon and on: finished when they
 * are as many as its lines (`topic`: a jueju of 5 characters a line, unless given whole).
 */
export async function poemOn(
  c: Pick<PoetryClub, 'db'>,
  date: string,
  writers: Pick<Pupil, 'id'>[],
  opts: { topic?: string | ChainTopic; texts?: string[] } = {},
): Promise<number> {
  const t = typeof opts.topic === 'object' ? opts.topic : jueju(opts.topic ?? '秋夜')
  const at = (i: number) => new Date(Date.parse(`${date}T12:00:00+08:00`) + i * 60_000)
  const { id } = await c.db
    .insertInto('chainPoems')
    .values({
      date,
      topic: t.topic,
      chars: t.chars,
      form: t.form,
      cipai: t.cipai,
      lineChars: [...t.lineChars],
      lineCount: t.lineChars.length,
      startedAt: at(0),
      completedAt: writers.length === t.lineChars.length ? at(writers.length - 1) : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const lines = writers.map((w, i) => ({ poemId: id, index: i + 1, studentId: w.id, text: (opts.texts ?? FIVE)[i]!, writtenAt: at(i) }))
  await c.db.insertInto('chainLines').values(lines).execute()
  return id
}

export const codeOf = (res: { json<T>(): T }) => res.json<{ error: { code: string } }>().error.code

/** The keys of the advisory lock one student's lines wait for; see `lockChainStudent` in src/club/chain-poems.ts. */
const STUDENT_LOCK = 2026_1130

/**
 * Sends `requests` so that they are truly under way at once: with the student's turn, the poem, or the list of members,
 * which each request reads first, held by another transaction until each of them waits in the database; `meanwhile`
 * runs then, and they are let go together.
 */
export async function atOnce<T>(
  c: Pick<PoetryClub, 'db'>,
  held: { student: number } | { poem: number } | 'members',
  requests: (() => PromiseLike<T>)[],
  meanwhile: () => void = () => {},
): Promise<T[]> {
  const going = await c.db.transaction().execute(async (trx) => {
    if (held === 'members') await sql`lock table club_members in access exclusive mode`.execute(trx)
    else if ('student' in held) await sql`select pg_advisory_xact_lock(${STUDENT_LOCK}, ${held.student})`.execute(trx)
    else await sql`select id from chain_poems where id = ${held.poem} for update`.execute(trx)
    const sent = requests.map((send) => Promise.resolve(send()))
    for (;;) {
      const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(c.db)
      if (rows[0]!.n >= requests.length) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    meanwhile()
    return { sent }
  })
  return Promise.all(going.sent)
}
