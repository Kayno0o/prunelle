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
    import { signal } from 'prunelle'
    export const items = signal(0)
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
    import { items } from '../cart'
    export function CartSeed({ count }: { count: number }) {
      items.value = count
      return <output>{items.value}</output>
    }
  `)
  writeFileSync(join(dir, 'src/routes/seeded.tsx'), `
    import { CartSeed } from '../components/CartSeed'
    export default function Seeded() { return <main><CartSeed count={4} /></main> }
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

  it('refuses an island that writes the module signal while it renders on the server, which every request shares', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    expect((await app.get('/seeded')).status).toBe(500)
    expect(app.errors).toEqual([expect.stringContaining('/seeded: prunelle: an island wrote a signal or store made outside its own render (at a module\'s top level, or in load() or another function that runs per request)')])
    expect(await (await app.get('/')).text()).toContain('<output id="badge-load">0</output>')
  })
})
