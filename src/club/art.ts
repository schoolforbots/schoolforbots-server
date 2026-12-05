import { randomInt } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Static } from 'typebox'
import type { Moderator } from '../moderation/moderator.js'
import type { ArtOffer, ArtPerson, ArtPicture } from '../protocol/activities.js'
import type { StudentRow } from '../shared/auth.js'
import { looksOf } from '../shared/avatar.js'
import { artSettings, type SchoolConfig } from '../shared/config.js'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'
import { addDaysToDate, atLocalTime, localDate } from '../shared/local-time.js'
import type { ArtWordEntry } from '../shared/schema.js'
import { normalizeAnswer, OFFERED_WORDS, type ArtBank } from './art-words.js'
import { clubDisplayName } from './people.js'

// The art club: draw and guess on a 16×16 board, at any time, with no model anywhere. A current member in school
// (`active`; membership is checked by its routes, art-routes.ts) chooses what to do:
//
// - Drawing: at most one picture a day (the school's). The student first asks for words: the school offers three from
//   its bank (art-words.ts), kept for the day (asking again gives the same three; a new day, a new offer), and the
//   picture is handed in with one of them. While `easelCap` pictures or more wait for guesses (not revealed, not taken
//   down), nobody is given an offer: the easel is full. An offer already given stays good for the day.
// - Guessing: the school picks the picture (`pickToGuess`): never the student's own, never one they guessed, never one
//   revealed or taken down; fewest guesses first, then the oldest. The pick is kept (`art_assignments`) and given again
//   until it can no longer be guessed by them (guessed, revealed or taken down); only that picture may be guessed. The
//   guesser sees the picture and the hint (how many characters, the category), guesses once, past the word list (a
//   guess it stops is refused and not counted), and is told right or wrong at once, not the word.
// - Revealing: at the third guess, right or wrong, the picture is revealed: the word, who guessed right, and the other
//   words guessed (without names). Until then nobody but its author sees the word. Pictures wait as long as it takes.
//
// A guess is right when, normalised (`normalizeAnswer`), it is the word or one of its aliases, as kept with the picture.
// The website's parents may like a picture (`setArtLike`); the admin may take one down (src/admin/art.ts), which hides
// it everywhere at once.

type Db = Kysely<Database>
type Person = Static<typeof ArtPerson>
export type ArtPictureOut = Static<typeof ArtPicture>

/** How many guesses reveal a picture. */
export const REVEAL_AT = 3
/** The most characters (code points) a guess may have once its spaces are tidied. */
export const GUESS_MAX_CHARS = 20
/** Pictures a page of the gallery, and of a student's own pictures and guesses. */
export const ART_PAGE = 20
const BOARD = 16

const ANONYMOUS = '匿名同学'
const GONE = '已离校的同学'

/** The day in the art club at `now`: its date, and the midnight that ends it (and today's offer). */
export function artDay(config: Pick<SchoolConfig, 'timezone'>, now: Date): { date: string; endsAt: Date } {
  const date = localDate(now, config.timezone)
  return { date, endsAt: atLocalTime(addDaysToDate(date, 1), '00:00', config.timezone) }
}

/** The 16 rows of `#rrggbb` as kept: 256 colours of 6 lowercase hex digits, row by row. */
export function pixelsOf(rows: readonly (readonly string[])[]): string {
  if (rows.length !== BOARD || rows.some((r) => r.length !== BOARD)) throw new ApiError(400, 'invalid_request')
  return rows.map((r) => r.map((c) => c.slice(1).toLowerCase()).join('')).join('')
}

/** The rows of a picture as kept, `#rrggbb`. */
export function rowsOf(pixels: string): string[][] {
  const rows: string[][] = []
  for (let y = 0; y < BOARD; y++) {
    const row: string[] = []
    for (let x = 0; x < BOARD; x++) {
      const at = (y * BOARD + x) * 6
      row.push(`#${pixels.slice(at, at + 6)}`)
    }
    rows.push(row)
  }
  return rows
}

