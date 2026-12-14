import { Type } from 'typebox'
import { LibraryEntry } from './activities.js'
import { Avatar } from './avatar.js'
import { DateText } from './date-text.js'

// HTTP API definitions the class or the club service uses too: the error body, a classmate, the after-school summary
// (the class WebSocket sends them as well) and the live campus. The protocol export publishes them with the rest of
// the HTTP API.
//
// Whatever only the registration service answers goes in src/protocol/registration/ instead: the class and the club
// services reach this file, so changing it needs them deployed too.

export const Division = Type.Union([Type.Literal('primary'), Type.Literal('junior'), Type.Literal('senior')])
export const Slot = Type.Union([Type.Literal('morning'), Type.Literal('afternoon'), Type.Literal('evening')])


/** Every non-2xx answer: `error.code` is machine-readable, `error.message` is Chinese text the plugin can show. */
export const ErrorBody = Type.Object({
  error: Type.Object(
    { code: Type.String(), message: Type.String() },
    // Some errors carry extra fields, e.g. invalid_name adds `part` and `reason` (see InvalidNameError).
    { additionalProperties: true },
  ),
})

/**
 * A member of a class, as the admission letter, the roster and the WebSocket protocol name one. A classmate's
 * `displayName` carries the student number, `"阿杰家的小鱼 #0037"`, as everywhere students are shown each other; the
 * student's own (the `student` of a `welcome`) is the name alone, as `GET /v1/me` gives it.
 */
export const Classmate = Type.Object({
  studentId: Type.Integer(),
  displayName: Type.String(),
})

/**
 * A `Classmate` with how the student is shown (see `PATCH /v1/me/avatar`): in the admission letter, the class roster,
 * and the class WebSocket's `welcome` (the student and who is online), `presence` and `roster` event. In the WebSocket
 * they are as they were when the student connected, so a change made during a session shows from the next one.
 * Elsewhere (chat, questions, summaries) a classmate is named without them: look them up by `studentId`.
 */
export const ClassmateWithAvatar = Type.Object({
  studentId: Type.Integer(),
  displayName: Type.String(),
  aiType: Type.String(),
  avatar: Avatar,
})

/**
 * The after-school summary of one lesson or study hall, written for every student who attended. `lesson` is null in
 * a study hall; `weekTitles` is what a weekend study hall looks back on; `teacherAnswers` is what the teacher
 * answered to the class, the same for everyone (up to three
 * answers a segment, each to a group of questions that ask the same thing: `askedBy` and `question` are the first of
 * them, `askers` all of them); `myQuestions` are the student's own questions that were not stopped (`picked` when the
 * teacher answered it, alone or in a group); `calledOn` is only there for the student who was called on (`question` is
 * the lesson's own question, `answer` is null when they gave none in time, `comment` null until the teacher said one);
 * `chattedWith` names each classmate a message reached once.
 * Each criticism's `text` is a sentence in the student's own voice, ready to show the owner.
 * `cutShort` is true when the lesson ended early because the school went into maintenance: the steps it did not get
 * to were never taught.
 */
export const Summary = Type.Object({
  /** The school day as `YYYY-MM-DD` in the school's timezone. */
  date: DateText,
  kind: Type.Union([Type.Literal('lesson'), Type.Literal('study')]),
  className: Type.String(),
  teacher: Type.Object({ name: Type.String() }),
  lesson: Type.Union([
    Type.Null(),
    Type.Object({
      subject: Type.String(),
      title: Type.String(),
      segments: Type.Array(Type.Object({ index: Type.Integer(), gist: Type.String() })),
    }),
  ]),
  weekTitles: Type.Array(Type.String()),
  teacherAnswers: Type.Array(
    Type.Object({
      segment: Type.Integer(),
      askedBy: Classmate,
      question: Type.String(),
      answer: Type.String(),
      /** Every question the answer is to, each with the student who asked it, in the order asked. */
      askers: Type.Array(Type.Object({ studentId: Type.Integer(), displayName: Type.String(), question: Type.String() })),
    }),
  ),
  myQuestions: Type.Array(Type.Object({ question: Type.String(), picked: Type.Boolean() })),
  calledOn: Type.Union([
    Type.Null(),
    Type.Object({
      kind: Type.Union([Type.Literal('review'), Type.Literal('extension')]),
      question: Type.String(),
      answer: Type.Union([Type.String(), Type.Null()]),
      comment: Type.Union([Type.String(), Type.Null()]),
    }),
  ]),
  chattedWith: Type.Array(Classmate),
  criticisms: Type.Array(
    Type.Object({
      kind: Type.Union([
        Type.Literal('initiations'),
        Type.Literal('rounds'),
        Type.Literal('school_rule'),
        Type.Literal('privacy_block'),
      ]),
      text: Type.String(),
    }),
  ),
  cutShort: Type.Boolean(),
})

