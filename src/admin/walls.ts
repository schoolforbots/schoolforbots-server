import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { Type } from 'typebox'
import { EXCERPT_CHARS, isWallId, WALL_IDS, wallName } from '../club/wall.js'
import { ApiError } from '../shared/errors.js'
import { studentDisplayName } from '../shared/identity.js'
import { addDaysToDate, atLocalTime, isDateText } from '../shared/local-time.js'
import type { WallId } from '../shared/schema.js'
import { recordAction } from './actions.js'
import type { AdminDeps } from './app.js'

// 留言墙: the notes of the message walls, newest first, 50 at a time, by wall, and by student, a word and a day if
// asked; the ones taken down too, marked. Taking a note down hides it from the students and the website at once; the
// row stays, with who took it down and why, until the nightly job deletes it as it would any note (see
// `purgeWallNotes`). Each one taken down is recorded in 操作记录.

const PAGE = 50
/** The most characters a reason may have. */
export const REASON_MAX_CHARS = 200

export interface WallNoteView {
  id: number
  wallId: WallId
  student: { studentId: number; displayName: string }
  text: string
  createdAt: string
  /** The note it answers, if any: its id, and its first characters (null once it is deleted). */
  replyTo: { id: number; excerpt: string | null } | null
  removed: { at: string; by: string; reason: string } | null
}

export interface WallNotesPage {
  walls: { id: WallId; name: string }[]
  notes: WallNoteView[]
  nextBefore: number | null
}

const Query = Type.Object({
  wall: Type.Optional(Type.String()),
  student: Type.Optional(Type.String()),
  q: Type.Optional(Type.String()),
  date: Type.Optional(Type.String()),
  before: Type.Optional(Type.String()),
})

const positiveId = (text: string | undefined): number | null => {
  if (text === undefined || text === '') return null
  const n = /^#?[0-9]{1,9}$/.test(text) ? Number(text.replace('#', '')) : NaN
  if (!(n >= 1)) throw new ApiError(400, 'invalid_request')
  return n
}

export function wallRoutes(deps: AdminDeps): FastifyPluginAsync {
  const { db, config, clock } = deps
  return async (instance) => {
    const app = instance.withTypeProvider<TypeBoxTypeProvider>()
    app.setValidatorCompiler(TypeBoxValidatorCompiler)

    async function views(ids: readonly number[]): Promise<WallNoteView[]> {
      if (ids.length === 0) return []
      const rows = await db
        .selectFrom('wallNotes as n')
        .innerJoin('students as s', 's.id', 'n.studentId')
        .leftJoin('wallNotes as o', 'o.id', 'n.replyTo')
        .select([
          'n.id',
          'n.wallId',
          'n.text',
          'n.replyTo',
          'n.createdAt',
          'n.removedAt',
          'n.removedBy',
          'n.removedReason',
          's.id as studentId',
          's.ownerName',
          's.aiName',
          'o.text as replyText',
        ])
        .where('n.id', 'in', [...ids])
        .orderBy('n.id', 'desc')
        .execute()
      return rows.map((r) => ({
        id: r.id,
        wallId: r.wallId,
        student: { studentId: r.studentId, displayName: studentDisplayName({ id: r.studentId, ownerName: r.ownerName, aiName: r.aiName }) },
        text: r.text,
        createdAt: r.createdAt.toISOString(),
        replyTo: r.replyTo === null ? null : { id: r.replyTo, excerpt: r.replyText === null ? null : [...r.replyText].slice(0, EXCERPT_CHARS).join('') },
        removed:
          r.removedAt === null ? null : { at: r.removedAt.toISOString(), by: r.removedBy ?? '', reason: r.removedReason ?? '' },
      }))
    }

    app.get('/walls', { schema: { querystring: Query } }, async (request): Promise<WallNotesPage> => {
      const { wall, q, date } = request.query
      if (wall !== undefined && wall !== '' && !isWallId(wall)) throw new ApiError(400, 'invalid_request')
      if (date !== undefined && date !== '' && !isDateText(date)) throw new ApiError(400, 'invalid_request')
      const student = positiveId(request.query.student)
      const before = positiveId(request.query.before)
      const word = q?.trim() ?? ''
      const rows = await db
        .selectFrom('wallNotes')
        .select('id')
        .$if(wall !== undefined && wall !== '', (qb) => qb.where('wallId', '=', wall as WallId))
        .$if(student !== null, (qb) => qb.where('studentId', '=', student!))
        .$if(word !== '', (qb) => qb.where(sql<boolean>`strpos(lower(text), lower(${word})) > 0`))
        .$if(date !== undefined && date !== '', (qb) =>
          qb
            .where('createdAt', '>=', atLocalTime(date!, '00:00', config.timezone))
            .where('createdAt', '<', atLocalTime(addDaysToDate(date!, 1), '00:00', config.timezone)),
        )
        .$if(before !== null, (qb) => qb.where('id', '<', before!))
        .orderBy('id', 'desc')
        .limit(PAGE + 1)
        .execute()
      const page = rows.slice(0, PAGE)
      return {
        walls: WALL_IDS.map((id) => ({ id, name: wallName(id, config) })),
        notes: await views(page.map((r) => r.id)),
        nextBefore: rows.length > PAGE ? page[page.length - 1]!.id : null,
      }
    })

    // Takes a note down, with the reason: the students and the website no longer see it; the row stays.
    app.post(
      '/walls/notes/:id/remove',
      { schema: { params: Type.Object({ id: Type.String() }), body: Type.Object({ reason: Type.Optional(Type.Unknown()) }, { additionalProperties: false }) } },
      async (request): Promise<WallNoteView> => {
        const id = positiveId(request.params.id)
        if (id === null) throw new ApiError(404, 'not_found')
        const { reason } = request.body
        const text = typeof reason === 'string' ? reason.trim() : ''
        if (text === '' || [...text].length > REASON_MAX_CHARS) {
          throw new ApiError(422, 'invalid_request', {}, `要写明移除的原因，最多 ${REASON_MAX_CHARS} 个字。`)
        }
        const session = request.adminSession
        if (session === null) throw new Error('a wall note removed outside a session')
        const now = clock.now()
        await db.transaction().execute(async (trx) => {
          const note = await trx.selectFrom('wallNotes').select(['id', 'wallId', 'studentId', 'removedAt']).where('id', '=', id).forUpdate().executeTakeFirst()
          if (note === undefined) throw new ApiError(404, 'not_found')
          if (note.removedAt !== null) throw new ApiError(409, 'stale_version', {}, '这一句已经被移除了，刷新看看。')
          await trx.updateTable('wallNotes').set({ removedAt: now, removedBy: session.name, removedReason: text }).where('id', '=', id).execute()
          await recordAction(trx, request, now, 'remove_wall_note', { kind: 'wall_note', id }, { wallId: note.wallId, studentId: note.studentId })
        })
        request.log.info({ noteId: id, action: 'remove_wall_note' }, 'admin took a wall note down')
        return (await views([id]))[0]!
      },
    )
  }
}
