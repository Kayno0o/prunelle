// Chromium regression tests for Issue #68 (v0.5.3): `testBrowser`.

import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-v053-browser-')

describe('Issue #68: testBrowser fixes', () => {
  it('testBrowser ignores media(...) islands on load, exposes live page.url, and closes context on open failure', async () => {
    const root = fixtures.makeApp({
      'src/components/DesktopOnly.tsx': `
        import { signal } from 'prunelle'
        export const hydrate = 'media((min-width: 99999px))'
        export function DesktopOnly() {
          const n = signal(0)
          return <button id="desktop-btn" type="button" onClick={() => n.value++}>{n.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import { DesktopOnly } from '../components/DesktopOnly'
        export default function Home() {
          return <main><h1>Media Test</h1><DesktopOnly /><a id="next-link" href="/next">Next</a></main>
        }
      `,
      'src/routes/next.tsx': 'export default function Next() { return <main><h1 id="next-heading">Next Page</h1></main> }\n',
    }, { prefix: 'prunelle-v053-browser-', linkWorkspace: true })

    const browser = await testBrowser({ root, timeout: 4000 })
    try {
      // Does not time out waiting for a non-matching media(...) island to hydrate
      const page = await browser.open('/')
      try {
        expect(page.url).toBe(`${browser.origin}/`)
        await page.click('#next-link')
        await page.waitFor('#next-heading')
        // Live getter reflects the new URL after navigation
        expect(page.url).toBe(`${browser.origin}/next`)
        expect(page.errors).toEqual([])
      }
      finally {
        await page.close()
      }

      // Navigation failure closes context cleanly without leaking
      await expect(browser.open('http://127.0.0.1:1/unreachable')).rejects.toThrow()
    }
    finally {
      await browser.close()
    }
  }, 30_000)
})