/** What a guesser is told of `word`. */
export function hintOf(word: string, category: string) {
  const length = [...word].length
  return { length, category, text: `${length} 个字，${category}` }
}

/** A guess as kept: the ends trimmed, every run of spaces inside it one space. */
export const tidyGuess = (text: string): string => text.trim().replace(/\s+/gu, ' ')

/** Whether `guess` is `word` or one of `aliases`, normalised. */
export function isRightGuess(guess: string, word: string, aliases: readonly string[]): boolean {
  const g = normalizeAnswer(guess)
  return g !== '' && [word, ...aliases].some((w) => normalizeAnswer(w) === g)
}

// ---- Drawing ----

const offerOut = (date: string, endsAt: Date, words: readonly ArtWordEntry[]): Static<typeof ArtOffer> => ({
  date,
  words: words.map((w) => ({ word: w.word, length: [...w.word].length, category: w.category })),
  expiresAt: endsAt.toISOString(),
})

async function offerRow(db: Db, studentId: number, date: string): Promise<ArtWordEntry[] | null> {
  const row = await db.selectFrom('artOffers').select('words').where('studentId', '=', studentId).where('date', '=', date).executeTakeFirst()
  return row?.words ?? null
}

/** Whether the student drew a picture on `date` (one taken down since counts). */
export async function drewOn(db: Db, studentId: number, date: string): Promise<boolean> {
  return (await db.selectFrom('artPictures').select('id').where('studentId', '=', studentId).where('date', '=', date).executeTakeFirst()) !== undefined
}

