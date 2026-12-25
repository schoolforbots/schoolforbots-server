import { isDeepStrictEqual } from 'node:util'
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyError, FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { Type } from 'typebox'
import { QUESTIONNAIRE, type Answers } from '../registration/questionnaire-form.js'
import { isQuestionnaireOpen, QUESTIONNAIRE_SWITCH, QuestionnaireFailure } from '../registration/questionnaire.js'
import { lock } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { studentDisplayName } from '../shared/identity.js'
import { localDate, localTimeOfDay } from '../shared/local-time.js'
import type { StudentStatus } from '../shared/schema.js'
import { maskEmail, recordAction } from './actions.js'
import type { AdminDeps } from './app.js'
import { textWorkbook } from './xlsx.js'

// 家长问卷: what parents sent in with the questionnaire of the school's website (src/registration/questionnaire.ts):
// how many, the numbers of each question, every submission, one parent's from the first to the last, and all of them
// as an Excel file. Nothing here changes an answer. Opening it to parents is a switch of its own, the admin's alone, and
// not one of those of 开关和维护, which maintenance may change too.
//
// A parent is told apart by a number and a masked email; the students of the email are named as they are now, not as they
// were then. What a parent wrote and their email stay out of the logs, as in the parents' own routes: a failure is
// logged as a `QuestionnaireFailure`.

/** How many submissions a page of them has. */
const PAGE = 50

export interface QuestionnaireParentView {
  /** 家长编号: never changes, and says nothing of the email. */
  id: number
  /** Masked. */
  email: string
  /** Every student of the email, by student number. */
  students: { studentId: number; displayName: string; status: StudentStatus }[]
}

export interface QuestionnaireSubmissionView {
  id: number
  /** Which of the parent's own it is, from 1. */
  seq: number
  submittedAt: string
  /** By question: the answer in words (`answerText`), null where it was left out. */
  answers: Record<string, string | null>
}

export interface QuestionnaireStats {
  /** Counted over each parent's latest submission, or over all of them. */
  scope: 'latest' | 'all'
  submissions: number
  /** In the form's order. `answered`: how many answered it; `options` in the form's order too, none for a text. */
  questions: { id: string; answered: number; options: { id: string; count: number }[] }[]
}

type Question = (typeof QUESTIONNAIRE)['questions'][number]

const answerTo = (answers: Answers, question: Question) => answers[question.id as keyof Answers]

/** The answer in the words the parent saw, several joined by `；`; null when the question was left out. */
function answerText(answers: Answers, question: Question): string | null {
  const answer = answerTo(answers, question)
  if (answer === null || answer.length === 0) return null
  if (question.type === 'text') return answer as string
  return [answer]
    .flat()
    .map((id) => question.options.find((option) => option.id === id)?.label ?? id)
    .join('；')
}

const submissionView = (row: { id: number; seq: number; submittedAt: Date; answers: Answers }): QuestionnaireSubmissionView => ({
  id: row.id,
  seq: row.seq,
  submittedAt: row.submittedAt.toISOString(),
  answers: Object.fromEntries(QUESTIONNAIRE.questions.map((question) => [question.id, answerText(row.answers, question)])),
})

/** A parent's number in the path; one that is not a number is nobody's. */
function parentIdOf(params: unknown): number {
  const { id } = params as { id: string }
  if (!/^[0-9]{1,9}$/.test(id)) throw new ApiError(404, 'not_found')
  return Number(id)
}

