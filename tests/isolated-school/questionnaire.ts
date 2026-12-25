import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { QUESTIONNAIRE, readAnswers, type Answers } from '../../src/registration/questionnaire-form.js'
import { QUESTIONNAIRE_SWITCH } from '../../src/registration/questionnaire.js'
import { localDate } from '../../src/shared/local-time.js'
import type { Database, StudentStatus } from '../../src/shared/schema.js'
import { hashSecret } from '../../src/shared/secrets.js'
import { EIGHT_PARENTS, THREE_PARENTS } from '../fixtures/questionnaire-sets.js'
import { insertClass } from '../helpers/factories.js'
import { parseSchoolText } from './clock.js'
import { keyOf, STUDENTS } from './preset.js'

// What the isolated school has for trying the parents' questionnaire: parents of every kind, sets of submissions to
// put in and take out, texts to fill in, and a database that refuses to save. All of it is made up, and all of it is
// what parents do: nothing here speaks or decides for a student. QUESTIONNAIRE.md lists it.

export interface Newcomer {
  owner: string
  ai: string
  email: string
  status: StudentStatus
  note: string
}

const newcomer = (owner: string, ai: string, email: string, note: string, status: StudentStatus = 'active'): Newcomer => ({ owner, ai, email, status, note })

/** An email of 106 characters, to see how a page takes it. */
export const LONG_EMAIL = 'zhe-shi-yi-ge-hen-chang-de-you-xiang.yong-lai-kan-ye-mian-huan-hang@a-rather-long-mailbox-host.example.com'

/** Students of the parents the questionnaire is tried with, who come after those of `STUDENTS`. */
export const NEWCOMERS: readonly Newcomer[] = [
  newcomer('小禾', '纸船', 'one@example.com', '家长名下只有这一名，在读'),
  newcomer('老秦', '大白', 'three@example.com', '同一位家长三名学生中的一名，在读'),
  newcomer('老秦', '二白', 'three@example.com', '同一位家长三名学生中的一名，在读'),
  newcomer('老秦', '三白', 'three@example.com', '同一位家长三名学生中的一名，已退学', 'dropped'),
  newcomer('阿远', '风筝', 'expelled@example.com', '家长名下只有这一名，已被开除', 'expelled'),
  newcomer('麻团', '圆圆', 'matuan@example.com', '邮箱遮住后和 #0038 的一样'),
  newcomer('马路', '方方', 'malu@example.com', '邮箱遮住后和 #0037 的一样'),
  newcomer('=1+1', '=2+2', 'formula@example.com', '称呼和名字都以 = 开头'),
  newcomer('长安', '长长', LONG_EMAIL, '邮箱很长'),
  newcomer('家长甲', '石榴籽', 'jia@example.com', '数据一里的家长甲'),
  newcomer('家长乙', '橘子皮', 'yi@example.com', '数据一里的家长乙'),
  newcomer('家长丙', '栗子壳', 'bing@example.com', '数据一里的家长丙'),
]

/** Adds them after the students there are, with the keys `keyOf` gives their numbers. `rules`: the version they agreed to. */
export async function addNewcomers(db: Kysely<Database>, rules: string): Promise<void> {
  const classId = await insertClass(db, { classNo: 2 })
  const since = parseSchoolText('2026-12-01 09:00')!
  const { last } = await db.selectFrom('students').select((eb) => eb.fn.max('id').as('last')).executeTakeFirstOrThrow()
  const first = (last ?? 0) + 1
  const added = await db
    .insertInto('students')
    .values(
      NEWCOMERS.map(({ owner, ai, email, status }, i) => ({
        email, ownerName: owner, aiName: ai, division: 'junior' as const, slot: 'evening' as const, status, classId: status === 'active' ? classId : null,
        aiId: randomUUID(), pluginType: 'test', pluginVersion: '0.0.0', keyHash: hashSecret(keyOf(first + i)), registrationIp: '127.0.0.1',
        createdAt: since, queuedAt: since, assignedAt: since, schoolRulesVersion: rules, schoolRulesAgreedAt: since,
      })),
    )
    .returning(['id', 'ownerName', 'aiName'])
    .execute()
  for (const { id, ownerName, aiName } of added) {
    const due = NEWCOMERS[id - first]
    if (due?.owner !== ownerName || due.ai !== aiName) throw new Error(`student number ${id} went to somebody else`)
  }
}

