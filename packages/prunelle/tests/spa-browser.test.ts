import type { BrowserPage, BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'
import { until } from './helpers/until'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-spa-browser-'))
const SPA = join(import.meta.dir, '../../plugin-spa/src/index.ts')
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  // A stylesheet link the server renders with attributes beyond rel and href, on the page `/c` alone.
  writeFileSync(join(dir, 'prunelle.config.ts'), `
    import { defineConfig } from 'prunelle/config'
    import { spa } from ${JSON.stringify(SPA)}
    const extra = { name: 'extra-sheet', build(ctx) { ctx.addRouteHead('/c', '<link rel="stylesheet" href="' + ctx.emitAsset('extra.css', '.extra { color: red }') + '" media="all" data-extra="1">') } }
    // Endpoints that answer something else than a page, and a count of the requests each one got.
    const files = { name: 'files', server(api) {
      const hits = {}
      const serve = (path, type) => api.route('GET', path, () => { hits[path] = (hits[path] ?? 0) + 1; return new Response('<x/>', { headers: { 'content-type': type, 'content-disposition': 'attachment' } }) })
      for (const n of ['a', 'b']) serve('/files/' + n + '.pdf', 'application/pdf')
      for (const n of ['a', 'b']) serve('/feed-' + n, 'application/xml')
      api.route('GET', '/doc.html', () => new Response('<!doctype html><title>Doc</title><main><h1>Doc</h1></main>', { headers: { 'content-type': 'text/html' } }))
      api.route('GET', '/gone', () => { hits['/gone'] = (hits['/gone'] ?? 0) + 1; return new Response('<!doctype html><title>Gone</title><main><h1>Gone</h1></main>', { status: 404, headers: { 'content-type': 'text/html' } }) })
      // A page of a static export: its policy is a <meta>, and it has an inline style no hash of the document covers.
      api.route('GET', '/styled', () => new Response('<!doctype html><meta http-equiv="content-security-policy" content="style-src https:"><title>Styled</title><style>.late{color:red}</style><main><h1>Styled</h1></main>', { headers: { 'content-type': 'text/html', 'content-security-policy': '' } }))
      const slow = '<!doctype html><title>Slow</title><link rel="modulepreload" href="/probe.js"><link rel="stylesheet" href="/slow.css"><main><h1>Slow</h1></main>'
      api.route('GET', '/slow', async () => { await new Promise(r => setTimeout(r, 220)); return new Response(slow, { headers: { 'content-type': 'text/html' } }) })
      api.route('GET', '/probe.js', () => new Response('export {}', { headers: { 'content-type': 'text/javascript' } }))
      api.route('GET', '/slow.css', () => new Response('.slow{margin:0}', { headers: { 'content-type': 'text/css' } }))
      // Pages that ask for a module after a swap, unless the browser has a feature: one it has, and one it lacks.
      const swapPage = (unless) => '<!doctype html><title>Swap</title><script type="module" data-pru-swap-import="/probe-' + unless + '.js" data-pru-swap-unless="' + (unless === 'missing' ? 'NoSuchInterface.click' : 'HTMLButtonElement.' + (unless === 'lacks' ? 'noSuchMember' : 'click')) + '"></script><main><h1>Swap ' + unless + '</h1></main>'
      for (const unless of ['has', 'lacks', 'missing']) {
        api.route('GET', '/swap-' + unless, () => new Response(swapPage(unless), { headers: { 'content-type': 'text/html' } }))
        api.route('GET', '/probe-' + unless + '.js', () => new Response('export {}', { headers: { 'content-type': 'text/javascript' } }))
      }
      api.route('GET', '/_hits', ctx => ctx.json(hits))
      // What @prunellejs/analytics does: a prefetch of a page with ?view=1 is answered with x-pru-view, and the beacon is recorded.
      const views = []
      api.use(async (ctx, next) => {
        const res = await next()
        if (ctx.request.headers.get('purpose') === 'prefetch' && ctx.url.searchParams.has('view'))
          res.headers.set('x-pru-view', '/_view')
        return res
      })
      api.route('POST', '/_view', async ctx => { views.push({ body: await ctx.request.text(), referer: ctx.request.headers.get('referer') }); return new Response(null, { status: 204 }) })
      api.route('GET', '/_views', ctx => ctx.json(views))
    } }
    export default defineConfig({ plugins: [spa(), extra, files] })
  `)
  writeFileSync(join(dir, 'src/shared.css'), '.shared { margin: 1px; }\n')
  writeFileSync(join(dir, 'src/a.css'), '.a { margin: 2px; }\n')
  writeFileSync(join(dir, 'src/c.css'), '.c { margin: 3px; }\n')
  writeFileSync(join(dir, 'src/scroll.css'), '#inner { height: 100px; overflow: auto; }\n')
  const lines = `const lines = (count: number) => Array.from({ length: count }, (_, i) => <p>line {i}</p>)`
  // The shared sheet comes before the page's own on /a and after it on /c: a swap must reorder the kept one.
  writeFileSync(join(dir, 'src/routes/a.tsx'), `
    import '../shared.css'
    import '../a.css'
    import '../scroll.css'
    import { Head } from 'prunelle'
    ${lines}
    export default function A() { return <main><Head><title>Page A</title></Head><h1>A</h1><a id="to-c" href="/c">C</a><a id="to-bottom" href="#bottom">Bottom</a><div id="inner" data-pru-keep-scroll="inner">{lines(40)}</div>{lines(80)}<h2 id="bottom">Bottom</h2></main> }
  `)
  writeFileSync(join(dir, 'src/routes/c.tsx'), `
    import '../c.css'
    import '../scroll.css'
    import '../shared.css'
    ${lines}
    export default function C() { return <main><h1>C</h1><a id="to-a" href="/a">A</a><div id="inner" data-pru-keep-scroll="inner">{lines(40)}</div>{lines(80)}<h2 id="end">End</h2></main> }
  `)
  writeFileSync(join(dir, 'src/routes/r.tsx'), `
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) { return { n: ctx.url.searchParams.get('n') ?? '1' } }
    export default function R({ data }: { data: { n: string } }) {
      return <main><h1>R</h1><a id="next" href="/r?n=2" data-pru-target="pane">Next</a><Region name="pane"><p id="n">n={data.n}</p></Region></main>
    }
  `)
  // Two pages whose tab icon and region class differ, to swap whole and to swap by region (#367, #368).
  writeFileSync(join(dir, 'src/routes/ia.tsx'), `
    import { Head } from 'prunelle'
    export default function Ia() { return <main><Head><title>Ia</title><link rel="icon" href="/ia.svg" /><link rel="apple-touch-icon" href="/ia.png" /></Head><h1>Ia</h1><a id="to-ib" href="/ib">Ib</a></main> }
  `)
  writeFileSync(join(dir, 'src/routes/ib.tsx'), `
    import { Head } from 'prunelle'
    export default function Ib() { return <main><Head><title>Ib</title><link rel="icon" href="/ib.svg?v=1&w=2" /><link rel="apple-touch-icon" href="/ib.png" /></Head><h1>Ib</h1></main> }
  `)
  writeFileSync(join(dir, 'src/routes/ri.tsx'), `
    import { Head, Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) { return { n: ctx.url.searchParams.get('n') ?? '1' } }
    export default function Ri({ data }: { data: { n: string } }) {
      return <main><Head><title>Ri {data.n}</title><link rel="icon" href={'/ri' + data.n + '.svg?a=1&b=2'} /></Head><h1>Ri</h1><a id="next" href="/ri?n=2" data-pru-target="pane">Next</a><a id="plain" href="/ri?n=3" data-pru-target="pane">Plain</a><Region name="pane" class={data.n === '1' ? 'one' : data.n === '2' ? 'two' : undefined} data-mode={data.n}><p id="n">n={data.n}</p></Region></main>
    }
  `)
  writeFileSync(join(dir, 'src/routes/iframe-doc.tsx'), `
    export default function IframeDoc() { return <p id="inside">frame</p> }
  `)
  writeFileSync(join(dir, 'src/routes/persist-a.tsx'), `
    export default function PersistA() {
      return (
        <main>
          <h1>Persist A</h1>
          <a id="to-pb" href="/persist-b">To B</a>
          <form id="search" action="/persist-b" method="get"><input name="q" value="cats" /><button id="search-go" type="submit">Go</button></form>
          <div data-persist="box">
            <input id="pinput" type="text" value="hello" />
            <iframe id="pframe" title="Persisted" src="/iframe-doc" />
          </div>
        </main>
      )
    }
  `)
  writeFileSync(join(dir, 'src/routes/file-form.tsx'), `
    export default function FileForm() {
      return <main><h1>File form</h1><form id="upload" action="/persist-b" method="get"><input type="file" name="f" /><button id="upload-go" type="submit">Go</button></form></main>
    }
  `)
  writeFileSync(join(dir, 'src/routes/persist-b.tsx'), `
    export default function PersistB() {
      return (
        <main>
          <h1>Persist B</h1>
          <div data-persist="box">
            <input id="pinput" type="text" value="replaced" />
            <iframe id="pframe" title="Persisted" src="/iframe-doc" />
          </div>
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

async function open(path: string): Promise<BrowserPage> {
  const page = await browser.open(path)
  await page.evaluate('window.__marker = 1')
  return page
}
const click = (page: BrowserPage, id: string) => page.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`)
const sheets = `[...document.head.querySelectorAll('link[rel=stylesheet]')].map(l => l.getAttribute('href')).filter(h => !h.endsWith('pru-island.css'))`

describe('spa() swaps whole pages without losing scroll or style order (#3642)', () => {
  it('leaves the head\'s stylesheets in the order the next page serves them, kept ones included', async () => {
    const page = await open('/a')
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    // Read outside the page: its CSP requires Trusted Types, so DOMParser refuses a plain string there.
    const served: string[] = []
    await new HTMLRewriter().on('head link[rel=stylesheet]', { element: link => void served.push(link.getAttribute('href') ?? '') }).transform(await fetch(`${browser.origin}/c`)).text()
    const fresh = served.filter(h => !h.endsWith('pru-island.css'))
    // The old links go once the copies loaded, so poll until the head settles.
    for (let tries = 0; tries < 200 && JSON.stringify(await page.evaluate(sheets)) !== JSON.stringify(fresh); tries++)
      await Bun.sleep(15)
    expect(await page.evaluate(sheets)).toEqual(fresh)
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)

  it('keeps every attribute of a stylesheet link it adds', async () => {
    const page = await open('/a')
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await page.evaluate('document.head.querySelector("link[data-extra]").getAttribute("media")')).toBe('all')
  }, 30_000)

  it('takes over scroll restoring, and goes back to the saved offset', async () => {
    const page = await open('/a')
    expect(await page.evaluate('history.scrollRestoration')).toBe('manual')
    await page.evaluate('window.scrollTo(0, 400)')
    await page.waitFor(() => Math.round((history.state as { __pruScroll?: { y?: number } } | null)?.__pruScroll?.y ?? -1) === 400)
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await page.evaluate('window.scrollY')).toBe(0)
    await page.evaluate('window.scrollTo(0, 90)')
    await page.evaluate('history.back()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    await page.waitFor(() => Math.round(window.scrollY) === 400)
    await Bun.sleep(50)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(400)
  }, 30_000)

  it('keeps a data-pru-keep-scroll element\'s offset across the swap, and per history entry', async () => {
    const page = await open('/a')
    await page.evaluate('document.getElementById("inner").scrollTop = 40')
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await page.evaluate('document.getElementById("inner").scrollTop')).toBe(40)
    await page.evaluate('document.getElementById("inner").scrollTop = 70')
    await page.waitFor(() => (history.state as { __pruScroll?: { k?: Record<string, number> } } | null)?.__pruScroll?.k?.inner === 70)
    await page.evaluate('history.back()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    await page.waitFor(() => document.getElementById('inner')!.scrollTop === 40)
    await page.evaluate('history.forward()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    await page.waitFor(() => document.getElementById('inner')!.scrollTop === 70)
  }, 30_000)

  it('swaps without a view transition under reduced motion', async () => {
    const page = await open('/a')
    await page.evaluate('window.__vt = 0; const start = document.startViewTransition.bind(document); document.startViewTransition = cb => { window.__vt++; return start(cb) }')
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await page.evaluate('window.__vt')).toBe(1)
    await page.evaluate('window.matchMedia = q => ({ matches: q.includes("reduce") })')
    await click(page, 'to-a')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    expect(await page.evaluate('window.__vt')).toBe(1)
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)

  it('loads the regions client of a page it swaps to, so its regions swap in place', async () => {
    const page = await open('/a')
    await page.evaluate('(() => { const a = document.createElement("a"); a.id = "to-r"; a.href = "/r"; document.body.append(a) })()')
    await click(page, 'to-r')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'R')
    await page.waitFor(() => performance.getEntriesByType('resource').some(e => e.name.includes('/regions-')))
    await click(page, 'next')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'n=2')
    expect(await page.evaluate('location.search')).toBe('?n=2')
    expect(await page.evaluate('window.__marker')).toBe(1)
    expect(page.errors).toEqual([])
  }, 30_000)
})

