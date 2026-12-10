// Module-state seeding across the cases the 3 Dec audit named (#443): spa and region swaps, array unshift, a write that fails, a signal no other file imports, and requests that overlap.

import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { testApp, testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const SPA = join(import.meta.dir, '../../plugin-spa/src/index.ts')
const fixtures = useTempFixtures('prunelle-seeding-443-')
let dir: string
let browser: BrowserTest

afterAll(async () => {
  await browser?.close()
})

beforeAll(async () => {
  dir = fixtures.makeApp({
    'prunelle.config.ts': `
      import { defineConfig } from 'prunelle/config'
      import { spa } from ${JSON.stringify(SPA)}
      export default defineConfig({ plugins: [spa()] })
    `,
    'src/state.ts': `
      import { signal, store } from 'prunelle'
      export const items = signal(0)
      export const cart = store({ lines: [1, 2] as number[], rows: [{ q: 1 }, { q: 2 }] })
      export const locked = store(Object.freeze({ n: 1 }))
    `,
    'src/components/Badge.tsx': `
      import { items } from '../state'
      export function Badge({ id }: { id: string }) {
        return <output id={id}>{items.value}</output>
      }
    `,
    'src/components/SetItems.tsx': `
      import { items } from '../state'
      export function SetItems({ n }: { n: number }) {
        items.value = n
        return <output id="set">{items.value}</output>
      }
    `,
    'src/components/Unshift.tsx': `
      import { cart } from '../state'
      export function Unshift({ n }: { n: number }) {
        if (cart.lines.length < 3) {
          cart.lines.unshift(n)
          cart.rows.unshift({ q: n })
        }
        cart.rows[1]!.q = 9
        return <output id="unshift">{cart.lines.join(',')}</output>
      }
    `,
    'src/components/Lines.tsx': `
      import { cart } from '../state'
      export function Lines({ id }: { id: string }) {
        return <output id={id}>{cart.lines.join(',')}|{cart.rows.map(r => r.q).join(',')}</output>
      }
    `,
    'src/components/TryLocked.tsx': `
      import { locked } from '../state'
      export function TryLocked() {
        try { (locked as { n: number }).n = 2 } catch {}
        return <output id="try">{locked.n}</output>
      }
    `,
    'src/components/ReadLocked.tsx': `
      import { locked } from '../state'
      export function ReadLocked() {
        return <output id="read">{locked.n}</output>
      }
    `,
    'src/components/Hidden.tsx': `
      import { signal } from 'prunelle'
      const count = signal(0)
      export function Hidden() {
        count.value = 5
        return <button id="hidden" type="button" onClick={() => count.value++}>{count.value}</button>
      }
    `,
    'src/routes/unshift.tsx': `
      import { Lines } from '../components/Lines'
      import { Unshift } from '../components/Unshift'
      export default function Page() { return <main><Unshift n={0} /><Lines id="lines" /></main> }
    `,
    'src/components/Bad.tsx': `
      import { cart } from '../state'
      export function Bad() {
        cart.rows[0]!.q = 10n as unknown as number
        return <output>bad</output>
      }
    `,
    'src/routes/bad.tsx': `
      import { Bad } from '../components/Bad'
      export default function Page() { return <main><Bad /></main> }
    `,
    'src/routes/plain.tsx': `
      import { Lines } from '../components/Lines'
      export default function Page() { return <main><Lines id="lines" /></main> }
    `,
    'src/routes/locked.tsx': `
      import { ReadLocked } from '../components/ReadLocked'
      import { TryLocked } from '../components/TryLocked'
      export default function Page() { return <main><TryLocked /><ReadLocked /></main> }
    `,
    'src/routes/hidden.tsx': `
      import { Hidden } from '../components/Hidden'
      export default function Page() { return <main><Hidden /></main> }
    `,
    'src/routes/conc.tsx': `
      import type { RequestContext } from 'prunelle/server'
      import { Badge } from '../components/Badge'
      import { SetItems } from '../components/SetItems'
      export async function load(ctx: RequestContext) {
        const n = Number(ctx.url.searchParams.get('n'))
        await Bun.sleep(40 - n * 3)
        return { n }
      }
      export default function Page({ data }: { data: { n: number } }) { return <main><SetItems n={data.n} /><Badge id="badge" /></main> }
    `,
    'src/routes/spa-a.tsx': `
      import { Badge } from '../components/Badge'
      import { SetItems } from '../components/SetItems'
      export default function Page() { return <main><h1>A</h1><SetItems n={1} $hydrate="interaction" /><Badge id="badge" /><a id="go" href="/spa-b">B</a></main> }
    `,
    'src/routes/spa-b.tsx': `
      import { Badge } from '../components/Badge'
      import { SetItems } from '../components/SetItems'
      export default function Page() { return <main><h1>B</h1><SetItems n={7} $hydrate="interaction" /><Badge id="badge" /><a id="back" href="/spa-a">A</a></main> }
    `,
    'src/late.ts': `
      import { signal } from 'prunelle'
      export const late = signal(0)
    `,
    'src/components/Late.tsx': `
      import { late } from '../late'
      export function Late() {
        late.value = 4
        return <output id="late">{late.value}</output>
      }
      export function LateRead() {
        return <output id="late-read">{late.value}</output>
      }
    `,
    'src/routes/spa-c.tsx': `
      import { Late, LateRead } from '../components/Late'
      export default function Page() { return <main><h1>C</h1><Late $hydrate="interaction" /><LateRead /></main> }
    `,
    'src/routes/spa-d.tsx': `
      export default function Page() { return <main><h1>D</h1><a id="to-c" href="/spa-c">C</a></main> }
    `,
    'src/routes/region.tsx': `
      import { Region } from 'prunelle'
      import type { RequestContext } from 'prunelle/server'
      import { Badge } from '../components/Badge'
      import { SetItems } from '../components/SetItems'
      export function load(ctx: RequestContext) { return { n: Number(ctx.url.searchParams.get('n') ?? 2) } }
      export default function Page({ data }: { data: { n: number } }) {
        return (
          <main>
            <Badge id="outside" />
            <a id="next" href="/region?n=8" data-pru-target="pane">Next</a>
            <Region name="pane"><SetItems n={data.n} $hydrate="interaction" /><Badge id="inside" /></Region>
          </main>
        )
      }
    `,
  }, { linkWorkspace: true })
  browser = await testBrowser({ root: dir })
}, 120_000)

describe('seeding across swaps (#443)', () => {
  it('reads what a spa navigation seeded in the islands of the new page', async () => {
    const page = await browser.open('/spa-a')
    expect(await page.text('#badge')).toBe('1')
    await page.click('#go')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'B')
    await page.waitFor(() => document.getElementById('badge')?.textContent === '7')
    await page.click('#back')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    await page.waitFor(() => document.getElementById('badge')?.textContent === '1')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('reads what a spa navigation seeded in a module the page had not loaded yet', async () => {
    const page = await browser.open('/spa-d')
    await page.click('#to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    await page.waitFor(() => document.getElementById('late-read')?.textContent === '4')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('reads what a region swap seeded, in the islands of the region and outside it', async () => {
    const page = await browser.open('/region')
    expect(await page.text('#inside')).toBe('2')
    await page.click('#next')
    await page.waitFor(() => document.getElementById('inside')?.textContent === '8')
    await page.waitFor(() => document.getElementById('outside')?.textContent === '8')
    expect(page.errors).toEqual([])
  }, 30_000)
})

describe('seeding what a server render wrote (#443)', () => {
  it('seeds an array unshift and a write to the element it moved', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    const html = await (await app.get('/unshift')).text()
    expect(html).toContain('0,1,2<!---->|<!---->0,9,2')
    expect(app.errors).toEqual([])
    const page = await browser.open('/unshift')
    expect(await page.text('#lines')).toBe('0,1,2|0,9,2')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('leaves a write that failed out of what the page carries and of what the next island renders', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    const res = await app.get('/locked')
    const html = await res.text()
    expect(app.errors).toEqual([])
    expect(res.status).toBe(200)
    expect(html).toContain('<output id="read">1</output>')
    expect(html).not.toContain(' s="')
  }, 30_000)

  it('takes back a write the browser cannot be handed, so the next request does not see it', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    expect((await app.get('/bad')).status).toBe(500)
    const html = await (await app.get('/plain')).text()
    expect(html).toContain('1,2<!---->|<!---->1,2')
    expect(html).not.toContain(' s="')
  }, 30_000)

  it('seeds a signal no file exports, in an app where no file does', async () => {
    const only = fixtures.makeApp({
      'src/components/Only.tsx': `
        import { signal } from 'prunelle'
        const count = signal(0)
        export function Writer() {
          count.value = 5
          return <output id="writer">{count.value}</output>
        }
        export function Reader() {
          return <button id="reader" type="button" onClick={() => count.value++}>{count.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import { Reader, Writer } from '../components/Only'
        export default function Page() { return <main><Writer $hydrate="interaction" /><Reader /></main> }
      `,
    }, { linkWorkspace: true })
    const alone = await testBrowser({ root: only })
    try {
      const page = await alone.open('/')
      expect(await page.text('#reader')).toBe('5')
      await page.click('#reader')
      await page.waitFor(() => document.getElementById('reader')?.textContent === '6')
      expect(page.errors).toEqual([])
    }
    finally {
      await alone.close()
    }
  }, 60_000)

  it('renders and seeds only its own writes when requests overlap', async () => {
    await using app = await testApp({ root: dir, prebuilt: true })
    const ns = Array.from({ length: 12 }, (_, i) => i + 1)
    const pages = await Promise.all(ns.map(async n => (await app.get(`/conc?n=${n}`)).text()))
    for (const [i, html] of pages.entries()) {
      const n = ns[i]!
      expect(html).toContain(`<output id="badge">${n}</output>`)
      const seeds = [...html.matchAll(/ s="([^"]*)"/g)].map(m => JSON.parse(m[1]!.replaceAll('&quot;', '"')) as unknown[])
      expect(seeds).toEqual([[[expect.any(String), [], n]]])
    }
    expect(app.errors).toEqual([])
  }, 30_000)
})
