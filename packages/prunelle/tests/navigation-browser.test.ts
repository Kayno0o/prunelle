import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-navigation-browser-'))
const hits = globalThis as { __navHits?: { path: string, purpose: string | null }[] }
let browser: BrowserTest

function write(file: string, text: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}

beforeAll(async () => {
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  // Hover prefetch is the 'moderate' opt-in since #130: the default waits for the press.
  write('prunelle.config.ts', `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ navigation: { prefetch: 'moderate' } })`)
  // Notes what the page change did: a view transition on arrival, in the storage the next test reads.
  write('public/probe.js', `addEventListener('pagereveal', e => sessionStorage.setItem('vt:' + location.pathname, e.viewTransition ? 'yes' : 'no'))`)
  write('src/components/Side.tsx', `
    export function Side({ key2 }: { key2: string }) {
      const rows = Array.from({ length: 60 }, (_, i) => i)
      return <ul id="side" data-pru-keep-scroll={'side'} style="height:120px;overflow:auto;margin:0">{rows.map(i => <li style="height:30px"><a href={'/' + key2 + '?n=' + i}>row {i}</a></li>)}</ul>
    }
  `)
  const page = (name: string, other: string) => `
    import { Head } from 'prunelle'
    import { Side } from '../components/Side'
    export default function Page() {
      return (
        <main>
          <Head><script src="/probe.js"></script></Head>
          <Side key2="${other}" />
          <h1 id="name">${name}</h1>
          <a id="go" href="/${other}">go</a>
          <a id="target" href="/target">target</a>
          <a id="secret" href="/secret" data-pru-no-prefetch>secret</a>
          <a id="elsewhere" href="https://example.com/">elsewhere</a>
        </main>
      )
    }
  `
  write('src/routes/index.tsx', page('one', 'two'))
  write('src/routes/two.tsx', page('two', ''))
  for (const name of ['target', 'secret']) {
    write(`src/routes/${name}.tsx`, `
      import type { RequestContext } from 'prunelle/server'
      export function load(ctx: RequestContext) {
        const g = globalThis as { __navHits?: { path: string, purpose: string | null }[] }
        ;(g.__navHits ??= []).push({ path: ctx.url.pathname, purpose: ctx.request.headers.get('sec-purpose') })
        return {}
      }
      export default function P() { return <p>${name}</p> }
    `)
  }
  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
})

const top = (): number => document.querySelector('#side')!.scrollTop
const scrollTo = (n: number) => `document.querySelector('#side').scrollTop = ${n}`

// The offset is restored by a script after the panel, so a page counts as shown once its HTML is parsed, not when its heading appears: on a loaded machine the two are far apart (#512).
describe('a marked panel keeps its scroll across page loads (#3639)', () => {
  it('restores the offset on the next page, per history entry on back and forward, and starts at the top without a stored one', async () => {
    const page = await browser.open('/')
    await page.evaluate(scrollTo(300))
    expect(await page.evaluate(top)).toBe(300)
    await page.click('#go')
    await page.waitFor(() => document.readyState !== 'loading' && document.querySelector('#name')?.textContent === 'two')
    expect(await page.evaluate(top)).toBe(300)

    await page.evaluate(scrollTo(540))
    // Deferred, so the evaluate answers before the navigation destroys its context.
    await page.evaluate('setTimeout(() => history.back(), 0)')
    await page.waitFor(() => document.readyState !== 'loading' && document.querySelector('#name')?.textContent === 'one')
    expect(await page.evaluate(top)).toBe(300)
    await page.evaluate('setTimeout(() => history.forward(), 0)')
    await page.waitFor(() => document.readyState !== 'loading' && document.querySelector('#name')?.textContent === 'two')
    expect(await page.evaluate(top)).toBe(540)
    expect(page.errors).toEqual([])
    await page.close()

    const fresh = await browser.open('/two')
    expect(await fresh.evaluate(top)).toBe(0)
    expect(fresh.errors).toEqual([])
    await fresh.close()
  })

  it('still renders when sessionStorage throws', async () => {
    const page = await browser.open('/')
    await page.evaluate(`Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('blocked') } })`)
    await page.evaluate(scrollTo(120))
    await page.click('#go')
    await page.waitFor(() => document.readyState !== 'loading' && document.querySelector('#name')?.textContent === 'two')
    expect(await page.evaluate(top)).toBe(120)
    await page.close()
  })
})

describe('plain page changes: view transition and prefetch on hover when opted in (#3641, #130)', () => {
  // Each page records its own reveal: the first page's must land before the click, or the browser skips the transition, and the second page's is the one read.
  it('runs a view transition on a page change, and none for a visitor asking for less motion', async () => {
    const page = await browser.open('/')
    await page.waitFor(() => sessionStorage.getItem('vt:/') !== null)
    await page.click('#go')
    await page.waitFor(() => sessionStorage.getItem('vt:/two') !== null)
    expect(await page.evaluate(() => sessionStorage.getItem('vt:/two'))).toBe('yes')
    await page.close()

    const still = await browser.open('/', { reducedMotion: true })
    await still.waitFor(() => sessionStorage.getItem('vt:/') !== null)
    await still.click('#go')
    await still.waitFor(() => sessionStorage.getItem('vt:/two') !== null)
    expect(await still.evaluate(() => sessionStorage.getItem('vt:/two'))).toBe('no')
    await still.close()
  })

  it('fetches a hovered same-origin link before the click, and never a marked or cross-origin one', async () => {
    hits.__navHits = []
    const page = await browser.open('/')
    await page.hover('#secret')
    await page.hover('#elsewhere')
    await page.hover('#target')
    await page.waitFor(() => true)
    const started = Date.now()
    while (!(hits.__navHits ?? []).some(hit => hit.path === '/target') && Date.now() - started < 5000)
      await Bun.sleep(50)
    const seen = hits.__navHits ?? []
    expect(seen.find(hit => hit.path === '/target')?.purpose).toContain('prefetch')
    expect(seen.some(hit => hit.path === '/secret')).toBe(false)
    expect(page.errors).toEqual([])
    await page.close()
  })
})
