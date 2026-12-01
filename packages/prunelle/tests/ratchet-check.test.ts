import { describe, expect, test } from 'bun:test'
import { raisedEntries } from '../../../scripts/ratchet-check'

describe('ratchet-check: a ratchet only goes down (#318)', () => {
  test('reports an entry that grew or appeared, and lets one shrink or go', () => {
    const base = { functionLines: { 'a.ts::f': 200, 'b.ts::g': 180 }, files: { 'c.ts': 700 } }
    const current = { functionLines: { 'a.ts::f': 201, 'd.ts::h': 160 }, files: { 'c.ts': 650 } }
    expect(raisedEntries(base, current)).toEqual([
      { category: 'functionLines', key: 'a.ts::f', was: 200, now: 201 },
      { category: 'functionLines', key: 'd.ts::h', was: undefined, now: 160 },
    ])
  })

  test('a category missing from the base counts every entry as new', () => {
    expect(raisedEntries({}, { emptyCatches: { 'x.ts': 1 } })).toEqual([{ category: 'emptyCatches', key: 'x.ts', was: undefined, now: 1 }])
  })

  test('an unchanged ratchet raises nothing', () => {
    const same = { emptyCatches: { 'x.ts': 2 } }
    expect(raisedEntries(same, structuredClone(same))).toEqual([])
  })
})
