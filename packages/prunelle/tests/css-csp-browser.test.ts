import { describe, expect, it } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { findChrome } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-css-csp-browser-')

describe('static export carries per-page CSP meta tags in Chromium (#37)', () => {
  it('loads static export island, inline-style, and plain pages in Chromium with zero CSP violations', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return

    const staticDir = fixtures.makeApp({
      'src/styles/app.css': 'body{font-family:sans-serif}\n',
      'src/components/Counter.tsx': `
        import { signal } from 'prunelle'
        export function Counter() {
          const count = signal(0)
          return <button id="inc" type="button" onClick={() => count.value++}>count:{count.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import '../styles/app.css'
        import { Counter } from '../components/Counter'
        export const prerender = true
        export default function IslandPage() {
          return <main><h1>Island</h1><Counter /></main>
        }
      `,
      'src/routes/styled.tsx': `
        export const prerender = true
        export default function StyledPage() {
          return <main><style>{'#swatch{color:rgb(10, 20, 30)}'}</style><p id="swatch">Styled only</p></main>
        }
      `,
      'src/routes/plain.tsx': `
        export const prerender = true
        export default function PlainPage() {
          return <main><p id="plain">Zero JS, zero inline style</p></main>
        }
      `,
      'src/routes/_404.tsx': `
        export default function NotFound() {
          return <main><style>{'.nf{color:crimson}'}</style><h1 class="nf">Not found</h1></main>
        }
      `,
    }, { prefix: 'prunelle-static-csp-', linkWorkspace: true })

    await build({ root: staticDir, static: true })

    // Real Chromium load of the static export: island page, inline-style page, and plain 0-JS page all load with zero CSP violations.
    const distRoot = join(staticDir, 'dist')
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname === '/favicon.ico')
          return new Response(null, { status: 204 })
        const direct = join(distRoot, pathname.slice(1))
        const full = pathname === '/'
          ? join(distRoot, 'index.html')
          : existsSync(direct) && statSync(direct).isFile()
            ? direct
            : join(distRoot, pathname.slice(1), 'index.html')
        if (!existsSync(full) || !statSync(full).isFile())
          return new Response(Bun.file(join(distRoot, '404.html')), { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } })
        return new Response(Bun.file(full), { headers: { 'content-security-policy': "frame-ancestors 'self'" } })
      },
    })
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const origin = `http://127.0.0.1:${server.port}`
      for (const path of ['/', '/styled', '/plain']) {
        const context = await browser.newContext()
        const page = await context.newPage()
        const problems: string[] = []
        page.on('pageerror', err => problems.push(`pageerror: ${err.message}`))
        page.on('console', (msg) => {
          if (msg.type() === 'error' || msg.type() === 'warning')
            problems.push(`${msg.type()}: ${msg.text()}`)
        })
        await page.addInitScript(() => {
          document.addEventListener('securitypolicyviolation', (e) => {
            console.error(`CSP violation: ${e.violatedDirective} blocked ${e.blockedURI}`)
          })
        })
        await page.goto(`${origin}${path}`, { waitUntil: 'load', timeout: 10_000 })
        if (path === '/') {
          await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as HTMLElement & { _d?: unknown })._d !== undefined), undefined, { timeout: 10_000 })
          await page.click('#inc')
          expect(await page.locator('#inc').innerText()).toBe('count:1')
        }
        if (path === '/styled') {
          const color = await page.evaluate(() => getComputedStyle(document.querySelector('#swatch')!).color)
          expect(color).toBe('rgb(10, 20, 30)')
        }
        expect(problems, path).toEqual([])
        await context.close()
      }
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})

