import { describe, expect, test } from 'bun:test'
import { i18n } from '../../plugin-i18n/src/index'
import { spa } from '../../plugin-spa/src/index'
import { tailwind } from '../../plugin-tailwind/src/index'
import { definePlugin } from '../src/plugins/index'
import { testApp } from '../src/test/index'
import { findChrome, sharedBrowser } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-plugins-browser-')

describe('PrunellePlugin API (tailwind + i18n + spa + custom transform — browser)', () => {
  test('preserves persistent island state across SPA navigation in Chromium', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return

    const fixtureDir = fixtures.makeApp({
      'src/app.css': `
body { font-family: system-ui, sans-serif; }
.badge { color: #2563eb; }
`,
      'src/components/Counter.tsx': `
import { signal } from 'prunelle'

export function Counter() {
  const count = signal(0)
  return <button class="counter" onClick={() => count.value++}>Count {count.value}</button>
}
`,
      'src/routes/_layout.tsx': `
import type { PrunelleChild } from 'prunelle'
import { Counter } from '../components/Counter'

export default function Layout({ children }: { children?: PrunelleChild }) {
  return (
    <div>
      <nav>
        <a href="/">Home</a>
        <a href="/about">About</a>
        <a href="/raw" data-no-localize>Raw</a>
      </nav>
      <div data-persist="shared-counter"><Counter /></div>
      <main>{children}</main>
    </div>
  )
}
`,
      'src/routes/index.tsx': `
import { Head } from 'prunelle'

export default function Home({ locals }: { locals: Record<string, unknown> }) {
  const t = locals.t as (k: string) => string
  return (
    <>
      <Head><title>Home</title></Head>
      <h1>{t('welcome')}</h1>
    </>
  )
}
`,
      'src/routes/about.tsx': `
import { Head } from 'prunelle'

export default function About({ locals }: { locals: Record<string, unknown> }) {
  const t = locals.t as (k: string) => string
  return (
    <>
      <Head><title>About</title></Head>
      <h1>{t('about')}</h1>
      <p>TRANSFORM_TOKEN</p>
    </>
  )
}
`,
    })

    const customBannerPlugin = definePlugin({
      name: 'custom-banner',
      transform(code, _id, target) {
        if (target === 'server' && code.includes('TRANSFORM_TOKEN'))
          return code.replace('TRANSFORM_TOKEN', 'Transformed by plugin!')
        return undefined
      },
      server(api) {
        api.use(async (_ctx, next) => {
          const res = await next()
          res.headers.set('x-plugin-mw', 'active')
          return res
        })
      },
    })

    const plugins = [
      tailwind({ css: 'src/app.css', bunPlugin: { name: 'noop-tw', setup() {} } }),
      i18n({
        locales: ['en', 'fr'],
        defaultLocale: 'en',
        messages: {
          en: { welcome: 'Welcome', about: 'About Us' },
          fr: { welcome: 'Bienvenue', about: 'À propos' },
        },
      }),
      spa(),
      customBannerPlugin,
    ]

    const app = await testApp({ root: fixtureDir, outDir: 'dist', plugins })
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${server.port}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))

      // Increment persistent counter island on Home
      await page.click('button.counter')
      await page.click('button.counter')
      expect(await page.textContent('button.counter')).toBe('Count 2')

      // Click SPA link to /about (in-place navigation!)
      await page.click('a[href="/about"]')
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'About Us')

      // Persistent counter kept its live state (Count 2) AND remains interactive!
      expect(await page.textContent('button.counter')).toBe('Count 2')
      await page.click('button.counter')
      expect(await page.textContent('button.counter')).toBe('Count 3')
      expect(page.url()).toEndWith('/about')
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  })
})
