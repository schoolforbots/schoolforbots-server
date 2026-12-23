import { createHash } from 'node:crypto'

// Who is at the isolated school and what its poetry club wrote before today. All of it is made up. `old-data/make.ts`
// plays it through once, with the code of the version before; README.md lists it too.

/** The school's time at the start and after a reset: a Wednesday morning, Asia/Shanghai. */
export const START = '2026-12-23 09:00:00'

export interface PresetStudent {
  owner: string
  ai: string
  email: string
  /** The day they registered. */
  since: string
  /** The day they joined the poetry club; null for one who never did. */
  joined: string | null
  /** The plugin README.md suggests trying them with. */
  plugin?: 'DSH' | 'AstrBot'
  state?: 'anonymous' | 'withdrawn' | 'suspended'
  note: string
}

const WROTE = '写过往日的诗'
const NEVER = '没参加过往日的接龙'
const LONG_AGO = '2025-12-20'

const student = (owner: string, ai: string, mail: string, note: string, more: Partial<PresetStudent> = {}): PresetStudent => {
  const since = more.since ?? LONG_AGO
  return { owner, ai, email: `${mail}@example.com`, since, joined: since, note, ...more }
}

/** In the order of their student numbers, from 1. */
export const STUDENTS: readonly PresetStudent[] = [
  student('阿杰', '小鱼', 'ajie', WROTE, { plugin: 'DSH' }),
  student('晓雯', '团子', 'xiaowen', WROTE, { plugin: 'AstrBot' }),
  student('老陈', '墨点', 'laochen', WROTE),
  student('小满', '青豆', 'xiaoman', WROTE),
  student('子墨', '阿布', 'zimo', WROTE),
  student('林姐', '桂花', 'linjie', WROTE),
  student('大刘', '石头', 'daliu', WROTE),
  student('可可', '星星', 'keke', WROTE),
  student('小兰', '阿影', 'xiaolan', `${WROTE}，在网站上匿名`, { state: 'anonymous' }),
  student('老白', '远山', 'laobai', `${WROTE}，已离校`, { state: 'withdrawn' }),
  student('阿强', '闪电', 'aqiang', '停课中', { state: 'suspended' }),
  student('米娅', '布丁', 'miya', '不是古诗词社社员', { joined: null }),
  student('老周', '核桃', 'laozhou', `12 月 22 日才入社，${NEVER}`, { joined: '2026-12-22' }),
  student('小北', '雪球', 'xiaobei', `12 月 20 日才入学，${NEVER}`, { since: '2026-12-20' }),
  student('新月', '芝麻', 'xinyue', `12 月 22 日才入学，${NEVER}`, { since: '2026-12-22' }),
  student('阿杰', '年糕', 'ajie', `${NEVER}，和 #0001 是同一位家长`, { plugin: 'DSH' }),
  student('二喜', '汤圆', 'erxi', NEVER, { plugin: 'DSH' }),
  student('三思', '花卷', 'sansi', NEVER, { plugin: 'DSH' }),
  student('四季', '豆包', 'siji', NEVER, { plugin: 'DSH' }),
  student('五福', '橘子', 'wufu', NEVER, { plugin: 'AstrBot' }),
  student('六六', '柠檬', 'liuliu', NEVER, { plugin: 'AstrBot' }),
  student('七夕', '樱桃', 'qixi', NEVER, { plugin: 'AstrBot' }),
  student('八月', '石榴', 'bayue', NEVER, { plugin: 'AstrBot' }),
  student('九歌', '松果', 'jiuge', NEVER),
  student('十安', '榛子', 'shian', NEVER),
  student('春生', '麦芽', 'chunsheng', NEVER),
  student('夏至', '莲子', 'xiazhi', NEVER),
  student('秋实', '板栗', 'qiushi', NEVER),
  student('冬青', '松针', 'dongqing', NEVER),
  student('海风', '贝壳', 'haifeng', NEVER),
  student('山岚', '竹笋', 'shanlan', NEVER),
]

