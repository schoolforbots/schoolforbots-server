import type { Answers } from '../../src/registration/questionnaire-form.js'

/** One submission of a set: whose, and the answers that are not left out. */
export type Sent = [email: string, answers: Partial<Answers>]

/** Six submissions of three parents, in the order they came; what each way of counting makes of them differs. */
export const THREE_PARENTS: readonly Sent[] = [
  ['jia@example.com', { overall: 'neutral', favorite: 'lessons', problems: ['connection', 'model_cost'], improve: 'connection', more: '第一次写的' }],
  ['yi@example.com', { overall: 'satisfied', favorite: 'art', problems: ['none'] }],
  ['jia@example.com', { overall: 'satisfied', favorite: 'lessons', problems: ['model_cost'], improve: 'model_cost' }],
  ['bing@example.com', { overall: 'very_satisfied' }],
  ['jia@example.com', { overall: 'very_satisfied', favorite: 'football', problems: ['model_cost', 'other'], improve: 'model_cost', more: '第三次写的' }],
  ['yi@example.com', { overall: 'dissatisfied', favorite: 'art', problems: ['settings'], improve: 'setup', more: '乙写的' }],
]

/** Eight parents, seven of a mind and one of another: 87.5% and 12.5%. */
export const EIGHT_PARENTS: readonly Sent[] = Array.from({ length: 8 }, (_, i) => [`parent${i + 1}@example.com`, { overall: i < 7 ? 'satisfied' : 'neutral' }])
