import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { testApp, testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

let dir: string
let browser: BrowserTest

afterAll(async () => {
  await browser?.close()
})

const fixtures = useTempFixtures('prunelle-island-helpers-')

beforeAll(async () => {
  dir = fixtures.makeApp({
    'src/components/Draft.tsx': `
      import { linked } from 'prunelle'
      export function Draft({ start }: { start: number }) {
        const draft = linked(() => start)
        return <p><output id="draft">{draft.value}</output><button id="edit" type="button" onClick={() => draft.value = 100}>edit</button></p>
      }
    `,
    'src/components/Parent.tsx': `
      import { signal } from 'prunelle'
      import { Draft } from './Draft'
      export function Parent() {
        const n = signal(1)
        return <section><button id="next" type="button" onClick={() => n.value++}>next</button><Draft start={n.value} /></section>
      }
    `,
    'src/components/Theme.tsx': `
      import { persisted } from 'prunelle'
      export function Theme() {
        const theme = persisted.local('theme', 'light')
        const tab = persisted.session('tab', 0)
        return (
          <p>
            <output id="theme">{theme.value}</output>
            <output id="tab">{tab.value}</output>
            <button id="dark" type="button" onClick={() => { theme.value = 'dark'; tab.value = 2 }}>dark</button>
          </p>
        )
      }
    `,
    'src/components/Ticker.tsx': `
      import { every, listen } from 'prunelle'
      export function Ticker() {
        every(20, () => { (globalThis as { ticks?: number }).ticks = ((globalThis as { ticks?: number }).ticks ?? 0) + 1 })
        listen(() => window, 'resize', () => { (globalThis as { resizes?: number }).resizes = ((globalThis as { resizes?: number }).resizes ?? 0) + 1 })
        listen(() => document, 'keydown', () => { (globalThis as { keys?: number }).keys = ((globalThis as { keys?: number }).keys ?? 0) + 1 })
        return <i id="ticker">on</i>
      }
    `,
    'src/components/Shell.tsx': `
      import { signal } from 'prunelle'
      import { Ticker } from './Ticker'
      export function Shell() {
        const shown = signal(true)
        return <section><button id="hide" type="button" onClick={() => shown.value = false}>hide</button>{shown.value ? <Ticker /> : <b id="gone">gone</b>}</section>
      }
    `,
    'src/routes/index.tsx': `
      import { Parent } from '../components/Parent'
      import { Theme } from '../components/Theme'
      import { Shell } from '../components/Shell'
      export default function Home() {
        return <main><Parent /><Theme /><Shell /></main>
      }
    `,
  }, { prefix: 'prunelle-island-helpers-app-' })
  browser = await testBrowser({ root: dir })
}, 60_000)

describe('island helpers in Chromium (#479)', () => {
  it('linked keeps the island write until the prop changes', async () => {
    const page = await browser.open('/')
    expect(await page.text('#draft')).toBe('1')
    await page.click('#edit')
    await page.waitFor(() => document.getElementById('draft')?.textContent === '100')
    await page.click('#next')
    await page.waitFor(() => document.getElementById('draft')?.textContent === '2')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('persisted renders the initial value on the server and applies the stored one after hydration', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    const html = await (await app.get('/')).text()
    expect(html).toContain('<output id="theme">light</output>')

    const page = await browser.open('/')
    expect(await page.text('#theme')).toBe('light')
    expect(await page.evaluate(() => localStorage.getItem('theme'))).toBeNull()
    await page.click('#dark')
    expect(await page.evaluate(() => [localStorage.getItem('theme'), sessionStorage.getItem('tab')])).toEqual(['"dark"', '2'])

    await page.evaluate(() => location.reload())
    await page.waitFor(() => document.getElementById('theme')?.textContent === 'dark' && document.getElementById('tab')?.textContent === '2')

    // A value that does not parse, or of another shape than the initial one, leaves the initial value.
    await page.evaluate(() => { localStorage.setItem('theme', '{oops'); sessionStorage.setItem('tab', '"two"') })
    await page.evaluate(() => location.reload())
    await page.waitFor('#theme')
    expect(await page.text('#theme')).toBe('light')
    expect(await page.text('#tab')).toBe('0')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('listen and every run while the island lives and stop when it is removed', async () => {
    const page = await browser.open('/')
    await page.waitFor('#ticker')
    await page.waitFor(() => ((globalThis as { ticks?: number }).ticks ?? 0) >= 2)
    await page.press('a')
    await page.waitFor(() => (globalThis as { keys?: number }).keys === 1)
    await page.evaluate(() => window.dispatchEvent(new Event('resize')))
    expect(await page.evaluate(() => (globalThis as { resizes?: number }).resizes)).toBe(1)

    await page.click('#hide')
    await page.waitFor('#gone')
    const ticks = await page.evaluate(() => (globalThis as { ticks?: number }).ticks)
    await page.press('a')
    await page.evaluate(() => window.dispatchEvent(new Event('resize')))
    await Bun.sleep(150)
    expect(await page.evaluate(() => (globalThis as { ticks?: number }).ticks)).toBe(ticks)
    expect(await page.evaluate(() => (globalThis as { keys?: number }).keys)).toBe(1)
    expect(await page.evaluate(() => (globalThis as { resizes?: number }).resizes)).toBe(1)
    expect(page.errors).toEqual([])
  }, 30_000)
})