describe('#367 the tab icon follows the page', () => {
  const icons = `[...document.head.querySelectorAll('link[rel$=icon]')].map(l => l.getAttribute('rel') + ' ' + l.getAttribute('href'))`

  it('puts the next page\'s icons on the tab after a navigation', async () => {
    const page = await open('/ia')
    expect(await page.evaluate(icons)).toEqual(['icon /ia.svg', 'apple-touch-icon /ia.png'])
    await click(page, 'to-ib')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Ib')
    expect(await page.evaluate(icons)).toEqual(['icon /ib.svg?v=1&w=2', 'apple-touch-icon /ib.png'])
  }, 30_000)

  it('puts the icon a region answer names on the tab, as the title is', async () => {
    const page = await open('/ri')
    expect(await page.evaluate('document.querySelector("link[rel=icon]").getAttribute("href")')).toBe('/ri1.svg?a=1&b=2')
    await click(page, 'next')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'n=2')
    expect(await page.evaluate('document.title')).toBe('Ri 2')
    expect(await page.evaluate('document.querySelector("link[rel=icon]").getAttribute("href")')).toBe('/ri2.svg?a=1&b=2')
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)
})

describe('#368 a region swap brings the region\'s own attributes', () => {
  it('follows the new page\'s class and data attributes, drops the ones it lacks, keeps the region\'s identity', async () => {
    const page = await open('/ri')
    const region = 'document.querySelector("[data-pru-region=pane]")'
    expect(await page.evaluate(`${region}.className`)).toBe('one')
    await click(page, 'next')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'n=2')
    expect(await page.evaluate(`${region}.className`)).toBe('two')
    expect(await page.evaluate(`${region}.getAttribute('data-mode')`)).toBe('2')
    await click(page, 'plain')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'n=3')
    expect(await page.evaluate(`${region}.hasAttribute('class')`)).toBe(false)
    expect(await page.evaluate(`${region}.getAttribute('data-pru-region')`)).toBe('pane')
    expect(await page.evaluate(`${region}.hasAttribute('aria-busy')`)).toBe(false)
  }, 30_000)
})

