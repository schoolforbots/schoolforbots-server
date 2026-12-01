import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import { Type } from 'typebox'
import { ApiError } from '../registration/errors.js'
import { className, displayName } from '../shared/identity.js'
import type { MessageKind, MessageModeration, MessagePlace, MessageViewReason, StudentStatus } from '../shared/schema.js'
import type { AdminDeps } from './app.js'
import { recordAction } from './actions.js'

// A whole private conversation, opened from one of its lines: both sides' lines in the order they were written, the
// line it was opened from marked. The admin opens one only when there is something to deal with, and says why; each
// opening is recorded (when, from which line, which conversation, why) before anything is shown, and a recording that
// fails shows nothing. What was said is never logged, nor the moderator's matched term, the address or the plugin
// (those stay on the student's message list). The reply may not be cached.
//
// A line belongs to a conversation by its `conversation_id`, looked up within its session (or, after class, its place),
// never guessed from times and student numbers: a first line stopped before the conversation opened has none, and then
// there is no conversation to open.

export const MESSAGE_VIEW_REASONS = ['appeal', 'violation', 'safety', 'fault'] as const satisfies readonly MessageViewReason[]

const NOT_FOUND = new ApiError(404, 'not_found')
const NO_CONVERSATION = new ApiError(409, 'not_a_conversation')

/** A line of the conversation, as the admin reads it. */
export interface ConversationLine {
  id: number
  senderId: number
  recipientId: number | null
  kind: MessageKind
  text: string
  delivered: boolean
  /** The category it was stopped for; null when it passed. */
  moderation: MessageModeration | null
  createdAt: string
}

export interface ConversationView {
  /** The line it was opened from. */
  messageId: number
  conversationId: string
  /** 'square' for a conversation after class; null in class. */
  place: MessagePlace | null
  /** The session it was in; null after class. */
  session: { id: number; date: string; className: string } | null
  /** Both sides, by the names they have now, with their status. */
  students: { studentId: number; displayName: string; status: StudentStatus }[]
  lines: ConversationLine[]
}

function messageIdOf(params: unknown): number {
  const { id } = params as { id: string }
  if (!/^[0-9]{1,9}$/.test(id)) throw NOT_FOUND
  return Number(id)
}

export function conversationRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock } = deps

  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    app.post(
      '/messages/:id/conversation',
      {
        schema: {
          body: Type.Object({ reason: Type.Union(MESSAGE_VIEW_REASONS.map((r) => Type.Literal(r))) }),
        },
      },
      async (request, reply): Promise<ConversationView> => {
        const messageId = messageIdOf(request.params)
        const { reason } = request.body
        const from = await db
          .selectFrom('messages')
          .select(['id', 'kind', 'sessionId', 'place', 'conversationId'])
          .where('id', '=', messageId)
          .executeTakeFirst()
        if (from === undefined) throw NOT_FOUND
        // Only a private conversation: a question to the teacher or an answer to the class is no one's conversation.
        if (from.conversationId === null || (from.kind !== 'chat' && from.kind !== 'closing')) throw NO_CONVERSATION
        const conversationId = from.conversationId

        // Recorded first: what cannot be recorded is not shown.
        await db
          .insertInto('adminMessageViews')
          .values({ messageId, conversationId, reason, viewedAt: clock.now() })
          .execute()
        await recordAction(db, request, clock.now(), 'view_conversation', { kind: 'message', id: messageId }, { reason })
        request.log.info({ messageId, reason, action: 'view_conversation' }, 'admin conversation')

        const rows = await db
          .selectFrom('messages')
          .select(['id', 'senderId', 'recipientId', 'kind', 'text', 'delivered', 'moderation', 'createdAt'])
          .where('conversationId', '=', conversationId)
          .$if(from.sessionId !== null, (qb) => qb.where('sessionId', '=', from.sessionId!))
          .$if(from.sessionId === null, (qb) => qb.where('sessionId', 'is', null).where('place', '=', from.place!))
          .orderBy('id')
          .execute()

        const ids = [...new Set(rows.flatMap((r) => (r.recipientId === null ? [r.senderId] : [r.senderId, r.recipientId])))]
        const people =
          ids.length === 0
            ? []
            : await db.selectFrom('students').select(['id', 'ownerName', 'aiName', 'status']).where('id', 'in', ids).execute()

        let session: ConversationView['session'] = null
        if (from.sessionId !== null) {
          const s = await db
            .selectFrom('classSessions as cs')
            .innerJoin('classes as c', 'c.id', 'cs.classId')
            .select(['cs.id', 'cs.date', 'c.division', 'c.slot', 'c.classNo'])
            .where('cs.id', '=', from.sessionId)
            .executeTakeFirst()
          if (s !== undefined) session = { id: s.id, date: s.date, className: className(s.division, s.slot, s.classNo, config) }
        }

        reply.header('cache-control', 'no-store')
        return {
          messageId,
          conversationId,
          place: from.place,
          session,
          students: ids.map((id) => {
            const p = people.find((x) => x.id === id)
            return p === undefined
              ? { studentId: id, displayName: `学号 ${id}`, status: 'dropped' as const }
              : { studentId: id, displayName: displayName(p.ownerName, p.aiName), status: p.status }
          }),
          lines: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
        }
      },
    )
  }
}
