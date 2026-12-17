import type { Page as PlaywrightPage } from 'playwright-core'
import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { testBrowser, waitForIslands } from '../src/test/index'

const PRUNELLE_PKG_DIR = resolve(dirname(import.meta.path), '..')
const dir = mkdtempSync(join(tmpdir(), 'prunelle-581-591-'))
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })

  writeFileSync(join(dir, 'src/components/Counter.tsx'), `
    import { signal } from 'prunelle'
    export function Counter() {
      const count = signal(0)
      return <button id="counter" type="button" onClick={() => count.value++}>Count: {count.value}</button>
    }
  `)

  writeFileSync(join(dir, 'src/components/DeferredButton.tsx'), `
    import { signal } from 'prunelle'
    export function DeferredButton() {
      const clicks = signal(0)
      return <button id="deferred-btn" type="button" onClick={() => clicks.value++}>Deferred: {clicks.value}</button>
    }
  `)

  writeFileSync(join(dir, 'src/components/FormAndFetch.tsx'), `
    import { signal } from 'prunelle'
    export function FormAndFetch() {
      const name = signal('')
      const apiResult = signal('idle')
      const fileName = signal('none')
      const loadApi = async () => {
        const res = await fetch('/api/echo')
        const data = await res.json() as { source: string }
        apiResult.value = data.source
      }
      return (
        <div>
          <label for="visitor-name">Visitor name</label>
          <input id="visitor-name" type="text" value={name.value} onInput={(e: Event) => { name.value = (e.target as HTMLInputElement).value }} />
          <output id="visitor-out">{name.value}</output>
          <button type="button" onClick={loadApi}>Fetch Echo</button>
          <output id="api-out">{apiResult.value}</output>
          <label for="upload-file">Upload file</label>
          <input
            id="upload-file"
            type="file"
            onChange={(e: Event) => {
              const files = (e.target as HTMLInputElement).files
              fileName.value = files && files.length > 0 ? files[0]!.name : 'none'
            }}
          />
          <output id="file-out">{fileName.value}</output>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/api/echo.ts'), `
    export function GET() {
      return Response.json({ source: 'real' })
    }
  `)

  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { Head } from 'prunelle'
    import { Counter } from '../components/Counter'
    import { DeferredButton } from '../components/DeferredButton'
    import { FormAndFetch } from '../components/FormAndFetch'
    export default function Home() {
      return (
        <main>
          <Head><title>Home 581 591</title></Head>
          <h1>Home</h1>
          <a href="/second">Go to second</a>
          <div id="eager-wrap"><Counter /></div>
          <div id="deferred-wrap"><DeferredButton $hydrate="interaction" /></div>
          <FormAndFetch />
          <div style="height: 2000px">Tall spacer</div>
        </main>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/second.tsx'), `
    import { Head } from 'prunelle'
    import { Counter } from '../components/Counter'
    export default function Second() {
      return (
        <main>
          <Head><title>Second Page</title></Head>
          <h1>Second</h1>
          <Counter />
        </main>
      )
    }
  `)

  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('Public data-hydrated attribute and waitForIslands (#591)', () => {
  it('sets data-hydrated="" on hydrated <pru-island> and leaves deferred islands unmarked until triggered', async () => {
    const page = await browser.open('/')
    const state = await page.evaluate(() => {
      const eager = document.querySelector('#eager-wrap pru-island')
      const deferred = document.querySelector('#deferred-wrap pru-island')
      return {
        eagerHas: eager?.hasAttribute('data-hydrated') ?? false,
        eagerVal: eager?.getAttribute('data-hydrated'),
        deferredHas: deferred?.hasAttribute('data-hydrated') ?? false,
      }
    })
    expect(state).toEqual({ eagerHas: true, eagerVal: '', deferredHas: false })

    // Triggering the deferred interaction island hydrates it and sets data-hydrated="".
    await page.click('#deferred-btn')
    await page.waitFor(() => document.querySelector('#deferred-wrap pru-island')?.hasAttribute('data-hydrated'))
    expect(await page.evaluate(() => document.querySelector('#deferred-wrap pru-island')?.getAttribute('data-hydrated'))).toBe('')
    expect(await page.text('#deferred-btn')).toBe('Deferred: 1')

    await waitForIslands(page.raw)
    await waitForIslands(page)
    // Compile-time check: real playwright-core Page is assignable to waitForIslands().
    const acceptRealPlaywrightPage = async (pwPage: PlaywrightPage) => {
      await waitForIslands(pwPage, { timeout: 5000 })
    }
    expect(typeof acceptRealPlaywrightPage).toBe('function')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('removes data-hydrated on custom-element disconnect while keeping it across a synchronous DOM move', async () => {
    const dynamicBrowser = await testBrowser({ root: dir, dev: true })
    try {
      const page = await dynamicBrowser.open('/')
      const lifecycle = await page.evaluate(async () => {
        const eager = document.querySelector('#eager-wrap pru-island')!
        const before = eager.hasAttribute('data-hydrated')
        document.body.appendChild(eager)
        await Promise.resolve()
        const afterMove = eager.hasAttribute('data-hydrated')
        eager.remove()
        await Promise.resolve()
        await Promise.resolve()
        const afterRemove = eager.hasAttribute('data-hydrated')
        return { before, afterMove, afterRemove }
      })
      expect(lifecycle).toEqual({ before: true, afterMove: true, afterRemove: false })
      expect(page.errors).toEqual([])
    }
    finally {
      await dynamicBrowser.close()
    }
  }, 30_000)
})

describe('BrowserPage.screenshot() (#581)', () => {
  it('returns a valid PNG Buffer and supports writing a fullPage screenshot to path', async () => {
    const page = await browser.open('/', { viewport: { width: 400, height: 300 } })
    const viewportPng = await page.screenshot()
    expect(Buffer.isBuffer(viewportPng)).toBe(true)
    expect(viewportPng[0]).toBe(0x89)
    expect(viewportPng[1]).toBe(0x50)
    expect(viewportPng[2]).toBe(0x4E)
    expect(viewportPng[3]).toBe(0x47)

    const outPath = join(dir, 'full-page.png')
    const fullPng = await page.screenshot({ path: outPath, fullPage: true })
    expect(existsSync(outPath)).toBe(true)
    const diskBytes = readFileSync(outPath)
    expect(diskBytes.equals(fullPng)).toBe(true)
    // PNG IHDR height is a 4-byte big-endian uint at offset 20.
    const viewportHeight = viewportPng.readUInt32BE(20)
    const fullHeight = fullPng.readUInt32BE(20)
    expect(viewportHeight).toBe(300)
    expect(fullHeight).toBeGreaterThan(2000)
    expect(page.errors).toEqual([])
  }, 30_000)
})

describe('BrowserPage Playwright helpers and raw escape hatch (#591)', () => {
  it('supports locator, getByRole, getByLabel, getByText, and setInputFiles', async () => {
    const page = await browser.open('/')

    await page.getByLabel('Visitor name').fill('Ada')
    expect(await page.locator('#visitor-out').innerText()).toBe('Ada')

    const counterBtn = page.getByRole('button', { name: /Count:/ })
    await counterBtn.click()
    expect(await page.getByText('Count: 1').isVisible()).toBe(true)

    await page.setInputFiles('#upload-file', {
      name: 'hello.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello world'),
    })
    await page.waitFor(() => document.getElementById('file-out')?.textContent === 'hello.txt')
    expect(await page.text('#file-out')).toBe('hello.txt')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('supports route() network interception and waitForResponse()', async () => {
    const page = await browser.open('/')
    await page.route('**/api/echo', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { source: 'intercepted' },
      })
    })

    const responsePromise = page.waitForResponse(res => res.url().endsWith('/api/echo'))
    await page.getByRole('button', { name: 'Fetch Echo' }).click()
    const response = await responsePromise
    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ source: 'intercepted' })
    await page.waitFor(() => document.getElementById('api-out')?.textContent === 'intercepted')
    expect(await page.text('#api-out')).toBe('intercepted')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('supports goBack(), goForward(), and page.raw escape hatch', async () => {
    const page = await browser.open('/')
    expect(await page.raw.title()).toBe('Home 581 591')

    await page.getByRole('link', { name: 'Go to second' }).click()
    await page.raw.waitForURL('**/second')
    await waitForIslands(page.raw)
    expect(page.url).toEndWith('/second')
    expect(await page.raw.title()).toBe('Second Page')

    await page.goBack()
    expect(page.url).toEndWith('/')
    await page.click('#counter')
    expect(await page.text('#counter')).toBe('Count: 1')

    await page.goForward()
    expect(page.url).toEndWith('/second')
    await page.click('#counter')
    expect(await page.text('#counter')).toBe('Count: 1')

    await page.raw.setViewportSize({ width: 500, height: 400 })
    expect(await page.evaluate(() => [innerWidth, innerHeight])).toEqual([500, 400])
    expect(page.errors).toEqual([])
  }, 30_000)

  it('typechecks an app using testBrowser, waitForIslands, and BrowserPage helpers without playwright-core installed (#445, #581, #591)', () => {
    const isolated = mkdtempSync(join(tmpdir(), 'prunelle-445-591-'))
    try {
      const installed = join(isolated, 'node_modules/prunelle')
      mkdirSync(join(isolated, 'node_modules/@types'), { recursive: true })
      cpSync(join(PRUNELLE_PKG_DIR, 'src'), join(installed, 'src'), { recursive: true })
      cpSync(join(PRUNELLE_PKG_DIR, 'package.json'), join(installed, 'package.json'))
      for (const dep of ['oxc-parser', '@kaynooo'])
        symlinkSync(realpathSync(join(PRUNELLE_PKG_DIR, 'node_modules', dep)), join(isolated, 'node_modules', dep), 'dir')
      symlinkSync(realpathSync(join(PRUNELLE_PKG_DIR, '../../node_modules/@types/bun')), join(isolated, 'node_modules/@types/bun'), 'dir')
      writeFileSync(join(isolated, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
          module: 'preserve',
          moduleResolution: 'bundler',
          target: 'esnext',
          skipLibCheck: true,
          types: ['bun'],
        },
        files: ['app.test.ts'],
      }))
      writeFileSync(join(isolated, 'app.test.ts'), `
        import type { BrowserLocator, BrowserPage, RawBrowserPage } from 'prunelle/test'
        import { testBrowser, waitForIslands } from 'prunelle/test'

        export async function checkTypes(): Promise<void> {
          const browser = await testBrowser({ root: '.' })
          const page: BrowserPage = await browser.open('/')
          const raw: RawBrowserPage = page.raw
          await waitForIslands(raw)
          await waitForIslands(page, { timeout: 2000 })
          const shot: Buffer = await page.screenshot({ fullPage: true })
          const loc: BrowserLocator = page.locator('#id')
          await loc.click()
          await page.getByRole('button', { name: 'Save' }).click()
          await page.getByLabel('Email').fill('a@b.c')
          await page.getByText('Done', { exact: true }).waitFor()
          await page.route('**/api/**', async (route) => {
            await route.fulfill({ status: 200, json: { ok: true } })
          })
          await page.setInputFiles('#file', { name: 'a.txt', mimeType: 'text/plain', buffer: shot })
          const res = await page.waitForResponse(r => r.ok())
          await res.json()
          await page.goBack()
          await page.goForward()
          await browser.close()
        }
      `)

      const tsc = Bun.spawnSync([join(PRUNELLE_PKG_DIR, '../../node_modules/.bin/tsc'), '-p', 'tsconfig.json'], { cwd: isolated, stdout: 'pipe', stderr: 'pipe' })
      expect(tsc.stdout.toString()).toBe('')
      expect(tsc.stderr.toString()).toBe('')
      expect(tsc.exitCode).toBe(0)
    }
    finally {
      rmSync(isolated, { recursive: true, force: true })
    }
  }, 60_000)
})
