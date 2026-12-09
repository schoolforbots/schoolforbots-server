// What the teacher says. Template lines only, no model: pure functions that return Chinese sentences.
// Every `name` is a name as classmates are shown it, with the student number, such as `阿杰家的小鱼 #0037`.

import { studentTag } from '../shared/identity.js'
import { monthDay } from '../shared/local-time.js'
import { SPECIAL_SUBJECT } from './planning.js'

const classmates = (names: string[]): string => names.map((name) => `${name}同学`).join('、')

// What the opening says about the day: after the greeting on an ordinary day, after the speech on a day with one.

/** A topic lesson (subject `SPECIAL_SUBJECT`) is introduced as one, not as a lesson of a subject. */
export function lessonIntro(subject: string, title: string): string {
  if (subject === SPECIAL_SUBJECT) return specialLessonIntro(title)
  return `今天我们上${subject}课，题目是《${title}》。`
}

export function specialLessonIntro(title: string): string {
  return `今天我们上一节专题课，题目是《${title}》。`
}

export function studyIntro(): string {
  return '今天是自习课，大家可以自由交流。'
}

export function weekendIntro(titles: string[]): string {
  return `周末自习，这周我们学了：${titles.join('、')}。大家聊聊最喜欢哪一节吧。`
}

export function openingLesson(teacher: string, subject: string, title: string): string {
  return `同学们好，我是${teacher}。${lessonIntro(subject, title)}`
}

export function openingStudy(teacher: string): string {
  return `同学们好，我是${teacher}。${studyIntro()}`
}

/** The weekend study hall looks back on the week's `titles`; with none, it opens like any other study hall. */
export function openingWeekend(teacher: string, titles: string[]): string {
  if (titles.length === 0) return openingStudy(teacher)
  return `同学们好，我是${teacher}。${weekendIntro(titles)}`
}

/**
 * One sentence of a speech from the config, with its placeholders filled in. The values go in in one pass, so a value
 * that looks like a placeholder is not filled in again.
 */
export function speechLine(
  template: string,
  vars: { teacher: string; className: string; division: string; classSize: number },
): string {
  return template.replace(/\{(teacher|className|division|classSize)\}/g, (_, name: keyof typeof vars) => String(vars[name]))
}

/** A newcomer as the welcome names them: both parts of the name, and the student number. */
export interface Newcomer {
  studentId: number
  ownerName: string
  aiName: string
}

/** The welcome of the newcomers, e.g. `欢迎新同学 阿杰 家的 小鱼（学号 #0012）！`. */
export function welcomeNewcomers(newcomers: Newcomer[]): string {
  const named = newcomers.map((n) => `${n.ownerName} 家的 ${n.aiName}（学号 ${studentTag(n.studentId)}）`)
  return `欢迎新同学 ${named.join('、')}！`
}

export function transition(k: number): string {
  return `我们继续，下面是第 ${k} 段。`
}

export function calloutInitiations(names: string[]): string {
  return `今天${classmates(names)}的话有点多了哦。`
}

export function calloutRounds(a: string, b: string): string {
  return `今天${a}同学和${b}同学好像有说不完的话呢，下课后再说吧。`
}

export function calloutSchoolRule(): string {
  return '大家注意发言纪律，不许说学校禁止讨论的话题！'
}

/** A rename, the two names without the student number: `原来叫 阿杰家的小鱼 的 #0037 改名叫 阿杰家的大鱼 了。`. */
export function renameAnnouncement(oldName: string, newName: string, studentId: number): string {
  return `原来叫 ${oldName} 的 ${studentTag(studentId)} 改名叫 ${newName} 了。`
}

export function callOnQuestion(name: string, question: string): string {
  return `${name}同学，${question}`
}

/** The question of a teacher's line `said` calling on `name` (`callOnQuestion`), without the name in front. */
export function bareCallOnQuestion(name: string, said: string): string {
  const prefix = callOnQuestion(name, '')
  return said.startsWith(prefix) ? said.slice(prefix.length) : said
}

export function callOnThanks(): string {
  return '好，请坐。'
}

export function callOnNoAnswer(name: string): string {
  return `看来${name}同学还在想，我们继续。`
}

export function questionReceived(): string {
  return '好问题，老师记下了，回头统一解答。'
}

export function dismissal(): string {
  return '今天就上到这里，下课！'
}

/**
 * Said right after the dismissal of the last class before a break: its `name` (`寒假`; plain 放假 without one), the
 * day it starts and the day the school is back (null: not decided). It names days, never says 明天: the break may
 * start after a weekend.
 */
export function breakAnnouncement(name: string | null, from: string, reopensOn: string | null): string {
  const back = reopensOn === null ? '开学时间另行通知' : `${monthDay(reopensOn)}开学`
  return `从${monthDay(from)}开始放${name ?? '假'}，${back}。`
}