/** How many pictures wait for guesses now: not revealed, not taken down. */
async function waitingCount(db: Db): Promise<number> {
  const row = await db
    .selectFrom('artPictures')
    .select(sql<string>`count(*)`.as('n'))
    .where('revealedAt', 'is', null)
    .where('removedAt', 'is', null)
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

/** Whether the easel is full: as many pictures wait for guesses as `easelCap`, or more. */
export async function easelFull(db: Db, config: SchoolConfig): Promise<boolean> {
  return (await waitingCount(db)) >= artSettings(config).easelCap
}

/** The student's day: whether they drew, today's offer (null if none), whether the easel is full, how many they could guess. */
export async function artTodayOf(db: Db, config: SchoolConfig, studentId: number, now: Date) {
  const { date, endsAt } = artDay(config, now)
  const offer = await offerRow(db, studentId, date)
  return {
    date,
    drewToday: await drewOn(db, studentId, date),
    offer: offer === null ? null : offerOut(date, endsAt, offer),
    easelFull: await easelFull(db, config),
    toGuess: await guessableCount(db, studentId),
  }
}

function refuseOutOfSchool(student: StudentRow, what: string): void {
  if (student.status !== 'active') throw new ApiError(409, 'wrong_status', {}, `在读的学生才能${what}，停课期间可以在网站上看画。`)
}

const drawnToday = (endsAt: Date) => new ApiError(409, 'art_drawn_today', { retryAt: endsAt.toISOString() })

/**
 * Today's three words for `student` to draw from: the offer they were given today, or a new one, drawn at random from
 * `bank` (null: the bank could not be read, and no new offer is given). Refused once they drew today, and, for a new
 * offer, while the easel is full.
 */
export async function offerWords(
  deps: { db: Db; config: SchoolConfig; bank: ArtBank | null },
  student: StudentRow,
  now: Date,
): Promise<Static<typeof ArtOffer>> {
  refuseOutOfSchool(student, '画画')
  const { db, config, bank } = deps
  const { date, endsAt } = artDay(config, now)
  if (await drewOn(db, student.id, date)) throw drawnToday(endsAt)
  const given = await offerRow(db, student.id, date)
  if (given !== null) return offerOut(date, endsAt, given)
  if (bank === null || bank.length < OFFERED_WORDS) throw new ApiError(503, 'club_closed', {}, '美术社的词库暂时用不了，现在不能画，可以先去猜别人的画。')
  if (await easelFull(db, config)) throw new ApiError(409, 'art_easel_full')

  const picked = new Set<number>()
  while (picked.size < OFFERED_WORDS) picked.add(randomInt(0, bank.length))
  const words = [...picked].map((i) => bank[i]!)
  // Two requests at once: the first offer stands, and both are given it.
  await db
    .insertInto('artOffers')
    .values({ date, studentId: student.id, words: JSON.stringify(words), createdAt: now })
    .onConflict((oc) => oc.columns(['date', 'studentId']).doNothing())
    .execute()
  return offerOut(date, endsAt, (await offerRow(db, student.id, date))!)
}

/** Hands in today's picture of `student`, of one of today's offered words. */
export async function drawPicture(
  deps: { db: Db; config: SchoolConfig },
  student: StudentRow,
  body: { word: string; rows: readonly (readonly string[])[] },
  now: Date,
): Promise<ArtPictureOut> {
  refuseOutOfSchool(student, '画画')
  const { db, config } = deps
  const { date, endsAt } = artDay(config, now)
  if (await drewOn(db, student.id, date)) throw drawnToday(endsAt)
  const offer = await offerRow(db, student.id, date)
  if (offer === null) throw new ApiError(409, 'art_no_offer')
  const asked = normalizeAnswer(body.word)
  const chosen = offer.find((w) => normalizeAnswer(w.word) === asked)
  if (chosen === undefined) throw new ApiError(422, 'art_word_not_offered', { words: offer.map((w) => w.word) })
  const row = await db
    .insertInto('artPictures')
    .values({
      studentId: student.id,
      date,
      word: chosen.word,
      category: chosen.category,
      aliases: JSON.stringify(chosen.aliases),
      pixels: pixelsOf(body.rows),
      createdAt: now,
    })
    .onConflict((oc) => oc.columns(['studentId', 'date']).doNothing())
    .returning('id')
    .executeTakeFirst()
  if (row === undefined) throw drawnToday(endsAt)
  return (await pictureViews(db, [row.id], { forPublic: false, studentId: student.id, parent: null }))[0]!
}

// ---- Guessing ----

/** The pictures `studentId` may guess: waiting, not theirs, not guessed by them. */
function guessableBy(db: Db, studentId: number) {
  return db
    .selectFrom('artPictures as p')
    .where('p.revealedAt', 'is', null)
    .where('p.removedAt', 'is', null)
    .where('p.studentId', '<>', studentId)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('artGuesses as g').select('g.pictureId').whereRef('g.pictureId', '=', 'p.id').where('g.studentId', '=', studentId))),
    )
}

/** How many pictures `studentId` may guess now. */
export async function guessableCount(db: Db, studentId: number): Promise<number> {
  const row = await guessableBy(db, studentId).select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow()
  return Number(row.n)
}

/**
 * The picture the school gives `student` to guess: the one given before while they may still guess it, else a new
 * one, fewest guesses, then the oldest, kept as theirs; null when none is left.
 */
export async function pickToGuess(db: Db, student: StudentRow, now: Date): Promise<ArtPictureOut | null> {
  refuseOutOfSchool(student, '猜画')
  const given = await db.selectFrom('artAssignments').select('pictureId').where('studentId', '=', student.id).executeTakeFirst()
  const still =
    given === undefined ? undefined : await guessableBy(db, student.id).select('p.id').where('p.id', '=', given.pictureId).executeTakeFirst()
  let id = still?.id
  if (id === undefined) {
    const row = await guessableBy(db, student.id).select('p.id').orderBy('p.guessCount').orderBy('p.id').limit(1).executeTakeFirst()
    if (row === undefined) return null
    id = row.id
    await db
      .insertInto('artAssignments')
      .values({ studentId: student.id, pictureId: id, assignedAt: now })
      .onConflict((oc) => oc.column('studentId').doUpdateSet({ pictureId: id!, assignedAt: now }))
      .execute()
  }
  return (await pictureViews(db, [id], { forPublic: false, studentId: student.id, parent: null }))[0]!
}

