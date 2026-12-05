import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { testApp, testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

let dir: string
let browser: BrowserTest

afterAll(async () => {
  await browser?.close()
})

const fixtures = useTempFixtures('prunelle-shared-signal-browser-')

beforeAll(async () => {
  dir = fixtures.makeApp({
    'src/cart.ts': `
      import { signal, store } from 'prunelle'
      export const items = signal(0)
      export const cart = store({ lines: [] as number[] })
    `,
    'src/components/AddToCart.tsx': `
      import { items } from '../cart'
      export function AddToCart() {
        return <button id="add" type="button" onClick={() => items.value++}>Add</button>
      }
    `,
    'src/components/CartBadge.tsx': `
      import { items } from '../cart'
      export function CartBadge({ id }: { id: string }) {
        return <output id={id}>{items.value}</output>
      }
    `,
    'src/routes/index.tsx': `
      import { AddToCart } from '../components/AddToCart'
      import { CartBadge } from '../components/CartBadge'
      export default function Shop() {
        return (
          <main>
            <header><CartBadge id="badge-load" /></header>
            <AddToCart />
            <div style="height: 3000px"></div>
            <aside><CartBadge id="badge-client" $hydrate="client" /><CartBadge id="badge-idle" $hydrate="idle" /><CartBadge id="badge-interaction" $hydrate="interaction" /></aside>
            <footer><CartBadge id="badge-visible" $hydrate="visible" /></footer>
          </main>
        )
      }
    `,
    'src/components/CartSeed.tsx': `
      import { cart, items } from '../cart'
      export function CartSeed({ count }: { count: number }) {
        items.value = count
        cart.lines = [count]
        return <output id="seed-out">{items.value}</output>
      }
    `,
    'src/components/CartLines.tsx': `
      import { cart } from '../cart'
      export function CartLines({ id }: { id: string }) {
        return <output id={id}>{cart.lines.join(',')}</output>
      }
    `,
    'src/routes/seeded.tsx': `
      import { CartSeed } from '../components/CartSeed'
      import { CartBadge } from '../components/CartBadge'
      import { CartLines } from '../components/CartLines'
      export default function Seeded({ url }: { url: URL }) {
        return (
          <main>
            <CartSeed count={Number(url.searchParams.get('n') ?? 4)} />
            <CartBadge id="s-load" />
            <CartLines id="l-load" />
            <div style="height: 3000px"></div>
            <CartBadge id="s-visible" $hydrate="visible" />
            <CartBadge id="s-client" $hydrate="client" />
          </main>
        )
      }
    `,
    'src/routes/seeded-lazy.tsx': `
      import { CartSeed } from '../components/CartSeed'
      import { CartBadge } from '../components/CartBadge'
      import { CartLines } from '../components/CartLines'
      export default function SeededLazy() {
        return <main><CartSeed count={6} $hydrate="interaction" /><CartBadge id="z-load" /><CartLines id="zl-load" /></main>
      }
    `,
  }, { prefix: 'prunelle-shared-signal-' })
  browser = await testBrowser({ root: dir })
}, 60_000)

describe('islands importing the same module signal share it in Chromium (#349)', () => {
  it('shows a change made in one island in another, and in one hydrated after the change', async () => {
    const page = await browser.open('/')
    await page.click('#add')
    await page.click('#add')
    await page.waitFor(() => document.getElementById('badge-load')?.textContent === '2')
    expect(await page.text('#badge-visible')).toBe('0')

    await page.evaluate(() => document.getElementById('badge-visible')!.scrollIntoView())
    await page.waitFor(() => document.getElementById('badge-visible')?.textContent === '2')
    await page.click('#add')
    await page.waitFor(() => document.getElementById('badge-visible')?.textContent === '3')
    expect(await page.text('#badge-load')).toBe('3')
    await page.waitFor(() => ['badge-client', 'badge-idle'].every(id => document.getElementById(id)?.textContent === '3'))
    expect(await page.text('#badge-interaction')).toBe('0')
    await page.click('#badge-interaction')
    await page.waitFor(() => document.getElementById('badge-interaction')?.textContent === '3')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('renders the value an island seeds on the server and keeps it on hydration, per request', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    const [a, b] = await Promise.all([app.get('/seeded?n=3'), app.get('/seeded?n=5')])
    const [htmlA, htmlB] = [await a.text(), await b.text()]
    expect(htmlA).toContain('<output id="s-load">3</output>')
    expect(htmlA).toContain('<output id="l-load">3</output>')
    expect(htmlB).toContain('<output id="s-load">5</output>')
    expect(htmlB).toContain('<output id="l-load">5</output>')
    expect(await (await app.get('/')).text()).toContain('<output id="badge-load">0</output>')
    // Only what the island wrote travels: the signal and the `lines` key, not the store's other keys.
    expect(JSON.parse(htmlA.match(/ s="([^"]*)"/)![1]!.replaceAll('&quot;', '"'))).toEqual([[expect.any(String), [], 3], [expect.any(String), ['lines'], [3]]])
    expect(app.errors).toEqual([])

    const page = await browser.open('/seeded?n=4')
    expect(await page.text('#s-load')).toBe('4')
    expect(await page.text('#l-load')).toBe('4')
    await page.evaluate(() => document.getElementById('s-visible')!.scrollIntoView())
    await page.waitFor(() => document.getElementById('s-visible')?.textContent === '4')
    expect(await page.text('#s-load')).toBe('4')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('hands the browser the seeded value when the island that wrote it never hydrates', async () => {
    const page = await browser.open('/seeded-lazy')
    await page.waitFor(() => document.querySelector('pru-island[c]') !== null)
    expect(await page.text('#z-load')).toBe('6')
    expect(await page.text('#zl-load')).toBe('6')
    expect(page.errors).toEqual([])
  }, 30_000)
})
