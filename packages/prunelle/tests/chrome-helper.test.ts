import { describe, expect, it } from 'bun:test'
import { findChrome } from './helpers/chrome'

describe('findChrome (#318)', () => {
  it('returns undefined outside CI when no browser is installed, so a browser test can skip', () => {
    expect(findChrome({}, [])).toBeUndefined()
  })

  it('throws in CI when no browser is installed, so a browser test fails instead of passing green', () => {
    expect(() => findChrome({ CI: 'true' }, [])).toThrow(/no Chrome or Chromium/)
  })

  it('returns the first candidate that exists, in CI or not', () => {
    expect(findChrome({ CI: 'true' }, [undefined, '', '/nope/chrome', import.meta.path])).toBe(import.meta.path)
  })
})