describe('#113 every swap is announced, and a hash link keeps its focus target', () => {
  // Logs each text the announcer holds when a mutation batch ends, with the frame it was seen in.
  const recordAnnouncer = `(() => {
    window.__frame = 0
    const tick = () => { window.__frame++; requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
    window.__said = []
    new MutationObserver(() => {
      const text = document.getElementById('__pru-spa-announcer')?.textContent
      const last = window.__said.at(-1)
      if (text !== undefined && text !== last?.text)
        window.__said.push({ text, frame: window.__frame })
    }).observe(document, { subtree: true, childList: true, characterData: true })
  })()`
  // What the announcer held since the last mark, and whether its last text came on a later frame than the one before.
  const mark = 'window.__mark = window.__said.length'
  const saidSinceMark = `(() => { const said = window.__said.slice(window.__mark); return [said.map(s => s.text), said.at(-1)?.frame > said.at(-2)?.frame] })()`

  it('empties the region, then says the title on a later frame, on the first swap and on a repeat of the same title', async () => {
    const page = await open('/a')
    await page.evaluate(recordAnnouncer)
    const title = await page.evaluate('document.title')
    await page.evaluate('(() => { const a = document.createElement("a"); a.id = "again"; a.href = "/a?again=1"; document.querySelector("main").append(a) })()')
    await page.evaluate(mark)
    await click(page, 'again')
    await page.waitFor(() => location.search === '?again=1' && document.getElementById('__pru-spa-announcer')?.textContent !== '')
    expect(await page.evaluate(saidSinceMark)).toEqual([['', title], true])
    await page.evaluate('(() => { const a = document.createElement("a"); a.id = "again2"; a.href = "/a?again=2"; document.querySelector("main").append(a) })()')
    await page.evaluate(mark)
    await click(page, 'again2')
    await page.waitFor(() => location.search === '?again=2')
    await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
    expect(await page.evaluate(saidSinceMark)).toEqual([['', title], true])
  }, 30_000)

  it('focuses the section a link to another page\'s hash scrolls to', async () => {
    const page = await open('/a')
    await page.evaluate('(() => { const a = document.createElement("a"); a.id = "to-end"; a.href = "/c#end"; document.querySelector("main").append(a) })()')
    await click(page, 'to-end')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await page.evaluate('document.activeElement?.id')).toBe('end')
  }, 30_000)
})