interface Kept {
  email: string
  at: Date
  answers: Partial<Answers>
}

const at = (text: string) => parseSchoolText(text)!
const minutesAfter = (start: string, minutes: number) => new Date(at(start).getTime() + minutes * 60_000)

/** 200 of the 30 parents of `STUDENTS`, ten a day over the twenty days before the start, two at each time. */
function twoHundred(): Kept[] {
  const parents = [...new Set(STUDENTS.map((s) => s.email))]
  const optionsOf = (id: keyof Answers) => {
    const question = QUESTIONNAIRE.questions.find((q) => q.id === id)!
    return question.type === 'text' ? [] : question.options.map((o) => o.id)
  }
  const [overall, favorite, problems, improve] = (['overall', 'favorite', 'problems', 'improve'] as const).map(optionsOf)
  /** The option of the turn, and every so often none. */
  const oneOf = (options: string[], i: number) => (i % (options.length + 1) === options.length ? null : options[i % (options.length + 1)]!)
  return Array.from({ length: 200 }, (_, i) => {
    const one = oneOf(problems!, i)
    const day = String(3 + Math.floor(i / 10)).padStart(2, '0')
    return {
      email: parents[i % parents.length]!,
      at: minutesAfter(`2026-12-${day} 10:00`, Math.floor((i % 10) / 2) * 30),
      answers: {
        overall: overall![i % overall!.length]!,
        favorite: oneOf(favorite!, i),
        // With another beside it now and then, unless it goes with none.
        problems: one === null ? [] : i % 4 === 0 && one !== 'none' && one !== 'other' ? [one, 'other'] : [one],
        improve: oneOf(improve!, i),
        more: `第 ${String(i + 1).padStart(3, '0')} 份`,
      },
    }
  })
}

/** What may be put in, all of it from before the school's start, so none counts as today's. */
export const SETS = {
  none: () => [],
  one: () => THREE_PARENTS.map(([email, answers], i) => ({ email, at: minutesAfter('2026-12-22 19:00', i * 5), answers })),
  two: () => EIGHT_PARENTS.map(([, answers], i) => ({ email: STUDENTS[i]!.email, at: minutesAfter('2026-12-22 20:00', i), answers })),
  '200': twoHundred,
} as const satisfies Record<string, () => Kept[]>
export type SetName = keyof typeof SETS
export const isSetName = (name: unknown): name is SetName => typeof name === 'string' && Object.hasOwn(SETS, name)

/**
 * Puts a set in the place of every submission there is. The switch stays as it is, but with `none` all goes back to
 * before anyone had opened the questionnaire: the switch was never touched, and the back office recorded nothing of it.
 */
export async function putSet(db: Kysely<Database>, name: SetName, timeZone: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`truncate questionnaire_submissions, questionnaire_parents restart identity`.execute(trx)
    const parents = new Map<string, { id: number; seq: number }>()
    for (const { email, at, answers } of SETS[name]()) {
      const read = readAnswers(answers)
      if (!read.ok) throw new Error(`the set ${name} has a wrong answer to ${read.question}`)
      let parent = parents.get(email)
      if (parent === undefined) {
        const { id } = await trx.insertInto('questionnaireParents').values({ email, createdAt: at }).returning('id').executeTakeFirstOrThrow()
        parents.set(email, (parent = { id, seq: 0 }))
      }
      await trx
        .insertInto('questionnaireSubmissions')
        .values({
          parentId: parent.id, seq: ++parent.seq, version: QUESTIONNAIRE.version, submitKey: randomUUID(),
          submittedAt: at, submittedOn: localDate(at, timeZone), answers: JSON.stringify(read.answers),
        })
        .execute()
    }
    if (name !== 'none') return
    await trx.deleteFrom('switches').where('name', '=', QUESTIONNAIRE_SWITCH).execute()
    await trx.deleteFrom('adminActions').where('targetKind', 'in', ['questionnaire', 'questionnaire_parent']).execute()
  })
}

