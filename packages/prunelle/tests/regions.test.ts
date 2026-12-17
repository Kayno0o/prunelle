import { afterAll, describe, expect, it } from 'bun:test'
import { Window } from 'happy-dom'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkProject } from '../src/cli/check'
import { PRUNELLE_STREAM_SCRIPT } from '../src/ssr/context'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-regions-'))
  tempDirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const REGION = { 'x-pru-region': 'pane' }
const seen = globalThis as { __regionHeavy?: number }

describe('regions: the server renders only the requested region (#3597)', () => {
  it('answers a region request with its inner HTML alone, skipping layouts, the other regions and their children', async () => {
    const dir = appWith({
      'src/routes/_layout.tsx': `export default function Layout({ children }: { children: unknown }) { return <div id="shell"><nav>LAYOUT</nav>{children}</div> }`,
      'src/routes/index.tsx': `
        import { Region } from 'prunelle'
        import type { RequestContext } from 'prunelle/server'
        function Heavy() { (globalThis as { __regionHeavy?: number }).__regionHeavy = ((globalThis as { __regionHeavy?: number }).__regionHeavy ?? 0) + 1; return <p>HEAVY</p> }
        export function load(ctx: RequestContext) { return { region: ctx.region ?? null } }
        export default function Home({ data }: { data: { region: string | null } }) {
          return (
            <main>
              <h1>Page</h1>
              <Region name="results" class="r"><Heavy /></Region>
              <Region name="pane" aria-label="Detail"><p>pane {String(data.region)}</p></Region>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })
    const full = await (await app.get('/')).text()
    expect(full).toContain('<nav>LAYOUT</nav>')
    expect(full).toContain('<div data-pru-region="results" class="r"><p>HEAVY</p></div>')
    expect(full).toContain('<div data-pru-region="pane" aria-label="Detail"><p>pane null</p></div>')
    expect(seen.__regionHeavy).toBe(1)

    const res = await app.get('/', REGION)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<p>pane pane</p>')
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('x-pru-region')).toBe('pane')
    expect(res.headers.get('vary')).toContain('x-pru-region')
    expect(seen.__regionHeavy).toBe(1)
  })

  it('returns 404 without onError when the route has no such region, 400 on empty header, and 500 when two share a name', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        import { Region } from 'prunelle'
        export default function Home() { return <main><Region name="pane"><p>x</p></Region></main> }
      `,
      'src/routes/twice.tsx': `
        import { Region } from 'prunelle'
        export default function Twice() { return <main><Region name="a"><p>1</p></Region><Region name="a"><p>2</p></Region></main> }
      `,

    })
    const errors: string[] = []
    const app = await testApp({ root: dir, onError: (info: { error: unknown }) => { errors.push((info.error as Error).message) } })
    const missing = await app.get('/', { 'x-pru-region': 'nope' })
    expect(missing.status).toBe(404)
    expect(await missing.text()).toContain('prunelle: the route / does not render <Region name="nope">')
    expect((await app.get('/', { 'x-pru-region': '' })).status).toBe(400)
    expect((await app.get('/twice')).status).toBe(500)

    expect(errors).toEqual([
      expect.stringContaining('prunelle: two <Region name="a"> on one page'),
    ])
  })

  it('resolves a Suspense inside the requested region inline, and waits for none outside it', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        import { Region, Suspense } from 'prunelle'
        async function Slow() { await Bun.sleep(5); return <b>slow</b> }
        async function Never() { await Bun.sleep(1500); return <b>late</b> }
        export default function Home() { return <main><Suspense fallback={<i>outside</i>}><Never /></Suspense><Region name="pane"><Suspense fallback={<i>wait</i>}><Slow /></Suspense></Region></main> }
      `,
    })
    const app = await testApp({ root: dir })
    const started = Date.now()
    expect(await (await app.get('/', REGION)).text()).toBe('<b>slow</b>')
    // A boundary outside the region is not waited for.
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('#396 useId stays unique in the document after a region swap or an append', () => {
  it('gives each region answer ids the page and the other answers do not hold', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        import { Region, useId } from 'prunelle'
        function Field({ label }: { label: string }) { const id = useId(); return <p><label for={id}>{label}</label><input id={id} /></p> }
        export default function Home() {
          return <main><Region name="a"><Field label="A1" /></Region><Region name="b"><Field label="B1" /></Region></main>
        }
      `,
    })
    const app = await testApp({ root: dir })
    const idsOf = (html: string): string[] => [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]!)
    const full = idsOf(await (await app.get('/')).text())
    const swapB = idsOf(await (await app.get('/', { 'x-pru-region': 'b' })).text())
    const swapAgain = idsOf(await (await app.get('/', { 'x-pru-region': 'b' })).text())
    expect(full).toHaveLength(2)
    expect(swapB).toHaveLength(1)
    expect(new Set([...full, ...swapB, ...swapAgain]).size).toBe(4)
  })
})