// Appends a link to the open page, as the tests below click what a page's own markup would hold.
const addLink = (page: BrowserPage, id: string, href: string, wrap = '') => page.evaluate(`(() => { const a = document.createElement("a"); a.id = ${JSON.stringify(id)}; a.href = ${JSON.stringify(href)}; const host = document.createElement("div"); ${wrap}; host.append(a); document.querySelector("main").append(host) })()`)
type Spy = (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>
const hitsOf = async (path: string): Promise<number> => ((await (await fetch(`${browser.origin}/_hits`)).json()) as Record<string, number>)[path] ?? 0

describe('#230 a link that is not a page is left to the browser, and a response that is not one is dropped', () => {
  it('sends a link to a file with an extension to the browser alone: one request', async () => {
    const page = await open('/a')
    await addLink(page, 'pdf', '/files/a.pdf')
    await click(page, 'pdf')
    await until(async () => await hitsOf('/files/a.pdf') >= 1)
    await Bun.sleep(50)
    expect(await hitsOf('/files/a.pdf')).toBe(1)
  }, 30_000)

  it('still swaps a link to an .html path in place', async () => {
    const page = await open('/a')
    await addLink(page, 'dot-html', '/doc.html')
    await click(page, 'dot-html')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Doc')
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)

  it('cancels the body of a response that is not html before the full navigation', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const real = fetch
      ;(window as unknown as { fetch: Spy }).fetch = async (url, init) => {
        const res = await real(url, init)
        const body = res.body!
        const cancel = body.cancel.bind(body)
        body.cancel = (...args) => { sessionStorage.setItem('cancelled', String(url)); return cancel(...args) }
        return res
      }
    })
    await addLink(page, 'feed', '/feed-a')
    await click(page, 'feed')
    await page.waitFor(() => sessionStorage.getItem('cancelled') !== null)
    expect(await page.evaluate('sessionStorage.getItem("cancelled")')).toContain('/feed-a')
  }, 30_000)

  it('cancels the body of a prefetch that is not html', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const real = fetch
      ;(window as unknown as { fetch: Spy }).fetch = async (url, init) => {
        const res = await real(url, init)
        const body = res.body!
        const cancel = body.cancel.bind(body)
        body.cancel = (...args) => { sessionStorage.setItem('cancelled', String(url)); return cancel(...args) }
        return res
      }
    })
    await addLink(page, 'warm-feed', '/feed-b', 'host.setAttribute("data-pru-prefetch", "")')
    await page.evaluate('document.getElementById("warm-feed").dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))')
    await page.waitFor(() => sessionStorage.getItem('cancelled') !== null)
    expect(await page.evaluate('sessionStorage.getItem("cancelled")')).toContain('/feed-b')
  }, 30_000)

  it('asks for html on a navigation and on a prefetch', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const w = window as unknown as { __accept: (string | null)[][] }
      const real = fetch
      w.__accept = []
      ;(window as unknown as { fetch: Spy }).fetch = (url, init) => { w.__accept.push([String(url), new Headers(init?.headers).get('accept')]); return real(url, init) }
    })
    await addLink(page, 'warm', '/c?warm=1', 'host.setAttribute("data-pru-prefetch", "")')
    await page.evaluate('document.getElementById("warm").dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))')
    await page.waitFor(() => (window as unknown as { __accept: string[][] }).__accept.length === 1)
    await addLink(page, 'go', '/c?go=1')
    await click(page, 'go')
    await page.waitFor(() => (window as unknown as { __accept: string[][] }).__accept.length === 2)
    expect(await page.evaluate('window.__accept.map(([, accept]) => accept)')).toEqual(['text/html', 'text/html'])
  }, 30_000)
})

