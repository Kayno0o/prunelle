import type { BrowserPage, BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-regions-browser-'))
const SPA = join(import.meta.dir, '../../plugin-spa/src/index.ts')
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  writeFileSync(join(dir, 'prunelle.config.ts'), `
    import { defineConfig } from 'prunelle/config'
    import { spa } from ${JSON.stringify(SPA)}
    export default defineConfig({ plugins: [spa()] })
  `)
  writeFileSync(join(dir, 'src/components/Counter.tsx'), `
    import { signal } from 'prunelle'
    export function Counter() {
      const count = signal(0)
      return <button id="counter" type="button" onClick={() => count.value++}>{count.value}</button>
    }
  `)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    import { Counter } from '../components/Counter'
    const FRUIT = ['apple', 'apricot', 'banana', 'blueberry', 'cherry', 'cranberry', 'date']
    export async function load(ctx: RequestContext) {
      const q = ctx.url.searchParams.get('q') ?? ''
      const icon = ctx.url.searchParams.get('icon') ?? ''
      const page = Number(ctx.url.searchParams.get('page') ?? 1)
      if (ctx.url.searchParams.has('slow'))
        await Bun.sleep(250)
      const all = FRUIT.filter(f => f.includes(q))
      return { q, icon, page, items: all.slice((page - 1) * 2, page * 2), more: all.length > page * 2 }
    }
    export default function Home({ data }: { data: { q: string, icon: string, page: number, items: string[], more: boolean } }) {
      return (
        <main>
          <form id="search" method="get" data-pru-target="results" data-pru-live>
            <input id="q" type="search" name="q" value={data.q} data-pru-sync />
            <input type="hidden" name="icon" value={data.icon} data-pru-sync />
          </form>
          <a id="outside" href="/?q=&icon=" data-pru-target="pane" data-pru-sync="q icon">Outside</a>
          <a id="slow" href="/?slow=1&icon=slow" data-pru-target="pane">Slow</a>
          <a id="bad" href="/?icon=bad" data-pru-target="nope">Bad</a>
          <div id="hover" data-pru-prefetch><a id="warm" href="/?icon=warm" data-pru-target="pane">Warm</a></div>
          <Region name="results" id="results">
            <ul>{data.items.map(i => <li><a class="item" href={'/?q=' + data.q + '&icon=' + i} data-pru-target="pane" data-pru-sync="q">{i}</a></li>)}</ul>
            {data.more && <a id="more" href={'/?q=' + data.q + '&icon=' + data.icon + '&page=' + (data.page + 1)} data-pru-target="results" data-pru-append>More</a>}
          </Region>
          <Region name="pane" aria-label="Icon detail">
            <h2 id="icon">{data.icon || 'none'}</h2>
            <Counter />
          </Region>
        </main>
      )
    }
  `)
  // A live-search region around a sidebar and a list, and Load more appending to the list alone (#3621); its title follows the query (#3622).
  // Hands refreshRegion to the test's scripts, the way an app's island imports it (#3624).
  writeFileSync(join(dir, 'src/components/Refresher.tsx'), `
    import { onMount, refreshRegion } from 'prunelle'
    import { prefetch } from ${JSON.stringify(join(SPA, '../client.ts'))}
    export function Refresher() {
      onMount(() => { Object.assign(window, { __refresh: refreshRegion, __prefetch: prefetch }) })
      return <span id="refresher" />
    }
  `)
  writeFileSync(join(dir, 'src/routes/sets.tsx'), `
    import { Head, Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    import { Refresher } from '../components/Refresher'
    const FRUIT = ['apple', 'apricot', 'banana', 'blueberry', 'cherry', 'cranberry', 'date']
    let renders = 0
    export function load(ctx: RequestContext) {
      const q = ctx.url.searchParams.get('q') ?? ''
      const page = Number(ctx.url.searchParams.get('page') ?? 1)
      const all = FRUIT.filter(f => f.includes(q))
      return { q, page, items: all.slice((page - 1) * 2, page * 2), more: all.length > page * 2, renders: ++renders }
    }
    export default function Sets({ data }: { data: { q: string, page: number, items: string[], more: boolean, renders: number } }) {
      return (
        <main>
          <Refresher />
          <Head><title>{'Sets: ' + data.q}</title></Head>
          <form id="search" method="get" data-pru-target="results" data-pru-live>
            <input id="q" type="search" name="q" value={data.q} data-pru-sync />
          </form>
          <Region name="results" id="results">
            <aside id="side">side {data.q}</aside>
            <Region name="count"><output id="count">{data.renders}</output></Region>
            <Region name="sets" id="sets">
              <ul>{data.items.map(i => <li id={i}>{i}</li>)}</ul>
              {data.more && <a id="more" href={'/sets?q=' + data.q + '&page=' + (data.page + 1)} data-pru-target="sets" data-pru-append>More</a>}
            </Region>
          </Region>
        </main>
      )
    }
  `)
  // A page that swaps a body region: two scrollers in it, nav links outside it, a hash target, a POST form (#3640).
  writeFileSync(join(dir, 'src/swap.css'), '#inner, #kept, #scrolled { height: 100px; overflow: auto; }\n')
  writeFileSync(join(dir, 'src/routes/swap.tsx'), `
    import '../swap.css'
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) {
      return { n: ctx.url.searchParams.get('n') ?? '1', saved: ctx.url.searchParams.get('saved') ?? '' }
    }
    const lines = (count: number) => Array.from({ length: count }, (_, i) => <p>line {i}</p>)
    export default function Swap({ data }: { data: { n: string, saved: string } }) {
      return (
        <main>
          <nav>
            <a id="n1" href="/swap?n=1">One</a>
            <a id="n2" href="/swap?n=2">Two</a>
          </nav>
          <a id="push" href="/swap?n=2" data-pru-target="body">Go two</a>
          <a id="pushk" href="/swap?n=2" data-pru-target="kept">Go two kept</a>
          <a id="pushs" href="/swap?n=2" data-pru-target="scrolled">Go two scrolled</a>
          <a id="jump" href="/swap?n=1#sec" data-pru-target="body">Jump</a>
          <a id="jumpfar" href="/swap?n=3#far" data-pru-target="body">Jump far</a>
          <a id="jumpquery" href="/swap?n=2#sec" data-pru-target="body">Jump to two</a>
          <form id="filter" method="get" action="/swap" data-pru-target="body" data-pru-live>
            <input name="a" value="" />
            <input name="b" value="x" />
          </form>
          <form id="toggle" method="get" action="/swap" data-pru-target="body">
            <input type="hidden" name="f" value="1" />
            <button id="foff" name="f" value="">F off</button>
            <button id="fon" name="f" value="2">F two</button>
            <button id="goff" name="g" value="">G off</button>
            <input type="hidden" name="g" value="1" />
            <input name="e" value="" aria-label="E" />
          </form>
          <input type="hidden" form="toggle" name="h" value="1" />
          <button id="hoff" form="toggle" name="h" value="">H off</button>
          <form id="post" method="post" action="/swap-save" data-pru-target="body">
            <input name="v" value="42" />
            <button type="submit">Save</button>
          </form>
          <Region name="body" id="body">
            <div id="inner" data-pru-keep-scroll="inner">{lines(40)}</div>
            <div id="plain">{lines(40)}</div>
            <h2 id="sec">Section</h2>
            <p id="state">n={data.n} saved={data.saved}</p>
            {data.n === '3' && <h2 id="far">Far</h2>}
            {lines(60)}
          </Region>
          <Region name="kept" id="kept" data-pru-keep-scroll="kept">
            <p id="kstate">n={data.n}</p>
            {lines(40)}
          </Region>
          <Region name="scrolled" id="scrolled">
            <p id="sstate">n={data.n}</p>
            {lines(40)}
          </Region>
          {lines(80)}
        </main>
      )
    }
  `)
  writeFileSync(join(dir, 'src/routes/swap-save.ts'), `
    import type { RequestContext } from 'prunelle/server'
    let posts = 0
    export function GET() { return new Response(String(posts)) }
    export function POST(ctx: RequestContext) { posts++; return ctx.redirect('/swap?saved=1', 303) }
  `)
  // Pages with no region, and one whose region sits in a component: only the second kind loads the regions client (#3640).
  writeFileSync(join(dir, 'src/routes/plain.tsx'), `export default function Plain() { return <main><h1>Plain</h1><a href="/swap">Swap</a></main> }`)
  writeFileSync(join(dir, 'src/routes/tall.tsx'), `export default function Tall() { return <main>{Array.from({ length: 80 }, (_, i) => <p id={'line-' + i}>line {i}</p>)}</main> }`)
  writeFileSync(join(dir, 'src/actions.ts'), `
    import { action } from 'prunelle/server'
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate(raw: unknown) {
          const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
          return { value: { email: String(o.email ?? '') } }
        },
      },
    }
    export const checkEmail = action(schema, async (input, ctx) => {
      if (input.email === 'taken@example.com')
        return ctx.deny(422, 'Email denied', { email: 'Already taken' })
      return ctx.redirect('/action-region?ok=1', 303)
    }, { flashFields: ['email'] })
  `)
  writeFileSync(join(dir, 'src/routes/action-region.tsx'), `
    import { Region } from 'prunelle'
    import { getActionError } from 'prunelle/server'
    import { checkEmail } from '../actions'
    export default function ActionRegion({ locals }: { locals: App.Locals }) {
      const err = getActionError(locals)
      return (
        <main>
          <Region name="form">
            {err && <p id="flash-err" role="alert">{err.error}</p>}
            <form id="act-form" method="post" action={checkEmail} data-pru-target="form">
              <input id="act-email" name="email" value={err?.values?.email ?? 'taken@example.com'} />
              {err?.fieldErrors?.email && <p id="field-err">{err.fieldErrors.email}</p>}
              <button id="act-send" type="submit">Send</button>
            </form>
          </Region>
        </main>
      )
    }
  `)
  writeFileSync(join(dir, 'src/persist.css'), '#pbox { height: 100px; overflow: auto; } #sframe { height: 120px; width: 300px; }\n')
  writeFileSync(join(dir, 'src/routes/persist-scroll.tsx'), `
    import '../persist.css'
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) {
      return { tab: ctx.url.searchParams.get('tab') ?? '1' }
    }
    const lines = (count: number) => Array.from({ length: count }, (_, i) => <p>row {i}</p>)
    export default function PersistScroll({ data }: { data: { tab: string } }) {
      return (
        <main>
          <a id="swap-tab" href="/persist-scroll?tab=2" data-pru-target="view">Tab 2</a>
          <Region name="view" id="view">
            <p id="tab-state">tab={data.tab}</p>
            <div id="pbox" data-persist="box">{lines(40)}</div>
            <iframe id="sframe" title="Tall" src="/tall" data-persist="tall-frame" />
          </Region>
        </main>
      )
    }
  `)
  writeFileSync(join(dir, 'src/components/Panel.tsx'), `
    import { Region } from 'prunelle'
    export function Panel() { return <Region name="panel"><p>panel</p></Region> }
  `)
  writeFileSync(join(dir, 'src/routes/composed.tsx'), `
    import { Panel } from '../components/Panel'
    export default function Composed() { return <main><Panel /></main> }
  `)
  // A filter view swapped whole: a live search field and an iframe kept by key, one element only some answers carry, and an answer with a key twice (#327).
  writeFileSync(join(dir, 'src/routes/persist.tsx'), `
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) {
      const p = ctx.url.searchParams
      return { q: p.get('q') ?? '', doc: p.get('doc') ?? 'a', gone: p.has('gone'), dup: p.has('dup') }
    }
    export default function Persist({ data }: { data: { q: string, doc: string, gone: boolean, dup: boolean } }) {
      return (
        <main>
          <a id="same" href={'/persist?doc=' + data.doc + '&q=same'} data-pru-target="view">Same</a>
          <a id="other" href="/persist?doc=b&gone=1" data-pru-target="view">Other</a>
          <a id="dup" href="/persist?dup=1" data-pru-target="view">Dup</a>
          <Region name="view" id="view">
            <form id="pform" method="get" action="/persist" data-pru-target="view" data-pru-live>
              <input type="hidden" name="slow" value="1" />
              <input id="pq" type="search" name="q" value={data.q} data-persist="q" />
              <select id="psort" name="sort"><option value="">-</option><option value="new">New</option></select>
            </form>
            <input type="hidden" form="pform" name="doc" value={data.doc} />
            <p id="pstate">q={data.q} doc={data.doc}</p>
            <Region name="frame"><iframe id="pframe" title="Page" src={'/plain?doc=' + data.doc} data-persist={'frame-' + data.doc} /></Region>
            {!data.gone && <span id="pgone" data-persist="gone">kept</span>}
            {data.dup && <><i data-persist="d" /><i data-persist="d" /></>}
          </Region>
        </main>
      )
    }
  `)
  browser = await testBrowser({ root: dir })
}, 90_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

// A marker on window survives only while the document does, so a full load shows as its loss.
async function open(path = '/'): Promise<BrowserPage> {
  const page = await browser.open(path)
  await page.evaluate('window.__marker = 1')
  return page
}
const marker = (page: BrowserPage) => page.evaluate('window.__marker === 1')
const fetches = (page: BrowserPage) => page.evaluate<string[]>(`performance.getEntriesByType('resource').filter(e => e.initiatorType === 'fetch').map(e => new URL(e.name).search)`)

describe('regions() swaps one region of a page (#3597)', () => {
  it('swaps the pane from a link: only the region is fetched, the island hydrates, focus and the busy state follow', async () => {
    const page = await open('/?q=a')
    const whole = await page.evaluate<number>(`fetch('/?q=a').then(r => r.text()).then(t => t.length)`)
    await page.click('a.item')
    await page.waitFor(() => document.getElementById('icon')?.textContent === 'apple')
    expect(await marker(page)).toBe(true)
    expect(await page.evaluate('location.search')).toBe('?q=a&icon=apple')
    expect(await page.evaluate('document.activeElement?.getAttribute("data-pru-region")')).toBe('pane')
    const size = await page.evaluate<number>(`performance.getEntriesByType('resource').filter(e => e.initiatorType === 'fetch' && e.name.includes('icon=apple'))[0].decodedBodySize`)
    expect(size).toBeLessThan(whole / 2)
    await page.click('#counter')
    await page.waitFor(() => document.getElementById('counter')?.textContent === '1')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('keeps links and fields outside the region in step with the URL (data-pru-sync)', async () => {
    const page = await open('/')
    await page.click('a.item')
    await page.waitFor(() => document.getElementById('icon')?.textContent === 'apple')
    expect(await page.evaluate('document.querySelector("input[name=icon]").value')).toBe('apple')
    expect(await page.evaluate('document.getElementById("outside").getAttribute("href")')).toBe('/?q=&icon=apple')
  }, 30_000)

  it('goes back and forward through the pane without a reload', async () => {
    const page = await open('/')
    const pane = (text: string) => page.waitFor(`#icon[data-t="${text}"]`)
    await page.evaluate('new MutationObserver(() => { const h = document.getElementById("icon"); if (h) h.dataset.t = h.textContent }).observe(document.body, { childList: true, subtree: true })')
    await page.evaluate('window.__spaFetches = 0; const f = window.fetch; window.fetch = (u, o) => { if (o && o.headers && o.headers["x-pru-spa"]) window.__spaFetches++; return f(u, o) }')
    await page.click('a.item')
    await pane('apple')
    await page.click('#warm')
    await pane('warm')
    await page.evaluate('history.back()')
    await pane('apple')
    expect(await page.evaluate('location.search')).toBe('?q=&icon=apple')
    await page.evaluate('history.back()')
    await pane('none')
    expect(await page.evaluate('location.search')).toBe('')
    await page.evaluate('history.forward()')
    await pane('apple')
    await page.evaluate('history.forward()')
    await pane('warm')
    expect(await marker(page)).toBe(true)
    expect(await page.evaluate('window.__spaFetches')).toBe(0)
  }, 30_000)

  it('adds no history entry for a link to the URL the page already has', async () => {
    const page = await open('/')
    await page.click('#warm')
    await page.waitFor(() => document.getElementById('icon')?.textContent === 'warm')
    const before = await page.evaluate<number>('history.length')
    await page.click('#warm')
    await page.waitFor(() => performance.getEntriesByType('resource').filter(e => e.name.includes('icon=warm')).length === 2)
    await Bun.sleep(30)
    expect(await page.evaluate('history.length')).toBe(before)
  }, 30_000)

  it('appends the next page into the region, drops the clicked link and adds no history entry', async () => {
    const page = await open('/')
    const before = await page.evaluate<number>('history.length')
    await page.click('#more')
    await page.waitFor(() => document.querySelectorAll('#results li').length === 4)
    expect(await page.evaluate('document.querySelectorAll("#more").length')).toBe(1)
    expect(await page.evaluate('document.getElementById("more").getAttribute("href")')).toContain('page=3')
    expect(await page.evaluate('history.length')).toBe(before)
    expect(await page.evaluate('location.search')).toBe('?q=&icon=&page=2')
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('swaps the results while typing: one history entry per typing burst, a new one after a pause', async () => {
    const page = await open('/')
    const type = (value: string) => page.evaluate(`(() => { const q = document.getElementById('q'); q.value = ${JSON.stringify(value)}; q.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    const before = await page.evaluate<number>('history.length')
    await type('b')
    await page.waitFor(() => location.search.includes('q=b'))
    await type('bl')
    await page.waitFor(() => document.querySelectorAll('#results li').length === 1)
    expect(await page.evaluate('location.search')).toContain('q=bl')
    expect(await page.evaluate('history.length')).toBe(before + 1)
    await Bun.sleep(1080)
    await type('c')
    await page.waitFor(() => location.search.includes('q=c'))
    expect(await page.evaluate('history.length')).toBe(before + 2)
    await page.evaluate('history.back()')
    await page.waitFor(() => location.search.includes('q=bl'))
    await page.waitFor(() => document.querySelector('#results li a')?.textContent === 'blueberry')
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('marks the region aria-busy while a fetch is slow, and clears it after the swap', async () => {
    const page = await open('/')
    await page.click('#slow')
    await page.waitFor('[data-pru-region="pane"][aria-busy="true"]')
    await page.waitFor(() => document.getElementById('icon')?.textContent === 'slow')
    expect(await page.evaluate('document.querySelector("[data-pru-region=pane]").hasAttribute("aria-busy")')).toBe(false)
  }, 30_000)

  it('prefetches a region link on hover inside data-pru-prefetch and swaps from that answer', async () => {
    const page = await open('/')
    await page.evaluate('document.getElementById("warm").dispatchEvent(new Event("pointerover", { bubbles: true }))')
    await page.waitFor(() => performance.getEntriesByType('resource').some(e => e.name.includes('icon=warm')))
    await page.click('#warm')
    await page.waitFor(() => document.getElementById('icon')?.textContent === 'warm')
    expect((await fetches(page)).filter(s => s.includes('icon=warm'))).toHaveLength(1)
  }, 30_000)

  it('loads the link normally, naming the missing region, when the page has none', async () => {
    const page = await open('/')
    await page.click('#bad')
    await page.waitFor(() => location.search === '?icon=bad')
    expect(page.errors.some(e => e.includes('has no <Region name="nope">'))).toBe(true)
  }, 30_000)

  describe('a region inside another (#3621)', () => {
    const type = (page: BrowserPage, value: string) => page.evaluate(`(() => { const q = document.getElementById('q'); q.value = ${JSON.stringify(value)}; q.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    const items = (page: BrowserPage) => page.evaluate<string>('[...document.querySelectorAll("#sets li")].map(li => li.textContent).join()')

    it('appends Load more to the inner list alone: one sidebar, the list grown', async () => {
      const page = await open('/sets')
      await page.click('#more')
      await page.waitFor(() => document.querySelectorAll('#sets li').length === 4)
      expect(await items(page)).toBe('apple,apricot,banana,blueberry')
      expect(await page.evaluate('document.querySelectorAll("#side").length')).toBe(1)
      expect(await page.evaluate('document.querySelectorAll("#more").length')).toBe(1)
      expect(await marker(page)).toBe(true)
      expect(page.errors).toEqual([])
    }, 30_000)

    it('scrolls without a fetch to a #hash of the first page or of a page Load more appended, until the list is swapped', async () => {
      const page = await open('/sets')
      await page.click('#more')
      await page.waitFor(() => document.querySelectorAll('#sets li').length === 4)
      await page.evaluate('window.__fetches = 0; window.fetch = (f => (u, o) => { window.__fetches++; return f(u, o) })(window.fetch)')
      await page.evaluate('(() => { for (const [id, href] of [["tofirst", "/sets#apricot"], ["toappended", "/sets?q=&page=2#blueberry"]]) { const a = document.createElement("a"); a.id = id; a.href = href; a.dataset.pruTarget = "sets"; a.textContent = id; document.body.append(a) } })()')
      await page.click('#toappended')
      await page.waitFor(() => location.hash === '#blueberry')
      await page.click('#tofirst')
      await page.waitFor(() => location.hash === '#apricot')
      expect(await items(page)).toBe('apple,apricot,banana,blueberry')
      expect(await page.evaluate('window.__fetches')).toBe(0)
      await type(page, 'a')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      await page.evaluate('window.__fetches = 0')
      await page.click('#tofirst')
      await page.waitFor(() => location.search === '' && document.querySelectorAll('#sets li').length === 2)
      expect(await page.evaluate('location.hash + " " + window.__fetches')).toBe('#apricot 1')
    }, 30_000)

    it('finds the new inner region after the outer one is swapped, and appends to that one', async () => {
      const page = await open('/sets')
      await type(page, 'a')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      expect(await items(page)).toBe('apple,apricot')
      await page.click('#more')
      await page.waitFor(() => document.querySelectorAll('#sets li').length === 4)
      expect(await items(page)).toBe('apple,apricot,banana,cranberry')
      expect(await page.evaluate('document.querySelectorAll("#side").length')).toBe(1)
      expect(await page.evaluate('document.querySelectorAll("#results #sets").length')).toBe(1)
    }, 30_000)

    it('goes back and forward across an outer swap followed by an inner append', async () => {
      const page = await open('/sets')
      await type(page, 'a')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      await page.click('#more')
      await page.waitFor(() => document.querySelectorAll('#sets li').length === 4)
      await page.evaluate('history.back()')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side ')
      expect(await items(page)).toBe('apple,apricot')
      expect(await page.evaluate('location.search')).toBe('')
      await page.evaluate('history.forward()')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      expect(await page.evaluate('document.querySelectorAll("#side").length')).toBe(1)
      expect(await marker(page)).toBe(true)
    }, 30_000)

    it('keeps appended pages, fetching nothing, on back and forward across a #hash entry (#3623)', async () => {
      const page = await open('/sets')
      await page.click('#more')
      await page.waitFor(() => document.querySelectorAll('#sets li').length === 4)
      await page.evaluate('window.__fetches = 0; window.fetch = (f => (u, o) => { window.__fetches++; return f(u, o) })(window.fetch); location.hash = "top"')
      await page.evaluate('history.back()')
      await page.waitFor(() => location.hash === '')
      await page.evaluate('history.forward()')
      await page.waitFor(() => location.hash === '#top')
      await page.evaluate('history.back()')
      await page.waitFor(() => location.hash === '')
      await Bun.sleep(50)
      expect(await items(page)).toBe('apple,apricot,banana,blueberry')
      expect(await page.evaluate('window.__fetches')).toBe(0)
    }, 30_000)

    it('restores a region entry on back from a page spa() navigated to (#3623)', async () => {
      const page = await open('/sets')
      await type(page, 'a')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      await page.evaluate('(() => { const a = document.createElement("a"); a.id = "home"; a.href = "/"; a.textContent = "Home"; document.body.append(a) })()')
      await page.click('#home')
      await page.waitFor(() => location.pathname === '/' && document.getElementById('side') === null)
      await page.evaluate('history.back()')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side a')
      expect(await page.evaluate('location.search')).toBe('?q=a')
    }, 30_000)

    it('redraws a region of the current address from script: no history entry, focus kept, pru:region fired (#3624)', async () => {
      const page = await open('/sets?q=a')
      await page.waitFor(() => typeof (window as unknown as Record<string, unknown>).__refresh === 'function')
      const before = await page.evaluate<string>('document.getElementById("count").textContent')
      // A prefetched answer predates the change the refresh is for, so it is skipped.
      await page.evaluate('window.__prefetch(location.href, "results/count")')
      await page.evaluate('window.__events = []; addEventListener("pru:region", e => window.__events.push(e.detail.name)); window.__length = history.length; document.getElementById("q").focus()')
      await page.evaluate('window.__refresh("count")')
      expect(Number(await page.evaluate<string>('document.getElementById("count").textContent'))).toBe(Number(before) + 2)
      expect(await page.evaluate('history.length === window.__length')).toBe(true)
      expect(await page.evaluate('document.activeElement?.id')).toBe('q')
      expect(await page.evaluate('window.__events')).toEqual(['count'])

      expect(await page.evaluate('window.__refresh("nowhere").then(() => "resolved", e => e.message)')).toMatch(/prunelle: region "nowhere"/)
      expect(await marker(page)).toBe(true)
    }, 30_000)

    it('drops an inner fetch that is still out when the outer region is swapped', async () => {
      const page = await open('/sets')
      await page.evaluate(`(() => {
        const real = window.fetch
        window.__innerDone = false
        window.fetch = (u, o) => {
          if (!String(u).includes('page=2'))
            return real(u, o)
          const p = real(u, o)
          return new Promise(r => {
            window.__releaseInner = () => r(p.finally(() => { window.__innerDone = true }))
          })
        }
      })()`)
      await page.click('#more')
      await page.waitFor(() => typeof (window as unknown as Record<string, unknown>).__releaseInner === 'function')
      await type(page, 'b')
      await page.waitFor(() => document.getElementById('side')?.textContent === 'side b')
      await page.evaluate('window.__releaseInner()')
      await page.waitFor(() => (window as unknown as Record<string, unknown>).__innerDone === true)
      await Bun.sleep(30)
      expect(await items(page)).toBe('banana,blueberry')
    }, 30_000)
  })

  describe('a region swap retitles the page (#3622)', () => {
    it('sets the title the page renders at the new URL, and restores it on back and forward', async () => {
      const page = await open('/sets')
      expect(await page.evaluate('document.title')).toBe('Sets:')
      await page.evaluate(`(() => { const q = document.getElementById('q'); q.value = 'b'; q.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await page.waitFor(() => document.title === 'Sets: b')
      await page.evaluate('history.back()')
      await page.waitFor(() => document.title === 'Sets:')
      await page.evaluate('history.forward()')
      await page.waitFor(() => document.title === 'Sets: b')
    }, 30_000)
  })
})

describe('a region swap keeps the [data-persist] elements the user is in (#327)', () => {
  const pstate = (page: BrowserPage, text: string) => page.waitFor(`#pstate[data-t="${text}"]`)
  async function persistPage(path = '/persist'): Promise<BrowserPage> {
    const page = await open(path)
    await page.waitFor(() => (document.getElementById('pframe') as HTMLIFrameElement | null)?.contentDocument?.readyState === 'complete')
    await page.evaluate(`(() => {
      window.__pseen = []
      new MutationObserver(() => {
        const s = document.getElementById('pstate')
        if (s && s.dataset.t !== s.textContent) {
          s.dataset.t = s.textContent
          window.__pseen.push(s.textContent)
        }
      }).observe(document.body, { childList: true, subtree: true })
      document.getElementById('pq').__live = 1
      document.getElementById('pframe').contentWindow.__live = 1
    })()`)
    return page
  }
  const frameKept = (page: BrowserPage) => page.evaluate('document.getElementById("pframe").contentWindow.__live === 1')
  const click = (page: BrowserPage, id: string) => page.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`)

  it('keeps a live search field\'s focus, caret and what was typed during the fetch, and an iframe of the same key', async () => {
    const page = await persistPage()
    await page.evaluate(`(async () => {
      let release
      const real = window.fetch
      window.fetch = (u, o) => {
        window.fetch = real
        const p = real(u, o)
        return new Promise(r => { release = () => r(p) })
      }
      const q = document.getElementById('pq')
      q.focus(); q.value = 'ap'; q.setSelectionRange(1, 1)
      q.dispatchEvent(new Event('input', { bubbles: true }))
      while (release === undefined)
        await new Promise(r => setTimeout(r, 5))
      q.value = 'apr'; q.setSelectionRange(3, 3)
      release()
    })()`)
    await pstate(page, 'q=ap doc=a')
    expect(await marker(page)).toBe(true)
    expect(await page.evaluate(`(() => { const q = document.getElementById('pq'); return [q.__live, document.activeElement === q, q.value, q.selectionStart] })()`)).toEqual([1, true, 'apr', 3])
    expect(await page.evaluate('"moveBefore" in Element.prototype')).toBe(true)
    expect(await frameKept(page)).toBe(true)
    expect(await page.evaluate('document.querySelectorAll("[data-persist=q]").length')).toBe(1)
  }, 30_000)

  it('replaces an element whose key the answer no longer has, and drops one the answer lacks', async () => {
    const page = await persistPage()
    await click(page, 'other')
    await pstate(page, 'q= doc=b')
    expect(await frameKept(page)).toBe(false)
    expect(await page.evaluate('document.getElementById("pframe").getAttribute("src")')).toBe('/plain?doc=b')
    expect(await page.evaluate('document.getElementById("pgone")')).toBe(null)
    expect(await page.evaluate('document.getElementById("pq").__live')).toBe(1)
  }, 30_000)

  it('keeps a focused field\'s focus and selection where the browser has no moveBefore', async () => {
    const page = await persistPage()
    await page.evaluate(`(() => {
      delete Element.prototype.moveBefore
      const q = document.getElementById('pq')
      q.focus(); q.value = 'banana'; q.setSelectionRange(1, 4)
      q.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await pstate(page, 'q=banana doc=a')
    expect(await page.evaluate(`(() => { const q = document.getElementById('pq'); return [q.__live, document.activeElement === q, q.value, q.selectionStart, q.selectionEnd] })()`)).toEqual([1, true, 'banana', 1, 4])
  }, 30_000)

  it('sends the live form on the page when a swap replaced it between a key and its timer, form="<id>" fields included (#328)', async () => {
    const page = await persistPage('/persist?doc=b')
    await page.evaluate(`(async () => {
      document.querySelector('#pform [name=slow]').remove()
      window.__hold = true
      window.fetch = (f => (u, o) => { const p = f(u, o); if (!window.__hold) return p; window.__hold = false; return new Promise(r => { window.__release = () => r(p) }) })(window.fetch)
      const q = document.getElementById('pq')
      q.focus(); q.value = 'a'
      q.dispatchEvent(new Event('input', { bubbles: true }))
      while (window.__release === undefined)
        await new Promise(r => setTimeout(r, 5))
      q.value = 'ap'
      q.dispatchEvent(new Event('input', { bubbles: true }))
      window.__release()
    })()`)
    // The state of the first answer may be swapped out before a wait for it starts: the page records each one.
    await pstate(page, 'q=ap doc=b')
    expect((await page.evaluate<string[]>('window.__pseen')).slice(-2)).toEqual(['q=a doc=b', 'q=ap doc=b'])
    expect(await page.evaluate('location.search')).toBe('?slow=1&q=ap&doc=b')
    expect(await page.evaluate('document.getElementById("pq").value')).toBe('ap')
  }, 30_000)

  it('reads the fields of the new form when the swap replaced the one typed in (#328)', async () => {
    const page = await persistPage()
    await page.evaluate(`(async () => {
      document.querySelector('#pform [name=slow]').remove()
      window.__hold = true
      window.fetch = (f => (u, o) => { const p = f(u, o); if (!window.__hold) return p; window.__hold = false; return new Promise(r => { window.__release = () => r(p) }) })(window.fetch)
      const old = document.getElementById('psort')
      old.value = 'new'
      old.dispatchEvent(new Event('input', { bubbles: true }))
      while (window.__release === undefined)
        await new Promise(r => setTimeout(r, 5))
      old.value = ''
      old.dispatchEvent(new Event('input', { bubbles: true }))
      window.__release()
      while (old.isConnected)
        await new Promise(r => setTimeout(r, 5))
      document.getElementById('psort').value = 'new'
    })()`)
    await page.waitFor(() => location.search === '?slow=1&sort=new&doc=a')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('loads the whole page, naming the key, when the answer has one key on two elements', async () => {
    const page = await persistPage()
    await click(page, 'dup')
    await page.waitFor(() => location.search === '?dup=1' && (window as { __marker?: number }).__marker === undefined)
    expect(page.errors.some(e => e.includes('data-persist="d"'))).toBe(true)
  }, 30_000)

  it('keeps a persisted iframe and scrollable box scroll position and focus across a region swap (#390)', async () => {
    const page = await open('/persist-scroll?tab=1')
    await page.waitFor(() => (document.getElementById('sframe') as HTMLIFrameElement | null)?.contentDocument?.readyState === 'complete')
    await page.evaluate(`(() => {
      document.getElementById('pbox').scrollTop = 180
      const frame = document.getElementById('sframe')
      frame.contentWindow.scrollTo(0, 320)
      frame.focus()
    })()`)
    expect(await page.evaluate('document.getElementById("pbox").scrollTop')).toBe(180)
    expect(await page.evaluate('Math.round(document.getElementById("sframe").contentWindow.scrollY)')).toBe(320)
    expect(await page.evaluate('document.activeElement?.id')).toBe('sframe')

    // Also test without moveBefore (fallback insertBefore resets scroll to 0 unless captured & restored)
    await page.evaluate('delete Element.prototype.moveBefore')
    await click(page, 'swap-tab')
    await page.waitFor(() => document.getElementById('tab-state')?.textContent === 'tab=2')
    await Bun.sleep(100)
    expect(await page.evaluate('document.getElementById("pbox").scrollTop')).toBe(180)
    expect(await page.evaluate('document.activeElement?.id')).toBe('sframe')
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('keeps a persisted iframe scroll offset with moveBefore and View Transitions across a region swap (#390)', async () => {
    const page = await open('/persist-scroll?tab=1')
    await page.waitFor(() => (document.getElementById('sframe') as HTMLIFrameElement | null)?.contentDocument?.readyState === 'complete')
    await page.evaluate(`(() => {
      const frame = document.getElementById('sframe')
      frame.contentWindow.scrollTo(0, 320)
      frame.focus()
    })()`)
    expect(await page.evaluate('Math.round(document.getElementById("sframe").contentWindow.scrollY)')).toBe(320)

    await click(page, 'swap-tab')
    await page.waitFor(() => document.getElementById('tab-state')?.textContent === 'tab=2')
    await Bun.sleep(150)
    expect(await page.evaluate('Math.round(document.getElementById("sframe").contentWindow.scrollY)')).toBe(320)
    expect(await page.evaluate('document.activeElement?.id')).toBe('sframe')
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('flashes a denied server action error inside a swapped region without duplicating history or leaking to a later full load (#572)', async () => {
    const page = await open('/action-region#top')
    const histBefore = await page.evaluate<number>('history.length')
    await page.click('#act-send')
    await page.waitFor(() => document.getElementById('flash-err')?.textContent === 'Email denied')
    expect(await marker(page)).toBe(true)
    expect(await page.evaluate('document.getElementById("field-err")?.textContent')).toBe('Already taken')
    expect(await page.evaluate('document.getElementById("act-email")?.getAttribute("aria-invalid")')).toBe('true')
    expect(await page.evaluate('document.getElementById("act-email")?.getAttribute("aria-describedby")')).toBe('field-err')
    expect(await page.evaluate('history.length')).toBe(histBefore)

    // Full page load after the region swap must NOT show the error again (cookie was deleted).
    const fresh = await open('/action-region')
    expect(await fresh.evaluate('document.getElementById("flash-err")')).toBe(null)
    expect(await fresh.evaluate('document.getElementById("act-email")?.hasAttribute("aria-invalid")')).toBe(false)
  }, 30_000)
})

describe('a region swap keeps the page in place (#3640)', () => {
  const scripts = (page: BrowserPage) => page.evaluate<string[]>(`performance.getEntriesByType('resource').filter(e => e.name.endsWith('.js')).map(e => new URL(e.name).pathname)`)
  const state = (page: BrowserPage, text: string) => page.waitFor(`#state[data-t="${text}"]`)
  // A swapped page shows its state from the region alone, so the tests wait on a mark the swap leaves.
  async function swapPage(path = '/swap?n=1'): Promise<BrowserPage> {
    const page = await open(path)
    await page.evaluate(`(() => {
      new MutationObserver(() => { const s = document.getElementById('state'); if (s) s.dataset.t = s.textContent }).observe(document.body, { childList: true, subtree: true })
      const s = document.getElementById('state'); s.dataset.t = s.textContent
      window.__vt = 0; const start = document.startViewTransition?.bind(document)
      if (start) document.startViewTransition = (cb) => { window.__vt++; return start(cb) }
      window.__fetches = 0; window.fetch = (f => (u, o) => { window.__fetches++; return f(u, o) })(window.fetch)
    })()`)
    return page
  }
  const click = (page: BrowserPage, id: string) => page.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`)

  it('loads the regions client only on routes whose tree renders a <Region>', async () => {
    const plain = await open('/plain')
    expect((await scripts(plain)).filter(s => s.includes('/regions-'))).toEqual([])
    expect((await scripts(plain)).length).toBeGreaterThan(0)
    expect((await scripts(await open('/swap'))).filter(s => s.includes('/regions-'))).toHaveLength(1)
    expect((await scripts(await open('/composed'))).filter(s => s.includes('/regions-'))).toHaveLength(1)
  }, 30_000)

  it('swaps inside a view transition, but not under reduced motion nor while typing', async () => {
    const page = await swapPage()
    await click(page, 'push')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('window.__vt')).toBe(1)
    await page.evaluate('history.back()')
    await state(page, 'n=1 saved=')
    expect(await page.evaluate('window.__vt')).toBe(2)
    await page.evaluate('const input = document.querySelector("#filter input[name=b]"); input.value = "y"; input.dispatchEvent(new Event("input", { bubbles: true }))')
    await page.waitFor(() => location.search.includes('b=y'))
    await Bun.sleep(50)
    expect(await page.evaluate('window.__vt')).toBe(2)
    await page.evaluate('window.matchMedia = q => ({ matches: q.includes("reduce") })')
    await click(page, 'push')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('window.__vt')).toBe(2)
  }, 30_000)

  it('swaps without a view transition when navigation.viewTransitions is false, as the page then carries no @view-transition rule (#326)', async () => {
    const page = await swapPage()
    await page.evaluate('for (const s of document.querySelectorAll("style")) if (s.textContent.includes("@view-transition")) s.remove()')
    await click(page, 'push')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('window.__vt')).toBe(0)
  }, 30_000)

  it('sends a click the browser gives to <html> during a swap\'s view transition to the link under the pointer (#326)', async () => {
    const page = await swapPage()
    await page.evaluate(`(async () => {
      document.getElementById('push').click()
      while (window.__vt === 0)
        await new Promise(r => setTimeout(r, 5))
      const r = document.getElementById('pushs').getBoundingClientRect()
      document.documentElement.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }))
    })()`)
    await page.waitFor('#sstate')
    await page.waitFor(() => document.getElementById('sstate')?.textContent === 'n=2')
    expect(await page.evaluate('location.search')).toBe('?n=2')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('keeps the scroll of a data-pru-keep-scroll element and of the window, and resets the region\'s own', async () => {
    const page = await swapPage()
    await page.evaluate('window.scrollTo(0, 150); document.getElementById("inner").scrollTop = 40; document.getElementById("scrolled").scrollTop = 60; document.getElementById("kept").scrollTop = 25')
    await click(page, 'push')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('document.getElementById("inner").scrollTop')).toBe(40)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(150)
    await click(page, 'pushk')
    await page.waitFor(() => document.getElementById('kstate')?.textContent === 'n=2')
    expect(await page.evaluate('document.getElementById("kept").scrollTop')).toBe(25)
    await click(page, 'pushs')
    await page.waitFor(() => document.getElementById('sstate')?.textContent === 'n=2')
    expect(await page.evaluate('document.getElementById("scrolled").scrollTop')).toBe(0)
  }, 30_000)

  it('restores the scroll an entry had on back and forward', async () => {
    const page = await swapPage()
    await page.evaluate('window.scrollTo(0, 150); document.getElementById("inner").scrollTop = 40; document.getElementById("scrolled").scrollTop = 60')
    await page.waitFor(() => {
      const s = (history.state as { __pruScroll?: { y?: number, k?: Record<string, number> } } | null)?.__pruScroll
      return Math.round(s?.y ?? -1) === 150 && s?.k?.inner === 40 && s?.k?.['region:scrolled'] === 60
    })
    await click(page, 'pushs')
    await page.waitFor(() => document.getElementById('sstate')?.textContent === 'n=2')
    await page.evaluate('window.scrollTo(0, 320); document.getElementById("inner").scrollTop = 10; document.getElementById("scrolled").scrollTop = 30')
    await page.waitFor(() => {
      const s = (history.state as { __pruScroll?: { y?: number, k?: Record<string, number> } } | null)?.__pruScroll
      return Math.round(s?.y ?? -1) === 320 && s?.k?.inner === 10 && s?.k?.['region:scrolled'] === 30
    })
    await page.evaluate('history.back()')
    await page.waitFor(() => document.getElementById('sstate')?.textContent === 'n=1')
    await page.waitFor(() => document.getElementById('scrolled')!.scrollTop === 60)
    expect(await page.evaluate('document.getElementById("inner").scrollTop')).toBe(40)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(150)
    await page.evaluate('history.forward()')
    await page.waitFor(() => document.getElementById('sstate')?.textContent === 'n=2')
    await page.waitFor(() => document.getElementById('scrolled')!.scrollTop === 30)
    expect(await page.evaluate('document.getElementById("inner").scrollTop')).toBe(10)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(320)
  }, 30_000)

  it('marks the links to the new URL aria-current, wherever they are, and clears the others', async () => {
    const page = await swapPage()
    await page.evaluate('document.getElementById("n1").setAttribute("aria-current", "page")')
    await click(page, 'push')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('document.getElementById("n2").getAttribute("aria-current")')).toBe('page')
    expect(await page.evaluate('document.getElementById("n1").hasAttribute("aria-current")')).toBe(false)
    expect(await page.evaluate('document.getElementById("push").getAttribute("aria-current")')).toBe('page')
  }, 30_000)

  it('scrolls to a #hash already on the page without a fetch, and to the hash of a swapped-in page', async () => {
    const page = await swapPage()
    await click(page, 'jump')
    await page.waitFor(() => location.hash === '#sec')
    expect(await page.evaluate('window.__fetches')).toBe(0)
    expect(await page.evaluate('window.scrollY > 100')).toBe(true)
    await page.evaluate('window.scrollTo(0, 0)')
    await click(page, 'jumpfar')
    await state(page, 'n=3 saved=')
    await page.waitFor(() => window.scrollY > 100)
    expect(await page.evaluate('location.search + location.hash')).toBe('?n=3#far')
    expect(await page.evaluate('window.__fetches')).toBe(1)
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('fetches a link to a #hash on the page when its query names another page', async () => {
    const page = await swapPage()
    await click(page, 'jumpquery')
    await state(page, 'n=2 saved=')
    expect(await page.evaluate('location.search + location.hash')).toBe('?n=2#sec')
    expect(await page.evaluate('window.__fetches')).toBe(1)
  }, 30_000)

  it('drops the empty fields of a GET form from the URL', async () => {
    const page = await swapPage()
    await page.evaluate('document.getElementById("filter").requestSubmit()')
    await page.waitFor(() => location.search === '?b=x')
    expect(await marker(page)).toBe(true)
  }, 30_000)

  it('lets a submit button with an empty value clear its name, wherever the same-named fields sit (#329)', async () => {
    for (const [button, search] of [['foff', '?g=1&h=1'], ['fon', '?f=1&f=2&g=1&h=1'], ['goff', '?f=1&h=1'], ['hoff', '?f=1&g=1']]) {
      const page = await swapPage()
      const shown = await page.evaluate<string>(`new Promise(r => {
        const start = location.search
        const end = Date.now() + 5000
        document.getElementById("toggle").requestSubmit(document.getElementById("${button}"))
        const t = setInterval(() => { if (location.search !== start || Date.now() > end) { clearInterval(t); r(location.search) } }, 10)
      })`)
      expect([button, shown]).toEqual([button, search])
      expect(await marker(page)).toBe(true)
    }
  }, 60_000)

  it('posts a form with a target through fetch, follows the redirect and swaps the region', async () => {
    const page = await swapPage()
    const before = await page.evaluate<number>('history.length')
    await page.evaluate('document.getElementById("post").requestSubmit()')
    await state(page, 'n=1 saved=1')
    expect(await page.evaluate('location.pathname + location.search')).toBe('/swap?saved=1')
    expect(await page.evaluate('history.length')).toBe(before + 1)
    expect(await marker(page)).toBe(true)
    expect(page.errors).toEqual([])
  }, 30_000)
})

describe('a region answered by another build loads the page whole (#331)', () => {
  // The page claims an older build than the server's, as a tab left open across a deploy does.
  const stale = (page: BrowserPage) => page.evaluate('document.querySelector("script[data-pru-build]").setAttribute("data-pru-build", "older")')
  const reloaded = () => (window as unknown as Record<string, unknown>).__marker === undefined && document.readyState === 'complete'

  it('loads the page a link names instead of swapping its region', async () => {
    const page = await open('/?q=a')
    await stale(page)
    await page.click('a.item')
    await page.waitFor(reloaded)
    expect(await page.evaluate('location.search')).toBe('?q=a&icon=apple')
    expect(await page.evaluate('document.getElementById("icon").textContent')).toBe('apple')
  }, 30_000)

  it('loads the page a live search asks for', async () => {
    const page = await open('/sets')
    await stale(page)
    await page.evaluate(`(() => { const q = document.getElementById('q'); q.value = 'b'; q.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await page.waitFor(reloaded)
    expect(await page.evaluate('location.search')).toBe('?q=b')
  }, 30_000)

  it('reloads the same entry for refreshRegion and for back and forward', async () => {
    const page = await open('/sets?q=a')
    await page.waitFor(() => typeof (window as unknown as Record<string, unknown>).__refresh === 'function')
    await stale(page)
    await page.evaluate('sessionStorage.setItem("length", String(history.length)); void window.__refresh("count")')
    await page.waitFor(reloaded)
    expect(await page.evaluate('location.search + " " + (String(history.length) === sessionStorage.getItem("length"))')).toBe('?q=a true')

    await page.evaluate('window.__marker = 1')
    await page.evaluate(`(() => { const q = document.getElementById('q'); q.value = 'b'; q.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await page.waitFor(() => document.getElementById('side')?.textContent === 'side b')
    await stale(page)
    await page.evaluate('sessionStorage.setItem("length", String(history.length)); history.back()')
    await page.waitFor(reloaded)
    expect(await page.evaluate('location.search + " " + (String(history.length) === sessionStorage.getItem("length"))')).toBe('?q=a true')
    expect(await page.evaluate('document.getElementById("side").textContent')).toBe('side a')
  }, 30_000)

  it('loads the page a posted form landed on, posting it once', async () => {
    const posts = (page: BrowserPage) => page.evaluate<number>('fetch("/swap-save").then(r => r.text()).then(Number)')
    const page = await open('/swap?n=1')
    const before = await posts(page)
    await stale(page)
    await page.evaluate('document.getElementById("post").requestSubmit()')
    await page.waitFor(reloaded)
    expect(await page.evaluate('location.pathname + location.search')).toBe('/swap?saved=1')
    expect(await posts(page)).toBe(before + 1)
  }, 30_000)
})

describe('core <Region> without any plugin: lazy island hydration & POST 422 validation swap (#379)', () => {
  it('swaps regions with zero plugins, lazily loads island runtime when a swap delivers <pru-island>, and swaps POST 422 HTML errors in place', async () => {
    const coreDir = mkdtempSync(join(tmpdir(), 'prunelle-core-regions-browser-'))
    mkdirSync(join(coreDir, 'src/routes'), { recursive: true })
    mkdirSync(join(coreDir, 'src/components'), { recursive: true })
    mkdirSync(join(coreDir, 'node_modules'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..'), join(coreDir, 'node_modules/prunelle'), 'dir')
    writeFileSync(join(coreDir, 'src/components/Counter.tsx'), `
      import { signal } from 'prunelle'
      export function Counter() {
        const count = signal(0)
        return <button id="swapped-counter" type="button" onClick={() => count.value++}>count={count.value}</button>
      }
    `)
    writeFileSync(join(coreDir, 'src/routes/index.tsx'), `
      import { Region } from 'prunelle'
      import type { RequestContext } from 'prunelle/server'
      import { Counter } from '../components/Counter'
      export function load(ctx: RequestContext) {
        return { mode: ctx.url.searchParams.get('mode') ?? 'plain' }
      }
      export async function POST(ctx: RequestContext) {
        const form = await ctx.request.formData()
        const email = String(form.get('email') ?? '')
        if (!email.includes('@')) {
          return new Response('<p id="val-err" role="alert">Invalid email: ' + email + '</p>', {
            status: 422,
            headers: { 'content-type': 'text/html; charset=utf-8', 'x-pru-region': 'form' },
          })
        }
        return ctx.redirect('/?mode=island', 303)
      }
      export default function Home({ data }: { data: { mode: string } }) {
        return (
          <main>
            <a id="to-island" href="/?mode=island" data-pru-target="pane">Show island</a>
            <Region name="pane">
              {data.mode === 'island' ? <Counter /> : <p id="plain-msg">plain</p>}
            </Region>
            <Region name="form">
              <form id="val-form" method="post" action="/" data-pru-target="form">
                <input name="email" value="not-an-email" />
                <button id="val-submit" type="submit">Submit</button>
              </form>
            </Region>
          </main>
        )
      }
    `)

    const coreBrowser = await testBrowser({ root: coreDir })
    try {
      const page = await coreBrowser.open('/')
      await page.evaluate('window.__coreMarker = 1')

      // Initially island-less: <pru-island> custom element is NOT registered yet
      expect(await page.evaluate('Boolean(customElements.get("pru-island"))')).toBe(false)
      expect(await page.evaluate('document.getElementById("plain-msg")?.textContent')).toBe('plain')

      // 1. Click region link that swaps in <Counter /> -> lazily loads runtime and hydrates the island!
      await page.click('#to-island')
      await page.waitFor(() => document.getElementById('swapped-counter') !== null && Boolean(customElements.get('pru-island')))
      await page.click('#swapped-counter')
      await page.waitFor(() => document.getElementById('swapped-counter')?.textContent === 'count=1')
      expect(await page.evaluate('window.__coreMarker')).toBe(1)

      // 2. Submit POST form -> 422 HTML response swaps validation error into <Region name="form"> in place!
      await page.click('#val-submit')
      await page.waitFor(() => document.getElementById('val-err')?.textContent === 'Invalid email: not-an-email')
      expect(await page.evaluate('window.__coreMarker')).toBe(1)
      expect(await page.evaluate('location.pathname + location.search')).toBe('/?mode=island')
    }
    finally {
      await coreBrowser.close()
      rmSync(coreDir, { recursive: true, force: true })
    }
  }, 60_000)
})