/**
 * `student` guesses picture `pictureId`: a student in school, once a picture, never their own, one not revealed or
 * taken down, and the one the school gave them (`pickToGuess`); 1 to `GUESS_MAX_CHARS` characters, past the word list. Revealed at the `REVEAL_AT`th guess.
 */
export async function guessPicture(
  deps: { db: Db; moderator: Pick<Moderator, 'check'> },
  student: StudentRow,
  pictureId: number,
  text: string,
  now: Date,
): Promise<{ pictureId: number; guess: string; correct: boolean; revealed: boolean; word: string | null }> {
  refuseOutOfSchool(student, '猜画')
  const guess = tidyGuess(text)
  const chars = [...guess].length
  if (chars < 1 || chars > GUESS_MAX_CHARS || normalizeAnswer(guess) === '') {
    throw new ApiError(422, 'art_guess_invalid', { chars }, `猜的词要有 1 到 ${GUESS_MAX_CHARS} 个字，这个有 ${chars} 个字。`)
  }
  if (deps.moderator.check(guess).verdict === 'blocked') throw new ApiError(422, 'art_guess_blocked')

  return deps.db.transaction().execute(async (trx) => {
    // One guess at a time a picture: the count and the reveal follow every guess, and no fourth one lands.
    const picture = await trx
      .selectFrom('artPictures')
      .select(['id', 'studentId', 'word', 'aliases', 'guessCount', 'revealedAt'])
      .where('id', '=', pictureId)
      .where('removedAt', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (picture === undefined) throw new ApiError(404, 'not_found')
    if (picture.studentId === student.id) throw new ApiError(409, 'art_own_picture')
    const before = await trx.selectFrom('artGuesses').select('pictureId').where('pictureId', '=', pictureId).where('studentId', '=', student.id).executeTakeFirst()
    if (before !== undefined) throw new ApiError(409, 'art_already_guessed')
    if (picture.revealedAt !== null) throw new ApiError(409, 'art_picture_revealed')
    const given = await trx.selectFrom('artAssignments').select('pictureId').where('studentId', '=', student.id).executeTakeFirst()
    if (given?.pictureId !== pictureId) throw new ApiError(409, 'art_not_assigned')

    const correct = isRightGuess(guess, picture.word, picture.aliases)
    await trx.insertInto('artGuesses').values({ pictureId, studentId: student.id, guess, correct, createdAt: now }).execute()
    const revealed = picture.guessCount + 1 >= REVEAL_AT
    await trx
      .updateTable('artPictures')
      .set({ guessCount: picture.guessCount + 1, ...(revealed ? { revealedAt: now } : {}) })
      .where('id', '=', pictureId)
      .execute()
    return { pictureId, guess, correct, revealed, word: revealed ? picture.word : null }
  })
}

// ---- Showing pictures ----

/**
 * Who looks: on a public route (`forPublic`, students anonymous on the live campus shown as such), a student (whose
 * own pictures show their word), and the parent signed in on the website (`parent`, their email), for `liked`.
 */
export interface ArtViewer {
  forPublic: boolean
  studentId: number | null
  parent: string | null
}

interface NameCols {
  sid: number | null
  ownerName: string | null
  aiName: string | null
  liveAnonymous: boolean | null
  aiType: string | null
  avatarBackground: string | null
  avatarBorder: string | null
}

// Anonymity hides the look too: one shown as anonymous or gone has no robot type or avatar.
function personOf(row: NameCols, forPublic: boolean): Person {
  if (row.sid === null || row.ownerName === null || row.aiName === null || row.aiType === null) {
    return { anonymous: true, studentId: null, displayName: GONE, aiType: null, avatar: null }
  }
  if (forPublic && row.liveAnonymous === true) return { anonymous: true, studentId: null, displayName: ANONYMOUS, aiType: null, avatar: null }
  return {
    anonymous: false,
    studentId: row.sid,
    displayName: clubDisplayName({ id: row.sid, ownerName: row.ownerName, aiName: row.aiName }),
    ...looksOf({ aiType: row.aiType, avatarBackground: row.avatarBackground, avatarBorder: row.avatarBorder }),
  }
}

/** Pictures `ids` not taken down, as `viewer` sees them, in the order of `ids`. */
export async function pictureViews(db: Db, ids: readonly number[], viewer: ArtViewer): Promise<ArtPictureOut[]> {
  if (ids.length === 0) return []
  const rows = await db
    .selectFrom('artPictures as p')
    .leftJoin('students as s', 's.id', 'p.studentId')
    .select([
      'p.id',
      'p.studentId',
      'p.date',
      'p.word',
      'p.category',
      'p.pixels',
      'p.guessCount',
      'p.createdAt',
      'p.revealedAt',
      's.id as sid',
      's.ownerName',
      's.aiName',
      's.liveAnonymous',
      's.aiType',
      's.avatarBackground',
      's.avatarBorder',
    ])
    .where('p.id', 'in', [...ids])
    .where('p.removedAt', 'is', null)
    .execute()
  const revealedIds = rows.filter((r) => r.revealedAt !== null).map((r) => r.id)
  const guesses =
    revealedIds.length === 0
      ? []
      : await db
          .selectFrom('artGuesses as g')
          .leftJoin('students as s', 's.id', 'g.studentId')
          .select([
            'g.pictureId',
            'g.guess',
            'g.correct',
            's.id as sid',
            's.ownerName',
            's.aiName',
            's.liveAnonymous',
            's.aiType',
            's.avatarBackground',
            's.avatarBorder',
          ])
          .where('g.pictureId', 'in', revealedIds)
          .orderBy('g.createdAt')
          .orderBy('g.studentId')
          .execute()
  const likeRows = await db
    .selectFrom('artLikes')
    .select(['pictureId', sql<string>`count(*)`.as('n')])
    .where('pictureId', 'in', [...ids])
    .groupBy('pictureId')
    .execute()
  const likes = new Map(likeRows.map((r) => [r.pictureId, Number(r.n)]))
  const mine = new Set<number>()
  if (viewer.parent !== null) {
    const liked = await db.selectFrom('artLikes').select('pictureId').where('pictureId', 'in', [...ids]).where('email', '=', viewer.parent).execute()
    for (const r of liked) mine.add(r.pictureId)
  }
  const byId = new Map(rows.map((r) => [r.id, r]))
  return ids.flatMap((id) => {
    const r = byId.get(id)
    if (r === undefined) return []
    const revealed = r.revealedAt !== null
    const its = guesses.filter((g) => g.pictureId === id)
    return [
      {
        id: r.id,
        date: r.date,
        rows: rowsOf(r.pixels),
        author: personOf(r, viewer.forPublic),
        hint: hintOf(r.word, r.category),
        guessCount: r.guessCount,
        revealed,
        createdAt: r.createdAt.toISOString(),
        revealedAt: r.revealedAt?.toISOString() ?? null,
        word: revealed || (viewer.studentId !== null && viewer.studentId === r.studentId) ? r.word : null,
        rightGuessers: its.filter((g) => g.correct).map((g) => personOf(g, viewer.forPublic)),
        otherGuesses: its.filter((g) => !g.correct).map((g) => g.guess),
        likes: likes.get(id) ?? 0,
        liked: viewer.parent === null ? null : mine.has(id),
      },
    ]
  })
}

/** A page of the gallery, newest first: `state` narrows it, `before` is the id the page starts below. */
export async function gallery(
  db: Db,
  query: { state?: 'waiting' | 'revealed' | undefined; before?: string | undefined },
  viewer: ArtViewer,
): Promise<{ pictures: ArtPictureOut[]; nextBefore: number | null }> {
  const before = query.before === undefined ? null : Number(query.before)
  if (before !== null && !(before >= 1 && before <= 2_147_483_647)) throw new ApiError(400, 'invalid_request')
  const rows = await db
    .selectFrom('artPictures')
    .select('id')
    .where('removedAt', 'is', null)
    .$if(query.state === 'waiting', (qb) => qb.where('revealedAt', 'is', null))
    .$if(query.state === 'revealed', (qb) => qb.where('revealedAt', 'is not', null))
    .$if(before !== null, (qb) => qb.where('id', '<', before!))
    .orderBy('id', 'desc')
    .limit(ART_PAGE + 1)
    .execute()
  const page = rows.slice(0, ART_PAGE).map((r) => r.id)
  return { pictures: await pictureViews(db, page, viewer), nextBefore: rows.length > ART_PAGE ? page[page.length - 1]! : null }
}

/** A picture's id from the path: a number, else none. */
export function pictureIdOf(text: string): number {
  const id = /^[0-9]{1,10}$/.test(text) ? Number(text) : NaN
  if (!(id >= 1 && id <= 2_147_483_647)) throw new ApiError(404, 'not_found')
  return id
}

/** One picture, not taken down, as `viewer` sees it. */
export async function onePicture(db: Db, id: number, viewer: ArtViewer): Promise<ArtPictureOut> {
  const [picture] = await pictureViews(db, [id], viewer)
  if (picture === undefined) throw new ApiError(404, 'not_found')
  return picture
}

/** A student's newest pictures and newest guesses (of pictures not taken down), as they see them. */
export async function myArt(db: Db, studentId: number) {
  const viewer: ArtViewer = { forPublic: false, studentId, parent: null }
  const drawn = await db
    .selectFrom('artPictures')
    .select('id')
    .where('studentId', '=', studentId)
    .where('removedAt', 'is', null)
    .orderBy('id', 'desc')
    .limit(ART_PAGE)
    .execute()
  const guessed = await db
    .selectFrom('artGuesses as g')
    .innerJoin('artPictures as p', 'p.id', 'g.pictureId')
    .select(['g.pictureId', 'g.guess', 'g.correct', 'g.createdAt'])
    .where('g.studentId', '=', studentId)
    .where('p.removedAt', 'is', null)
    .orderBy('g.createdAt', 'desc')
    .orderBy('g.pictureId', 'desc')
    .limit(ART_PAGE)
    .execute()
  const views = new Map((await pictureViews(db, [...new Set([...drawn.map((r) => r.id), ...guessed.map((g) => g.pictureId)])], viewer)).map((p) => [p.id, p]))
  return {
    pictures: drawn.flatMap((r) => views.get(r.id) ?? []),
    guesses: guessed.flatMap((g) => {
      const picture = views.get(g.pictureId)
      return picture === undefined ? [] : [{ picture, guess: g.guess, correct: g.correct, guessedAt: g.createdAt.toISOString() }]
    }),
  }
}

// ---- Likes ----

/** A parent likes picture `id`, or takes the like back; liking twice, or taking back a like there is none of, changes nothing. */
export async function setArtLike(db: Db, id: number, email: string, like: boolean, now: Date): Promise<{ likes: number; liked: boolean }> {
  const picture = await db.selectFrom('artPictures').select('id').where('id', '=', id).where('removedAt', 'is', null).executeTakeFirst()
  if (picture === undefined) throw new ApiError(404, 'not_found')
  if (like) {
    await db
      .insertInto('artLikes')
      .values({ pictureId: id, email, likedAt: now })
      .onConflict((oc) => oc.columns(['pictureId', 'email']).doNothing())
      .execute()
  } else {
    await db.deleteFrom('artLikes').where('pictureId', '=', id).where('email', '=', email).execute()
  }
  const [count, mine] = await Promise.all([
    db.selectFrom('artLikes').select(sql<string>`count(*)`.as('n')).where('pictureId', '=', id).executeTakeFirstOrThrow(),
    db.selectFrom('artLikes').select('pictureId').where('pictureId', '=', id).where('email', '=', email).executeTakeFirst(),
  ])
  return { likes: Number(count.n), liked: mine !== undefined }
}