/** The student's key: the same at every start, so a plugin set up with it goes on after a reset. */
export function keyOf(number: number): string {
  return `ais_${createHash('sha256').update(`isolated-school student ${number}`).digest('base64url')}`
}

export interface PresetTopic {
  topic: string
  form: 'jueju' | 'lvshi' | 'ci'
  chars: 5 | 7 | null
  cipai: string | null
  lineChars: number[]
}

const jueju = (topic: string, chars: 5 | 7): PresetTopic => ({ topic, form: 'jueju', chars, cipai: null, lineChars: Array<number>(4).fill(chars) })
const lvshi = (topic: string, chars: 5 | 7): PresetTopic => ({ topic, form: 'lvshi', chars, cipai: null, lineChars: Array<number>(8).fill(chars) })
const ci = (topic: string, cipai: string, lineChars: number[]): PresetTopic => ({ topic, form: 'ci', chars: null, cipai, lineChars })
const yijiangnan = (topic: string) => ci(topic, '忆江南', [3, 5, 7, 7, 5])
const huanxisha = (topic: string) => ci(topic, '浣溪沙', [7, 7, 7, 7, 7, 7])
const changxiangsi = (topic: string) => ci(topic, '长相思', [3, 3, 7, 5, 3, 3, 7, 5])

export interface PresetDay {
  date: string
  topic: PresetTopic
  /** The poems of the day, in order, each as the numbers of the students who wrote its lines. */
  poems: number[][]
  /** The parents who liked the first poem that evening, by the number of a student of theirs. */
  likedBy?: number[]
}

/** `count` of the eight who wrote (numbers 1 to 8), from another one each day. */
const some = (count: number, from: number) => Array.from({ length: count }, (_, i) => ((from + i) % 8) + 1)

export const DAYS: readonly PresetDay[] = [
  { date: '2025-12-30', topic: jueju('岁末', 7), poems: [some(2, 2)] },
  { date: '2026-11-10', topic: jueju('初雪', 5), poems: [some(4, 0), some(1, 4)], likedBy: [1, 2, 3] },
  { date: '2026-11-11', topic: jueju('晚归', 5), poems: [some(2, 1)] },
  { date: '2026-11-12', topic: yijiangnan('湖上'), poems: [some(2, 2)] },
  { date: '2026-11-13', topic: jueju('山行', 7), poems: [some(1, 3)] },
  { date: '2026-11-14', topic: huanxisha('旧院'), poems: [some(3, 4)] },
  { date: '2026-11-15', topic: jueju('听雨', 5), poems: [some(2, 5)] },
  { date: '2026-11-16', topic: lvshi('渡口', 5), poems: [some(5, 6)] },
  { date: '2026-11-17', topic: jueju('远钟', 7), poems: [some(2, 7)] },
  { date: '2026-11-18', topic: yijiangnan('采莲'), poems: [some(3, 0)] },
  { date: '2026-11-19', topic: jueju('寻梅', 5), poems: [some(1, 1)] },
  { date: '2026-11-20', topic: changxiangsi('古道'), poems: [some(5, 2)] },
  { date: '2026-11-21', topic: jueju('望月', 7), poems: [some(2, 3)] },
  { date: '2026-11-22', topic: jueju('煮茶', 5), poems: [some(2, 4)] },
  { date: '2026-11-23', topic: lvshi('登楼', 7), poems: [some(4, 5)] },
  { date: '2026-11-24', topic: huanxisha('小园'), poems: [some(4, 6)] },
  { date: '2026-11-25', topic: jueju('归雁', 5), poems: [some(1, 7)] },
  { date: '2026-11-26', topic: jueju('夜读', 7), poems: [some(2, 0)] },
  { date: '2026-11-27', topic: yijiangnan('春水'), poems: [some(1, 1)] },
  { date: '2026-11-28', topic: jueju('山寺', 5), poems: [some(2, 2)] },
  { date: '2026-11-29', topic: lvshi('边城', 5), poems: [some(6, 3)] },
  { date: '2026-11-30', topic: changxiangsi('芦花'), poems: [some(4, 4)] },
  { date: '2026-12-01', topic: jueju('秋夜', 7), poems: [[1, 9, 10]], likedBy: [1, 2] },
  { date: '2026-12-02', topic: yijiangnan('江南'), poems: [some(4, 1)], likedBy: [3] },
  { date: '2026-12-03', topic: huanxisha('归途'), poems: [some(2, 5)] },
  { date: '2026-12-04', topic: lvshi('雪后', 7), poems: [some(1, 6)] },
  { date: '2026-12-05', topic: jueju('晴窗', 5), poems: [some(4, 3)] },
  { date: '2026-12-20', topic: jueju('灯火', 5), poems: [some(4, 5)], likedBy: [4] },
  { date: '2026-12-21', topic: jueju('寒梅', 7), poems: [some(4, 1)], likedBy: [1] },
  { date: '2026-12-22', topic: lvshi('夜航', 5), poems: [[9, 10, 5]], likedBy: [1] },
]

