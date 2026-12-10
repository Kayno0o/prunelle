// @prunellejs/i18n link rewriting reaches single-language routes and the markup islands render (#443).

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { i18n } from '../../plugin-i18n/src/index'
import { testApp } from '../src/test/index'
import { findChrome, sharedBrowser } from './helpers/chrome'

const tempDirs: string[] = []

function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-i18n-links-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

const LINKS = `<nav><a href="/about">About</a><a href="/about?x=1#top">Query</a></nav>`

describe('single-language routes', () => {
  test('a link on a page with its own lang follows the locale prefix of the URL, like any page', async () => {
    const root = appWith({
      'src/routes/about.tsx': `export default function About() { return <main><h1>About</h1></main> }`,
      'src/routes/legal.tsx': `export const lang = 'fr'\nexport default function Legal() { return <main><h1>Legal</h1>${LINKS}</main> }`,
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      const prefixed = await (await app.get('/fr/legal')).text()
      expect(prefixed).toContain('<html lang="fr"')
      expect(prefixed).toContain('href="/fr/about"')
      expect(prefixed).toContain('href="/fr/about?x=1#top"')
      const plain = await (await app.get('/legal')).text()
      expect(plain).toContain('<html lang="fr"')
      expect(plain).toContain('href="/about"')
    }
    finally {
      await app.dispose()
    }
  })
})

describe('islands', () => {
  test('the script goes only into a page whose islands render a link or a form', async () => {
    const root = appWith({
      'src/components/Counter.tsx': `import { signal } from 'prunelle'
export function Counter() {
  const n = signal(0)
  return <button onClick={() => { n.value++ }}>{n.value}</button>
}
`,
      'src/components/Nav.tsx': `export function NavLink() { return <a href="/about">About</a> }
`,
      'src/components/Menu.tsx': `import { signal } from 'prunelle'
import { NavLink } from './Nav'
export function Menu() {
  const open = signal(false)
  return <div><button onClick={() => { open.value = !open.value }}>Menu</button>{open.value ? <NavLink /> : null}</div>
}
`,
      'src/routes/quiet.tsx': `import { Counter } from '../components/Counter'\nexport default function Quiet() { return <main><Counter /></main> }`,
      'src/routes/linked.tsx': `import { Menu } from '../components/Menu'\nexport default function Linked() { return <main><Menu /></main> }`,
      'src/routes/plain.tsx': `export default function Plain() { return <main><p>No island</p></main> }`,
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      expect(await (await app.get('/fr/quiet')).text()).not.toContain('data-p=')
      expect(await (await app.get('/fr/plain')).text()).not.toContain('data-p=')
      expect(await (await app.get('/fr/linked')).text()).toContain('data-p="/_pru"')
    }
    finally {
      await app.dispose()
    }
  })

  test('a link the island renders on the server is localised, and so is one it renders after hydration', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const root = appWith({
      'src/routes/about.tsx': `export default function About() { return <main><h1>About</h1></main> }`,
      'src/components/Menu.tsx': `import { signal } from 'prunelle'
export function Menu() {
  const open = signal(false)
  return (
    <div>
      <a id="static" href="/about">Static</a>
      <button id="toggle" onClick={() => { open.value = !open.value }}>Toggle</button>
      {open.value ? <a id="late" href="/about">Late</a> : null}
    </div>
  )
}
`,
      'src/routes/index.tsx': `import { Menu } from '../components/Menu'\nexport default function Home() { return <main><Menu /></main> }`,
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${server.port}/fr`, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))
      expect(await page.getAttribute('#static', 'href')).toBe('/fr/about')
      await page.click('#toggle')
      await page.waitForSelector('#late')
      expect(await page.getAttribute('#late', 'href')).toBe('/fr/about')
      await page.click('#late')
      await page.waitForFunction(() => location.pathname !== '/fr')
      expect(new URL(page.url()).pathname).toBe('/fr/about')
    }
    finally {
      await browser.close()
      server.stop(true)
      await app.dispose()
    }
  })
})