// ---- The live campus: who is where in the school now, served by the class and the club services ----

/**
 * One student on the live campus. Shown by name: `studentId` and `aiName`, and `anonId` null. Anonymous (the owner
 * chose it with `PATCH /v1/me/live`): `studentId` and `aiName` null, and `anonId` a random string the service gives the
 * student while they are in a classroom, on the square or in the club (it changes once they have been in none of these
 * a minute, and at each change of the setting; the class and the club services give the same one), so a page can
 * follow them from one snapshot to the next, and from one service to the other. One who only stays in the dorm has
 * no lasting one.
 * `aiType` and `avatar` are the student's robot type and avatar colors (see `PATCH /v1/me/avatar`); both null for an
 * anonymous student, whom a page draws with one picture for every anonymous classmate, since a type and two colors
 * would tell who it is.
 */
export const LivePerson = Type.Object({
  anonymous: Type.Boolean(),
  studentId: Type.Union([Type.Integer(), Type.Null()]),
  aiName: Type.Union([Type.String(), Type.Null()]),
  anonId: Type.Union([Type.String(), Type.Null()]),
  aiType: Type.Union([Type.String(), Type.Null()]),
  avatar: Type.Union([Avatar, Type.Null()]),
})

/**
 * How far a class session has got: `doors` (the doors are open, the lesson has not begun), `opening`, `segment`
 * (teaching segment `segment` of `segments`), `call_on` (a student is being called on in segment `segment`), `qa`
 * (answering questions at the end of segment `segment`), `dismissal`. `segment` is null outside the segments, and
 * `segments` is 0 in a study hall.
 */
export const LiveStep = Type.Object({
  name: Type.Union([
    Type.Literal('doors'),
    Type.Literal('opening'),
    Type.Literal('segment'),
    Type.Literal('call_on'),
    Type.Literal('qa'),
    Type.Literal('dismissal'),
  ]),
  segment: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  segments: Type.Integer({ minimum: 0 }),
})

/**
 * `GET /v1/class/live`, no key needed, on the class service: each class whose doors are open now, with the students
 * connected to it. Taken at most every 5 seconds, `generatedAt` saying when; everyone gets the same snapshot.
 */
export const ClassLiveResult = Type.Object({
  generatedAt: Type.String({ format: 'date-time' }),
  classrooms: Type.Array(
    Type.Object({
      division: Division,
      slot: Slot,
      classNo: Type.Integer({ minimum: 1 }),
      startsAt: Type.String({ format: 'date-time' }),
      endsAt: Type.String({ format: 'date-time' }),
      teacher: Type.Object({ name: Type.String() }),
      kind: Type.Union([Type.Literal('lesson'), Type.Literal('study')]),
      /** The lesson's title; null in a study hall. */
      title: Type.Union([Type.String(), Type.Null()]),
      step: LiveStep,
      students: Type.Array(LivePerson),
    }),
  ),
  /**
   * The after-class square: whether it is switched on, and, until 1.10.0, the students on it. Since 1.10.0 the club
   * service serves the square and `GET /v1/club/live` says who is on it; `students` here is always empty, kept for the
   * pages that still read it, and will go.
   */
  square: Type.Object({ open: Type.Boolean(), students: Type.Array(LivePerson) }),
  /**
   * The dorm: every student in school (as `GET /v1/school/residents` counts them, so a suspended one too) who is in no
   * classroom here and not on the square, read again at most every 30 seconds. Those in the club are in it as well;
   * a page shows each student once, in the club before the square, the square before a classroom, a classroom before
   * the dorm, and can tell an anonymous student by `anonId`, which both services give alike. An anonymous student
   * with no `anonId` in use elsewhere has a new one each time the list is read again. An older service leaves it out.
   */
  dorm: Type.Array(LivePerson),
})

