// The order of plugin versions: by number, part by part, so 0.10.0 comes after 0.4.0 (as text it would come before).

/** A version's numbers (`0.10.2` → [0, 10, 2], a leading `v` allowed) and what follows them; null for no number first. */
function parse(version: string): { numbers: number[]; rest: string } | null {
  const m = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(version.trim())
  if (m === null) return null
  return { numbers: (m[1] ?? '0').split('.').map(Number), rest: m[2] ?? '' }
}

/**
 * Orders versions from the oldest: by their numbers (a missing part counts as 0), then one with something after the
 * numbers (`0.8.0-beta`) before the plain one, then by that text. A version with no number first comes after all the
 * others, by its text.
 */
export function compareVersions(a: string, b: string): number {
  const x = parse(a)
  const y = parse(b)
  if (x === null || y === null) {
    if (x !== y) return x === null ? 1 : -1
    return a < b ? -1 : a > b ? 1 : 0
  }
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const d = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  if (x.rest === y.rest) return 0
  if (x.rest === '' || y.rest === '') return x.rest === '' ? 1 : -1
  return x.rest < y.rest ? -1 : 1
}