describe('#232 back between two hashes of one page restores the scroll saved for the entry', () => {
  it('returns to the offset the page had before a hash link scrolled it, and forward to the hash', async () => {
    const page = await open('/a')
    await page.evaluate('window.scrollTo(0, 400)')
    await page.waitFor(() => Math.round((history.state as { __pruScroll?: { y?: number } } | null)?.__pruScroll?.y ?? -1) === 400)
    await click(page, 'to-bottom')
    await page.waitFor(() => location.hash === '#bottom' && window.scrollY > 600)
    await page.waitFor(() => {
      const y = (history.state as { __pruScroll?: { y?: number } } | null)?.__pruScroll?.y
      return typeof y === 'number' && y > 600 && Math.round(y) === Math.round(window.scrollY)
    })
    const bottom = await page.evaluate<number>('Math.round(window.scrollY)')
    await page.evaluate('history.back()')
    await page.waitFor(() => location.hash === '')
    await page.waitFor(() => Math.round(window.scrollY) === 400)
    await page.evaluate('history.forward()')
    await page.waitFor(() => location.hash === '#bottom')
    await page.waitFor(() => Math.abs(window.scrollY - 400) > 100)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(bottom)
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)

  it('returns to y = 0 on Back after clicking a #hash link from initial load without scrolling (#299)', async () => {
    const page = await open('/a')
    await click(page, 'to-bottom')
    await page.waitFor(() => location.hash === '#bottom' && window.scrollY > 600)
    await page.evaluate('history.back()')
    await page.waitFor(() => location.hash === '')
    await page.waitFor(() => Math.round(window.scrollY) === 0)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(0)
    expect(page.errors).toEqual([])
  }, 30_000)

  it('saves scroll before an immediate #hash click (< 150 ms) and falls back on unsaved same-page popstate (#299)', async () => {
    const page = await open('/a')
    await page.evaluate('window.scrollTo(0, 350); document.getElementById("to-bottom").click()')
    await page.waitFor(() => location.hash === '#bottom' && window.scrollY > 600)
    await page.evaluate('history.back()')
    await page.waitFor(() => location.hash === '')
    await page.waitFor(() => Math.round(window.scrollY) === 350)
    expect(await page.evaluate('Math.round(window.scrollY)')).toBe(350)

    // Programmatic hash change leaves the prior entry without __pruScroll: Back falls back to y = 0 and Forward to #bottom.
    const fresh = await open('/a')
    await fresh.evaluate('location.hash = "#bottom"')
    await fresh.waitFor(() => location.hash === '#bottom' && window.scrollY > 600)
    await fresh.evaluate('history.back()')
    await fresh.waitFor(() => location.hash === '')
    await fresh.waitFor(() => Math.round(window.scrollY) === 0)
    expect(await fresh.evaluate('Math.round(window.scrollY)')).toBe(0)
    await fresh.evaluate('history.forward()')
    await fresh.waitFor(() => location.hash === '#bottom' && window.scrollY > 600)
    expect(fresh.errors).toEqual([])
  }, 30_000)
})

describe('#234 a slow navigation is marked busy, and prefetch waits for intent and stays small', () => {
  // Counts every fetch the page makes, by url.
  const countFetches = () => {
    const w = window as unknown as { __fetched: string[] }
    const real = fetch
    w.__fetched = []
    ;(window as unknown as { fetch: Spy }).fetch = (url, init) => { w.__fetched.push(String(url)); return real(url, init) }
  }
  const fetched = (page: BrowserPage) => page.evaluate<string[]>('window.__fetched')
  // The values <html data-pru-navigating> took, in order.
  const watchBusy = `(() => { window.__busy = []; new MutationObserver(() => window.__busy.push(document.documentElement.hasAttribute('data-pru-navigating'))).observe(document.documentElement, { attributes: true, attributeFilter: ['data-pru-navigating'] }) })()`

  it('marks <html> busy while a navigation takes over 150 ms, and clears it after the swap', async () => {
    const page = await open('/a')
    await page.evaluate(watchBusy)
    await addLink(page, 'slow', '/slow')
    await click(page, 'slow')
    await page.waitFor(() => document.documentElement.hasAttribute('data-pru-navigating'))
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Slow')
    await page.waitFor(() => !document.documentElement.hasAttribute('data-pru-navigating'))
    expect(await page.evaluate('window.__busy')).toEqual([true, false])
  }, 30_000)

  // Each mark with the time since the click: on a loaded machine a fast navigation can pass 150 ms and be marked rightly, so the rule held is when a mark may appear, not that none does (#512).
  it('never marks a navigation before it has run 150 ms, and clears a mark at the swap', async () => {
    const page = await open('/a')
    await page.evaluate(`(() => { window.__marks = []; new MutationObserver(() => window.__marks.push([performance.now() - window.__clickAt, document.documentElement.hasAttribute('data-pru-navigating')])).observe(document.documentElement, { attributes: true, attributeFilter: ['data-pru-navigating'] }) })()`)
    await page.evaluate('window.__clickAt = performance.now(); document.getElementById("to-c").click()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    await Bun.sleep(180)
    const marks = await page.evaluate<[number, boolean][]>('window.__marks')
    expect(marks.filter(([after, on]) => on && after < 150)).toEqual([])
    expect(marks.at(-1)?.[1] ?? false).toBe(false)
  }, 30_000)

  it('keeps the mark through a newer slow click that supersedes a slow navigation, and clears it at the end', async () => {
    const page = await open('/a')
    await page.evaluate(watchBusy)
    await addLink(page, 'slow', '/slow')
    await addLink(page, 'slow2', '/slow?n=2')
    await click(page, 'slow')
    await page.waitFor(() => document.documentElement.hasAttribute('data-pru-navigating'))
    await click(page, 'slow2')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Slow')
    await Bun.sleep(180)
    const busy = await page.evaluate<boolean[]>('window.__busy')
    expect(busy.slice(0, -1).every(Boolean)).toBe(true)
    expect(busy.at(-1)).toBe(false)
  }, 30_000)

  it('fetches nothing for a pointer that leaves within 80 ms, and fetches for one that rests', async () => {
    const page = await open('/a')
    await page.evaluate(countFetches)
    await addLink(page, 'warm', '/c?warm=1', 'host.setAttribute("data-pru-prefetch", "")')
    const over = 'document.getElementById("warm").dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))'
    await page.evaluate(over)
    await page.evaluate('document.getElementById("warm").dispatchEvent(new PointerEvent("pointerout", { bubbles: true }))')
    await Bun.sleep(130)
    expect(await fetched(page)).toEqual([])
    await page.evaluate(over)
    await page.waitFor(() => (window as unknown as { __fetched: string[] }).__fetched.length === 1)
  }, 30_000)

  it('runs at most 3 prefetches at once', async () => {
    const page = await open('/a')
    await page.evaluate(countFetches)
    for (const n of [1, 2, 3, 4])
      await addLink(page, `warm${n}`, `/slow?n=${n}`, 'host.setAttribute("data-pru-prefetch", "")')
    await page.evaluate('for (const n of [1, 2, 3, 4]) document.getElementById("warm" + n).dispatchEvent(new FocusEvent("focusin", { bubbles: true }))')
    await page.waitFor(() => (window as unknown as { __fetched: string[] }).__fetched.length === 3)
    await Bun.sleep(50)
    expect((await fetched(page)).length).toBe(3)
  }, 30_000)

  it('starts the next page\'s modulepreload links before its stylesheets', async () => {
    const page = await open('/a')
    await page.evaluate(`(() => { window.__added = []; new MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) if (n.tagName === 'LINK') window.__added.push(n.getAttribute('rel')) }).observe(document.head, { childList: true }) })()`)
    await addLink(page, 'slow', '/slow')
    await click(page, 'slow')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Slow')
    expect((await page.evaluate<string[]>('window.__added')).filter(rel => rel !== 'modulepreload' ? rel === 'stylesheet' : true)).toEqual(['modulepreload', 'stylesheet'])
  }, 30_000)
})

describe('#249 a page opened from the prefetch cache is posted to the view endpoint the server named', () => {
  const viewsOf = async (): Promise<{ body: string, referer: string }[]> => (await (await fetch(`${browser.origin}/_views`)).json()) as { body: string, referer: string }[]
  const waitViews = async (body: string): Promise<{ body: string, referer: string }[]> => {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const matched = (await viewsOf()).filter(v => v.body === body)
      if (matched.length > 0)
        return matched
      await Bun.sleep(15)
    }
    return (await viewsOf()).filter(v => v.body === body)
  }
  const hover = (page: BrowserPage, id: string) => page.evaluate(`document.getElementById(${JSON.stringify(id)}).dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))`)
  const warm = 'host.setAttribute("data-pru-prefetch", "")'

  it('sends purpose: prefetch on a prefetch and none on a navigation', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const w = window as unknown as { __purpose: (string | null)[][] }
      const real = fetch
      w.__purpose = []
      ;(window as unknown as { fetch: Spy }).fetch = (url, init) => { w.__purpose.push([String(url), new Headers(init?.headers).get('purpose')]); return real(url, init) }
    })
    await addLink(page, 'warm', '/c?purpose=1', warm)
    await hover(page, 'warm')
    await page.waitFor(() => (window as unknown as { __purpose: string[][] }).__purpose.length === 1)
    await addLink(page, 'go', '/c?purpose=2')
    await click(page, 'go')
    await page.waitFor(() => (window as unknown as { __purpose: string[][] }).__purpose.length === 2)
    expect(await page.evaluate('window.__purpose.map(([, purpose]) => purpose)')).toEqual(['prefetch', null])
  }, 30_000)

  it('posts the path and query once when a navigation takes a prefetched page that carried x-pru-view, from the page it left', async () => {
    const page = await open('/a')
    await addLink(page, 'warm', '/c?view=1', warm)
    await hover(page, 'warm')
    await page.waitFor(() => performance.getEntriesByType('resource').some(e => e.name.includes('/c?view=1')))
    await click(page, 'warm')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    expect(await waitViews('/c?view=1')).toEqual([{ body: '/c?view=1', referer: `${browser.origin}/a` }])
  }, 30_000)

  it('posts nothing for a prefetched page the server did not name an endpoint for, nor for a navigation that was not prefetched', async () => {
    const page = await open('/a')
    await page.evaluate('window.__beacons = []; navigator.sendBeacon = (...args) => { window.__beacons.push(args); return true }')
    await addLink(page, 'warm', '/c?plain=1', warm)
    await hover(page, 'warm')
    await page.waitFor(() => performance.getEntriesByType('resource').some(e => e.name.includes('/c?plain=1')))
    await click(page, 'warm')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    const other = await open('/a')
    await addLink(other, 'cold', '/c?view=2')
    await click(other, 'cold')
    await other.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    await Bun.sleep(80)
    expect((await viewsOf()).filter(v => v.body === '/c?plain=1' || v.body === '/c?view=2')).toEqual([])
    expect(await page.evaluate('window.__beacons')).toEqual([])
  }, 30_000)

  it('posts once a page whose prefetch was still in flight when the visitor clicked', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const w = window as unknown as { __started: boolean }
      const real = fetch
      w.__started = false
      ;(window as unknown as { fetch: Spy }).fetch = (url, init) => {
        if (String(url).includes('/slow?view=1'))
          w.__started = true
        return real(url, init)
      }
    })
    await addLink(page, 'warm', '/slow?view=1', warm)
    await hover(page, 'warm')
    await page.waitFor(() => (window as unknown as { __started: boolean }).__started)
    await click(page, 'warm')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Slow')
    expect(await waitViews('/slow?view=1')).toHaveLength(1)
  }, 30_000)

  it('posts no view for a region swap taken from a prefetched answer when the path stays (#443)', async () => {
    const page = await open('/r')
    await page.evaluate('document.getElementById("next").setAttribute("href", "/r?n=3&view=1")')
    await page.evaluate('document.getElementById("next").parentElement.setAttribute("data-pru-prefetch", "")')
    await hover(page, 'next')
    await page.waitFor(() => performance.getEntriesByType('resource').some(e => e.name.includes('/r?n=3&view=1')))
    await click(page, 'next')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'n=3')
    await Bun.sleep(150)
    expect((await viewsOf()).filter(v => v.body === '/r?n=3&view=1')).toEqual([])
  }, 30_000)
})