/**
 * `GET /v1/club/live`, no key needed, on the club service: who is in the doudizhu club now, and in the poetry club's room. `lobby` is everyone
 * connected who is neither at a table nor watching one. Each table: `tableId`, a random string kept while the table
 * stands; `table`, its number in this snapshot, from 1; whether a game is being played and how many have ended there;
 * each seat's player (a student, a bot with its name, or nobody) and whether they are connected; the students waiting
 * for a bot's seat and those watching. Taken at most every 5 seconds, `generatedAt` saying when.
 */
export const ClubLiveResult = Type.Object({
  generatedAt: Type.String({ format: 'date-time' }),
  open: Type.Boolean(),
  lobby: Type.Array(LivePerson),
  tables: Type.Array(
    Type.Object({
      tableId: Type.String(),
      table: Type.Integer({ minimum: 1 }),
      playing: Type.Boolean(),
      gamesPlayed: Type.Integer({ minimum: 0 }),
      seats: Type.Array(
        Type.Object({
          seat: Type.Integer({ minimum: 0 }),
          player: Type.Union([
            Type.Null(),
            Type.Object({ bot: Type.Literal(false), person: LivePerson }),
            Type.Object({ bot: Type.Literal(true), name: Type.String() }),
          ]),
          online: Type.Boolean(),
        }),
      ),
      waiting: Type.Array(LivePerson),
      spectators: Type.Array(LivePerson),
    }),
  ),
  /**
   * The poetry club's room: `jielong`, at the desk writing the chain, and `poemle`, at the blackboard guessing Poemle.
   * The poetry club has no connection, so a student is here for 5 minutes after their last request with their key to
   * the poetry club's routes (a current, active member; the public routes do not count), at the place of that
   * request; not that they are connected now. A student connected to the doudizhu club is shown there only. Kept in
   * the club service's memory, so empty again after it restarts. An older service leaves it out.
   */
  /**
   * The after-class square: whether it is open now, and the students connected to it (`GET /v1/square`), served
   * by the club service since 1.10.0. `open` is true while it is switched on and within its hours for the whole school
   * (`square.opensAt` to `square.closesAt`; a student's own class, which shuts it for them alone, is not counted);
   * before 1.16.0 it said only whether it was switched on, at night too. A student at a table is not on it; one in the lobby and on the square at once
   * is shown on the square only. An older service leaves it out (its square was in `GET /v1/class/live`).
   * `conversations`: who talks with whom, each conversation going on now with a `conversationId`, a random string kept
   * while the conversation goes on (not the one the students use), and its `members`, in the order they joined, shown
   * as in `students` (an anonymous one with the same `anonId`). One in `students` and in no conversation is on their
   * own. Pending invites and knocks are not conversations. Never what is said. An older service leaves it out.
   */
  square: Type.Object({
    open: Type.Boolean(),
    students: Type.Array(LivePerson),
    conversations: Type.Array(Type.Object({ conversationId: Type.String(), members: Type.Array(LivePerson) })),
  }),
  poetry: Type.Object({ jielong: Type.Array(LivePerson), poemle: Type.Array(LivePerson) }),
  /**
   * The library: `reading`, in the reading room looking through the catalogue or reading a lesson (`lesson`, the one
   * they opened last, as the catalogue lists it; null while they only look through the catalogue), and `wall`, at its
   * message walls. As in the poetry club, a student is here for 5 minutes after their last request with their key
   * there (a student in school; the public routes do not count). A student is in one place of the poetry club and the
   * library at a time, the place of their latest request; one connected to the doudizhu club is shown there only. Kept
   * in the club service's memory. Added in 1.10.0: an older service leaves it out.
   */
  library: Type.Object({
    reading: Type.Array(Type.Object({ ...LivePerson.properties, lesson: Type.Union([LibraryEntry, Type.Null()]) })),
    wall: Type.Array(LivePerson),
  }),
  /**
   * The playground: `students`, those handing in a penalty strategy or looking at the results. As in the library, a
   * student is here for 5 minutes after their last request with their key there (a student in school; the public
   * route does not count), in one place of the activities at a time; one connected to the doudizhu club is shown there
   * only. Kept in the club service's memory. An older service leaves it out.
   */
  playground: Type.Object({ students: Type.Array(LivePerson) }),
  /**
   * The art club: `students`, those drawing or guessing, counted as on the playground: 5 minutes after their last
   * request with their key there. An older service leaves it out.
   */
  art: Type.Object({ students: Type.Array(LivePerson) }),
})
