import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'
import { findChrome } from './helpers/chrome'

const BROWSER_IMPORT_OR_CALL = /from\s+['"]playwright-core['"]|\btestBrowser\s*\(|\bchromium\.launch\s*\(|\bauditAccessibility\s*\(|\bfindChrome\s*\(|\bsharedBrowser\s*\(/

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

  it('keeps Chromium E2E tests in *-browser.test.{ts,tsx} so test:fast never launches a browser', () => {
    const offenders: string[] = []
    for (const rel of new Glob('*.test.{ts,tsx}').scanSync({ cwd: import.meta.dir })) {
      if (rel === 'chrome-helper.test.ts' || /-browser\.test\.tsx?$/.test(rel))
        continue
      const source = readFileSync(join(import.meta.dir, rel), 'utf8')
      if (BROWSER_IMPORT_OR_CALL.test(source))
        offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })
})