describe('the default CSP turns on Trusted Types (#352)', () => {
  async function trustedTypesApp(): Promise<string> {
    const dir = fixtures.makeApp({
      'src/components/Writer.tsx': `
        import { signal } from 'prunelle'
        export function Writer() {
          const html = signal('<i>server</i>')
          const shown = signal(false)
          const direct = signal('')
          const write = () => {
            try {
              document.getElementById('sink')!.innerHTML = '<b>direct</b>'
              direct.value = 'written'
            }
            catch {
              direct.value = 'refused'
            }
          }
          return (
            <div>
              <button id="set" type="button" onClick={() => { html.value = '<b id="bold">bold</b>'; shown.value = true }}>set</button>
              <div id="target" innerHTML={html.value} />
              {shown.value && <ul id="list"><li>made in the browser</li></ul>}
              {shown.value && <svg id="svg" viewBox="0 0 4 4"><circle r="2" /></svg>}
              <button id="direct" type="button" onClick={write}>direct</button>
              <p id="sink" />
              <p id="result">{direct.value}</p>
            </div>
          )
        }
      `,
      'src/routes/index.tsx': `
        import { Writer } from '../components/Writer'
        export default function Home() { return <main><Writer /></main> }
      `,
    }, { prefix: 'prunelle-trusted-types-', linkWorkspace: true })
    await build({ root: dir, minify: true, prerender: false })
    return dir
  }

  async function visit(dir: string, chromePath: string, security?: { trustedTypes: false }) {
    const app = await createServer({ root: dir, ...security === undefined ? {} : { security } })
    const server = app.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', err => errors.push(err.message))
      const res = await page.goto(`http://localhost:${server.port}/`)
      await page.click('#set')
      await page.waitForSelector('#svg circle', { state: 'attached' })
      await page.click('#direct')
      await page.waitForFunction(() => document.getElementById('result')?.textContent !== '')
      return {
        csp: res!.headers()['content-security-policy'] ?? '',
        page: await page.evaluate(() => ({
          bold: document.getElementById('bold')?.textContent,
          list: document.querySelector('#list li')?.textContent,
          svg: document.querySelector('#svg circle')?.namespaceURI,
          direct: document.getElementById('result')?.textContent,
        })),
        errors,
      }
    }
    finally {
      await browser.close()
      server.stop(true)
      await app.dispose?.()
    }
  }

  it('lets prunelle write the HTML an island renders and refuses a string the app writes itself', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const seen = await visit(await trustedTypesApp(), chromePath)
    expect(seen.csp).toContain('require-trusted-types-for \'script\'')
    expect(seen.csp).toContain('trusted-types prunelle \'allow-duplicates\'')
    expect(seen.page).toEqual({ bold: 'bold', list: 'made in the browser', svg: 'http://www.w3.org/2000/svg', direct: 'refused' })
    expect(seen.errors).toEqual([])
  }, 60000)

  it('swaps a region of @prunellejs/spa under it', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const root = join(import.meta.dir, '../../../bench-app')
    await build({ root, minify: true })
    const app = await createServer({ root })
    const server = app.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', err => errors.push(err.message))
      page.on('console', msg => msg.type() === 'error' && errors.push(msg.text()))
      const res = await page.goto(`http://localhost:${server.port}/regions`)
      expect(res!.headers()['content-security-policy']).toContain('require-trusted-types-for')
      expect(await page.locator('.product').count()).toBeGreaterThan(0)
      await page.fill('input[name="tag"]', 'no-such-tag')
      await page.waitForFunction(() => document.querySelectorAll('.product').length === 0)
      expect({ url: new URL(page.url()).search, errors }).toEqual({ url: '?tag=no-such-tag', errors: [] })

      // A proxy that drops the region header gets the whole page, which the client parses to cut the region out.
      await page.route(url => url.pathname === '/regions', route => route.continue({ headers: Object.fromEntries(Object.entries(route.request().headers()).filter(([name]) => name !== 'x-pru-region')) }))
      await page.fill('input[name="tag"]', '')
      await page.waitForFunction(() => document.querySelectorAll('.product').length > 0)
      expect(errors).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
      await app.dispose?.()
    }
  }, 60000)

  it('lets the app write strings itself with security.trustedTypes: false', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const seen = await visit(await trustedTypesApp(), chromePath, { trustedTypes: false })
    expect(seen.csp).not.toContain('trusted-types')
    expect(seen.page.direct).toBe('written')
  }, 60000)
})
