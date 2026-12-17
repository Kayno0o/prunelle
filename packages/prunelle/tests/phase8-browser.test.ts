import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

let dir: string
let browser: BrowserTest

afterAll(async () => {
  await browser?.close()
})

const fixtures = useTempFixtures('prunelle-phase8-browser-')

beforeAll(async () => {
  dir = fixtures.makeApp({
    'src/ui/appearance.ts': `
      import { persisted } from 'prunelle'
      export const sharedTheme = persisted.cookie('theme', 'light')
    `,
    'src/components/ThemeControl.tsx': `
      import { persisted } from 'prunelle'
      import { sharedTheme } from '../ui/appearance'
      export function ThemeControl() {
        const localCopy = persisted.cookie('theme', 'light')
        const prefs = persisted.cookie('prefs', { compact: false })
        return (
          <section>
            <output id="theme-shared">{sharedTheme.value}</output>
            <output id="theme-copy">{localCopy.value}</output>
            <output id="prefs-compact">{String(prefs.value.compact)}</output>
            <button id="set-dark" type="button" onClick={() => { sharedTheme.value = 'dark' }}>dark</button>
            <button id="set-compact" type="button" onClick={() => { prefs.value = { compact: true } }}>compact</button>
          </section>
        )
      }
    `,
    'src/components/ThemeMirror.tsx': `
      import { persisted } from 'prunelle'
      export function ThemeMirror() {
        const mirrored = persisted.cookie('theme', 'light')
        return <output id="theme-mirror">{mirrored.value}</output>
      }
    `,
    'src/components/SearchBar.tsx': `
      import { patchSearchParams, searchParam } from 'prunelle'
      export function SearchBar() {
        const q = searchParam('q', '')
        const page = searchParam('page', 1)
        const tab = searchParam('tab', 'all', { mode: 'push' })
        return (
          <section>
            <output id="sp-q">{q.value}</output>
            <output id="sp-page">{String(page.value)}</output>
            <output id="sp-tab">{tab.value}</output>
            <button id="btn-q" type="button" onClick={() => { q.value = 'water' }}>water</button>
            <button id="btn-page2" type="button" onClick={() => { page.value = 2 }}>p2</button>
            <button id="btn-page1" type="button" onClick={() => { page.value = 1 }}>p1</button>
            <button id="btn-tab" type="button" onClick={() => { tab.value = 'moves' }}>moves</button>
            <button id="btn-patch" type="button" onClick={() => patchSearchParams({ q: 'crystal', page: 3 }, { mode: 'push', defaults: { page: 1 } })}>patch</button>
          </section>
        )
      }
    `,
    'src/components/SearchMirror.tsx': `
      import { searchParam } from 'prunelle'
      export function SearchMirror() {
        const q = searchParam('q', '')
        return <output id="sp-mirror">{q.value}</output>
      }
    `,
    'src/routes/_layout.tsx': `
      import type { LayoutProps } from 'prunelle'
      export default function Layout({ children, cookies }: LayoutProps) {
        return <div id="layout-root" data-ssr-theme={cookies.get('theme') ?? 'light'}>{children}</div>
      }
    `,
    'src/routes/index.tsx': `
      import { SearchBar } from '../components/SearchBar'
      import { SearchMirror } from '../components/SearchMirror'
      import { ThemeControl } from '../components/ThemeControl'
      import { ThemeMirror } from '../components/ThemeMirror'
      export default function Home() {
        return (
          <main>
            <ThemeControl />
            <ThemeMirror />
            <SearchBar />
            <SearchMirror />
          </main>
        )
      }
    `,
  }, { prefix: 'prunelle-phase8-browser-app-' })
  browser = await testBrowser({ root: dir })
}, 60_000)

describe('Phase 8 browser reactivity (#584 persisted.cookie, #580 searchParam)', () => {
  it('persisted.cookie syncs across islands, writes raw strings to document.cookie, and survives reload with matching SSR', async () => {
    const page = await browser.open('/')
    expect(await page.text('#theme-shared')).toBe('light')
    expect(await page.text('#theme-copy')).toBe('light')
    expect(await page.text('#theme-mirror')).toBe('light')
    expect(await page.text('#prefs-compact')).toBe('false')

    await page.click('#set-dark')
    await page.waitFor(() =>
      document.getElementById('theme-shared')?.textContent === 'dark'
      && document.getElementById('theme-copy')?.textContent === 'dark'
      && document.getElementById('theme-mirror')?.textContent === 'dark',
    )
    const rawCookie = await page.evaluate(() => document.cookie)
    expect(rawCookie).toContain('theme=dark')
    expect(rawCookie).not.toContain('theme=%22dark%22')

    await page.click('#set-compact')
    await page.waitFor(() => document.getElementById('prefs-compact')?.textContent === 'true')

    // Reload: server SSR reads the cookie in _layout.tsx AND persisted.cookie hydrates with zero flash!
    await page.evaluate(() => location.reload())
    await page.waitFor('#theme-shared')
    expect(await page.evaluate(() => document.getElementById('layout-root')?.getAttribute('data-ssr-theme'))).toBe('dark')
    expect(await page.text('#theme-shared')).toBe('dark')
    expect(await page.text('#theme-mirror')).toBe('dark')
    expect(await page.text('#prefs-compact')).toBe('true')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('searchParam hydrates from URL, omits defaults, syncs across islands, and reacts to patchSearchParams + popstate', async () => {
    const page = await browser.open('/?q=fire&page=4')
    expect(await page.text('#sp-q')).toBe('fire')
    expect(await page.text('#sp-mirror')).toBe('fire')
    expect(await page.text('#sp-page')).toBe('4')
    expect(await page.text('#sp-tab')).toBe('all')

    // Updating q updates URL (replaceState) and syncs mirror island.
    await page.click('#btn-q')
    await page.waitFor(() => document.getElementById('sp-mirror')?.textContent === 'water')
    expect(await page.evaluate(() => location.search)).toBe('?q=water&page=4')

    // Setting page back to default (1) removes it from URL.
    await page.click('#btn-page1')
    await page.waitFor(() => document.getElementById('sp-page')?.textContent === '1')
    expect(await page.evaluate(() => location.search)).toBe('?q=water')

    // mode: 'push' creates a history entry; history.back() triggers popstate and restores previous value.
    await page.click('#btn-tab')
    await page.waitFor(() => document.getElementById('sp-tab')?.textContent === 'moves')
    expect(await page.evaluate(() => location.search)).toBe('?q=water&tab=moves')

    await page.evaluate(() => history.back())
    await page.waitFor(() => document.getElementById('sp-tab')?.textContent === 'all')
    expect(await page.evaluate(() => location.search)).toBe('?q=water')

    // patchSearchParams updates multiple params and notifies searchParam signals; back restores.
    await page.click('#btn-patch')
    await page.waitFor(() =>
      document.getElementById('sp-q')?.textContent === 'crystal'
      && document.getElementById('sp-mirror')?.textContent === 'crystal'
      && document.getElementById('sp-page')?.textContent === '3',
    )
    expect(await page.evaluate(() => location.search)).toBe('?q=crystal&page=3')

    await page.evaluate(() => history.back())
    await page.waitFor(() =>
      document.getElementById('sp-q')?.textContent === 'water'
      && document.getElementById('sp-page')?.textContent === '1',
    )
    expect(page.errors).toEqual([])
  }, 30_000)
})
