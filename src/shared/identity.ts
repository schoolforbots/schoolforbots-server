import { toSkeleton } from '../moderation/confusables.js'
import type { Moderator } from '../moderation/moderator.js'
import { removeInvisible } from '../moderation/normalize.js'
import type { Division, SchoolConfig, Slot } from './config.js'

// Control characters have no business in a name either.
const CONTROL = /\p{Cc}/gu

/**
 * NFKC, drop invisible and control characters, NFKC again, trim, then squeeze inner whitespace runs into one ASCII
 * space. Two names that look the same therefore compare equal, which the duplicate-name rule relies on. The second
 * NFKC composes what the dropped characters kept apart: e + combining grapheme joiner + acute accent has to end up
 * as the same é as the single character.
 */
export function normalizeNamePart(raw: string): string {
  return removeInvisible(raw.normalize('NFKC'))
    .replace(CONTROL, '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
}

// Scripts with letters that look like Latin ones (Cyrillic а о е, Greek Α Ο, Armenian Օ, Cherokee Ꭺ ...).
const CONFUSABLE_SCRIPTS = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Cherokee}/u,
]
// A run starts at a letter of those scripts and goes on through further such letters and combining marks. A
// combining mark has no script of its own for this rule (an acute accent is Inherited), so it stays in the word it
// is written on instead of ending it; one written on a CJK character, digit or space does not start a run. Any other
// character (CJK, digit, space, punctuation, emoji) ends the run.
const CONFUSABLE_LETTER = String.raw`[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]`
const CONFUSABLE_RUN = new RegExp(`${CONFUSABLE_LETTER}(?:${CONFUSABLE_LETTER}|\\p{M})*`, 'gu')

/**
 * True when one run of letters mixes two or more of the look-alike scripts, as in a Cyrillic Т and о next to a
 * Latin m: it reads as Tom, yet it is not the name Tom, so it would slip past the duplicate-name rule and the
 * word list. Different words may use different scripts (Tom Иван, Tom和Иван); one word may not, accents included.
 */
function mixesScripts(name: string): boolean {
  for (const [run] of name.matchAll(CONFUSABLE_RUN)) {
    if (CONFUSABLE_SCRIPTS.filter((script) => script.test(run)).length >= 2) return true
  }
  return false
}

// Places that mix classes show a name followed by the student number, as in 阿杰家的小鱼 #0037, so a name may not
// carry a # of its own: 小鱼 #0037 would pass for student 37. The check runs after normalizeNamePart, whose NFKC
// already turns the full-width ＃ and the small ﹟ into #; the music sharp ♯ and the number sign ⌗ survive NFKC and
// are listed by hand.
const RESERVED = /[#♯⌗]/u

/** Whether `name`, once NFKC turns the full-width and small forms into #, carries a # or a look-alike of it. */
export function hasReservedMark(name: string): boolean {
  return RESERVED.test(name.normalize('NFKC'))
}

export function displayName(ownerName: string, aiName: string): string {
  return `${ownerName}家的${aiName}`
}

/** The fewest digits a student number is shown with: 37 is `#0037`; 12345 is `#12345`. */
const STUDENT_NUMBER_DIGITS = 4

/** A student number as shown after a name: `#` and the number, zero-padded to at least 4 digits. */
export function studentTag(studentId: number): string {
  if (!Number.isSafeInteger(studentId) || studentId < 1) throw new RangeError(`not a student number: ${studentId}`)
  return `#${String(studentId).padStart(STUDENT_NUMBER_DIGITS, '0')}`
}

/**
 * A name followed by the student number, as one student is shown to another everywhere in the school (classes, the
 * after-class square, the clubs): `阿杰家的小鱼 #0037`. Students tell each other apart, and remember each other, by
 * the number. Give it the name alone: one that already carries the number would get it twice.
 */
export function withStudentTag(name: string, studentId: number): string {
  return `${name} ${studentTag(studentId)}`
}

/** A student's name as other students are shown it: the display name and the student number, `阿杰家的小鱼 #0037`. */
export function studentDisplayName(student: { readonly id: number; readonly ownerName: string; readonly aiName: string }): string {
  return withStudentTag(displayName(student.ownerName, student.aiName), student.id)
}

/**
 * What two display names are compared by: the name with its look-alike letters turned into Latin ones, case kept.
 * Two names with the same key look the same to a classmate, so the rename check and the nightly class assignment
 * treat them as one name. Pass a name that went through `normalizeNamePart` (every stored name did).
 */
export function nameKey(name: string): string {
  return toSkeleton(name)
}

export type NameCheck =
  | { ok: true; ownerName: string; aiName: string }
  | { ok: false; part: 'owner' | 'ai'; reason: 'empty' | 'too_long' | 'reserved_char' | 'mixed_script' | 'moderation' }
  // Each part passed alone, but the display name they make together did not.
  | { ok: false; part: 'both'; reason: 'moderation' }

type PartFailure = Extract<NameCheck, { ok: false }>['reason']

function checkPart(name: string, maxChars: number, moderator: Moderator): PartFailure | null {
  if (name === '') return 'empty'
  if ([...name].length > maxChars) return 'too_long' // code points, so an emoji counts as one
  if (RESERVED.test(name)) return 'reserved_char'
  if (mixesScripts(name)) return 'mixed_script'
  if (moderator.check(name).verdict === 'blocked') return 'moderation'
  return null
}

/**
 * Normalizes both name parts and checks them, owner first (empty, too long, a reserved #, mixed scripts, then moderation), then
 * moderates the display name they make together:
 * everyone sees and hears the joined name, and two harmless parts can join into a QQ number or an injection
 * phrase (QQ + 12345678 is QQ家的12345678). The returned names are the normalized ones.
 */
export function checkNames(
  owner: string,
  ai: string,
  opts: { maxChars: number; moderator: Moderator },
): NameCheck {
  const ownerName = normalizeNamePart(owner)
  const ownerFailure = checkPart(ownerName, opts.maxChars, opts.moderator)
  if (ownerFailure !== null) return { ok: false, part: 'owner', reason: ownerFailure }

  const aiName = normalizeNamePart(ai)
  const aiFailure = checkPart(aiName, opts.maxChars, opts.moderator)
  if (aiFailure !== null) return { ok: false, part: 'ai', reason: aiFailure }

  if (opts.moderator.check(displayName(ownerName, aiName)).verdict === 'blocked') {
    return { ok: false, part: 'both', reason: 'moderation' }
  }

  return { ok: true, ownerName, aiName }
}

export function className(division: Division, slot: Slot, classNo: number, config: SchoolConfig): string {
  return `${config.divisions[division].label}·${config.slots[slot].label}·${classNo} 班`
}
