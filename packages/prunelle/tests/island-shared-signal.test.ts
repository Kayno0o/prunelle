import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testApp, testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-shared-signal-'))
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  writeFileSync(join(dir, 'src/cart.ts'), `
    import { signal, store } from 'prunelle'
    export const items = signal(0)
    export const cart = store({ lines: [] as number[] })
  `)
  writeFileSync(join(dir, 'src/components/AddToCart.tsx'), `
    import { items } from '../cart'
    export function AddToCart() {
      return <button id="add" type="button" onClick={() => items.value++}>Add</button>
    }
  `)
  writeFileSync(join(dir, 'src/components/CartBadge.tsx'), `
    import { items } from '../cart'
    export function CartBadge({ id }: { id: string }) {
      return <output id={id}>{items.value}</output>
    }
  `)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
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
  `)
  writeFileSync(join(dir, 'src/components/CartSeed.tsx'), `
    import { cart, items } from '../cart'
    export function CartSeed({ count }: { count: number }) {
      items.value = count
      cart.lines = [count]
      return <output id="seed-out">{items.value}</output>
    }
  `)
  writeFileSync(join(dir, 'src/components/CartLines.tsx'), `
    import { cart } from '../cart'
    export function CartLines({ id }: { id: string }) {
      return <output id={id}>{cart.lines.join(',')}</output>
    }
  `)
  writeFileSync(join(dir, 'src/routes/seeded.tsx'), `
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
  `)
  writeFileSync(join(dir, 'src/routes/seeded-lazy.tsx'), `
    import { CartSeed } from '../components/CartSeed'
    import { CartBadge } from '../components/CartBadge'
    import { CartLines } from '../components/CartLines'
    export default function SeededLazy() {
      return <main><CartSeed count={6} $hydrate="interaction" /><CartBadge id="z-load" /><CartLines id="zl-load" /></main>
    }
  `)
  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('islands importing the same module signal share it (#349)', () => {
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

  it('refuses an island that writes a signal made outside a module top level, which the browser cannot be told of', async () => {
    writeFileSync(join(dir, 'src/components/Loose.tsx'), `
      import { signal } from 'prunelle'
      const make = () => signal(0)
      const loose = make()
      export function Loose() {
        loose.value = 1
        return <button type="button" onClick={() => loose.value++}>{loose.value}</button>
      }
    `)
    writeFileSync(join(dir, 'src/routes/loose.tsx'), `
      import { Loose } from '../components/Loose'
      export default function Page() { return <main><Loose /></main> }
    `)
    await using app = await testApp({ root: dir, prebuilt: false })
    expect((await app.get('/loose')).status).toBe(500)
    expect(app.errors).toEqual([expect.stringContaining('prunelle: an island wrote a signal or store made outside its own render')])
  }, 30_000)
})
