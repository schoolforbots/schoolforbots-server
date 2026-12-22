import type { Division } from '../../src/shared/config.js'

/** The school's time when the back office starts and after a reset: a Wednesday evening, Asia/Shanghai. */
export const START = '2027-03-03T20:00'

export interface PresetLesson {
  date: string
  division: Division
  /** Given for the day; the lesson, if there is one, was made with it. */
  topic?: string
  /** Of the lesson made for the day; none when the day has no lesson. */
  title?: string
  approved?: boolean
  /** With a word of the example list in its first segment. */
  flagged?: boolean
}

/** The lessons and topics at the start. README.md lists them too. */
export const PRESET: PresetLesson[] = [
  { date: '2027-03-03', division: 'primary', title: '彩虹有几种颜色', approved: true },
  { date: '2027-03-03', division: 'junior', title: '声音怎么传到耳朵里' },
  { date: '2027-03-03', division: 'senior', title: '时差是怎么回事' },
  { date: '2027-03-04', division: 'primary', title: '影子为什么会变长' },
  { date: '2027-03-04', division: 'junior', title: '船为什么浮得起来' },
  { date: '2027-03-04', division: 'senior', title: '密码的历史', approved: true },
  { date: '2027-03-05', division: 'primary', title: '蚂蚁怎么认路' },
  { date: '2027-03-05', division: 'junior', title: '桥有几种样子' },
  { date: '2027-03-05', division: 'senior', title: '地图上的比例', flagged: true },
  { date: '2027-03-08', division: 'primary', topic: '春天的声音', title: '听听春天', approved: true },
  { date: '2027-03-08', division: 'junior', topic: '纸的故事', title: '一张纸的旅行' },
  { date: '2027-03-08', division: 'senior', topic: '日历的由来' },
  { date: '2027-03-09', division: 'primary', topic: '茶叶的旅行' },
  { date: '2027-03-09', division: 'junior', title: '风从哪里来' },
  { date: '2027-03-10', division: 'senior', title: '概率和直觉' },
]
