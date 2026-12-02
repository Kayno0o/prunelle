import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleGraph } from '../src/build/graph'
import { writesModuleState } from '../src/build/seed-writes'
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

describe('a build names module state only when something could write it during a render (#369)', () => {
  const state = `import { signal, store } from 'prunelle'
    export const items = signal(0)
    export const cart = store({ lines: [] as number[] })
    export function add() { items.value++ }
  `
  const stateOnly = state.replace('export function add() { items.value++ }', '')

  const writes = (files: Record<string, string>): boolean => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-seed-writes-'))
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      for (const [name, code] of Object.entries(files))
        writeFileSync(join(root, 'src', name), code)
      const graph = new ModuleGraph(root)
      for (const name of Object.keys(files))
        graph.load(join(root, 'src', name))
      return writesModuleState(graph)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const view = (body: string) => `import { items, cart } from './cart'\n export function View({ n }: { n: number }) {\n ${body}\n return <output>{items.value}</output>\n}`

  it('says no when islands only read the state or write it in handlers, onMount and effects', () => {
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view('') })).toBe(false)
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': `import { items } from './cart'\nimport { onMount } from 'prunelle'\nexport function A() { onMount(() => { items.value = 1 })\n return <button onClick={() => items.value++}>{items.value}</button> }` })).toBe(false)
    expect(writes({ 'a.tsx': `export function A() { return <p>x</p> }` })).toBe(false)
  })

  it('says yes when a render writes imported state, through an assignment, an update, a mutator, a delete, an alias or a hand-over', () => {
    for (const body of ['items.value = n', 'items.value += n', 'cart.lines.push(n)', 'delete cart.lines[0]', 'const l = cart.lines; l.push(n)', 'cart.lines[0] = n'])
      expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view(body) })).toBe(true)
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view('seed(items)'), 'seed.ts': 'export function seed(s: unknown) {}' })).toBe(true)
  })

  it('follows state through a module that re-exports it', () => {
    expect(writes({ 'cart.ts': stateOnly, 'index.ts': "export * from './cart'", 'a.tsx': view('items.value = n').replace('./cart', './index') })).toBe(true)
  })

  it('says yes when a function beside the state writes it, as a render may call it', () => {
    expect(writes({ 'cart.ts': state, 'a.tsx': view('') })).toBe(true)
  })
})

describe('a page importing a module signal that no render writes ships no seeding (#369)', () => {
  const ship = async (seedCode: string) => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-seed-weight-'))
    try {
      mkdirSync(join(root, 'src/routes'), { recursive: true })
      writeFileSync(join(root, 'src/cart.ts'), "import { signal } from 'prunelle'\nexport const items = signal(0)\n")
      writeFileSync(join(root, 'src/Badge.tsx'), `import { items } from './cart'\nexport function Badge() {\n ${seedCode}\n return <button type="button" onClick={() => items.value++}>{items.value}</button>\n}\n`)
      writeFileSync(join(root, 'src/routes/index.tsx'), "import { Badge } from '../Badge'\nexport default function Page() { return <main><Badge /></main> }\n")
      await using app = await testApp({ root, prebuilt: false })
      const html = await (await app.get('/')).text()
      const chunks = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map(m => m[1]!)
      const code = await Promise.all(chunks.map(async c => (await (await app.get(c)).text())))
      return code.join('\n')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('leaves the helper out until an island writes module state while it renders', async () => {
    expect(await ship('')).not.toContain('pru-island[s]')
    expect(await ship('items.value = 2')).toContain('pru-island[s]')
  }, 60_000)
})
