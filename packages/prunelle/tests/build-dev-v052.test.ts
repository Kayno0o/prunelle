import type { PrunellePlugin } from '../src/plugins/index'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, createBuildCache } from '../src/build/index'
import { resolveImportPath } from '../src/build/resolve'
import { consolidateStylesheets, minifyCss } from '../src/build/style-bundles'
import { recordDevRuntimeError, readDevErrorLog } from '../src/dev/error-log'
import { devServer } from '../src/dev/index'
import { makeDevReloadAssets } from '../src/dev/reload'
import { devSupervisor } from '../src/dev/supervisor'
import { serviceKey } from '../src/plugins/index'
import { createServer } from '../src/server/index'
import { toBunRouteKey } from '../src/server/routing'
import { cspSha256, KEEP_SCROLL_SCRIPT, VIEW_TRANSITION_STYLE } from '../src/ssr/navigation'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const repoRoot = join(import.meta.dir, '../../..')
function linkPrunelle(dir: string): void {
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('#64/#66 build, prerender, static export, resolution & compile fixes', () => {
  it('handles Unicode/French prerendered routes consistently in server, dynamic paths(), Bun.serve, and --static', async () => {
    expect(toBunRouteKey('/articles/été')).toBe('/articles/%C3%A9t%C3%A9')
    expect(toBunRouteKey('/articles/%C3%A9t%C3%A9')).toBe('/articles/%C3%A9t%C3%A9')

    const dir = makeTemp('prunelle-64-unicode-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes/articles'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/café.tsx'), `
      export const prerender = true
      export default function Cafe() { return <h1>Café</h1> }
    `)
    writeFileSync(join(dir, 'src/routes/articles/[slug].tsx'), `
      export const prerender = true
      export function paths() { return ['/articles/été', '/articles/no%C3%ABl'] }
      export default function Article({ params }: { params: { slug: string } }) {
        return <article>slug:{params.slug}</article>
      }
    `)

    const manifest = await build({ root: dir, minify: false })
    const articleRoute = manifest.routes.find(r => r.path === '/articles/:slug')!
    expect(Object.keys(articleRoute.prerendered ?? {}).sort()).toEqual(['/articles/noël', '/articles/été'])
    expect(articleRoute.prerendered?.['/articles/été']).toBe('prerendered/articles/été/index.html')
    expect(existsSync(join(dir, 'dist/prerendered/articles/été/index.html'))).toBe(true)
    expect(existsSync(join(dir, 'dist/prerendered/café/index.html'))).toBe(true)

    const app = await createServer({ root: dir })
    try {
      const r1 = await app.handle(new Request('http://localhost/articles/%C3%A9t%C3%A9'))
      expect(r1.status).toBe(200)
      expect(await r1.text()).toContain('slug:été')

      const r2 = await app.handle(new Request('http://localhost/caf%C3%A9'))
      expect(r2.status).toBe(200)
      expect(await r2.text()).toContain('<h1>Café</h1>')

      const srv = app.serve(0, '127.0.0.1')
      try {
        const liveRes = await fetch(`http://127.0.0.1:${srv.port}/articles/%C3%A9t%C3%A9`)
        expect(liveRes.status).toBe(200)
        expect(await liveRes.text()).toContain('slug:été')
        const liveNoel = await fetch(`http://127.0.0.1:${srv.port}/articles/no%C3%ABl`)
        expect(liveNoel.status).toBe(200)
        expect(await liveNoel.text()).toContain('slug:noël')
      }
      finally {
        srv.stop(true)
      }
    }
    finally {
      await app.dispose?.()
    }

    // Static export writes decoded Unicode dirs and serves them via static-dir.ts
    await build({ root: dir, static: true, outDir: 'dist-static', minify: false })
    expect(existsSync(join(dir, 'dist-static/articles/été/index.html'))).toBe(true)
    const staticApp = await createServer({ root: dir, outDir: 'dist-static' })
    try {
      const res = await staticApp.handle(new Request('http://localhost/articles/%C3%A9t%C3%A9'))
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('slug:été')
    }
    finally {
      await staticApp.dispose?.()
    }
  })

  it('rejects unsafe percent-encoded prerender paths (%2F, %5C, %00, ..)', async () => {
    for (const bad of ['/articles/a%2Fb', '/articles/a%5Cb', '/articles/a%00b', '/articles/%2e%2e/secret']) {
      const dir = makeTemp('prunelle-64-unsafe-')
      linkPrunelle(dir)
      mkdirSync(join(dir, 'src/routes/articles'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/articles/[slug].tsx'), `
        export const prerender = true
        export function paths() { return [${JSON.stringify(bad)}] }
        export default function Article() { return <p>ok</p> }
      `)
      await expect(build({ root: dir, minify: false })).rejects.toThrow(/unsafe|escapes|malformed/)
    }
  })

  it('preserves MIME types and omits HTML CSP for prerendered non-HTML routes (.json, .xml, .rss, .txt, .svg, .ics)', async () => {
    const dir = makeTemp('prunelle-64-mime-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/data.json.ts'), `
      export const prerender = true
      export function GET() { return Response.json({ ok: true }) }
    `)
    writeFileSync(join(dir, 'src/routes/feed.xml.ts'), `
      export const prerender = true
      export function GET() { return new Response('<rss/>', { headers: { 'content-type': 'application/xml; charset=utf-8' } }) }
    `)
    writeFileSync(join(dir, 'src/routes/news.rss.ts'), `
      export const prerender = true
      export function GET() { return new Response('<rss/>', { headers: { 'content-type': 'application/rss+xml' } }) }
    `)
    writeFileSync(join(dir, 'src/routes/robots.txt.ts'), `
      export const prerender = true
      export function GET() { return new Response('User-agent: *', { headers: { 'content-type': 'text/plain' } }) }
    `)
    writeFileSync(join(dir, 'src/routes/icon.svg.ts'), `
      export const prerender = true
      export function GET() { return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }) }
    `)
    writeFileSync(join(dir, 'src/routes/event.ics.ts'), `
      export const prerender = true
      export function GET() { return new Response('BEGIN:VCALENDAR', { headers: { 'content-type': 'text/calendar' } }) }
    `)

    const app = await testApp({ root: dir })
    const checks: [string, string][] = [
      ['/data.json', 'application/json'],
      ['/feed.xml', 'application/xml'],
      ['/news.rss', 'application/rss+xml'],
      ['/robots.txt', 'text/plain'],
      ['/icon.svg', 'image/svg+xml'],
      ['/event.ics', 'text/calendar'],
    ]
    for (const [path, expectedMime] of checks) {
      const res = await app.get(path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain(expectedMime)
      expect(res.headers.get('content-type')).not.toContain('text/html')
      expect(res.headers.get('content-security-policy')).toBeNull()
    }
  })

  it('static export renders _404.tsx with plugin services/rewrites before afterPrerender, resolves nested 404.html, and sends full CSP headers', async () => {
    const dir = makeTemp('prunelle-64-static-404-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes/admin'), { recursive: true })

    const inlineScript = 'window.__themeInit=1'
    let saw404InAfterPrerender = false
    const SVC = serviceKey<string>('test.greeting')

    writeFileSync(join(dir, 'src/svc.ts'), `
      import { serviceKey } from 'prunelle/config'
      export const GREETING = serviceKey<string>('test.greeting')
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { GREETING } from './src/svc'
      export default defineConfig({
        plugins: [{
          name: 'theme-and-svc',
          inlineScripts: [${JSON.stringify(inlineScript)}],
          server(api) {
            api.provide(GREETING, 'hello-from-service')
            api.use((ctx, next) => {
              ;(ctx.locals as Record<string, string>).banner = 'mw-banner'
              return next()
            })
          },
        }],
      })
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() { return <main>Home</main> }
    `)
    writeFileSync(join(dir, 'src/routes/_404.tsx'), `
      import { getAppContext } from 'prunelle/internal/server'
      import { GREETING } from '../svc'
      export default function Root404({ locals }: { locals: Record<string, string> }) {
        const svc = getAppContext()?.inject(GREETING) ?? 'missing-svc'
        return <main>root-404:{svc}:{locals.banner ?? 'no-mw'}</main>
      }
    `)
    writeFileSync(join(dir, 'src/routes/admin/_404.tsx'), `
      export default function Admin404() {
        return <main>admin-nested-404</main>
      }
    `)

    const extraPlugin: PrunellePlugin = {
      name: 'probe-order',
      inlineScripts: [inlineScript],
      server(api) {
        api.provide(SVC, 'override-svc')
      },
      afterPrerender(ctx) {
        const base = ctx.prerenderDir ?? ctx.outDir
        saw404InAfterPrerender = existsSync(join(base, '404.html')) && existsSync(join(base, 'admin/404.html'))
      },
    }

    // Build using prunelle.config.ts plugins directly first, then verify afterPrerender order with plugin override
    await build({ root: dir, static: true, minify: false })
    expect(readFileSync(join(dir, 'dist/404.html'), 'utf8')).toContain('root-404:hello-from-service:mw-banner')
    expect(readFileSync(join(dir, 'dist/admin/404.html'), 'utf8')).toContain('admin-nested-404')

    const staticApp = await createServer({ root: dir })
    try {
      const home = await staticApp.handle(new Request('http://localhost/'))
      expect(home.status).toBe(200)
      const csp = home.headers.get('content-security-policy') ?? ''
      expect(csp).toContain(cspSha256(inlineScript))
      expect(csp).toContain(cspSha256(KEEP_SCROLL_SCRIPT))
      expect(csp).toContain(cspSha256(VIEW_TRANSITION_STYLE))

      const rootMiss = await staticApp.handle(new Request('http://localhost/unknown'))
      expect(rootMiss.status).toBe(404)
      expect(await rootMiss.text()).toContain('root-404:hello-from-service:mw-banner')

      const adminDeepMiss = await staticApp.handle(new Request('http://localhost/admin/users/404'))
      expect(adminDeepMiss.status).toBe(404)
      expect(await adminDeepMiss.text()).toContain('admin-nested-404')

      const adminMiss = await staticApp.handle(new Request('http://localhost/admin'))
      expect(adminMiss.status).toBe(404)
      expect(await adminMiss.text()).toContain('admin-nested-404')
    }
    finally {
      await staticApp.dispose?.()
    }

    await build({ root: dir, static: true, outDir: 'dist-order', plugins: [extraPlugin], minify: false })
    expect(saw404InAfterPrerender).toBe(true)
  })

  it('enforces plugin requires() during production --static builds', async () => {
    const dir = makeTemp('prunelle-64-static-requires-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>hi</p> }\n')
    const strictPlugin: PrunellePlugin = {
      name: 'needs-site',
      requires({ site }) {
        return site ? [] : ['site is required in production']
      },
    }
    await expect(build({ root: dir, static: true, nodeEnv: 'production', plugins: [strictPlugin] }))
      .rejects.toThrow(/site is required in production/)
  })

  it('resolves package CSS, tsconfig @/* and ~/* aliases (without breaking ~icons/)', async () => {
    const dir = makeTemp('prunelle-64-resolve-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/styles'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    mkdirSync(join(dir, 'src/lib'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/@demo/fonts'), { recursive: true })

    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['./src/*'],
          '~/*': ['./src/*'],
        },
      },
    }))
    writeFileSync(join(dir, 'node_modules/@demo/fonts/package.json'), JSON.stringify({ name: '@demo/fonts' }))
    writeFileSync(join(dir, 'node_modules/@demo/fonts/index.css'), '.pkg-font { font-weight: 700; }\n')
    writeFileSync(join(dir, 'src/styles/brand.css'), '.at-brand { color: rgb(11, 22, 33); }\n')
    writeFileSync(join(dir, 'src/styles/tilde.css'), '.tilde-css { background: rgb(44, 55, 66); }\n')
    writeFileSync(join(dir, 'src/lib/greet.ts'), 'export const GREET = "hello-tilde"\n')
    writeFileSync(join(dir, 'src/components/Counter.tsx'), `
      import { signal } from 'prunelle'
      export default function Counter() {
        const n = signal(0)
        return <button onClick={() => n.value++}>{n.value}</button>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '@demo/fonts/index.css'
      import '@/styles/brand.css'
      import '~/styles/tilde.css'
      import Counter from '~/components/Counter'
      import { GREET } from '~/lib/greet'
      export default function Home() {
        return <main><p>{GREET}</p><Counter /></main>
      }
    `)

    expect(resolveImportPath(join(dir, 'src/routes/index.tsx'), '~icons/demo/arrow')).toBeUndefined()
    expect(resolveImportPath(join(dir, 'src/routes/index.tsx'), '@demo/fonts/index.css')).toEndWith('node_modules/@demo/fonts/index.css')
    expect(resolveImportPath(join(dir, 'src/routes/index.tsx'), '~/styles/tilde.css')).toEndWith('src/styles/tilde.css')

    const app = await testApp({ root: dir, minify: false })
    const html = await (await app.get('/')).text()
    expect(html).toContain('hello-tilde')
    expect(html).toContain('<pru-island')
    const cssHref = /<link rel="stylesheet" href="([^"]+\.css)"/.exec(html)?.[1]
    expect(cssHref).toBeDefined()
    const css = await (await app.get(cssHref!)).text()
    expect(css).toContain('.pkg-font')
    expect(css).toContain('.at-brand')
    expect(css).toContain('.tilde-css')
  })

  it('reserves island id "regions" so Regions.tsx never collides with entriesDir/regions.ts', async () => {
    const dir = makeTemp('prunelle-64-regions-id-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/region-client.ts'), 'export const regionReady = true\n')
    writeFileSync(join(dir, 'src/components/Regions.tsx'), `
      import { signal } from 'prunelle'
      export default function Regions() {
        const open = signal(false)
        return <button onClick={() => open.value = !open.value}>{open.value ? 'open' : 'closed'}</button>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import Regions from '../components/Regions'
      export default function Home() { return <main><Regions /></main> }
    `)

    const regionPlugin: PrunellePlugin = {
      name: 'region-plugin',
      regionClientEntry: join(dir, 'src/region-client.ts'),
    }
    const manifest = await build({ root: dir, plugins: [regionPlugin], minify: false })
    expect(manifest.regionScript).toBeDefined()
    const islandUrls = Object.values(manifest.islands)
    expect(islandUrls).toHaveLength(1)
    expect(islandUrls[0]).not.toBe(manifest.regionScript)
    expect(islandUrls[0]).toMatch(/regions-[a-z0-9]+-[a-z0-9]+\.js$/)
  })

  it('--compile --health exits before importing/initializing the heavy server entry', async () => {
    const dir = makeTemp('prunelle-64-compile-health-')
    linkPrunelle(dir)
    const binPath = join(dir, 'server-bin')
    const markerPath = join(dir, 'entry-evaluated.txt')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { writeFileSync } from 'node:fs'
      writeFileSync(${JSON.stringify(markerPath)}, 'evaluated')
      export default function Home() { return <p>ok</p> }
    `)
    await build({ root: dir, compile: binPath })

    // Run --health against an unused port: must exit 1 AND must NEVER evaluate src/routes/index.tsx!
    const probe = Bun.spawnSync([binPath, '--health'], {
      cwd: dir,
      env: { ...process.env, PORT: '1', HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(probe.exitCode).toBe(1)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('#66 disposes the prerender server app when paths() or a route render throws', async () => {
    const dir = makeTemp('prunelle-66-dispose-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes/items'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/items/[id].tsx'), `
      export const prerender = true
      export function paths() { throw new Error('boom-in-paths') }
      export default function Item() { return <p>item</p> }
    `)

    let disposed = false
    const plugin: PrunellePlugin = {
      name: 'track-dispose',
      server(api) {
        api.onShutdown(() => {
          disposed = true
        })
      },
    }

    await expect(build({ root: dir, plugins: [plugin], minify: false })).rejects.toThrow(/boom-in-paths/)
    expect(disposed).toBe(true)
  })
})

describe('#65 dev cache, CSS bundler/minifier, hot-swap stems, watchers & supervisor fixes', () => {
  it('hits client cache on server-only edits with >= 2 CSS files and never accumulates dead site-*.css', async () => {
    const dir = makeTemp('prunelle-65-css-cache-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/styles'), { recursive: true })

    writeFileSync(join(dir, 'src/styles/a.css'), '.a { color: rgb(1, 2, 3); }\n')
    writeFileSync(join(dir, 'src/styles/b.css'), '.b { color: rgb(4, 5, 6); }\n')
    writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
      import type { PrunelleChild } from 'prunelle'
      import '../styles/a.css'
      import '../styles/b.css'
      export default function Layout({ children }: { children?: PrunelleChild }) {
        return <div>{children}</div>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>v1</h1> }\n')

    const cache = createBuildCache()
    const m1 = await build({ root: dir, outDir: '.b1', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(1)
    const css1 = m1.assets.filter(a => a.endsWith('.css'))
    expect(css1).toHaveLength(1)
    expect(css1[0]).toMatch(/^site-[0-9a-f]{8}\.css$/)

    // Server-only edit: must hit client cache even with 2 consolidated CSS files!
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>v2</h1> }\n')
    const m2 = await build({ root: dir, outDir: '.b2', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(1)
    expect(cache.stats.clientSkips).toBe(1)
    expect(m2.assets.filter(a => a.endsWith('.css'))).toEqual(css1)
    expect(existsSync(join(dir, '.b2/client', css1[0]!))).toBe(true)

    // CSS-only edit: must NOT carry forward old dead site-*.css!
    writeFileSync(join(dir, 'src/styles/a.css'), '.a { color: rgb(9, 8, 7); }\n')
    const m3 = await build({ root: dir, outDir: '.b3', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(2)
    expect(cache.stats.serverSkips).toBe(1)
    const css3 = m3.assets.filter(a => a.endsWith('.css'))
    expect(css3).toHaveLength(1)
    expect(css3[0]).not.toBe(css1[0])
    expect(existsSync(join(dir, '.b3/client', css1[0]!))).toBe(false)

    // Another server-only edit after CSS edit: still hits client cache!
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>v3</h1> }\n')
    await build({ root: dir, outDir: '.b4', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(2)
    expect(cache.stats.clientSkips).toBe(2)

    // Changing nodeEnv must invalidate client cache signature
    await build({ root: dir, outDir: '.b5', dev: true, nodeEnv: 'production', minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(3)

    // Changing lang must invalidate both client and server cache signatures (#218)
    await build({ root: dir, outDir: '.b6', dev: true, lang: 'en', minify: false, prerender: false, copyPublic: false, cache })
    const clientBefore = cache.stats.clientBuilds
    const serverBefore = cache.stats.serverBuilds
    await build({ root: dir, outDir: '.b7', dev: true, lang: 'fr', minify: false, prerender: false, copyPublic: false, cache })
    expect(cache.stats.clientBuilds).toBe(clientBefore + 1)
    expect(cache.stats.serverBuilds).toBe(serverBefore + 1)
  })

  it('gives distinct stable dev CSS bundle stems per route so hot-swap never swaps the wrong route sheet', async () => {
    const dir = makeTemp('prunelle-65-stems-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/styles'), { recursive: true })

    writeFileSync(join(dir, 'src/styles/a1.css'), '.a1 { color: red; }\n')
    writeFileSync(join(dir, 'src/styles/a2.css'), '.a2 { color: blue; }\n')
    writeFileSync(join(dir, 'src/styles/b1.css'), '.b1 { color: green; }\n')
    writeFileSync(join(dir, 'src/styles/b2.css'), '.b2 { color: purple; }\n')
    writeFileSync(join(dir, 'src/routes/alpha.tsx'), `
      import '../styles/a1.css'
      import '../styles/a2.css'
      export default function Alpha() { return <p>a</p> }
    `)
    writeFileSync(join(dir, 'src/routes/beta.tsx'), `
      import '../styles/b1.css'
      import '../styles/b2.css'
      export default function Beta() { return <p>b</p> }
    `)

    const stem = (u: string) => u.replace(/-[a-z0-9]+\.css$/i, '')
    const cache = createBuildCache()
    const m1 = await build({ root: dir, outDir: '.b1', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    const alpha1 = m1.routes.find(r => r.path === '/alpha')!.styles![0]!
    const beta1 = m1.routes.find(r => r.path === '/beta')!.styles![0]!
    expect(stem(alpha1)).not.toBe(stem(beta1))

    writeFileSync(join(dir, 'src/styles/a1.css'), '.a1 { color: orange; }\n')
    const m2 = await build({ root: dir, outDir: '.b2', dev: true, minify: false, prerender: false, copyPublic: false, cache })
    const alpha2 = m2.routes.find(r => r.path === '/alpha')!.styles![0]!
    const beta2 = m2.routes.find(r => r.path === '/beta')!.styles![0]!
    expect(stem(alpha2)).toBe(stem(alpha1))
    expect(alpha2).not.toBe(alpha1)
    expect(beta2).toBe(beta1)

    // Reload script guards against ambiguous duplicate stems by falling back to full reload
    const reload = makeDevReloadAssets('/_pru')
    expect(reload.script).toContain('byStem.has(k)?null:u')
    expect(reload.script).toContain('if(m===null){location.reload();return;}')
  })

  it('minifyCss preserves custom property space toggles and comment token separation', () => {
    const spaceToggle = minifyCss('.a { --tw-ring-inset: ; --x:  ; color: red; } .b { --tw-ring-inset: ; }')
    expect(spaceToggle).toContain('--tw-ring-inset: ;')
    expect(spaceToggle).toContain('--x: ;')
    expect(spaceToggle).toContain('.b{--tw-ring-inset: ;}')
    expect(spaceToggle).not.toContain('--tw-ring-inset:;')
    expect(spaceToggle).not.toContain('--tw-ring-inset:}')

    const comments = minifyCss('p { padding: 10px/*c*/20px; border: 1px/*a*/solid/*b*/#000; width: calc(10px/*c*/+/*c*/2px); } a/*c*/:hover { color: red; }')
    expect(comments).toContain('padding:10px 20px')
    expect(comments).toContain('border:1px solid #000')
    expect(comments).toContain('calc(10px + 2px)')
    expect(comments).toContain('a:hover{color:red}')
  })

  it('consolidateStylesheets handles minified single-line @import, rebases relative @import, keeps @layer order, and preserves order around external sheets', () => {
    const clientDir = makeTemp('prunelle-65-css-bundle-')
    mkdirSync(join(clientDir, 'sub'), { recursive: true })
    writeFileSync(join(clientDir, 'sub/one.css'), '@charset "UTF-8";@layer reset, base;@import "./tokens.css" layer(reset);@import url("./extra.css");.one{color:red}')
    writeFileSync(join(clientDir, 'two.css'), '@import "https://cdn.example/fonts.css";.two{color:blue}')
    writeFileSync(join(clientDir, 'three.css'), '.three{color:green}')

    const assets = ['sub/one.css', 'two.css', 'three.css']
    const styleUrls = ['/_pru/sub/one.css', '/_pru/two.css', '/_pru/three.css']
    const globalStyles: string[] = []
    const routes = [
      {
        path: '/pro',
        file: 'server/pro.js',
        layouts: [],
        middlewares: [],
        islandChunks: [],
        styles: ['/_pru/sub/one.css', '/_pru/two.css'],
      },
      {
        path: '/ext',
        file: 'server/ext.js',
        layouts: [],
        middlewares: [],
        islandChunks: [],
        styles: ['/_pru/sub/one.css', 'https://cdn.example/vendor.css', '/_pru/three.css'],
      },
    ]

    consolidateStylesheets({
      clientDir,
      assetPrefix: '/_pru',
      minify: true,
      routes,
      statusPages: [],
      globalStyles,
      assets,
      styleUrls,
    })

    // Single-line @import extracted & rebased, with @layer reset,base remaining before @import
    const proBundleRel = routes[0]!.styles![0]!.slice('/_pru/'.length)
    const proCss = readFileSync(join(clientDir, proBundleRel), 'utf8')
    expect(proCss).toContain('@charset "UTF-8";')
    expect(proCss).toContain('@import "sub/tokens.css" layer(reset);')
    expect(proCss).toContain('@import url("sub/extra.css");')
    expect(proCss).toContain('@import "https://cdn.example/fonts.css";')
    expect(proCss.indexOf('@layer reset,base;')).toBeLessThan(proCss.indexOf('@import "sub/tokens.css"'))
    expect(proCss.indexOf('@import "https://cdn.example/fonts.css";')).toBeLessThan(proCss.indexOf('.one{'))

    // Cascade order relative to intervening external stylesheet is preserved
    expect(routes[1]!.styles).toEqual(['/_pru/sub/one.css', 'https://cdn.example/vendor.css', '/_pru/three.css'])
  })

  it('orders route CSS in module import order with dependency CSS before importer CSS (#159)', async () => {
    const dir = makeTemp('prunelle-159-css-order-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })

    writeFileSync(join(dir, 'src/components/box.css'), '.x{color:red}\n')
    writeFileSync(join(dir, 'src/components/Box.tsx'), `import './box.css'\nexport function Box() { return <div class="x">box</div> }\n`)
    writeFileSync(join(dir, 'src/routes/page.css'), '.x{color:#00f}\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import { Box } from '../components/Box'\nimport './page.css'\nexport default function Home() { return <Box /> }\n`)

    writeFileSync(join(dir, 'src/routes/a.css'), '.mark-a{order:1}\n')
    writeFileSync(join(dir, 'src/routes/b.css'), '.mark-b{order:3}\n')
    writeFileSync(join(dir, 'src/components/x.css'), '.mark-x{order:2}\n')
    writeFileSync(join(dir, 'src/components/X.tsx'), `import './x.css'\nexport function X() { return <div class="mark-x">x</div> }\n`)
    writeFileSync(join(dir, 'src/routes/interleaved.tsx'), `import './a.css'\nimport { X } from '../components/X'\nimport './b.css'\nexport default function Interleaved() { return <X /> }\n`)

    writeFileSync(join(dir, 'src/components/counter.css'), '.mark-counter{order:2}\n')
    writeFileSync(join(dir, 'src/components/Counter.tsx'), `import { signal } from 'prunelle'\nimport './counter.css'\nexport default function Counter() { const n = signal(0); return <button onClick={() => n.value++}>{n.value}</button> }\n`)
    writeFileSync(join(dir, 'src/routes/with-island.tsx'), `import './a.css'\nimport Counter from '../components/Counter'\nimport './b.css'\nexport default function WithIsland() { return <Counter /> }\n`)

    const manifest = await build({ root: dir, minify: true, prerender: false })
    const readRouteCss = (routePath: string): string => {
      const urls = manifest.routes.find(r => r.path === routePath)!.styles ?? []
      return urls.map(u => readFileSync(join(dir, 'dist/client', u.slice('/_pru/'.length)), 'utf8')).join('\n')
    }

    const homeCss = readRouteCss('/')
    expect(homeCss.indexOf('.x{color:red}')).toBeGreaterThan(-1)
    expect(homeCss.indexOf('.x{color:#00f}')).toBeGreaterThan(-1)
    expect(homeCss.indexOf('.x{color:red}')).toBeLessThan(homeCss.indexOf('.x{color:#00f}'))

    const interleavedCss = readRouteCss('/interleaved')
    expect(interleavedCss.indexOf('.mark-a')).toBeLessThan(interleavedCss.indexOf('.mark-x'))
    expect(interleavedCss.indexOf('.mark-x')).toBeLessThan(interleavedCss.indexOf('.mark-b'))

    const islandCss = readRouteCss('/with-island')
    expect(islandCss.indexOf('.mark-a')).toBeLessThan(islandCss.indexOf('.mark-counter'))
    expect(islandCss.indexOf('.mark-counter')).toBeLessThan(islandCss.indexOf('.mark-b'))
  })

  it('does not trigger rebuild loops on unrelated root files when a route imports a root file, and handles atomic saves on plugin watchPaths', async () => {
    const dir = makeTemp('prunelle-65-watchers-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'root-const.ts'), 'export const ROOT_VAL = "r1"\n')
    writeFileSync(join(dir, 'data.txt'), 'd1')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        plugins: [{ name: 'watch-data', watchPaths: ['data.txt'] }],
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { readFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { ROOT_VAL } from '../../root-const'
      export default function Home() {
        const d = readFileSync(join(${JSON.stringify(dir)}, 'data.txt'), 'utf8')
        return <p>{ROOT_VAL}:{d}</p>
      }
    `)

    const srv = await devServer({ root: dir, port: 0 })
    try {
      expect(await (await fetch(srv.url)).text()).toContain('r1:d1')
      const buildsBefore = srv.stats().serverBuilds

      // Writing an unrelated file in project root must NOT trigger a rebuild!
      writeFileSync(join(dir, 'unrelated.lock'), 'noise-1')
      await Bun.sleep(250)
      expect(srv.stats().serverBuilds).toBe(buildsBefore)

      // Editing the imported root file DOES trigger a rebuild
      writeFileSync(join(dir, 'root-const.ts'), 'export const ROOT_VAL = "r2"\n')
      const deadline1 = Date.now() + 3000
      let html = ''
      while (Date.now() < deadline1) {
        html = await (await fetch(srv.url)).text()
        if (html.includes('r2:d1'))
          break
        await Bun.sleep(40)
      }
      expect(html).toContain('r2:d1')

      // Atomic rename save on single-file plugin.watchPaths triggers rebuild twice in a row (parent dir watch!)
      for (const next of ['d2', 'd3']) {
        const tmp = join(dir, `data.txt.${next}.tmp`)
        writeFileSync(tmp, next)
        renameSync(tmp, join(dir, 'data.txt'))
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          html = await (await fetch(srv.url)).text()
          if (html.includes(`r2:${next}`))
            break
          await Bun.sleep(40)
        }
        expect(html).toContain(`r2:${next}`)
      }
    }
    finally {
      await srv.stop()
    }
  })

  it('keeps every runtime error two processes record at once, and only the last 20', async () => {
    const dir = makeTemp('prunelle-error-log-')
    const logModule = join(import.meta.dir, '../src/dev/error-log.ts')
    const script = `import { recordDevRuntimeError } from ${JSON.stringify(logModule)}
for (let i = 0; i < 10; i++) recordDevRuntimeError(${JSON.stringify(dir)}, { message: process.argv[2] + i })`
    const scriptFile = join(dir, 'writer.ts')
    writeFileSync(scriptFile, script)
    const run = (tag: string) => Bun.spawn(['bun', scriptFile, tag], { stdout: 'ignore', stderr: 'inherit' }).exited
    expect(await Promise.all([run('a'), run('b')])).toEqual([0, 0])
    const messages = readDevErrorLog(dir)!.runtimeErrors.map(e => e.message)
    expect(messages.toSorted()).toEqual([...Array.from({ length: 10 }, (_, i) => `a${i}`), ...Array.from({ length: 10 }, (_, i) => `b${i}`)])
    for (let i = 0; i < 5; i++) recordDevRuntimeError(dir, { message: `late${i}` })
    const kept = readDevErrorLog(dir)!.runtimeErrors.map(e => e.message)
    expect(kept).toHaveLength(20)
    expect(kept.slice(-5)).toEqual(['late0', 'late1', 'late2', 'late3', 'late4'])
  })

  it('supervisor preserves last-errors.jsonl across config recycle, supports atomic config-import saves, drains stderr on crash, and syncs maxRequestBodySize', async () => {
    const dir = makeTemp('prunelle-65-supervisor-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'lib/cfg.ts'), 'export const LIMIT = 32\nexport const TAG = "v1"\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { LIMIT } from './lib/cfg'
      export default defineConfig({ maxRequestBodySize: LIMIT })
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { TAG } from '../../lib/cfg'
      export default function Home() { return <p>{TAG}:{process.pid}</p> }
    `)
    writeFileSync(join(dir, 'src/routes/upload.ts'), `
      export const csrf = false
      export async function POST(ctx: { request: Request }) {
        return new Response(String((await ctx.request.text()).length))
      }
    `)
    writeFileSync(join(dir, 'src/routes/crash.ts'), `
      export const csrf = false
      export function POST() {
        setTimeout(() => {
          process.stderr.write('CRASH_PART_1\\n')
          process.stderr.write('CRASH_PART_2_FINAL\\n')
          process.exit(1)
        })
        return new Response('dying')
      }
    `)

    const dev = await devSupervisor({ root: dir, port: 0 })
    try {
      // Seed a runtime error in last-errors.jsonl and verify it survives config recycle
      recordDevRuntimeError(dir, { message: 'preserved-runtime-err', source: 'route', method: 'GET', path: '/boom' })
      expect(readDevErrorLog(dir)?.runtimeErrors).toHaveLength(1)

      // Initial maxRequestBodySize = 32 rejects 64-byte POST with 413
      const over1 = await fetch(`${dev.url}/upload`, { method: 'POST', body: 'x'.repeat(64) })
      expect(over1.status).toBe(413)

      // Atomic rename save on config-imported file triggers recycle + updates maxRequestBodySize to 256!
      const tmp = join(dir, 'lib/cfg.ts.tmp')
      writeFileSync(tmp, 'export const LIMIT = 256\nexport const TAG = "v2"\n')
      renameSync(tmp, join(dir, 'lib/cfg.ts'))

      const deadline = Date.now() + 10_000
      let home = ''
      while (Date.now() < deadline) {
        home = await (await fetch(dev.url)).text()
        if (home.includes('v2:'))
          break
        await Bun.sleep(50)
      }
      expect(home).toContain('v2:')

      // last-errors.jsonl runtime error survived the supervisor child recycle!
      expect(readDevErrorLog(dir)?.runtimeErrors.some(e => e.message === 'preserved-runtime-err')).toBe(true)

      // New maxRequestBodySize = 256 now accepts 64-byte POST!
      const ok2 = await fetch(`${dev.url}/upload`, { method: 'POST', body: 'x'.repeat(64) })
      expect(ok2.status).toBe(200)
      expect(await ok2.text()).toBe('64')

      // Crash drains full stderr before building crash report
      await fetch(`${dev.url}/crash`, { method: 'POST' })
      let crashRes: Response
      do
        crashRes = await fetch(dev.url, { headers: { accept: 'text/plain' } })
      while (crashRes.status === 200)
      expect(crashRes.status).toBe(500)
      const crashText = await crashRes.text()
      expect(crashText).toContain('CRASH_PART_1')
      expect(crashText).toContain('CRASH_PART_2_FINAL')
      expect(readDevErrorLog(dir)?.crashError).toContain('CRASH_PART_2_FINAL')
    }
    finally {
      await dev.stop()
    }
    expect(existsSync(join(dir, '.prunelle-dev'))).toBe(false)
  }, 20_000)
})
