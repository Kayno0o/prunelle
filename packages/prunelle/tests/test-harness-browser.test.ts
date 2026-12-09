import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-browser-test-'))
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  writeFileSync(join(dir, 'src/components/Counter.tsx'), `
    import { signal } from 'prunelle'
    export function Counter() {
      const count = signal(0)
      return <button id="counter" type="button" onClick={() => count.value++}>{count.value}</button>
    }
  `)
  // #3596: a root fragment with a conditional and a text before the button.
  writeFileSync(join(dir, 'src/components/Panel.tsx'), `
    import { signal } from 'prunelle'
    export function Panel() {
      const open = signal(false)
      const copies = signal(0)
      return (
        <>
          <div class="snippet">snippet</div>
          {open.value && <div id="color-row">color</div>}
          Copies: {copies.value}
          <div class="actions">
            <button id="toggle" type="button" onClick={() => { open.value = !open.value; copies.value++ }}>Toggle</button>
          </div>
        </>
      )
    }
  `)
  // A page that polls never goes network-idle.
  writeFileSync(join(dir, 'src/components/Poll.tsx'), `
    import { onMount, signal } from 'prunelle'
    export function Poll() {
      const polls = signal(0)
      onMount(() => { const id = setInterval(async () => { await fetch('/'); polls.value++ }, 100); return () => clearInterval(id) })
      return <output id="polls">{polls.value}</output>
    }
  `)
  writeFileSync(join(dir, 'src/components/Gallery.tsx'), `
    import { signal } from 'prunelle'
    export function Gallery() {
      const index = signal(0)
      let dialogEl: HTMLDialogElement | undefined
      return (
        <div>
          <button id="open-gallery" type="button" onClick={() => dialogEl?.showModal()}>Open</button>
          <dialog
            id="gallery-dialog"
            ref={(el: HTMLDialogElement) => { dialogEl = el }}
            onKeyDown={(e: KeyboardEvent) => { if (e.key === 'ArrowRight') index.value++ }}
          >
            <button id="first-btn" type="button">First</button>
            <button id="second-btn" type="button">Second</button>
            <output id="slide-index">{index.value}</output>
          </dialog>
        </div>
      )
    }
  `)
  writeFileSync(join(dir, 'src/components/Stepper.tsx'), `
    import { signal } from 'prunelle'
    export function Stepper({ label, start }: { label: string, start: number }) {
      const count = signal(start)
      return <button id="stepper" type="button" onClick={() => count.value++}>{label} {count.value}</button>
    }
  `)
  writeFileSync(join(dir, 'src/components/Badge.tsx'), `
    export default function Badge({ text }: { text: string }) { return <strong id="badge">{text}</strong> }
  `)
  writeFileSync(join(dir, 'src/routes/gallery.tsx'), `
    import { Gallery } from '../components/Gallery'
    export default function GalleryPage() { return <main><Gallery /></main> }
  `)
  writeFileSync(join(dir, 'src/routes/live.tsx'), `
    import { Poll } from '../components/Poll'
    export default function Live() { return <main><Poll /></main> }
  `)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { Counter } from '../components/Counter'
    import { Panel } from '../components/Panel'
    export default function Home() {
      return <main><h1>Hello</h1><Counter /><section id="panel"><Panel /></section></main>
    }
  `)
  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('browser.mount() puts one component on an empty page, hydrated as in production (#358)', () => {
  it('mounts a named export with its props, and drives the island through the page API', async () => {
    const page = await browser.mount('src/components/Stepper.tsx', { label: 'Apples', start: 5 }, { export: 'Stepper' })
    expect(await page.text('#stepper')).toBe('Apples 5')
    await page.click('#stepper')
    await page.waitFor(() => document.getElementById('stepper')?.textContent === 'Apples 6')
    expect(await page.evaluate(() => document.body.querySelectorAll('main, h1, #counter').length)).toBe(0)
    expect(page.errors).toEqual([])
  })

  it('mounts a default export, and names a file or an export that does not exist', async () => {
    const page = await browser.mount('src/components/Badge.tsx', { text: 'New' })
    expect(await page.text('#badge')).toBe('New')
    await expect(browser.mount('src/components/Missing.tsx')).rejects.toThrow('prunelle: browser.mount("src/components/Missing.tsx"): no such file: give the component\'s path from the app\'s root.')
    await expect(browser.mount('src/components/Badge.tsx', {}, { export: 'not a name' })).rejects.toThrow('prunelle: browser.mount("src/components/Badge.tsx"): `export` must be the name of an export, got "not a name".')
  })
})

describe('open() and mount() take a viewport (#446)', () => {
  it('opens a page and mounts a component at a phone width', async () => {
    const opened = await browser.open('/', { viewport: { width: 360, height: 800 } })
    expect(await opened.evaluate(() => [innerWidth, innerHeight])).toEqual([360, 800])
    const mounted = await browser.mount('src/components/Badge.tsx', { text: 'New' }, { viewport: { width: 360, height: 800 } })
    expect(await mounted.evaluate(() => innerWidth)).toBe(360)
    expect(await (await browser.open('/')).evaluate(() => innerWidth)).toBe(1280)
  }, 30_000)
})

describe('testBrowser (#3595)', () => {
  it('clicks an island button in the production build and reads the changed DOM', async () => {
    expect(browser.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const page = await browser.open('/')
    expect(await page.text('#counter')).toBe('0')
    await page.click('#counter')
    await page.waitFor(() => document.getElementById('counter')?.textContent === '1')
    expect(await page.evaluate(() => document.getElementById('counter')!.textContent)).toBe('1')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('hydrates an island whose root fragment holds a conditional, and its button works (#3596)', async () => {
    const page = await browser.open('/')
    await page.click('#toggle')
    await page.waitFor('#color-row')
    expect(await page.text('#panel')).toContain('Copies: 1')
    await page.click('#toggle')
    await page.waitFor(() => document.getElementById('color-row') === null)
    expect(await page.text('#panel')).toContain('Copies: 2')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('opens a page that keeps polling once its islands have hydrated', async () => {
    const page = await browser.open('/live')
    await page.waitFor(() => Number(document.getElementById('polls')?.textContent) > 0)
    expect(page.errors).toEqual([])
  }, 30_000)

  it('presses keys through the browser input pipeline and lets Escape close a modal dialog (#50)', async () => {
    const page = await browser.open('/gallery')
    await page.click('#open-gallery')
    await page.waitFor(() => (document.getElementById('gallery-dialog') as HTMLDialogElement | null)?.open === true)
    expect(await page.text('#slide-index')).toBe('0')

    await page.press('ArrowRight')
    await page.waitFor(() => document.getElementById('slide-index')?.textContent === '1')
    expect(await page.text('#slide-index')).toBe('1')

    expect(await page.evaluate(() => document.activeElement?.id)).toBe('first-btn')
    await page.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('second-btn')

    await page.press('Escape')
    await page.waitFor(() => (document.getElementById('gallery-dialog') as HTMLDialogElement | null)?.open === false)
    expect(await page.evaluate(() => (document.getElementById('gallery-dialog') as HTMLDialogElement).open)).toBe(false)
    expect(page.errors).toEqual([])
  }, 30_000)

  it('reuses one Chromium process across testBrowser() calls under NODE_ENV=test while isolating contexts and closing them on close()', async () => {
    const pool = (globalThis as Record<symbol, Map<string, Promise<{ contexts: () => unknown[] }>> | undefined>)[Symbol.for('pru.test.browsers')]
    expect(pool?.size).toBe(1)
    const shared = await [...pool!.values()][0]!
    const second = await testBrowser({ root: dir })
    try {
      expect(pool?.size).toBe(1)
      expect(await [...pool!.values()][0]!).toBe(shared)
      const p1 = await second.open('/')
      await p1.evaluate(() => localStorage.setItem('leak-check', '1'))
      const p2 = await second.open('/')
      expect(await p2.evaluate(() => localStorage.getItem('leak-check'))).toBeNull()
      // Neither p1 nor p2 was closed manually; second.close() must close both tracked contexts.
    }
    finally {
      await second.close()
    }
    const contextsAfter = shared.contexts().length
    const third = await testBrowser({ root: dir })
    await third.open('/')
    expect(shared.contexts().length).toBe(contextsAfter + 1)
    await third.close()
    expect(shared.contexts().length).toBe(contextsAfter)
    // Pooled Chromium disables Playwright's signal traps so tests emitting SIGINT/SIGTERM in-process do not exit 130.
    let sawSigint = false
    const onSigint = () => { sawSigint = true }
    process.on('SIGINT', onSigint)
    try {
      process.emit('SIGINT')
      expect(sawSigint).toBe(true)
    }
    finally {
      process.off('SIGINT', onSigint)
    }
  }, 30_000)
})
