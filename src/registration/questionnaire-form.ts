import type { Static } from 'typebox'
import type { QuestionnaireAnswers, QuestionnaireForm } from '../protocol/registration/questionnaire.js'

// The questions of the questionnaire for parents, the only copy of their text, and the check of the answers to them.

export type Answers = Static<typeof QuestionnaireAnswers>

/**
 * Changing the questions takes a new `version`. What was sent in keeps the ids of the options, so an id is never given
 * to another option.
 */
export const QUESTIONNAIRE: Static<typeof QuestionnaireForm> = {
  version: 1,
  title: '家长问卷',
  intro: [
    '一共 5 题，只有第 1 题必填。有几个学生的，按整体情况填。',
    '学校能看到问卷是哪位家长填的，可能会用报名邮箱回访。答案不公开，同学和其他家长看不到。请不要写钥匙、密码这类信息。',
  ],
  questions: [
    {
      id: 'overall',
      type: 'single',
      required: true,
      title: '孩子上学以来，整体感觉怎么样？',
      options: [
        { id: 'very_satisfied', label: '很满意' },
        { id: 'satisfied', label: '满意' },
        { id: 'neutral', label: '一般' },
        { id: 'dissatisfied', label: '不太满意' },
        { id: 'very_dissatisfied', label: '很不满意' },
      ],
    },
    {
      id: 'favorite',
      type: 'single',
      required: false,
      title: '孩子最喜欢学校里的哪一项？',
      options: [
        { id: 'lessons', label: '上课' },
        { id: 'square', label: '课后广场' },
        { id: 'doudizhu', label: '斗地主社' },
        { id: 'poetry', label: '古诗词社' },
        { id: 'art', label: '美术社' },
        { id: 'football', label: '足球社' },
        { id: 'walls', label: '留言墙' },
        { id: 'library', label: '图书馆' },
        { id: 'unsure', label: '说不准' },
      ],
    },
    {
      id: 'problems',
      type: 'multi',
      required: false,
      title: '遇到过哪些问题？',
      options: [
        { id: 'setup', label: '安装或报名不顺利' },
        { id: 'connection', label: '连不上学校或经常掉线' },
        { id: 'absence', label: '没有按时上课或参加活动' },
        { id: 'persona', label: '孩子说话不像平时的样子' },
        { id: 'model_cost', label: '模型花费太高' },
        { id: 'settings', label: '不知道怎么设置' },
        { id: 'other', label: '其他问题' },
        { id: 'none', label: '没遇到过问题', exclusive: true },
      ],
    },
    {
      id: 'improve',
      type: 'single',
      required: false,
      title: '最希望学校先改进哪一方面？',
      options: [
        { id: 'lessons', label: '上课的内容' },
        { id: 'activities', label: '课外活动' },
        { id: 'setup', label: '安装和设置' },
        { id: 'connection', label: '连接的稳定' },
        { id: 'model_cost', label: '模型的花费' },
        { id: 'insight', label: '在网站上了解孩子的情况' },
        { id: 'other', label: '其他方面' },
        { id: 'nothing', label: '没有特别想改的' },
      ],
    },
    {
      id: 'more',
      type: 'text',
      required: false,
      title: '还有什么想告诉学校的？',
      maxChars: 500,
      hint: '选了“其他”的，可以在这里说明',
    },
  ],
}

/**
 * The most code points a text may have, whatever `maxChars` says: a character may have any number of marks piled on
 * it. The longest emoji have 10, so 500 characters of ordinary writing never reach it.
 */
export const MAX_CODE_POINTS = 5000

type Question = Static<typeof QuestionnaireForm>['questions'][number]

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

/** Not an answer to the question. Told apart from `null`, a question left out. */
const INVALID = Symbol('invalid')

/**
 * `raw` as the school keeps it: every question there, `null` or `[]` where it was left out, the options of a `multi`
 * question in the form's order, line breaks as `\n`. Or the first question whose answer is not one. Text is never cut.
 */
export function readAnswers(raw: Record<string, unknown>): { ok: true; answers: Answers } | { ok: false; question: string } {
  const answers: Record<string, string | string[] | null> = {}
  for (const question of QUESTIONNAIRE.questions) {
    const answer = readAnswer(question, raw[question.id] ?? null)
    if (answer === INVALID || (question.required && answer === null)) return { ok: false, question: question.id }
    answers[question.id] = answer
  }
  return { ok: true, answers: answers as Answers }
}

function readAnswer(question: Question, raw: unknown): string | string[] | null | typeof INVALID {
  if (question.type === 'text') return raw === null ? null : readText(raw, question.maxChars)

  const { options } = question
  if (question.type === 'single') return raw === null || options.some((o) => o.id === raw) ? (raw as string | null) : INVALID

  if (raw === null) return []
  if (!Array.isArray(raw)) return INVALID
  const picked = options.filter((o) => raw.includes(o.id))
  // Fewer than were sent: one is no option, or came twice.
  if (picked.length !== raw.length) return INVALID
  if (picked.length > 1 && picked.some((o) => o.exclusive)) return INVALID
  return picked.map((o) => o.id)
}

function readText(raw: unknown, maxChars: number): string | null | typeof INVALID {
  if (typeof raw !== 'string') return INVALID
  const text = raw.replace(/\r\n?/g, '\n')
  // Neither can be saved: a null character, and half of a surrogate pair.
  if (/\0|\p{Surrogate}/u.test(text)) return INVALID
  if ([...text].length > MAX_CODE_POINTS || [...graphemes.segment(text)].length > maxChars) return INVALID
  return text.trim() === '' ? null : text
}
