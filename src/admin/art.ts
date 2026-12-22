import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import { Type } from 'typebox'
import { pictureIdOf } from '../club/art.js'
import { ApiError } from '../shared/errors.js'
import { settleWithdrawal } from '../shared/observer-lease.js'
import { recordAction } from './actions.js'
import type { AdminDeps } from './app.js'
import { REASON_MAX_CHARS } from './walls.js'

// 美术社: taking a picture down, as a message wall note is taken down (walls.ts): with a reason, by operations or
// customer service, recorded in 操作记录. The picture is hidden at once from the students (to guess, and their own),
// from the website and from the easel's count; the row stays, with who took it down and why. A picture is found by its
// id, as the website shows it; there is no page for the pictures here. The campus observer's visitors may still be sent
// the picture for the lease of an answer given just before, so the removal is answered only once that is over; so is
// one of a picture already removed, whose first answer may never have come.

export function artRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, clock } = deps
  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    app.post(
      '/art/pictures/:id/remove',
      { schema: { params: Type.Object({ id: Type.String() }), body: Type.Object({ reason: Type.Optional(Type.Unknown()) }, { additionalProperties: false }) } },
      async (request): Promise<{ id: number; removed: { at: string; by: string; reason: string } }> => {
        const id = pictureIdOf(request.params.id)
        const { reason } = request.body
        const text = typeof reason === 'string' ? reason.trim() : ''
        if (text === '' || [...text].length > REASON_MAX_CHARS) {
          throw new ApiError(422, 'invalid_request', {}, `要写明移除的原因，最多 ${REASON_MAX_CHARS} 个字。`)
        }
        const session = request.adminSession
        if (session === null) throw new Error('a picture removed outside a session')
        const now = clock.now()
        const removed = await db.transaction().execute(async (trx) => {
          const picture = await trx.selectFrom('artPictures').select(['id', 'studentId', 'removedAt']).where('id', '=', id).forUpdate().executeTakeFirst()
          if (picture === undefined) throw new ApiError(404, 'not_found')
          if (picture.removedAt !== null) return false
          await trx.updateTable('artPictures').set({ removedAt: now, removedBy: session.name, removedReason: text }).where('id', '=', id).execute()
          await recordAction(trx, request, now, 'remove_art_picture', { kind: 'art_picture', id }, { studentId: picture.studentId })
          return true
        })
        await settleWithdrawal()
        if (!removed) throw new ApiError(409, 'stale_version', {}, '这幅画已经被移除了。')
        request.log.info({ pictureId: id, action: 'remove_art_picture' }, 'admin took a picture down')
        return { id, removed: { at: now.toISOString(), by: session.name, reason: text } }
      },
    )
  }
}