describe('a prerendered page varies on x-pru-region only when it can render a region', () => {
  it('adds the header to Vary for a page whose component renders a <Region>, and leaves it out for a page with none', async () => {
    const dir = appWith({
      'src/components/Pane.tsx': `
        import { Region } from 'prunelle'
        export function Pane() { return <Region name="pane"><p>pane</p></Region> }
      `,
      'src/routes/with-region.tsx': `
        import { Pane } from '../components/Pane'
        export const prerender = true
        export default function WithRegion() { return <main><Pane /></main> }
      `,
      'src/routes/plain.tsx': `
        import { Head } from 'prunelle'
        export const prerender = true
        export default function Plain() { return <main><Head><title>Plain</title></Head><p>plain</p></main> }
      `,
    })
    const app = await testApp({ root: dir })

    expect((await app.get('/with-region')).headers.get('vary')).toContain('x-pru-region')
    expect((await app.get('/plain')).headers.get('vary') ?? '').not.toContain('x-pru-region')
  })
})

describe('prunelle check names a region link that targets no region (#3597, #379)', () => {
  it('reports the file and the name using parsed JSX AST, ignores comments/strings, and scopes dynamic regions per route', async () => {
    const make = (files: Record<string, string>): string => {
      const dir = appWith(files)
      mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
      return dir
    }
    const page = (target: string, region: string) => `
      import { Region } from 'prunelle'
      export default function Home() { return <main><a href="/?a=1" data-pru-target="${target}">go</a>${region}</main> }
    `
    const broken = await checkProject(make({ 'src/routes/index.tsx': page('pane', '<Region name="panel"><p>x</p></Region>') }), { skipTypecheck: true })
    expect(broken.errors).toEqual([expect.stringContaining('src/routes/index.tsx:'), expect.stringContaining('[regions] data-pru-target="pane" names no <Region name="pane"> in src/')].slice(1))
    expect(broken.errors[0]).toContain('src/routes/index.tsx:')
    expect((await checkProject(make({ 'src/routes/index.tsx': page('pane', '<Region name="pane"><p>x</p></Region>') }), { skipTypecheck: true })).errors).toEqual([])
    expect((await checkProject(make({ 'src/routes/index.tsx': page('pane', '<Region name={String(1)}><p>x</p></Region>') }), { skipTypecheck: true })).errors).toEqual([])

    // Comments and string literals must neither cause false positives nor hide real missing targets.
    const commentsAndStrings = await checkProject(make({
      'src/routes/index.tsx': `
        import { Region } from 'prunelle'
        // <Region name="ghost"><p>commented</p></Region>
        const example = '<a data-pru-target="nonexistent-in-string">x</a> <Region name="fake">'
        export default function Home() {
          return <main><p>{example}</p><a href="/?a=1" data-pru-target="ghost">go</a><Region name="real"><p>ok</p></Region></main>
        }
      `,
    }), { skipTypecheck: true })
    expect(commentsAndStrings.errors).toHaveLength(1)
    expect(commentsAndStrings.errors[0]).toContain('data-pru-target="ghost"')

    // One dynamic <Region name={expr}> on /dynamic must NOT disable checking on unrelated route /other.
    const scopedDynamic = await checkProject(make({
      'src/routes/dynamic.tsx': `
        import { Region } from 'prunelle'
        export default function Dyn() { return <main><Region name={String(1)}><p>dyn</p></Region></main> }
      `,
      'src/routes/other.tsx': `
        import { Region } from 'prunelle'
        export default function Other() { return <main><a href="/other?x=1" data-pru-target="typo">go</a><Region name="panel"><p>ok</p></Region></main> }
      `,
    }), { skipTypecheck: true })
    expect(scopedDynamic.errors).toHaveLength(1)
    expect(scopedDynamic.errors[0]).toContain('src/routes/other.tsx:')
    expect(scopedDynamic.errors[0]).toContain('data-pru-target="typo"')

    // Importing removed regions() from @prunellejs/spa emits a helpful check warning.
    const removedImport = await checkProject(make({
      'prunelle.config.ts': `
        import { regions } from '@prunellejs/spa'
        export default { plugins: [] }
      `,
      'src/routes/index.tsx': `export default function Home() { return <main>ok</main> }`,
    }), { skipTypecheck: true })
    expect(removedImport.warnings.some(w => w.includes('`regions()` was removed from @prunellejs/spa'))).toBe(true)
  })
})

