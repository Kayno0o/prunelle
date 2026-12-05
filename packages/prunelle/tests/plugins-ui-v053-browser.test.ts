import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { spa } from '../../plugin-spa/src/index'
import { ui } from '../../ui/src/plugin'
import { testApp } from '../src/test/index'
import { findChrome } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const fixtures = useTempFixtures('prunelle-70-spa-pru-ui-')

describe('Issue #70 — @prunellejs/spa fallback loading (browser)', () => {
  it('loads data-pru-fallback module lazily when SPA navigates onto a page with Dialog/Menu on browsers lacking command/closedBy', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `export default function Home() { return <main><h1>Home</h1><a href="/modal">Modal</a></main> }`,
      'src/routes/modal.tsx': `
        import { Dialog } from ${JSON.stringify(UI_ENTRY)}
        export default function ModalPage() {
          return <main><h1>Modal</h1><Dialog id="m1" title="Hi" triggerLabel="Open"><p>Body</p></Dialog></main>
        }
      `,
    })
    const app = await testApp({ root: dir, plugins: [ui({ grammar: false }), spa()] })
    const homeHtml = await (await app.get('/')).text()
    const modalHtml = await (await app.get('/modal')).text()

    expect(homeHtml).not.toContain('data-pru-fallback')
    expect(modalHtml).toMatch(/data-pru-fallback="\/_pru\/pru-fallback-[0-9a-f]{8}\.js"/)

    // Verify the compiled spa client bundle contains the data-pru-fallback loader logic
    const jsAssets = await Promise.all(
      app.manifest!.assets
        .filter(f => f.endsWith('.js'))
        .map(async f => await (await app.get(`/_pru/${f}`)).text()),
    )
    const allJs = jsAssets.join('\n')
    expect(allJs).toContain('data-pru-fallback')
    expect(allJs).toContain('pruFallback')

    // End-to-end Chromium verification: navigate from / (no Dialog) -> /modal (Dialog) with simulated missing command/closedBy under strict CSP
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const server = app.app.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const problems: string[] = []
      const fetched: string[] = []
      page.on('pageerror', err => problems.push(err.message))
      page.on('console', msg => msg.type() === 'error' && !msg.text().includes('status of 404') && problems.push(msg.text()))
      page.on('request', req => fetched.push(new URL(req.url()).pathname))
      await page.addInitScript(() => {
        delete (HTMLButtonElement.prototype as { command?: unknown }).command
        delete (HTMLDialogElement.prototype as { closedBy?: unknown }).closedBy
        addEventListener('click', e => (e.target as Element).closest?.('[commandfor]') && e.preventDefault(), true)
      })
      await page.goto(`http://localhost:${server.port}/`)
      expect(fetched.some(p => p.includes('pru-fallback-'))).toBe(false)

      await page.click('a[href="/modal"]')
      await page.waitForSelector('[data-ui="dialog-root"] [data-part="trigger"]')
      await page.waitForFunction(() => performance.getEntriesByType('resource').some(e => e.name.includes('pru-fallback-')), undefined, { timeout: 3000 })

      await page.click('[data-ui="dialog-root"] [data-part="trigger"]')
      expect(await page.locator('#m1').evaluate(el => (el as HTMLDialogElement).open)).toBe(true)
      await page.click('#m1 [data-part="close"]')
      expect(await page.locator('#m1').evaluate(el => (el as HTMLDialogElement).open)).toBe(false)
      expect(problems).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  })
})