describe('#379 spa() preserves data-pru-build, uses moveBefore for [data-persist], and emits no pru-island.css', () => {
  it('preserves iframe document and focused input selection across spa() navigation via Element.moveBefore', async () => {
    const page = await open('/persist-a')
    await page.waitFor(() => {
      const f = document.getElementById('pframe') as HTMLIFrameElement | null
      return f?.contentDocument?.getElementById('inside')?.textContent === 'frame'
    })
    await page.evaluate(() => {
      const f = document.getElementById('pframe') as HTMLIFrameElement
      ;(f.contentWindow as unknown as Record<string, unknown>).__alive = 42
      const input = document.getElementById('pinput') as HTMLInputElement
      input.focus()
      input.setSelectionRange(1, 4)
    })
    await page.evaluate('document.getElementById("to-pb").click()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Persist B')
    expect(await page.evaluate(() => {
      const f = document.getElementById('pframe') as HTMLIFrameElement
      const input = document.getElementById('pinput') as HTMLInputElement
      return {
        alive: (f.contentWindow as unknown as Record<string, unknown>).__alive,
        focused: document.activeElement === input,
        sel: [input.selectionStart, input.selectionEnd],
        marker: (window as unknown as Record<string, unknown>).__marker,
      }
    })).toEqual({ alive: 42, focused: true, sel: [1, 4], marker: 1 })
  }, 30_000)

  it('preserves data-pru-build when navigating from a non-region page to a region page so stale builds reload', async () => {
    const page = await open('/a')
    expect(await page.evaluate('document.head.querySelector("script[data-pru-build]")')).toBeNull()
    expect(await page.evaluate('[...document.head.querySelectorAll("link[rel=stylesheet]")].some(l => (l.getAttribute("href") || "").endsWith("pru-island.css"))')).toBe(false)
    await addLink(page, 'to-r', '/r')
    await click(page, 'to-r')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'R' && document.head.querySelector('script[data-pru-build]') !== null && performance.getEntriesByType('resource').some(e => e.name.includes('/regions-')))
    expect(await page.evaluate('window.__marker')).toBe(1)
    await page.evaluate('document.head.querySelector("script[data-pru-build]").setAttribute("data-pru-build", "older")')
    await click(page, 'next')
    await page.waitFor(() => (window as unknown as Record<string, unknown>).__marker === undefined && document.readyState === 'complete')
    expect(await page.evaluate('document.getElementById("n")?.textContent')).toBe('n=2')
  }, 30_000)
})

