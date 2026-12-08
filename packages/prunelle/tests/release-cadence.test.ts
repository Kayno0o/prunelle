import { describe, expect, test } from 'bun:test'
import { lastMinorTag, minorRefusal } from '../../../scripts/release-cadence'

describe('#511 prunelle ships at most one minor every two weeks', () => {
  const last = { tag: 'v0.11.0', date: new Date('2026-12-07T10:00:00Z') }

  test('refuses a minor 13 days after the last one, naming the day the next one can ship and the override', () => {
    expect(minorRefusal(last, new Date('2026-12-20T10:00:00Z'))).toBe('prunelle ships at most one minor every two weeks: v0.11.0 was tagged on 2026-12-07, so the next minor can ship from 2026-12-21. Batch the breaking changes until then, or set PRUNELLE_EARLY_MINOR=<why> for one that cannot wait.')
  })

  test('allows a minor 14 days after the last one, and the first one', () => {
    expect(minorRefusal(last, new Date('2026-12-21T10:00:00Z'))).toBeUndefined()
    expect(minorRefusal(undefined, new Date('2026-12-08T10:00:00Z'))).toBeUndefined()
  })

  test('the last minor is the newest tag ending in .0, patches skipped', () => {
    expect(lastMinorTag(['v0.11.1 2026-12-09T08:00:00+01:00', 'v0.11.0 2026-12-07T10:00:00+01:00', 'v0.10.1 2026-12-04T09:00:00+01:00', 'v0.10.0 2026-12-04T08:00:00+01:00'])).toEqual({ tag: 'v0.11.0', date: new Date('2026-12-07T10:00:00+01:00') })
    expect(lastMinorTag(['v0.1.3 2026-11-01T08:00:00+01:00'])).toBeUndefined()
  })
})
