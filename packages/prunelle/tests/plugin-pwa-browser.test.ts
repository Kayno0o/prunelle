import { pwa } from '@prunellejs/pwa'
import { describe, expect, test } from 'bun:test'
import { chromium } from 'playwright-core'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { findChrome } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-pwa-tt-')

describe('@prunellejs/pwa — browser service worker registration', () => {
  test('registers the service worker in Chromium under the default CSP\'s Trusted Types (#352)', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return

    const dir = fixtures.makeApp({
      'src/routes/index.tsx': 'export default function Home() { return <main><h1>Home</h1></main> }\n',
    })
    const plugin = pwa({ pages: ['/'] })
    await build({ root: dir, plugins: [plugin] })
    const app = await createServer({ root: dir, plugins: [plugin] })
    const server = app.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', err => errors.push(err.message))
      page.on('console', msg => msg.type() === 'error' && errors.push(msg.text()))
      const res = await page.goto(`http://localhost:${server.port}/`)
      expect(res!.headers()['content-security-policy']).toContain('require-trusted-types-for')
      expect(await page.evaluate(async () => new URL((await navigator.serviceWorker.ready).active!.scriptURL).pathname)).toBe('/sw.js')
      expect(errors).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
      await app.dispose?.()
    }
  }, 60000)
})
