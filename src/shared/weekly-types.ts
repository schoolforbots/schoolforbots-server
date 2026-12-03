import type { Division, SchoolConfig } from './config.js'

// The weekly review's numbers and suggestions, as the review stores them (`weekly_reviews`, see schema.ts). They are
// made in src/weekly/; they are here so the database's types need nothing from it.

export interface WeeklyStats {
  weekStart: string
  callOn: {
    rate: number
    byDivision: Record<Division, { called: number; answered: number }>
    /** `type` and `version` null: not known (a session before the plugin was noted). */
    byPlugin: { type: string | null; version: string | null; called: number; answered: number }[]
  }
  questions: { total: number; segmentsWithAnswer: number; segmentsWithout: number }
  /** `type` and `version` null: not known, as in `callOn.byPlugin`. */
  reconnects: { type: string | null; version: string | null; count: number }[]
  lessons: { studyHallsForUnreviewed: number; edits: number; segmentRewrites: number; lessonRewrites: number }
  teacher: { llmFailures: number; fallbacks: number; blockedLines: number; refusals: number }
  moderation: {
    byDay: { date: string; sensitive: number; injection: number; privacy: number; secondLayer: number }[]
    topRules: { rule: string; kind: 'word' | 'pattern'; count: number }[]
    falsePositiveMarks: string[]
    secondLayerChat: { messageId: number; text: string; at: string }[]
  }
  students: { newcomers: number; cameBackForSecond: number; dropped: number; suspended: number; expelled: number }
  /** `attendees`: the students who came to class in the week; `perAttendee` is 0 when none did. */
  cost: { byPurpose: Record<keyof SchoolConfig['llm']['purposes'], number>; perAttendee: number; attendees: number }
}

/**
 * The numbers as a review stores them. The lines the second layer stopped are kept by id only: a review is kept for
 * good, a line only as long as the messages are, so a line purged since is no longer shown with the review.
 */
export type StoredStats = Omit<WeeklyStats, 'moderation'> & {
  moderation: Omit<WeeklyStats['moderation'], 'secondLayerChat'> & { secondLayerChat: number[] }
}

export interface WeeklySuggestions {
  removeRules: { kind: 'word' | 'pattern'; value: string; examples: number[] }[]
  directions: string[]
}

/** The suggestions as stored with a review: an item is null when its model task failed. */
export type StoredSuggestions = { [K in keyof WeeklySuggestions]: WeeklySuggestions[K] | null } & {
  /** Why an item is null, as the page says it; null for an item that was made. */
  failures: Record<keyof WeeklySuggestions, string | null>
}
