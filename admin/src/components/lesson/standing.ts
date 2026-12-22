import type { ApiError, LessonDetail, LessonQueue, SingleSlot } from '../../api.js'

// Whether the words typed into 改字 can still be saved, and if not, why. The box stays open whatever happens to the
// timetable meanwhile (see `Review`); this only decides what it says and whether 保存改动 is offered. The server checks
// all of it again when the words are sent.

/** The timetable as its reads left it: only finished reads count, one still under way changes nothing. */
export interface QueueRead {
  /** The last one read whole, kept through a failure. */
  queue: LessonQueue | undefined
  /** Why the last read failed; undefined when it did not. */
  error: ApiError | undefined
}

/**
 * One slot asked for by itself, since `read` no longer lists it: a day leaves the list when it becomes a holiday, but
 * also when an earlier holiday is taken back and the ten days end sooner. It answers for that read alone.
 */
export interface SlotLookup {
  read: QueueRead
  /** Undefined when it could not be read. */
  slot: SingleSlot | undefined
}

export type Standing = 'open' | 'unread' | 'checking' | 'past' | 'holiday' | 'locked' | 'changed'

const slotIn = (queue: LessonQueue, { date, division }: LessonDetail) =>
  queue.days.find((day) => day.date === date)?.divisions.find((slot) => slot.division === division)

/** Whether the slot of `lesson` has to be asked for by itself before `standingOf` can tell a holiday from a day moved out. */
export const needsLookup = (lesson: LessonDetail, { queue, error }: QueueRead) =>
  error === undefined && queue !== undefined && lesson.date >= queue.today && slotIn(queue, lesson) === undefined

/** Where the lesson being edited, as it was when the box opened, stands now. The first reason that holds is the one said. */
export function standingOf(lesson: LessonDetail, read: QueueRead, lookup?: SlotLookup): Standing {
  const { queue, error } = read
  if (error !== undefined || queue === undefined) return 'unread'
  if (lesson.date < queue.today) return 'past'
  let slot = slotIn(queue, lesson)
  if (slot === undefined) {
    if (lookup?.read !== read) return 'checking'
    const found = lookup.slot
    // A server from before `lessonDay` cannot say whether the day is a holiday.
    if (typeof found?.lessonDay !== 'boolean') return 'unread'
    if (lesson.date < found.schoolToday) return 'past'
    if (!found.lessonDay) return 'holiday'
    slot = found
  }
  if (slot.locked) return 'locked'
  // The school's today is left out: a day later, a lesson nobody touched can still be saved.
  const same = slot.lessonId === lesson.id && slot.version === lesson.version && slot.slotRevision === lesson.slotRevision
  return same ? 'open' : 'changed'
}

/** What the box says for each reason. `maybeSaved`: an earlier 保存改动 got no answer, so the change may be its own. */
export function standingNote(standing: Exclude<Standing, 'open'>, maybeSaved: boolean): string {
  switch (standing) {
    case 'unread':
      return '没读到最新课表，暂时不能保存。你改的字还在，可以复制。' + (maybeSaved ? '刚才那次保存有没有成功，要读到课表才知道。' : '')
    case 'checking':
      return '课表里没有这节课了，正在核对原因，暂时不能保存。你改的字还在。'
    case 'past':
      return '这节课的日期已经过了，不能再改。你改的字可以复制。'
    case 'holiday':
      return '这一天已改成放假，这节课现在不能改。你改的字可以复制。'
    case 'locked':
      return '这节课已经开课，不能再改。你改的字可以复制。'
    case 'changed':
      return maybeSaved
        ? '这节课有了新的改动，可能就是你刚才保存的。先复制你改的字，再读取最新内容核对。'
        : '这节课已经被改过，不能直接保存。先复制你改的字，再读取最新内容重新改。'
  }
}