describe('a region inside another (#3621)', () => {
  const nested = {
    'src/routes/index.tsx': `
      import { Region } from 'prunelle'
      const hits = globalThis as { __sidebar?: number, __list?: number, __pane?: number }
      function Pane() { hits.__pane = (hits.__pane ?? 0) + 1; return <p>pane</p> }
      function Sidebar() { hits.__sidebar = (hits.__sidebar ?? 0) + 1; return <aside>SIDEBAR</aside> }
      function List() { hits.__list = (hits.__list ?? 0) + 1; return <ul><li>one</li></ul> }
      export default function Home() {
        return (
          <main>
            <Region name="results"><Sidebar /><Region name="sets" class="inner"><List /></Region></Region>
            <Region name="pane"><Pane /></Region>
          </main>
        )
      }
    `,
  }
  it('renders the inner region alone when asked for it by its path, and sends nothing of the outer one, and never builds its siblings', async () => {
    const app = await testApp({ root: appWith(nested) })
    const hits = globalThis as { __list?: number, __pane?: number }
    const res = await app.get('/', { 'x-pru-region': 'results/sets' })
    expect(await res.text()).toBe('<ul><li>one</li></ul>')
    expect(res.headers.get('x-pru-region')).toBe('results/sets')
    expect(hits.__list).toBe(1)
    expect(hits.__pane).toBeUndefined()
  })

  it('renders the outer region with a fresh inner wrapper, and the whole page with both', async () => {
    const app = await testApp({ root: appWith(nested) })
    expect(await (await app.get('/', { 'x-pru-region': 'results' })).text()).toBe('<aside>SIDEBAR</aside><div data-pru-region="sets" class="inner"><ul><li>one</li></ul></div>')
    const full = await (await app.get('/')).text()
    expect(full).toContain('<div data-pru-region="results"><aside>SIDEBAR</aside><div data-pru-region="sets" class="inner">')
  })
})