describe('#397 #421 the newest navigation wins, and a bare # link is the browser\'s', () => {
  it('keeps the page of the newest history entry when Back then Forward come before the slow page lands', async () => {
    const page = await open('/c')
    await click(page, 'to-a')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    await page.evaluate(`(() => {
      const real = fetch
      window.__seen = 0
      window.__inflight = 0
      window.fetch = (url, init) => {
        window.__seen++
        window.__inflight++
        return new Promise(r => setTimeout(r, 150))
          .then(() => real(url, init))
          .finally(() => { window.__inflight-- })
      }
    })()`)
    // Forward goes in the same task as Back's popstate, well inside the 150 ms the delayed page takes.
    await page.evaluate('new Promise(done => { addEventListener("popstate", () => { history.forward(); done() }, { once: true }); history.back() })')
    await page.waitFor(() => {
      const w = window as unknown as { __seen: number, __inflight: number }
      return w.__seen >= 1 && w.__inflight === 0
    })
    await Bun.sleep(50)
    expect(await page.evaluate('[location.pathname, document.querySelector("h1")?.textContent]')).toEqual(['/a', 'A'])
  }, 30_000)

  it('does not fetch the page for href="#"', async () => {
    const page = await open('/a')
    await page.evaluate(() => {
      const w = window as unknown as { __fetched: number }
      const real = fetch
      w.__fetched = 0
      ;(window as unknown as { fetch: Spy }).fetch = (url, init) => { w.__fetched++; return real(url, init) }
    })
    const before = await page.evaluate('history.length')
    await addLink(page, 'top', '#')
    await click(page, 'top')
    await Bun.sleep(60)
    // The one entry is the browser's own fragment navigation, which spa() no longer doubles with a fetch and a pushState.
    expect(await page.evaluate('[window.__fetched, history.length, location.hash]')).toEqual([0, (before as number) + 1, ''])
    expect(await page.evaluate('location.href.endsWith("#")')).toBe(true)
  }, 30_000)
})

