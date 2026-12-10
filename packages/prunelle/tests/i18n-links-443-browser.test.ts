// @prunellejs/i18n localises the links an island renders after hydration, in Chromium (#443).

import { expect, test } from 'bun:test'

import { i18n } from '../../plugin-i18n/src/index'
import { testApp } from '../src/test/index'
import { findChrome, sharedBrowser } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const { makeApp: appWith } = useTempFixtures('prunelle-i18n-links-')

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

test('the script follows the server: no rewrite inside pre or code, and a formaction is localised', async () => {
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
    <button id="toggle" onClick={() => { open.value = !open.value }}>Toggle</button>
    {open.value ? <div><pre><a id="inpre" href="/about">Pre</a></pre><code><a id="incode" href="/about">Code</a></code><form method="post"><button id="late" formaction="/about">Late</button></form></div> : null}
    <form method="post"><button id="fa" formaction="/about">Go</button><input id="fi" type="submit" formaction="/about" /></form>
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
    await page.click('#toggle')
    await page.waitForSelector('#inpre')
    expect(await page.getAttribute('#fa', 'formaction')).toBe('/fr/about')
    expect(await page.getAttribute('#fi', 'formaction')).toBe('/fr/about')
    expect(await page.getAttribute('#late', 'formaction')).toBe('/fr/about')
    expect(await page.getAttribute('#inpre', 'href')).toBe('/about')
    expect(await page.getAttribute('#incode', 'href')).toBe('/about')
  }
  finally {
    await browser.close()
    server.stop(true)
    await app.dispose()
  }
})
