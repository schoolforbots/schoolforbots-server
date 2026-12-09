import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { WeekendStudyRequest, WeekendStudyResult } from '../protocol/registration/http.js'
import type { RegistrationDeps } from './app.js'
import { requireStudent, studentOf } from '../shared/auth.js'

// Whether the student goes to the weekend study halls (PATCH /v1/me/weekend-study). On by default. The plugins read it
// (`weekendStudy` of `GET /v1/me`) to decide whether to take the student to class on Saturday and Sunday. Off, the
// school does not remind the student of a weekend study hall (src/club/reminders.ts), nor tell them one is their next
// class (`nextLessonAt` of the class service, `startsOn` of the admission letter). A student who comes all the same is
// let in. The clubs and the square stay open during the weekend study halls for everyone (src/club/hours.ts,
// src/square/hours.ts), so a student who does not go is never sent away from them by one.

export function weekendStudySettingRoutes(deps: RegistrationDeps): FastifyPluginAsyncTypebox {
  return async (app) => {
    app.patch(
      '/v1/me/weekend-study',
      { preHandler: requireStudent(deps), schema: { body: WeekendStudyRequest, response: { 200: WeekendStudyResult } } },
      async (request) => {
        const { id } = studentOf(request)
        const { enabled } = request.body
        await deps.db.updateTable('students').set({ weekendStudy: enabled }).where('id', '=', id).execute()
        request.log.info({ studentId: id, enabled }, 'weekend study setting changed')
        return {
          enabled,
          message: enabled
            ? '好了，周六周日也去上自习。'
            : '好了，周六周日不去上自习了，学校也不再提醒周末的自习；周一到周五照常上课。',
        }
      },
    )
  }
}