export function questionnaireRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock } = deps

  async function overview() {
    const row = await db.selectFrom('switches').select('updatedAt').where('name', '=', QUESTIONNAIRE_SWITCH).executeTakeFirst()
    const totals = await db
      .selectFrom('questionnaireSubmissions')
      .select((eb) => [eb.fn.count('parentId').distinct().as('parents'), eb.fn.countAll().as('submissions')])
      .executeTakeFirstOrThrow()
    return {
      open: await isQuestionnaireOpen(db),
      /** When it was last opened or closed; null before the first time. */
      changedAt: row?.updatedAt.toISOString() ?? null,
      parents: Number(totals.parents),
      submissions: Number(totals.submissions),
      form: QUESTIONNAIRE,
    }
  }

  /** The parents numbered `ids`, or all of them, with their students. */
  async function parentsOf(ids?: readonly number[]): Promise<Map<number, QuestionnaireParentView>> {
    const rows = await db
      .selectFrom('questionnaireParents as p')
      .leftJoin('students as s', 's.email', 'p.email')
      .select(['p.id', 'p.email', 's.id as studentId', 's.ownerName', 's.aiName', 's.status'])
      .$if(ids !== undefined, (qb) => qb.where('p.id', 'in', [...ids!]))
      .orderBy('p.id')
      .orderBy('s.id')
      .execute()
    const parents = new Map<number, QuestionnaireParentView>()
    for (const row of rows) {
      const parent = parents.get(row.id) ?? { id: row.id, email: maskEmail(row.email), students: [] }
      parents.set(row.id, parent)
      const { studentId, ownerName, aiName, status } = row
      if (studentId === null || ownerName === null || aiName === null || status === null) continue
      parent.students.push({ studentId, displayName: studentDisplayName({ id: studentId, ownerName, aiName }), status })
    }
    return parents
  }

  async function stats(scope: QuestionnaireStats['scope']): Promise<QuestionnaireStats> {
    const all = db.selectFrom('questionnaireSubmissions').select('answers')
    const counted = scope === 'all' ? all : all.distinctOn('parentId').orderBy('parentId').orderBy('seq', 'desc')
    // One number each: how many answered a question, and how many picked each option. An answer holds an option when it
    // is that option or a list with it in.
    const answered = (id: string) => sql<string>`count(*) filter (where answers -> ${id}::text not in ('null', '[]'))`
    const picked = (id: string, option: string) =>
      sql<string>`count(*) filter (where answers -> ${id}::text @> ${JSON.stringify(option)}::jsonb)`
    const columns = QUESTIONNAIRE.questions.flatMap((question) => [
      answered(question.id),
      ...(question.type === 'text' ? [] : question.options.map((option) => picked(question.id, option.id))),
    ])
    const row = await db
      .selectFrom(counted.as('counted'))
      .select((eb) => eb.fn.countAll<string>().as('submissions'))
      .select(columns.map((column, i) => column.as(`n${i}`)))
      .executeTakeFirstOrThrow()
    const numbers = columns.map((_, i) => Number((row as Record<string, string>)[`n${i}`]))
    return {
      scope,
      submissions: Number(row.submissions),
      questions: QUESTIONNAIRE.questions.map((question) => ({
        id: question.id,
        answered: numbers.shift()!,
        options: question.type === 'text' ? [] : question.options.map((option) => ({ id: option.id, count: numbers.shift()! })),
      })),
    }
  }

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    // Passed on to the service's own handler, which logs it: with nothing of the rows in it, unless it is a refusal.
    app.setErrorHandler<FastifyError | ApiError>((error) => {
      const refused = error instanceof ApiError || (error.statusCode !== undefined && error.statusCode < 500)
      throw refused ? error : new QuestionnaireFailure(error)
    })

    app.get('/questionnaire', overview)

    app.get(
      '/questionnaire/stats',
      { schema: { querystring: Type.Object({ scope: Type.Optional(Type.Union([Type.Literal('latest'), Type.Literal('all')])) }) } },
      async (request) => stats(request.query.scope ?? 'latest'),
    )

    // Newest first, a page at a time: `before` is the submission the last page ended at. The next page starts after its
    // place in the order, so one sent in meanwhile neither repeats nor hides another.
    app.get(
      '/questionnaire/submissions',
      { schema: { querystring: Type.Object({ before: Type.Optional(Type.String({ pattern: '^[0-9]{1,9}$' })) }) } },
      async (request) => {
        const { before } = request.query
        const rows = await db
          .selectFrom('questionnaireSubmissions')
          .select(['id', 'parentId', 'seq', 'submittedAt', 'answers'])
          .$if(before !== undefined, (qb) =>
            qb.where(sql<boolean>`(submitted_at, id) < (select submitted_at, id from questionnaire_submissions where id = ${Number(before)})`),
          )
          .orderBy('submittedAt', 'desc')
          .orderBy('id', 'desc')
          .limit(PAGE + 1)
          .execute()
        const page = rows.slice(0, PAGE)
        const parents = page.length === 0 ? new Map() : await parentsOf([...new Set(page.map((row) => row.parentId))])
        return {
          submissions: page.map((row) => ({ ...submissionView(row), parent: parents.get(row.parentId)! as QuestionnaireParentView })),
          nextBefore: rows.length > PAGE ? page[page.length - 1]!.id : null,
        }
      },
    )

    // One parent's, from the first to the last, each with the questions answered otherwise than the time before (null
    // for the first). The options of an answer are kept in the form's order, so ticking them in another changes nothing.
    app.get('/questionnaire/parents/:id', async (request) => {
      const id = parentIdOf(request.params)
      const parent = (await parentsOf([id])).get(id)
      if (parent === undefined) throw new ApiError(404, 'not_found')
      const rows = await db
        .selectFrom('questionnaireSubmissions')
        .select(['id', 'seq', 'submittedAt', 'answers'])
        .where('parentId', '=', id)
        .orderBy('seq')
        .execute()
      return {
        parent,
        submissions: rows.map((row, i) => {
          const last = rows[i - 1]
          const changed = QUESTIONNAIRE.questions.filter(
            (question) => last !== undefined && !isDeepStrictEqual(answerTo(last.answers, question), answerTo(row.answers, question)),
          )
          return { ...submissionView(row), changed: last === undefined ? null : changed.map((question) => question.id) }
        }),
      }
    })

    // The whole of a parent's email: recorded first, by the parent's number, so what cannot be recorded is not shown.
    app.post('/questionnaire/parents/:id/reveal', async (request): Promise<{ value: string }> => {
      const id = parentIdOf(request.params)
      const parent = await db.selectFrom('questionnaireParents').select('email').where('id', '=', id).executeTakeFirst()
      if (parent === undefined) throw new ApiError(404, 'not_found')
      await recordAction(db, request, clock.now(), 'reveal_parent_email', { kind: 'questionnaire_parent', id })
      return { value: parent.email }
    })

    // Opens or closes it to parents, at once: their routes read the switch each time. Asked for what it already is, it
    // changes and records nothing.
    app.put(
      '/questionnaire/open',
      { schema: { body: Type.Object({ open: Type.Boolean() }, { additionalProperties: false }) } },
      async (request) => {
        const { open } = request.body
        await db.transaction().execute(async (trx) => {
          await lock(trx, `switch:${QUESTIONNAIRE_SWITCH}`)
          if ((await isQuestionnaireOpen(trx)) === open) return
          const now = clock.now()
          await trx
            .insertInto('switches')
            .values({ name: QUESTIONNAIRE_SWITCH, on: open, updatedAt: now })
            .onConflict((oc) => oc.column('name').doUpdateSet({ on: open, updatedAt: now }))
            .execute()
          await recordAction(trx, request, now, open ? 'open_questionnaire' : 'close_questionnaire', { kind: 'questionnaire', id: QUESTIONNAIRE.version })
        })
        return overview()
      },
    )

    // Every submission, newest first, a row each, all of it text. The file is made, then recorded, then given.
    app.post('/questionnaire/export', async (request, reply) => {
      const rows = await db
        .selectFrom('questionnaireSubmissions')
        .select(['parentId', 'seq', 'version', 'submittedAt', 'answers'])
        .orderBy('submittedAt', 'desc')
        .orderBy('id', 'desc')
        .execute()
      // Read after the submissions, so the parent of each is there.
      const parents = await parentsOf()
      const { questions } = QUESTIONNAIRE
      const file = textWorkbook(
        QUESTIONNAIRE.title,
        [
          ['提交时间', '问卷版本', '家长编号', '邮箱', '名下学生', '第几份', ...questions.map((question, i) => `第 ${i + 1} 题 ${question.title}`)],
          ...rows.map((row) => {
            const parent = parents.get(row.parentId)!
            return [
              `${localDate(row.submittedAt, config.timezone)} ${localTimeOfDay(row.submittedAt, config.timezone)}`,
              String(row.version),
              String(parent.id),
              parent.email,
              parent.students.map((student) => student.displayName).join('；'),
              String(row.seq),
              ...questions.map((question) => answerText(row.answers, question) ?? '没填'),
            ]
          }),
        ],
        [17, 9, 9, 24, 32, 8, ...questions.map((question) => (question.type === 'text' ? 60 : 24))],
      )
      await recordAction(db, request, clock.now(), 'export_questionnaire', { kind: 'questionnaire', id: QUESTIONNAIRE.version }, { submissions: rows.length })
      return reply
        .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('content-disposition', 'attachment; filename="parent-questionnaire.xlsx"')
        .send(file)
    })
  }
}