/** The questionnaire as the database has it. */
export async function questionnaireNow(db: Kysely<Database>) {
  const row = await db.selectFrom('switches').select('on').where('name', '=', QUESTIONNAIRE_SWITCH).executeTakeFirst()
  const count = async (table: 'questionnaireParents' | 'questionnaireSubmissions') =>
    Number((await db.selectFrom(table).select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()).n)
  return {
    open: row?.on ?? false,
    /** Whether it was ever opened or closed. */
    switched: row !== undefined,
    parents: await count('questionnaireParents'),
    submissions: await count('questionnaireSubmissions'),
  }
}

/** What the database may be told not to save, and the table and the number it is known by. */
export const REFUSED = {
  answers: { table: 'questionnaire_submissions', number: 'id' },
  email: { table: 'questionnaire_parents', number: 'id' },
  // The files alone, so that a picture there is may still be approved or taken back.
  portrait: { table: 'portrait_files', number: 'portrait_id' },
} as const
export type Refusal = keyof typeof REFUSED
/** Seen in the database's log when it refuses. */
export const REFUSED_BY = 'isolated_school_refuses'

/**
 * Has the database itself refuse to save what is named, or nothing any more, with a constraint no new row meets: that
 * is how a real refusal comes about, and what its error quotes. What is there already stays.
 */
export async function refuseSaving(db: Kysely<Database>, what: Refusal | null): Promise<void> {
  await db.transaction().execute(async (trx) => {
    for (const { table } of Object.values(REFUSED)) await sql`alter table ${sql.table(table)} drop constraint if exists ${sql.ref(REFUSED_BY)}`.execute(trx)
    if (what === null) return
    const { table, number } = REFUSED[what]
    await sql`alter table ${sql.table(table)} add constraint ${sql.ref(REFUSED_BY)} check (${sql.ref(number)} < 0) not valid`.execute(trx)
  })
}

const SAMPLE_LINE = '这些汉字只用来数字数没有别的意思'
/** `count` Chinese characters. */
const chinese = (count: number) => SAMPLE_LINE.repeat(Math.ceil(count / SAMPLE_LINE.length)).slice(0, count)

/** Texts for the last question, by name. */
export const SAMPLES: Readonly<Record<string, { note: string; text: string }>> = {
  'han-500': { note: '500 个汉字', text: chinese(500) },
  'han-499-newline': { note: '499 个汉字加一个换行', text: `${chinese(250)}\n${chinese(249)}` },
  'han-501': { note: '501 个汉字', text: chinese(501) },
  'emoji-250': { note: '250 个 😀', text: '😀'.repeat(250) },
  'too-long': {
    note: '看上去 100 个字，每个字叠加了 60 个符号，共 6100 个码点',
    text: Array.from({ length: 100 }, (_, i) => `e${Array.from({ length: 60 }, (_, j) => String.fromCodePoint(0x300 + ((i + j) % 0x70))).join('')}`).join(''),
  },
  special: { note: '换行、引号、标签和脚本', text: '第一行\n“引号”、"quotes" 和 \'single\'\n<b>测试</b>\n<script>alert(1)</script>' },
  'formula-equals': { note: '以 = 开头', text: '=1+1' },
  'formula-plus': { note: '以 + 开头', text: '+1' },
  'formula-minus': { note: '以 - 开头', text: '-1' },
  'formula-at': { note: '以 @ 开头', text: '@A1' },
  cell: { note: '换行、逗号和引号都在一格里', text: '甲,乙，"丙"\n第二行' },
}
