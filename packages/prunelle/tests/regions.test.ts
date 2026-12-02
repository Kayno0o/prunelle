import { afterAll, describe, expect, it } from 'bun:test'
import { Window } from 'happy-dom'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { regions } from '../../plugin-spa/src/index'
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

describe('prunelle check names a region link that targets no region (#3597)', () => {
  it('reports the file and the name, and stays quiet when every target exists or a region name is computed', async () => {
    const config = `
      import { defineConfig } from 'prunelle/config'
      import { regions } from ${JSON.stringify(join(import.meta.dir, '../../plugin-spa/src/index.ts'))}
      export default defineConfig({ plugins: [regions()] })
    `
    const make = (route: string): string => {
      const dir = appWith({ 'prunelle.config.ts': config, 'src/routes/index.tsx': route })
      mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
      return dir
    }
    const page = (target: string, region: string) => `
      import { Region } from 'prunelle'
      export default function Home() { return <main><a href="/?a=1" data-pru-target="${target}">go</a>${region}</main> }
    `
    const broken = await checkProject(make(page('pane', '<Region name="panel"><p>x</p></Region>')), { skipTypecheck: true })
    expect(broken.errors).toEqual([expect.stringContaining('[regions] src/routes/index.tsx: data-pru-target="pane" names no <Region name="pane"> in src/')])
    expect((await checkProject(make(page('pane', '<Region name="pane"><p>x</p></Region>')), { skipTypecheck: true })).errors).toEqual([])
    expect((await checkProject(make(page('pane', '<Region name={String(1)}><p>x</p></Region>')), { skipTypecheck: true })).errors).toEqual([])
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

  it('stamps the page with the build its region answers carry', async () => {
    const app = await testApp({ root: appWith(files('.x { color: red }')), plugins: [regions()] })
    const build = buildOf(await (await app.get('/')).text())
    expect(build).toMatch(/^[\w-]{8,}$/)
    expect((await app.get('/', REGION)).headers.get('x-pru-build')).toBe(build!)
  })

  it('keeps the build of the same sources, and changes it when a stylesheet does', async () => {
    const dir = appWith(files('.x { color: red }'))
    const page = async () => buildOf(await (await (await testApp({ root: dir, plugins: [regions()] })).get('/')).text())
    const red = await page()
    expect(await page()).toBe(red!)
    writeFileSync(join(dir, 'src/page.css'), '.x { color: blue }')
    expect(await page()).not.toBe(red!)
  })
})
