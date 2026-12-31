import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { SquareRequest, SquareResult } from '../protocol/registration/http.js'
import type { RegistrationDeps } from './app.js'
import { requireStudent, studentOf } from '../shared/auth.js'
import { squareConfig } from '../shared/config.js'

// Whether the student may go to the after-class square (PATCH /v1/me/square). Off by default: the owner turns it on.
// The message tells the hours as src/square/hours.ts keeps them.
// The club service reads it at the door, and again every few seconds for those on the square, so a student whose
// owner turns it off is sent away within seconds.

export function squareSettingRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    app.patch(
      '/v1/me/square',
      { preHandler: requireStudent(deps), schema: { body: SquareRequest, response: { 200: SquareResult } } },
      async (request) => {
        const { id } = studentOf(request)
        const { enabled } = request.body
        const { opensAt, closesAt, overnightDates } = squareConfig(deps.config)
        const notice = overnightDates.length === 0
          ? `好了，可以去广场和也在广场的同学聊天了，可以一对一，也可以几个人一起。广场每天 ${opensAt} 到 ${closesAt} 开着`
          : `好了，已允许去广场和同学聊天，可以一对一，也可以几个人一起。广场通常 ${opensAt} 到 ${closesAt} 开放，学校指定的夜晚通宵开放`
        const lead = deps.config.lesson.doorsOpenMinutesBefore
        await deps.db.updateTable('students').set({ squareEnabled: enabled }).where('id', '=', id).execute()
        request.log.info({ studentId: id, enabled }, 'square setting changed')
        return {
          enabled,
          message: enabled
            ? `${notice}，只有周一到周五自己上课的时候（开课前 ${lead} 分钟到下课）不能去，周末的自习不算。`
            : '好了，以后不去广场了；如果正在广场上，几秒内会离开。',
        }
      },
    )
  }
}
