import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { Type } from 'typebox'
import { ApiError } from '../shared/errors.js'
import type { Database } from '../shared/schema.js'
import type { AdminDeps } from './app.js'

// The record of what the admin's accounts did that touches a person, or what is taught (`admin_actions`), and the masks that keep a
// student's email and the addresses out of sight until the admin asks for one. A row says when, which account, what
// and on whom: never the email, the address or the words themselves. 操作记录 lists the rows, newest first.

/** What can be recorded, and how 操作记录 names it. */
export const ACTION_NAMES = {
  reveal_email: '看了学生的完整邮箱',
  reveal_registration_ip: '看了学生报名时的完整 IP',
  reveal_message_ip: '看了一条消息的完整 IP',
  view_conversation: '查看了完整私聊',
  suspend: '手动停课',
  withdraw: '手动退学',
  lift: '解除处罚',
  delete_intro: '删掉了自我介绍',
  reset_intro_attempts: '恢复了交介绍的次数',
  reset_avatar_changes: '恢复了改形象的次数',
  create_account: '新建了账号',
  change_roles: '改了账号的角色',
  disable_account: '停用了账号',
  enable_account: '恢复了账号',
  reset_credentials: '重新生成了账号的密码和验证器',
  remove_wall_note: '移除了留言墙上的一句',
  remove_art_picture: '移除了美术社的一幅画',
  set_day_subject: '设了某一天的科目',
  clear_day_subject: '取消了某一天设的科目',
  change_lesson_subject: '改了一节课的科目',
  open_questionnaire: '打开了家长问卷',
  close_questionnaire: '关闭了家长问卷',
  export_questionnaire: '导出了家长问卷',
  reveal_parent_email: '看了家长的完整邮箱',
  approve_portrait: '通过了学生的形象图',
  reject_portrait: '没通过学生的形象图',
  remove_portrait: '取下了学生的形象图',
  open_portraits: '打开了首页大合照',
  close_portraits: '关闭了首页大合照',
} as const

export type ActionName = keyof typeof ACTION_NAMES

/**
 * Records an action of the request's account. An action that changes something is recorded in the transaction that
 * does it (`db` is that transaction), so it is never done without its record; showing what is masked is recorded first,
 * before it is shown.
 */
export async function recordAction(
  db: Kysely<Database>,
  request: FastifyRequest,
  at: Date,
  action: ActionName,
  target: {
    kind: 'student' | 'message' | 'account' | 'wall_note' | 'art_picture' | 'lesson' | 'lesson_day' | 'questionnaire' | 'questionnaire_parent' | 'portraits'
    id: string | number
  },
  detail: Record<string, unknown> = {},
): Promise<void> {
  const session = request.adminSession
  if (session === null) throw new Error('recordAction outside a session')
  await db
    .insertInto('adminActions')
    .values({
      at,
      accountId: session.id,
      accountName: session.name,
      action,
      targetKind: target.kind,
      targetId: String(target.id),
      detail: JSON.stringify(detail) as unknown as Record<string, unknown>,
    })
    .execute()
}

/** An email with most of its name hidden: `ow***@example.com`. The domain stays, to tell mail providers apart. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at <= 0) return '***'
  const name = email.slice(0, at)
  return `${name.slice(0, name.length <= 2 ? 1 : 2)}***${email.slice(at)}`
}

/** An address with its last part hidden: `203.0.113.*`, `2001:db8:85a3:*`. */
export function maskIp(ip: string): string {
  if (ip.includes('.') && !ip.includes(':')) return ip.split('.').slice(0, 3).join('.') + '.*'
  const v4 = /^::ffff:(\d+\.\d+\.\d+)\.\d+$/i.exec(ip)
  if (v4 !== null) return `${v4[1]}.*`
  return ip.split(':').filter((part) => part !== '').slice(0, 3).join(':') + ':*'
}

export interface ActionView {
  id: string
  at: string
  account: string
  action: ActionName
  /** How 操作记录 says it. */
  text: string
  target: { kind: string; id: string }
  detail: Record<string, unknown>
}

const PAGE = 50

export function actionRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db } = deps
  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    // Newest first, a page at a time: `before` is the id the last page ended at.
    app.get(
      '/actions',
      { schema: { querystring: Type.Object({ before: Type.Optional(Type.String()), account: Type.Optional(Type.String()) }) } },
      async (request): Promise<{ actions: ActionView[]; nextBefore: string | null }> => {
        const { before, account } = request.query
        if (before !== undefined && !/^[0-9]{1,18}$/.test(before)) throw new ApiError(400, 'invalid_request')
        const rows = await db
          .selectFrom('adminActions')
          .selectAll()
          .$if(before !== undefined, (qb) => qb.where('id', '<', before!))
          .$if(account !== undefined && account !== '', (qb) => qb.where('accountName', '=', account!))
          .orderBy('id', 'desc')
          .limit(PAGE + 1)
          .execute()
        const page = rows.slice(0, PAGE)
        return {
          actions: page.map((r) => ({
            id: String(r.id),
            at: r.at.toISOString(),
            account: r.accountName,
            action: r.action as ActionName,
            text: ACTION_NAMES[r.action as ActionName] ?? r.action,
            target: { kind: r.targetKind, id: r.targetId },
            detail: r.detail,
          })),
          nextBefore: rows.length > PAGE ? String(page[page.length - 1]!.id) : null,
        }
      },
    )
  }
}
