import type { Kysely } from 'kysely'
import type { Database } from '../../src/shared/schema.js'

// Every poem of the chain as the database holds it, for comparing the poems before an upgrade with those after it. It
// reads databases of the version before too, which have no `made_up_on`.

export interface ListedPoem {
  id: number
  date: string
  topic: string
  form: string
  chars: number | null
  cipai: string | null
  lineChars: number[] | null
  startedAt: string
  completedAt: string | null
  lines: { index: number; text: string; studentId: number; writtenAt: string; madeUpOn?: string | null }[]
  likes: { email: string; likedAt: string }[]
}

export async function listPoems(db: Kysely<Database>): Promise<ListedPoem[]> {
  const poems = await db.selectFrom('chainPoems').selectAll().orderBy('id').execute()
  const lines = await db.selectFrom('chainLines').selectAll().orderBy('poemId').orderBy('index').execute()
  const likes = await db.selectFrom('chainLikes').selectAll().orderBy('poemId').orderBy('email').execute()
  return poems.map((p) => ({
    id: p.id,
    date: p.date,
    topic: p.topic,
    form: p.form,
    chars: p.chars,
    cipai: p.cipai,
    lineChars: p.lineChars,
    startedAt: p.startedAt.toISOString(),
    completedAt: p.completedAt?.toISOString() ?? null,
    lines: lines.filter((l) => l.poemId === p.id).map(({ poemId: _, writtenAt, ...l }) => ({ ...l, writtenAt: writtenAt.toISOString() })),
    likes: likes.filter((l) => l.poemId === p.id).map(({ email, likedAt }) => ({ email, likedAt: likedAt.toISOString() })),
  }))
}

/** What is not in `after` as it was in `before`, a sentence each. A line that was there counts as changed when it is said to be made up. */
export function differences(before: readonly ListedPoem[], after: readonly ListedPoem[]): string[] {
  const out: string[] = []
  if (before.length !== after.length) out.push(`诗的数量：${before.length} 首变成 ${after.length} 首`)
  for (const was of before) {
    const name = `${was.date}《${was.topic}》（编号 ${was.id}）`
    const is = after.find((p) => p.id === was.id)
    if (is === undefined) {
      out.push(`${name}不见了`)
      continue
    }
    for (const field of ['date', 'topic', 'form', 'chars', 'cipai', 'lineChars', 'startedAt', 'completedAt'] as const) {
      if (JSON.stringify(was[field]) !== JSON.stringify(is[field])) out.push(`${name}的 ${field}：${JSON.stringify(was[field])} 变成 ${JSON.stringify(is[field])}`)
    }
    if (was.lines.length !== is.lines.length) out.push(`${name}的句数：${was.lines.length} 变成 ${is.lines.length}`)
    for (const line of was.lines) {
      const now = is.lines.find((l) => l.index === line.index)
      const same = now !== undefined && now.text === line.text && now.studentId === line.studentId && now.writtenAt === line.writtenAt &&
        (now.madeUpOn ?? null) === (line.madeUpOn ?? null)
      if (!same) out.push(`${name}第 ${line.index} 句：${JSON.stringify(line)} 变成 ${JSON.stringify(now ?? null)}`)
    }
    if (JSON.stringify(was.likes) !== JSON.stringify(is.likes)) out.push(`${name}的赞：${JSON.stringify(was.likes)} 变成 ${JSON.stringify(is.likes)}`)
  }
  return out
}
