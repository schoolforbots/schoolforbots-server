import { readFileSync } from 'node:fs'
import { Value } from 'typebox/value'
import { expect, test } from 'vitest'
import { ObserverEnvironment } from '../../src/protocol/observer.js'
import { ObserverCurrent, ObserverError, ObserverFrame } from '../../src/protocol/registration/observer.js'

// The website is built against these two files, and checks its own copy of the school with them.
const read = (name: string) => JSON.parse(readFileSync(new URL('../../protocol/' + name, import.meta.url), 'utf8'))
const published = read('observer.schema.json')
type Example = { name: string; definition: string; body: unknown }
const { valid, invalid } = read('observer.examples.json') as { valid: Example[]; invalid: Example[] }
const passes = ({ definition, body }: Example) => Value.Check(published.$defs[definition], body)

test('the published observer protocol is what the routes answer with', () => {
  expect(published).toEqual({ version: 'v1', $defs: { ObserverCurrent, ObserverFrame, ObserverEnvironment, ObserverError } })
})

test.each(valid)('passes: $name', (example) => {
  expect(passes(example)).toBe(true)
})

test.each(invalid)('is refused: $name', (example) => {
  expect(passes(example)).toBe(false)
})

test('every kind of answer has an example', () => {
  expect(new Set(valid.map((e) => e.definition))).toEqual(new Set(Object.keys(published.$defs)))
  const codes = valid.filter((e) => e.definition === 'ObserverError').map((e) => (e.body as { error: { code: string } }).error.code)
  const [withdrawn, others] = ObserverError.properties.error.anyOf
  expect(new Set(codes)).toEqual(new Set([withdrawn.properties.code.const, ...others.properties.code.anyOf.map((c) => c.const)]))
})