describe('a region response carries the page title (#3622)', () => {
  it('sends the title the page renders at that URL, through plugins that template it', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        import { Head, Region } from 'prunelle'
        import type { RequestContext } from 'prunelle/server'
        export function load(ctx: RequestContext) { return { q: ctx.url.searchParams.get('q') ?? '' } }
        export default function Home({ data }: { data: { q: string } }) {
          return <main><Head><title>{data.q} & co</title></Head><Region name="pane"><p>{data.q}</p></Region></main>
        }
      `,
      'src/routes/plain.tsx': `
        import { Region } from 'prunelle'
        export default function Plain() { return <main><Region name="pane"><p>x</p></Region></main> }
      `,
    })
    const templated = { name: 'title-template', head: (head: { title: string | undefined }) => { if (head.title !== undefined) head.title = `${head.title} | site` } }
    const app = await testApp({ root: dir, plugins: [templated] })
    const res = await app.get('/?q=moon', REGION)
    expect(decodeURIComponent(res.headers.get('x-pru-title')!)).toBe('moon &amp; co | site')
    expect((await app.get('/plain', REGION)).headers.has('x-pru-title')).toBe(false)
  })
})

describe('a region response carries the page icon and the region attributes (#367, #368)', () => {
  const page = (icon: string, attrs: string) => `
    import { Head, Region } from 'prunelle'
    export default function Page() {
      return <main><Head><link rel="icon" href={${JSON.stringify(icon)}} /></Head><Region name="pane" ${attrs}><p>x</p></Region></main>
    }
  `
  const icons: Record<string, string> = {
    'emoji': '/😀.svg',
    'accent': '/é.png',
    'space': '/a b.ico',
    'query': '/i.svg?v=1&t="2"\'3',
  }

  for (const [name, href] of Object.entries(icons)) {
    it(`sends an icon href with ${name === 'query' ? 'a query, quotes and an ampersand' : `a ${name}`} as an address the browser reads back unchanged`, async () => {
      const app = await testApp({ root: appWith({ 'src/routes/index.tsx': page(href, '') }) })
      const res = await app.get('/', REGION)
      expect(res.status).toBe(200)
      expect(decodeURI(res.headers.get('x-pru-icon')!)).toBe(href)
    })
  }

  it('sends the region attributes encoded, quotes and accents included, and leaves them out past 2 KB', async () => {
    const app = await testApp({ root: appWith({
      'src/routes/index.tsx': page('/i.svg', `class="a é" data-note={'say "hi"'}`),
      'src/routes/big.tsx': page('/i.svg', `data-blob={${JSON.stringify('x'.repeat(3000))}}`),
    }) })
    const res = await app.get('/', REGION)
    // The attributes as the region's tag renders them, which the browser parses as a tag of their own.
    expect(decodeURIComponent(res.headers.get('x-pru-attrs')!)).toBe(' class="a é" data-note="say &quot;hi&quot;"')
    const big = await app.get('/big', REGION)
    expect(big.status).toBe(200)
    expect(big.headers.has('x-pru-attrs')).toBe(false)
  })
})

describe('nested Suspense inside an async child in regions and full-page streaming (#166)', () => {
  it('resolves inner-first, outer-first, and three-level nested Suspense in region responses', async () => {
    const dir = appWith({
      'src/routes/inner-first.tsx': `
        import { Region, Suspense } from 'prunelle'
        import type { PrunelleChild } from 'prunelle'
        async function Slow({ children }: { children?: PrunelleChild }) { await Bun.sleep(25); return <section><b>A</b>{children}</section> }
        async function Fast() { await Bun.sleep(2); return <em>B</em> }
        export default function Page() {
          return <main><Region name="pane"><Suspense fallback={<i>fA</i>}><Slow><Suspense fallback={<i id="fb">fB</i>}><Fast /></Suspense></Slow></Suspense></Region></main>
        }
      `,
      'src/routes/outer-first.tsx': `
        import { Region, Suspense } from 'prunelle'
        async function Inner() { await Bun.sleep(15); return <em>B</em> }
        async function Outer() { await Bun.sleep(5); return <section><b>A</b><Suspense fallback={<i>fB</i>}><Inner /></Suspense></section> }
        export default function Page() {
          return <main><Region name="pane"><Suspense fallback={<i>fA</i>}><Outer /></Suspense></Region></main>
        }
      `,
      'src/routes/three-levels.tsx': `
        import { Region, Suspense } from 'prunelle'
        import type { PrunelleChild } from 'prunelle'
        async function L1({ children }: { children?: PrunelleChild }) { await Bun.sleep(30); return <div class="l1">{children}</div> }
        async function L2({ children }: { children?: PrunelleChild }) { await Bun.sleep(15); return <div class="l2">{children}</div> }
        async function L3() { await Bun.sleep(2); return <span>L3</span> }
        export default function Page() {
          return (
            <main>
              <Region name="pane">
                <Suspense fallback={<i>f1</i>}>
                  <L1>
                    <Suspense fallback={<i>f2</i>}>
                      <L2>
                        <Suspense fallback={<i>f3</i>}>
                          <L3 />
                        </Suspense>
                      </L2>
                    </Suspense>
                  </L1>
                </Suspense>
              </Region>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })
    expect(await (await app.get('/inner-first', REGION)).text()).toBe('<section><b>A</b><em>B</em></section>')
    expect(await (await app.get('/outer-first', REGION)).text()).toBe('<section><b>A</b><em>B</em></section>')
    expect(await (await app.get('/three-levels', REGION)).text()).toBe('<div class="l1"><div class="l2"><span>L3</span></div></div>')
  })

  it('swaps inner-first and three-level nested templates immediately in full-page streaming without waiting for DOMContentLoaded', async () => {
    const dir = appWith({
      'src/routes/three-levels.tsx': `
        import { Suspense } from 'prunelle'
        import type { PrunelleChild } from 'prunelle'
        async function L1({ children }: { children?: PrunelleChild }) { await Bun.sleep(30); return <div class="l1">{children}</div> }
        async function L2({ children }: { children?: PrunelleChild }) { await Bun.sleep(15); return <div class="l2">{children}</div> }
        async function L3() { await Bun.sleep(2); return <span>L3</span> }
        export default function Page() {
          return (
            <main>
              <Suspense fallback={<i>f1</i>}>
                <L1>
                  <Suspense fallback={<i>f2</i>}>
                    <L2>
                      <Suspense fallback={<i>f3</i>}>
                        <L3 />
                      </Suspense>
                    </L2>
                  </Suspense>
                </L1>
              </Suspense>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })
    const fullHtml = await (await app.get('/three-levels')).text()
    // Extract the streamed <template data-ks="..."> tags in emitted order (innermost first)
    const templates = [...fullHtml.matchAll(/<template data-ks="\d+">[\s\S]*?<\/template>/g)].map(m => m[0])
    expect(templates.length).toBe(3)

    // 1. Live streaming: templates appended one by one while stream is still open (before DOMContentLoaded)
    const win = new Window()
    try {
      const shellOnly = fullHtml.replace(/<template data-ks="\d+">[\s\S]*?<\/template>/g, '')
      win.document.write(shellOnly)
      // Run stream script against happy-dom document/MutationObserver
      const fn = new Function('document', 'MutationObserver', PRUNELLE_STREAM_SCRIPT)
      fn(win.document, win.MutationObserver)

      for (const tplHtml of templates) {
        const tmp = win.document.createElement('div')
        tmp.innerHTML = tplHtml
        win.document.body.appendChild(tmp.firstElementChild!)
        await Bun.sleep(0)
      }
      // Must already be completely resolved BEFORE DOMContentLoaded fires
      expect(win.document.querySelector('main')?.innerHTML).toBe('<div class="l1"><div class="l2"><span>L3</span></div></div>')
      expect(win.document.querySelectorAll('template[data-ks]').length).toBe(0)
    }
    finally {
      await win.happyDOM.close()
    }

    // 2. Buffered arrival: all templates already in DOM when DOMContentLoaded runs
    const win2 = new Window()
    try {
      win2.document.write(fullHtml)
      const fn = new Function('document', 'MutationObserver', PRUNELLE_STREAM_SCRIPT)
      fn(win2.document, win2.MutationObserver)
      win2.document.dispatchEvent(new win2.Event('DOMContentLoaded'))
      expect(win2.document.querySelector('main')?.innerHTML).toBe('<div class="l1"><div class="l2"><span>L3</span></div></div>')
      expect(win2.document.querySelectorAll('template[data-ks]').length).toBe(0)
    }
    finally {
      await win2.happyDOM.close()
    }
  })
})

describe('a region answer names the build that made it (#331)', () => {
  const files = (css: string) => ({
    'src/page.css': css,
    'src/routes/index.tsx': `
      import '../page.css'
      import { Region } from 'prunelle'
      export default function Home() { return <main><Region name="pane"><p class="x">pane</p></Region></main> }
    `,
  })
  const buildOf = (html: string) => /<script type="module" src="[^"]+" data-pru-build="([^"]+)"><\/script>/.exec(html)?.[1]

  it('stamps the page with the build its region answers carry without needing any plugin', async () => {
    const app = await testApp({ root: appWith(files('.x { color: red }')) })
    const build = buildOf(await (await app.get('/')).text())
    expect(build).toMatch(/^[\w-]{8,}$/)
    expect((await app.get('/', REGION)).headers.get('x-pru-build')).toBe(build!)
  })

  it('keeps the build of the same sources, and changes it when a stylesheet does', async () => {
    const dir = appWith(files('.x { color: red }'))
    const page = async () => buildOf(await (await (await testApp({ root: dir })).get('/')).text())
    const red = await page()
    expect(await page()).toBe(red!)
    writeFileSync(join(dir, 'src/page.css'), '.x { color: blue }')
    expect(await page()).not.toBe(red!)
  })
})

describe('core <Region> automatic runtime, lazy island runtime attr, and POST 4xx validation swaps (#379)', () => {
  it('bundles region client automatically without plugins, keeps static pages at 0 scripts, and emits data-pru-runtime on island-less region routes', async () => {
    const dir = appWith({
      'src/components/Counter.tsx': `
        import { signal } from 'prunelle'
        export function Counter() {
          const n = signal(0)
          return <button type="button" onClick={() => n.value++}>{n.value}</button>
        }
      `,
      'src/routes/static.tsx': `
        export default function Static() { return <main><h1>Static</h1></main> }
      `,
      'src/routes/panel.tsx': `
        import { Region } from 'prunelle'
        import type { RequestContext } from 'prunelle/server'
        import { Counter } from '../components/Counter'
        export function load(ctx: RequestContext) { return { interactive: ctx.url.searchParams.has('i') } }
        export default function Panel({ data }: { data: { interactive: boolean } }) {
          return (
            <main>
              <a href="/panel?i=1" data-pru-target="pane">Load counter</a>
              <Region name="pane">{data.interactive ? <Counter /> : <p>Plain</p>}</Region>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })

    const staticHtml = await (await app.get('/static')).text()
    expect(staticHtml).not.toContain('<script type="module"')
    expect(staticHtml).not.toContain('pru-island,pru-slot{display:contents}')

    const panelRes = await app.get('/panel')
    const panelHtml = await panelRes.text()
    // Island-less initial render must NOT eagerly load runtimeScript, but MUST expose data-pru-runtime + CSP-hashed island style
    expect(panelHtml).not.toMatch(/<script type="module" src="\/_pru\/runtime-[^"]+"><\/script>/)
    expect(panelHtml).toMatch(/<script type="module" src="\/_pru\/regions-[^"]+" data-pru-build="[^"]+" data-pru-runtime="\/_pru\/runtime-[^"]+"><\/script>/)
    expect(panelHtml).toContain('<style>pru-island,pru-slot{display:contents}</style>')
    expect(panelRes.headers.get('content-security-policy')).toContain('sha256-')
  })

  it('swaps POST 400/422 HTML validation responses into the region in place without navigating away', async () => {
    const { GlobalRegistrator } = await import('@happy-dom/global-registrator')
    GlobalRegistrator.register({ url: 'http://localhost/contact', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    const assigned: string[] = []
    let nativeSubmits = 0
    try {
      Object.defineProperty(window.location, 'assign', { configurable: true, value: (u: string) => { assigned.push(u) } })
      document.head.innerHTML = '<title>Contact</title>'
      document.body.innerHTML = `
        <main>
          <div data-pru-region="form" id="region">
            <form id="f" method="post" action="/contact/submit" data-pru-target="form">
              <input name="email" value="bad" />
              <button type="submit">Send</button>
            </form>
          </div>
        </main>
      `
      const form = document.getElementById('f') as HTMLFormElement
      form.submit = () => { nativeSubmits++ }

      let status = 422
      let sendHeader = true
      globalThis.fetch = (async () => {
        const html = sendHeader
          ? '<p role="alert">Invalid email (422)</p>'
          : '<!DOCTYPE html><html><body><div data-pru-region="form" id="region"><p role="alert">Bad request (400)</p></div></body></html>'
        const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' }
        if (sendHeader)
          headers['x-pru-region'] = 'form'
        const res = new Response(html, { status, headers })
        Object.defineProperty(res, 'url', { value: 'http://localhost/contact/submit' })
        Object.defineProperty(res, 'redirected', { value: false })
        return res
      }) as unknown as typeof fetch

      const { initRegions } = await import(`../src/dom/regions.ts?post422=${Date.now()}`)
      initRegions()

      // 1. 422 with x-pru-region header swaps in place, keeps URL on /contact, never calls location.assign or native submit
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Bun.sleep(20)
      expect(document.getElementById('region')?.innerHTML).toBe('<p role="alert">Invalid email (422)</p>')
      expect(location.pathname).toBe('/contact')
      expect(assigned).toEqual([])
      expect(nativeSubmits).toBe(0)

      // 2. 400 full-page HTML containing [data-pru-region="form"] also swaps in place
      document.getElementById('region')!.innerHTML = '<form id="f2" method="post" action="/contact/submit" data-pru-target="form"><button type="submit">Send</button></form>'
      status = 400
      sendHeader = false
      document.getElementById('f2')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Bun.sleep(20)
      expect(document.getElementById('region')?.innerHTML).toBe('<p role="alert">Bad request (400)</p>')
      expect(location.pathname).toBe('/contact')
      expect(assigned).toEqual([])
      expect(nativeSubmits).toBe(0)
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })
})

describe('#572 denied action posted from a region flashes error, marks fields, and survives prefetch/refresh', () => {
  it('hydrates and consumes the flash on an active region GET, marks fields, and preserves it across prefetch and refresh', async () => {
    const dir = appWith({
      'src/actions.ts': `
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
        export const save = action(schema, async (input, ctx) => {
          if (input.email === 'taken@example.com')
            return ctx.deny(422, 'Email already in use', { email: 'Choose another address' })
          return 'ok'
        }, { flashFields: ['email'] })
      `,
      'src/routes/index.tsx': `
        import { Region } from 'prunelle'
        import { getActionError } from 'prunelle/server'
        import { save } from '../actions'
        export default function Home({ locals }: { locals: App.Locals }) {
          const err = getActionError(locals)
          return (
            <main>
              <Region name="pane">
                {err && <p id="err" role="alert">{err.error}</p>}
                <form method="post" action={save} data-pru-target="pane">
                  <input name="email" value={err?.values?.email ?? ''} />
                  {err?.fieldErrors?.email && <p class="field-err">{err.fieldErrors.email}</p>}
                  <button type="submit">Send</button>
                </form>
              </Region>
            </main>
          )
        }
      `,
    })
    const app = await testApp({ root: dir })
    const { save } = await app.import('src/actions.ts') as { save: { url: string } }

    const postRes = await app.fetch(new Request(`http://localhost${save.url}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'accept': 'text/html',
        'x-pru-region': 'pane',
        'origin': 'http://localhost',
        'referer': 'http://localhost/',
      },
      body: 'email=taken%40example.com',
    }))
    expect(postRes.status).toBe(303)
    const setCookie = postRes.headers.getSetCookie().find(c => c.startsWith('__pru_action_err='))
    expect(setCookie).toBeDefined()
    const flashCookie = setCookie!.split(';', 1)[0]!

    // 1. A prefetch (purpose: prefetch or sec-purpose: prefetch) must NOT eat or show the error.
    for (const extra of [{ purpose: 'prefetch' }, { 'sec-purpose': 'prefetch' }, { 'x-pru-refresh': '1' }]) {
      const passive = await app.get('/', { 'x-pru-region': 'pane', 'cookie': flashCookie, ...extra })
      expect(passive.status).toBe(200)
      expect(await passive.text()).not.toContain('Email already in use')
      expect(passive.headers.getSetCookie().some(c => c.startsWith('__pru_action_err='))).toBe(false)
    }

    // 2. Active region GET renders the error, marks the field, and deletes the cookie.
    const regionRes = await app.get('/', { 'x-pru-region': 'pane', 'cookie': flashCookie })
    expect(regionRes.status).toBe(200)
    const regionHtml = await regionRes.text()
    expect(regionHtml).toContain('<p id="err" role="alert">Email already in use</p>')
    expect(regionHtml).toContain('value="taken@example.com"')
    expect(regionHtml).toContain('aria-invalid="true"')
    expect(regionHtml).toContain('aria-describedby="pru-err-email"')
    expect(regionHtml).toContain('<p class="field-err" id="pru-err-email">Choose another address</p>')
    expect(regionRes.headers.getSetCookie().some(c => c.startsWith('__pru_action_err=;') || c.includes('Max-Age=0'))).toBe(true)

    // 3. A subsequent full page GET (after cookie deletion) does not show the error again.
    const afterFull = await (await app.get('/')).text()
    expect(afterFull).not.toContain('Email already in use')
    expect(afterFull).not.toContain('aria-invalid')
  })
})

describe('region, swap & prefetch edge-case reliability (#600)', () => {
  it('never triggers native form.submit on 4xx JSON or 5xx region POST, blocks duplicate in-flight POSTs, and clears prefetchCache after POST', async () => {
    const { GlobalRegistrator } = await import('@happy-dom/global-registrator')
    GlobalRegistrator.register({ url: 'http://localhost/page', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    let nativeSubmits = 0
    const posts: string[] = []
    try {
      document.head.innerHTML = '<title>Page</title>'
      document.body.innerHTML = `
        <main>
          <div data-pru-prefetch>
            <a id="warm" href="/page?tab=2" data-pru-target="pane">Tab 2</a>
            <a id="blank" href="/page?tab=3" target="_blank" data-pru-target="pane">Blank</a>
            <a id="dl" href="/page?tab=4" download data-pru-target="pane">DL</a>
          </div>
          <div data-pru-region="pane" id="pane">
            <form id="f" method="post" action="/save" data-pru-target="pane">
              <input name="x" value="1" />
              <button type="submit">Go</button>
            </form>
          </div>
        </main>
      `
      const form = document.getElementById('f') as HTMLFormElement
      form.submit = () => { nativeSubmits++ }

      let mode: '500' | '403json' | 'slow-ok' = '500'
      let releaseSlow: (() => void) | undefined
      let tab2Fetches = 0
      const prefetchedUrls: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const headers = new Headers(init?.headers)
        if (headers.get('purpose') === 'prefetch')
          prefetchedUrls.push(url)
        if (url.includes('tab=2')) {
          tab2Fetches++
          const res = new Response(`<p>tab2 v${tab2Fetches}</p>`, {
            status: 200,
            headers: { 'content-type': 'text/html', 'x-pru-region': 'pane' },
          })
          Object.defineProperty(res, 'url', { value: url })
          return res
        }
        if (init?.method === 'POST') {
          posts.push(`${mode}:${url}`)
          if (mode === '500') {
            const res = new Response('<h1>Internal Server Error</h1>', { status: 500, headers: { 'content-type': 'text/html' } })
            Object.defineProperty(res, 'url', { value: url })
            return res
          }
          if (mode === '403json') {
            const res = Response.json({ ok: false, error: 'Forbidden' }, { status: 403 })
            Object.defineProperty(res, 'url', { value: url })
            return res
          }
          return await new Promise<Response>((resolve) => {
            releaseSlow = () => {
              const res = new Response('<p id="done">saved</p>', {
                status: 200,
                headers: { 'content-type': 'text/html', 'x-pru-region': 'pane' },
              })
              Object.defineProperty(res, 'url', { value: 'http://localhost/page?saved=1' })
              Object.defineProperty(res, 'redirected', { value: true })
              resolve(res)
            }
          })
        }
        return new Response('<p>other</p>', { status: 200, headers: { 'content-type': 'text/html', 'x-pru-region': 'pane' } })
      }) as unknown as typeof fetch

      const { initRegions } = await import(`../src/dom/regions.ts?postEdge=${Date.now()}`)
      const { prefetchCache } = await import('../src/dom/prefetch')
      prefetchCache.clear()
      initRegions()

      // 1. onIntent skips target="_blank" and download links, prefetches normal link
      document.getElementById('blank')!.dispatchEvent(new Event('focusin', { bubbles: true }))
      document.getElementById('dl')!.dispatchEvent(new Event('focusin', { bubbles: true }))
      document.getElementById('warm')!.dispatchEvent(new Event('focusin', { bubbles: true }))
      await Bun.sleep(20)
      expect(prefetchedUrls).toEqual(['http://localhost/page?tab=2'])
      expect(tab2Fetches).toBe(1)

      // 2. 500 response from POST must NOT fall back to native form.submit()
      mode = '500'
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Bun.sleep(20)
      expect(nativeSubmits).toBe(0)

      // 3. 403 JSON response from POST must NOT fall back to native form.submit()
      mode = '403json'
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Bun.sleep(20)
      expect(nativeSubmits).toBe(0)

      // Re-warm prefetch cache before testing slow POST double-submit + cache invalidation
      document.getElementById('warm')!.dispatchEvent(new Event('focusin', { bubbles: true }))
      await Bun.sleep(20)
      expect(prefetchCache.size).toBe(1)

      // 4. Duplicate submit while POST is in flight is ignored (only 1 POST sent, no native submit)
      mode = 'slow-ok'
      const beforePosts = posts.length
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Bun.sleep(10)
      expect(posts.length).toBe(beforePosts + 1)
      releaseSlow!()
      await Bun.sleep(20)
      expect(document.getElementById('done')?.textContent).toBe('saved')
      expect(nativeSubmits).toBe(0)

      // 5. Prefetch cache was cleared by the POST swap, so clicking #warm fetches fresh HTML (v2/v3)
      expect(prefetchCache.size).toBe(0)
      const fetchesBeforeClick = tab2Fetches
      document.getElementById('warm')!.click()
      await Bun.sleep(20)
      expect(tab2Fetches).toBe(fetchesBeforeClick + 1)
      expect(document.getElementById('pane')?.innerHTML).toBe(`<p>tab2 v${fetchesBeforeClick + 1}</p>`)
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('re-checks abort inside startViewTransition, syncs checkboxes/radios and skips hash-only links, escapes newlines in region names, and retargets SVG clicks', async () => {
    const { GlobalRegistrator } = await import('@happy-dom/global-registrator')
    GlobalRegistrator.register({ url: 'http://localhost/list', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    try {
      document.head.innerHTML = '<title>List</title><style>@view-transition{navigation:auto}</style>'
      document.body.innerHTML = `
        <main>
          <a id="a1" href="/list?tag=js&sort=desc" data-pru-target="pane">One</a>
          <a id="a2" href="/list?tag=ts&sort=asc" data-pru-target="pane">Two</a>
          <a id="hash-sync" href="#sec" data-pru-sync="tag">Jump</a>
          <input id="cb-js" type="checkbox" name="tag" value="js" data-pru-sync />
          <input id="cb-ts" type="checkbox" name="tag" value="ts" data-pru-sync />
          <input id="rad-asc" type="radio" name="sort" value="asc" data-pru-sync />
          <input id="rad-desc" type="radio" name="sort" value="desc" data-pru-sync />
          <div data-pru-region="pane" id="pane"><p>init</p></div>
          <a id="nl-link" href="/list?nl=1" data-pru-target="a&#10;b">NL</a>
          <div data-pru-region="a&#10;b" id="nl-region"><p>old-nl</p></div>
          <a id="svg-link" href="#clicked"><svg id="icon-svg"><path id="icon-path" d="M0 0" /></svg></a>
        </main>
      `

      const pendingCallbacks: Array<() => void> = []
      const finishedResolvers: Array<() => void> = []
      Object.defineProperty(document, 'startViewTransition', {
        configurable: true,
        value: (cb: () => void) => {
          let resolveUpdate!: () => void
          let resolveFinished!: () => void
          const updateCallbackDone = new Promise<void>((r) => { resolveUpdate = r })
          const finished = new Promise<void>((r) => { resolveFinished = r })
          pendingCallbacks.push(() => { cb(); resolveUpdate() })
          finishedResolvers.push(resolveFinished)
          return { updateCallbackDone, ready: Promise.resolve(), finished, skipTransition() { resolveFinished() } }
        },
      })
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) })

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('nl=1')) {
          const res = new Response('<html><body><div data-pru-region="a&#10;b" id="nl-region"><p>new-nl</p></div></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
          Object.defineProperty(res, 'url', { value: url })
          return res
        }
        const label = url.includes('tag=js') ? 'ONE' : 'TWO'
        const res = new Response(`<p id="val">${label}</p>`, {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-pru-region': 'pane' },
        })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as unknown as typeof fetch

      const { initRegions } = await import(`../src/dom/regions.ts?vtRace=${Date.now()}`)
      initRegions()

      // 1. Start swap #1 (enters startViewTransition, callback deferred), then supersede with swap #2
      document.getElementById('a1')!.click()
      await Bun.sleep(10)
      expect(pendingCallbacks.length).toBe(1)

      document.getElementById('a2')!.click()
      await Bun.sleep(10)
      expect(pendingCallbacks.length).toBe(2)

      // Run swap #2 first, then stale aborted swap #1's deferred callback: #2 must win!
      pendingCallbacks[1]!()
      pendingCallbacks[0]!()
      await Bun.sleep(10)
      expect(document.getElementById('val')?.textContent).toBe('TWO')
      expect(location.search).toBe('?tag=ts&sort=asc')

      // 2. syncParams updated checkboxes & radios via .checked, and left hash-only #sec untouched
      expect((document.getElementById('cb-ts') as HTMLInputElement).checked).toBe(true)
      expect((document.getElementById('cb-js') as HTMLInputElement).checked).toBe(false)
      expect((document.getElementById('rad-asc') as HTMLInputElement).checked).toBe(true)
      expect((document.getElementById('rad-desc') as HTMLInputElement).checked).toBe(false)
      expect(document.getElementById('hash-sync')!.getAttribute('href')).toBe('#sec')

      // 3. Newline in region name works in findRegion and contentOf without selector SyntaxError
      document.getElementById('nl-link')!.click()
      await Bun.sleep(10)
      pendingCallbacks.at(-1)!()
      await Bun.sleep(10)
      expect(document.getElementById('nl-region')?.innerHTML).toBe('<p>new-nl</p>')

      // 4. retargetClick clicks ancestor <a> when pointer hits an SVG <path> during a View Transition
      let svgLinkClicks = 0
      document.getElementById('svg-link')!.addEventListener('click', (e) => {
        e.preventDefault()
        svgLinkClicks++
      })
      const svgPath = document.getElementById('icon-path')!
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => svgPath })
      document.documentElement.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, button: 0, clientX: 10, clientY: 10 }))
      await Bun.sleep(10)
      expect(svgLinkClicks).toBe(1)
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })
})