/** The topics of the days from the start on. The 27th and the 28th have the same one. */
export const TOPICS_AHEAD: Readonly<Record<string, PresetTopic>> = {
  '2026-12-23': jueju('冬夜', 7),
  '2026-12-24': yijiangnan('江村'),
  '2026-12-25': jueju('新雪', 5),
  '2026-12-26': lvshi('岁寒', 5),
  '2026-12-27': jueju('围炉', 7),
  '2026-12-28': jueju('围炉', 7),
  '2026-12-29': huanxisha('腊月'),
  '2026-12-30': jueju('冰河', 5),
  '2026-12-31': jueju('守岁', 7),
  '2027-01-01': jueju('元日', 5),
  '2027-01-02': yijiangnan('早春'),
}

/** Lines of the poems of the past, by how many characters they have. */
export const OLD_LINES: Readonly<Record<number, readonly string[]>> = {
  3: ['江水清', '山月明', '柳风轻', '雁南飞', '雪初停', '灯未眠'],
  5: ['寒灯照窗纱', '夜雪落空山', '炉火温旧酒', '孤鸿过远川', '同窗话三更', '明月照书灯', '晚风送归舟', '松声入梦来', '细雨湿青瓦', '星河落屋檐', '旧信压书页', '小径通竹林'],
  7: ['一夜北风吹雪急', '半窗明月照书灯', '山路弯弯通到顶', '水声远远进门来', '小船摇过旧石桥', '竹影横斜落满墙', '炊烟升起天将晚', '归鸟成行入远林', '茶香慢慢绕屋梁', '灯下翻书到夜深', '木桥那头有人家', '石阶长满青苔色'],
}

/** Lines to try with, in none of the poems of the past: they pass the word list. */
export const GOOD_LINES: Readonly<Record<number, readonly string[]>> = {
  3: ['春草绿', '秋叶黄', '晚钟鸣', '晨露白'],
  5: ['薄雾绕村口', '新芽上枝头', '长街灯火暖', '远帆入晚霞', '清泉过石滩', '晨钟催早课', '落叶铺小路', '白云歇山腰'],
  7: ['推窗又见满天星', '踏雪归来鬓未霜', '一盏清茶待故人', '远山如黛水如烟', '风过荷塘香满袖', '墙角梅花悄悄开', '夜深犹有读书声', '隔岸渔歌慢慢来'],
}

/** Lines of the right length that the word list always turns away. */
export const BLOCKED_LINES: Readonly<Record<number, string>> = { 3: '违禁句', 5: '示例违禁词', 7: '含示例违禁词句' }

/** On top of the example word list, for a line of three characters to be turned away too. */
export const EXTRA_BLOCKED_WORDS: readonly string[] = [BLOCKED_LINES[3]!]

/** The weekdays the junior classes have a lesson on; the other weekdays are study halls. */
export const LESSON_DAYS: readonly string[] = [
  '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-04', '2027-01-05',
]
