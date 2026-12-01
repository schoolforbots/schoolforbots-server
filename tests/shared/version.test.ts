import { describe, expect, test } from 'vitest'
import { compareVersions } from '../../src/shared/version.js'

describe('compareVersions', () => {
  test('orders by number, part by part, the odd ones last', () => {
    const versions = ['0.10.0', 'dev', '0.4.0', '1.0', 'v0.9.1', '0.8.0', '0.8.0-beta', '0.4', '1.0.0.1']
    expect([...versions].sort(compareVersions)).toEqual(['0.4.0', '0.4', '0.8.0-beta', '0.8.0', 'v0.9.1', '0.10.0', '1.0', '1.0.0.1', 'dev'])
    expect(compareVersions('0.4', '0.4.0')).toBe(0)
    expect(compareVersions('0.10.0', '0.4.0')).toBe(1)
    expect(compareVersions('abc', 'abd')).toBe(-1)
  })
})