describe('#440 a swap never half-takes a page it should not', () => {
  it('moves a persisted element in without connecting the placeholder it replaces', async () => {
    const page = await open('/persist-a')
    await page.evaluate(`(() => { window.__placeholders = 0; new MutationObserver(records => { for (const r of records) for (const n of r.removedNodes) if (n.nodeType === 1 && n.matches('[data-persist]') && n.querySelector('input[value=replaced]')) window.__placeholders++ }).observe(document.body, { childList: true, subtree: true }) })()`)
    await click(page, 'to-pb')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Persist B')
    await Bun.sleep(30)
    expect(await page.evaluate('window.__placeholders')).toBe(0)
    expect(await page.evaluate('document.querySelectorAll("[data-persist=box]").length')).toBe(1)
  }, 30_000)

  it('does a full navigation when the next page comes from another build', async () => {
    const page = await open('/r')
    await page.waitFor(() => document.head.querySelector('script[data-pru-build]') !== null)
    await page.evaluate('document.head.querySelector("script[data-pru-build]").setAttribute("data-pru-build", "older")')
    await addLink(page, 'again', '/r?n=4')
    await click(page, 'again')
    await page.waitFor(() => (window as unknown as Record<string, unknown>).__marker === undefined && document.readyState === 'complete' && document.getElementById('n')?.textContent === 'n=4')
  }, 30_000)

  it('does a full navigation to a page whose policy is a meta and that carries an inline style', async () => {
    const page = await open('/a')
    await addLink(page, 'styled', '/styled')
    await click(page, 'styled')
    await page.waitFor(() => (window as unknown as Record<string, unknown>).__marker === undefined && document.readyState === 'complete' && document.querySelector('h1')?.textContent === 'Styled')
  }, 30_000)

  it('submits a plain GET form as a navigation that keeps the persisted elements alive', async () => {
    const page = await open('/persist-a')
    await page.evaluate('document.getElementById("pinput").setAttribute("data-kept", "1")')
    await click(page, 'search-go')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Persist B')
    expect(await page.evaluate('[location.pathname + location.search, document.getElementById("pinput").getAttribute("data-kept"), window.__marker]')).toEqual(['/persist-b?q=cats', '1', 1])
  }, 30_000)

  it('imports the module a page names for after a swap, unless the browser has the features it lists', async () => {
    const page = await open('/a')
    await addLink(page, 'swap-has', '/swap-has')
    await click(page, 'swap-has')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Swap has')
    await addLink(page, 'swap-lacks', '/swap-lacks')
    await click(page, 'swap-lacks')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Swap lacks')
    await Bun.sleep(80)
    expect(await page.evaluate('performance.getEntriesByType("resource").map(e => new URL(e.name).pathname).filter(p => p.startsWith("/probe-"))')).toEqual(['/probe-lacks.js'])
  }, 30_000)

  it('still swaps a page whose swap-unless names an interface the browser lacks, and imports its module', async () => {
    const page = await open('/a')
    await addLink(page, 'swap-missing', '/swap-missing')
    await click(page, 'swap-missing')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Swap missing')
    await Bun.sleep(80)
    expect(await page.evaluate('performance.getEntriesByType("resource").map(e => new URL(e.name).pathname).filter(p => p.startsWith("/probe-"))')).toEqual(['/probe-missing.js'])
  }, 30_000)

  it('leaves a GET form with a file input to the browser, which would send the file name and not "[object File]"', async () => {
    const page = await open('/file-form')
    await click(page, 'upload-go')
    await page.waitFor(() => (window as unknown as Record<string, unknown>).__marker === undefined && document.readyState === 'complete' && document.querySelector('h1')?.textContent === 'Persist B')
    expect(await page.evaluate('location.search')).not.toContain('object')
  }, 30_000)

  it('attaches the navigation listeners once, whatever the number of times its module is loaded', async () => {
    const page = await open('/a')
    await click(page, 'to-c')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'C')
    // A deploy that renames the runtime script makes the swap import it again, as a second copy of the module.
    await page.evaluate(`(async () => {
      window.__navs = 0
      addEventListener('pru:navigate', () => window.__navs++)
      await import(document.querySelector('script[type=module][src]').src + '?again')
    })()`)
    await page.evaluate('history.back()')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'A')
    await Bun.sleep(80)
    expect(await page.evaluate('window.__navs')).toBe(1)
  }, 30_000)

  it('fetches an error page once and shows it in place', async () => {
    const page = await open('/a')
    await addLink(page, 'gone', '/gone')
    await click(page, 'gone')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 'Gone')
    await Bun.sleep(80)
    expect(await hitsOf('/gone')).toBe(1)
    expect(await page.evaluate('window.__marker')).toBe(1)
  }, 30_000)
})
