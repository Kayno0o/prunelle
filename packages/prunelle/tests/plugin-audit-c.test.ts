import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bestLocale, formatDate, i18n, isRtl, localizePath, stripLocalePrefix, translate } from '../../plugin-i18n/src/index'
import type { Messages } from '../../plugin-i18n/src/index'
import { pluralProblems } from '../../plugin-i18n/src/messages'
import { build } from '../src/build/index'
import { definePlugin } from '../src/plugins/index'
import { createHtmlHeaders, withPluginHtmlCsp } from '../src/server/document'
import { buildSecurityHeaderEntries } from '../src/server/security'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function appWith(prefix: string, files: Record<string, string>): string {
  const dir = makeTemp(prefix)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('Cross-plugin audit part 3 (#3635): @prunellejs/i18n & plugin host safety', () => {
  describe('@prunellejs/i18n actions, public/, regions, escaping, assetPrefix & prefixDefault', () => {
    it('populates ctx.locals.locale and t before Server Actions, serves localized public/ links, and runs transformHtml on <Region> without double-escaping &amp;', async () => {
      const dir = appWith('prunelle-i18n-audit-', {
        'public/brochure.txt': 'SHARED BROCHURE',
        'public/guide.txt': 'DEFAULT GUIDE',
        'public/fr/guide.txt': 'GUIDE FR',
        'src/routes/index.tsx': `
          import { Region } from 'prunelle'
          import { action } from 'prunelle/server'

          export const greet = action(async (ctx) => ({
            locale: ctx.locals.locale ?? 'missing',
            hello: ctx.locals.t ? ctx.locals.t('hello') : 'no-t',
          }))

          export default function Home({ locals }: { locals: { locale?: string, t?: (k: string) => string } }) {
            return (
              <main>
                <h1>{locals.t ? locals.t('hello') : 'none'}</h1>
                <a href="/search?a=1&b=2">Search</a>
                <a href="/fr?page=2">Already FR</a>
                <a href="/fr#top">FR Hash</a>
                <a href="/assets/custom.js">Custom Asset</a>
                <form action={greet} method="post"><button type="submit">Go</button></form>
                <Region name="results">
                  <nav>
                    <a href="/items/42">Item 42</a>
                    <a href="/search?q=prunelle&sort=asc">Filtered</a>
                  </nav>
                </Region>
              </main>
            )
          }
        `,
        'src/routes/items/[id].tsx': `
          export default function Item({ params }: { params: { id: string } }) {
            return <p>Item {params.id}</p>
          }
        `,
      })

      const app = await testApp({
        root: dir,
        assetPrefix: '/assets',
        plugins: [
          i18n({
            locales: ['en', 'fr'],
            defaultLocale: 'en',
            messages: {
              en: { hello: 'Hello' },
              fr: { hello: 'Bonjour' },
            },
          }),
        ],
      })

      // 1. Escaping & custom assetPrefix in transformHtml
      const frRes = await app.get('/fr')
      expect(frRes.status).toBe(200)
      const frHtml = await frRes.text()
      expect(frHtml).toContain('<h1>Bonjour</h1>')
      // Query string &amp; must NOT be double-escaped into &amp;amp;
      expect(frHtml).toContain('href="/fr/search?a=1&amp;b=2"')
      expect(frHtml).not.toContain('&amp;amp;')
      // Already-prefixed query/hash links must NOT be double-prefixed
      expect(frHtml).toContain('href="/fr?page=2"')
      expect(frHtml).toContain('href="/fr#top"')
      // Custom assetPrefix is respected instead of hardcoded /_pru/
      expect(frHtml).toContain('href="/assets/custom.js"')

      // 2. <Region> responses run transformHtml so swapped links stay localized without double-escaping
      const regionRes = await app.get('/fr', { 'x-pru-region': 'results' })
      expect(regionRes.status).toBe(200)
      const regionHtml = await regionRes.text()
      expect(regionHtml).toContain('href="/fr/items/42"')
      expect(regionHtml).toContain('href="/fr/search?q=prunelle&amp;sort=asc"')
      expect(regionHtml).not.toContain('&amp;amp;')

      // 3. Server Actions get ctx.locals.locale / t (from Referer, prefixed URL, or defaultLocale)
      const actionUrl = app.manifest!.actions[0]!.url
      expect(actionUrl.startsWith('/assets/action/')).toBe(true)

      const frAction = await app.fetch(actionUrl, {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'referer': 'http://localhost/fr',
        },
        body: '{}',
      })
      expect(frAction.status).toBe(200)
      expect(await frAction.json()).toEqual({ ok: true, data: { locale: 'fr', hello: 'Bonjour' } })

      const defaultAction = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(defaultAction.status).toBe(200)
      expect(await defaultAction.json()).toEqual({ ok: true, data: { locale: 'en', hello: 'Hello' } })

      // Untrusted Referer origin is ignored and falls back to defaultLocale
      const untrustedRefAction = await app.fetch(actionUrl, {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'referer': 'https://evil.example/fr/spoof',
        },
        body: '{}',
      })
      expect(untrustedRefAction.status).toBe(200)
      expect(await untrustedRefAction.json()).toEqual({ ok: true, data: { locale: 'en', hello: 'Hello' } })

      // Explicitly prefixed action path also resolves locale and executes the action
      const prefixedAction = await app.fetch(`/fr${actionUrl}`, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(prefixedAction.status).toBe(200)
      expect(await prefixedAction.json()).toEqual({ ok: true, data: { locale: 'fr', hello: 'Bonjour' } })

      // 4. Localized public/ links fall back to public/ after rewrite while locale-specific files still take precedence
      expect(await (await app.get('/brochure.txt')).text()).toBe('SHARED BROCHURE')
      const frBrochure = await app.get('/fr/brochure.txt')
      expect(frBrochure.status).toBe(200)
      expect(await frBrochure.text()).toBe('SHARED BROCHURE')

      expect(await (await app.get('/guide.txt')).text()).toBe('DEFAULT GUIDE')
      expect(await (await app.get('/fr/guide.txt')).text()).toBe('GUIDE FR')
    })

    it('redirects unprefixed page URLs when prefixDefault is true without breaking assets, actions, API routes, or public files', async () => {
      const dir = appWith('prunelle-i18n-prefix-default-', {
        'public/logo.txt': 'LOGO',
        'src/styles/app.css': 'body { color: #111; }',
        'src/routes/index.tsx': `
          import '../styles/app.css'
          import { action } from 'prunelle/server'
          export const ping = action(async (ctx) => ({ locale: ctx.locals.locale }))
          export default function Home({ locals }: { locals: { locale?: string } }) {
            return <main><p>Home {locals.locale}</p><a href="/about">About</a></main>
          }
        `,
        'src/routes/about.tsx': `
          export default function About({ locals }: { locals: { locale?: string } }) {
            return <p>About {locals.locale}</p>
          }
        `,
        'src/routes/api/ping.ts': `
          export function GET() {
            return Response.json({ ok: true })
          }
        `,
      })

      const app = await testApp({
        root: dir,
        assetPrefix: '/static',
        plugins: [
          i18n({
            locales: ['en', 'fr'],
            defaultLocale: 'en',
            prefixDefault: true,
          }),
        ],
      })

      // Unprefixed pages redirect 302 to defaultLocale with query string preserved
      const rootRedir = await app.get('/')
      expect(rootRedir.status).toBe(302)
      expect(rootRedir.headers.get('location')).toBe('/en')

      const aboutRedir = await app.get('/about?tab=2&x=1')
      expect(aboutRedir.status).toBe(302)
      expect(aboutRedir.headers.get('location')).toBe('/en/about?tab=2&x=1')

      const headRedir = await app.fetch('/about?tab=2', { method: 'HEAD' })
      expect(headRedir.status).toBe(302)
      expect(headRedir.headers.get('location')).toBe('/en/about?tab=2')

      // Prefixed pages render 200 with localized links
      const enAbout = await app.get('/en/about')
      expect(enAbout.status).toBe(200)
      expect(await enAbout.text()).toContain('About en')

      const frAbout = await app.get('/fr/about')
      expect(frAbout.status).toBe(200)
      expect(await frAbout.text()).toContain('About fr')

      // Public files, client assets, API routes, /_i18n/locales, and Server Actions do NOT redirect
      const pubRes = await app.get('/logo.txt')
      expect(pubRes.status).toBe(200)
      expect(await pubRes.text()).toBe('LOGO')

      const cssAsset = app.manifest!.assets.find(a => a.endsWith('.css'))!
      const assetRes = await app.get(`/static/${cssAsset}`)
      expect(assetRes.status).toBe(200)

      const apiRes = await app.get('/api/ping')
      expect(apiRes.status).toBe(200)
      expect(await apiRes.json()).toEqual({ ok: true })

      const localesRes = await app.get('/_i18n/locales')
      expect(localesRes.status).toBe(200)
      expect(await localesRes.json()).toEqual({ locales: ['en', 'fr'], defaultLocale: 'en', current: 'en' })

      const actionUrl = app.manifest!.actions[0]!.url
      const actRes = await app.fetch(actionUrl, {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json', 'referer': 'http://localhost/en/about' },
        body: '{}',
      })
      expect(actRes.status).toBe(200)
      expect(await actRes.json()).toEqual({ ok: true, data: { locale: 'en' } })
    })
  })

  describe('Plugin host safety', () => {
    it('throws on colliding plugin routes (same method+path or ALL conflict) while allowing distinct methods on the same path', async () => {
      const dir = appWith('prunelle-route-collision-', {
        'src/routes/index.tsx': `export default function Home() { return <p>ok</p> }`,
      })

      // 1. Same method + path across two plugins fails fast
      const pluginA = definePlugin({
        name: 'plugin-a',
        server(api) {
          api.route('GET', '/shared/hook/', ctx => ctx.text('a'))
        },
      })
      const pluginB = definePlugin({
        name: 'plugin-b',
        server(api) {
          api.route('GET', '/shared/hook', ctx => ctx.text('b'))
        },
      })
      await expect(testApp({ root: dir, plugins: [pluginA, pluginB] })).rejects.toThrow(/prunelle:.*plugin-b.*GET \/shared\/hook.*plugin-a/)

      // 2. ALL colliding with an existing method (and vice versa) fails fast
      const pluginAll = definePlugin({
        name: 'plugin-all',
        server(api) {
          api.route('ALL', '/shared/hook', ctx => ctx.text('all'))
        },
      })
      await expect(testApp({ root: dir, plugins: [pluginA, pluginAll] })).rejects.toThrow(/prunelle:.*plugin-all.*ALL \/shared\/hook.*plugin-a/)
      await expect(testApp({ root: dir, plugins: [pluginAll, pluginB] })).rejects.toThrow(/prunelle:.*plugin-b.*GET \/shared\/hook.*plugin-all/)

      // 3. Different methods on the same path are allowed
      const pluginPost = definePlugin({
        name: 'plugin-post',
        server(api) {
          api.route('POST', '/shared/hook', ctx => ctx.text('post'), { csrf: false })
        },
      })
      const app = await testApp({ root: dir, plugins: [pluginA, pluginPost] })
      expect(await (await app.get('/shared/hook')).text()).toBe('a')
      expect(await (await app.fetch('/shared/hook', { method: 'POST' })).text()).toBe('post')
    })

    it('refuses two plugin instances sharing a name, and merges one plugin\'s setData() across build & afterPrerender', async () => {
      const dir = appWith('prunelle-plugindata-collision-', {
        'src/routes/index.tsx': `export default function Home() { return <p>ok</p> }`,
      })

      const dup1 = definePlugin({
        name: 'shared-name',
        build(ctx) {
          ctx.setData({ a: 1 })
        },
      })
      const dup2 = definePlugin({
        name: 'shared-name',
        build(ctx) {
          ctx.setData({ b: 2 })
        },
      })
      await expect(build({ root: dir, plugins: [dup1, dup2] })).rejects.toThrow('prunelle: two plugins are named "shared-name" in prunelle.config.ts: register it once, or give each instance its own `name`.')

      // Single plugin merging data across build() and afterPrerender() succeeds cleanly
      const single = definePlugin({
        name: 'single-owner',
        build(ctx) {
          ctx.setData({ step1: true })
        },
        afterPrerender(ctx) {
          ctx.setData({ step2: true })
        },
      })
      const manifest = await build({ root: dir, plugins: [single] })
      expect(manifest.pluginData?.['single-owner']).toEqual({ step1: true, step2: true })
    })

    it('catches throwing transformHtml hooks with source="plugin" on normal pages, streaming Suspense pages, and <Region> responses', async () => {
      const dir = appWith('prunelle-transform-errors-', {
        'src/routes/index.tsx': `
          import { Region } from 'prunelle'
          export default function Home() {
            return <main><p>Normal</p><Region name="box"><p>Box</p></Region></main>
          }
        `,
        'src/routes/stream.tsx': `
          import { Suspense } from 'prunelle'
          async function Slow() {
            await Bun.sleep(5)
            return <p>Resolved</p>
          }
          export default function Stream() {
            return <Suspense fallback={<p>Loading</p>}><Slow /></Suspense>
          }
        `,
      })

      const broken = definePlugin({
        name: 'broken-transform',
        transformHtml() {
          throw new Error('transform exploded')
        },
      })
      const healthy = definePlugin({
        name: 'healthy-transform',
        transformHtml(html) {
          return `${html}<!--healthy-->`
        },
      })

      const seenErrors: Array<{ source: string, message: string }> = []
      const app = await testApp({
        root: dir,
        plugins: [broken, healthy],
        onError(info) {
          seenErrors.push({ source: info.source, message: (info.error as Error).message })
        },
      })

      // Normal page
      const normalRes = await app.get('/')
      expect(normalRes.status).toBe(200)
      const normalHtml = await normalRes.text()
      expect(normalHtml).toContain('<p>Normal</p>')
      expect(normalHtml).toContain('<!--healthy-->')

      // Streaming Suspense page
      const streamRes = await app.get('/stream')
      expect(streamRes.status).toBe(200)
      const streamHtml = await streamRes.text()
      expect(streamHtml).toContain('<p>Resolved</p>')
      expect(streamHtml).toContain('<!--healthy-->')

      // Region response
      const regionRes = await app.get('/', { 'x-pru-region': 'box' })
      expect(regionRes.status).toBe(200)
      const regionHtml = await regionRes.text()
      expect(regionHtml).toContain('<p>Box</p>')
      expect(regionHtml).toContain('<!--healthy-->')

      expect(seenErrors).toEqual([
        { source: 'plugin', message: 'transform exploded' },
        { source: 'plugin', message: 'transform exploded' },
        { source: 'plugin', message: 'transform exploded' },
        { source: 'plugin', message: 'transform exploded' },
      ])
    })

    it('preserves pre-compressed bytes and never buffers open streamed plugin HTML in withPluginHtmlCsp', async () => {
      const securityRecord = Object.fromEntries(buildSecurityHeaderEntries(undefined))
      const htmlHeaders = createHtmlHeaders(undefined, securityRecord)

      // 1. Pre-compressed HTML response must NOT be decoded as UTF-8
      const originalHtml = '<!DOCTYPE html><html><head><style>body{color:green}</style></head><body><p>Gzipped</p></body></html>'
      const gzipped = Bun.gzipSync(new TextEncoder().encode(originalHtml))
      const precompressedRes = new Response(gzipped, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-encoding': 'gzip',
        },
      })
      const wrappedGzip = await withPluginHtmlCsp(precompressedRes, htmlHeaders)
      expect(wrappedGzip.headers.get('content-encoding')).toBe('gzip')
      expect(wrappedGzip.headers.get('content-security-policy')).toContain("default-src 'self'")
      const decompressed = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await wrappedGzip.arrayBuffer())))
      expect(decompressed).toBe(originalHtml)

      // 2. Open streamed HTML must return immediately without waiting for stream close
      let pushSecond!: () => void
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<!DOCTYPE html><body><p>chunk1</p>'))
          pushSecond = () => {
            controller.enqueue(new TextEncoder().encode('<p>chunk2</p></body>'))
            controller.close()
          }
        },
      })
      const streamedRes = new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })

      const t0 = performance.now()
      const wrappedStream = await withPluginHtmlCsp(streamedRes, htmlHeaders)
      expect(performance.now() - t0).toBeLessThan(100)
      expect(wrappedStream.headers.get('content-security-policy')).toContain("default-src 'self'")

      const reader = wrappedStream.body!.getReader()
      const decoder = new TextDecoder()
      const first = await reader.read()
      expect(first.done).toBe(false)
      expect(decoder.decode(first.value)).toBe('<!DOCTYPE html><body><p>chunk1</p>')

      pushSecond()
      const second = await reader.read()
      expect(second.done).toBe(false)
      expect(decoder.decode(second.value)).toBe('<p>chunk2</p></body>')
      expect((await reader.read()).done).toBe(true)

      // 3. Explicit transfer-encoding: chunked passes through without buffering
      const chunkedRes = new Response('<p>chunked</p>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'transfer-encoding': 'chunked' },
      })
      const wrappedChunked = await withPluginHtmlCsp(chunkedRes, htmlHeaders)
      expect(wrappedChunked.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(await wrappedChunked.text()).toBe('<p>chunked</p>')

      // 4. End-to-end plugin route serving pre-compressed & streamed HTML through server handle()
      const dir = appWith('prunelle-plugin-csp-stream-', {
        'src/routes/index.tsx': `export default function Home() { return <p>ok</p> }`,
      })
      let closeRouteStream!: () => void
      const plugin = definePlugin({
        name: 'stream-and-gzip',
        server(api) {
          api.route('GET', '/_plugin/gzip', () => new Response(gzipped, {
            headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
          }))
          api.route('GET', '/_plugin/stream', () => new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<p>live-1</p>'))
              closeRouteStream = () => {
                controller.enqueue(new TextEncoder().encode('<p>live-2</p>'))
                controller.close()
              }
            },
          }), { headers: { 'content-type': 'text/html; charset=utf-8' } }))
        },
      })
      const app = await testApp({ root: dir, plugins: [plugin] })

      const gzRes = await app.get('/_plugin/gzip', { 'accept-encoding': 'gzip' })
      expect(gzRes.status).toBe(200)
      expect(gzRes.headers.get('content-encoding')).toBe('gzip')
      expect(gzRes.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzRes.arrayBuffer())))).toBe(originalHtml)

      const stRes = await app.get('/_plugin/stream')
      expect(stRes.status).toBe(200)
      expect(stRes.headers.get('content-security-policy')).toContain("default-src 'self'")
      const stReader = stRes.body!.getReader()
      const stFirst = await stReader.read()
      expect(decoder.decode(stFirst.value)).toBe('<p>live-1</p>')
      closeRouteStream()
      const stSecond = await stReader.read()
      expect(decoder.decode(stSecond.value)).toBe('<p>live-2</p>')
      expect((await stReader.read()).done).toBe(true)
    })
  })
})

describe('#243 @prunellejs/i18n default-locale duplicates, x-default, plugin routes and option validation', () => {
  const pages = {
    'src/routes/index.tsx': `export default function Home() { return <p>Home</p> }`,
    'src/routes/about.tsx': `export default function About() { return <p>About</p> }`,
  }
  const searchRoute = definePlugin({
    name: 'search-route',
    server(api) {
      api.route('GET', '/search', ctx => ctx.json({ ok: true }))
    },
  })

  it('redirects the default locale prefix to the unprefixed URL with 301, keeping the query', async () => {
    const app = await testApp({
      root: appWith('prunelle-i18n-dup-', pages),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })],
    })
    const about = await app.get('/en/about?x=1')
    expect(about.status).toBe(301)
    expect(about.headers.get('location')).toBe('/about?x=1')
    const head = await app.fetch('/en/about', { method: 'HEAD' })
    expect(head.status).toBe(301)
    expect(head.headers.get('location')).toBe('/about')
    const root = await app.get('/en')
    expect(root.status).toBe(301)
    expect(root.headers.get('location')).toBe('/')
    expect((await app.get('/about')).status).toBe(200)
    expect((await app.get('/fr/about')).status).toBe(200)
  })

  it('does not redirect a prefixed default locale on an API route or a missing page', async () => {
    const app = await testApp({
      root: appWith('prunelle-i18n-dup-api-', { ...pages, 'src/routes/api/ping.ts': `export function GET() { return Response.json({ ok: true }) }` }),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })],
    })
    expect((await app.get('/en/nope')).status).toBe(404)
    expect((await app.get('/en/api/ping')).status).toBe(200)
  })

  it('emits an x-default hreflang pointing at the default locale URL', async () => {
    const unprefixed = await testApp({
      root: appWith('prunelle-i18n-xdefault-', pages),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', site: 'https://example.com' })],
    })
    const html = await (await unprefixed.get('/fr/about')).text()
    expect(html).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/about">')
    const prefixed = await testApp({
      root: appWith('prunelle-i18n-xdefault-p-', pages),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true, site: 'https://example.com' })],
    })
    const prefixedHtml = await (await prefixed.get('/fr/about')).text()
    expect(prefixedHtml).toContain('<link rel="alternate" hreflang="x-default" href="https://example.com/en/about">')
  })

  it('lets a plugin route answer as registered with prefixDefault, and a missing page 404 where it is', async () => {
    const app = await testApp({
      root: appWith('prunelle-i18n-prefix-plugin-route-', pages),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), searchRoute],
    })
    const search = await app.get('/search')
    expect(search.status).toBe(200)
    expect(await search.json()).toEqual({ ok: true })
    const about = await app.get('/about?tab=2')
    expect(about.status).toBe(302)
    expect(about.headers.get('location')).toBe('/en/about?tab=2')
    expect((await app.get('/nope')).status).toBe(404)
  })

  it('redirects only GET and HEAD, only a 2xx page, and never an api path', async () => {
    const html = (status: number) => new Response('<p>x</p>', { status, headers: { 'content-type': 'text/html' } })
    const htmlRoutes = definePlugin({
      name: 'html-routes',
      server(api) {
        api.route('POST', '/submit', () => html(200), { csrf: false })
        api.route('GET', '/gone', () => html(410))
        api.route('GET', '/api/doc', () => html(200))
      },
    })
    const app = await testApp({
      root: appWith('prunelle-i18n-prefix-html-routes-', pages),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), htmlRoutes],
    })
    expect((await app.fetch('/submit', { method: 'POST' })).status).toBe(200)
    expect((await app.get('/gone')).status).toBe(410)
    expect((await app.get('/api/doc')).status).toBe(200)
  })

  it('keeps the default locale out of prerendered paths when it is not prefixed', () => {
    const plain = i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })
    expect(plain.prerenderPaths?.(['/en/about', '/fr/about', '/news'], {} as never)).toEqual(['/about', '/fr/about', '/news', '/fr/news'])
    const prefixed = i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true })
    expect(prefixed.prerenderPaths?.(['/en/about'], {} as never)).toEqual(['/en/about'])
  })

  it('refuses invalid options with a fix', () => {
    const throwing = (options: Parameters<typeof i18n>[0], message: string): void => {
      expect(() => i18n(options)).toThrow(`@prunellejs/i18n: ${message}`)
    }
    throwing({ locales: [], defaultLocale: 'en' }, 'locales is empty')
    throwing({ locales: ['en', 'fr'], defaultLocale: 'de' }, 'defaultLocale "de" is not in locales')
    throwing({ locales: ['en', 'fr', 'en'], defaultLocale: 'en' }, 'locale "en" is listed twice')
    throwing({ locales: ['en US', 'fr'], defaultLocale: 'fr' }, '"en US" is not a valid locale tag')
    throwing({ locales: ['en', 'fr/ca'], defaultLocale: 'en' }, '"fr/ca" is not a valid locale tag')
    expect(() => i18n({ locales: ['en', 'fr-CA', 'zh-Hant-TW'], defaultLocale: 'en' })).not.toThrow()
  })
})

describe('#248 @prunellejs/i18n link rewrite reads attributes, not substrings', () => {
  const plugin = i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })
  const rewrite = async (html: string): Promise<string> => plugin.transformHtml!(html, { locals: { locale: 'fr' } } as never)

  it('leaves attributes that merely end in href alone', async () => {
    expect(await rewrite('<a data-href="/x" href="/y">z</a>')).toBe('<a data-href="/x" href="/fr/y">z</a>')
    expect(await rewrite('<a data-href="/x">z</a>')).toBe('<a data-href="/x">z</a>')
  })

  it('localizes a single-quoted href and keeps its quotes', async () => {
    expect(await rewrite(`<a href='/y'>z</a>`)).toBe(`<a href='/fr/y'>z</a>`)
  })

  it('finds the href after a quoted value holding a >', async () => {
    expect(await rewrite('<a title="a>b" href="/z">z</a>')).toBe('<a title="a>b" href="/fr/z">z</a>')
    expect(await rewrite(`<a title='a>b' href='/z'>z</a>`)).toBe(`<a title='a>b' href='/fr/z'>z</a>`)
  })

  it('finds the href after an unquoted attribute', async () => {
    expect(await rewrite('<a class=nav href="/y">z</a>')).toBe('<a class=nav href="/fr/y">z</a>')
  })

  it('leaves an href named inside another attribute value alone', async () => {
    expect(await rewrite(`<a title=" href='/x'" href="/y">z</a>`)).toBe(`<a title=" href='/x'" href="/fr/y">z</a>`)
  })

  it('leaves external, protocol-relative, hash-only, query-only, localized and opted-out links alone', async () => {
    const untouched = [
      '<a href="https://example.com/x">z</a>',
      `<a href='//cdn.example.com/x'>z</a>`,
      '<a href="#top">z</a>',
      '<a href="?page=2">z</a>',
      '<a href="/fr/x">z</a>',
      `<a href='/fr'>z</a>`,
      '<a href="/y" data-no-localize>z</a>',
      '<a data-no-localize href="/y">z</a>',
      `<a data-no-localize='' href='/y'>z</a>`,
      '<pre><a href="/y">z</a></pre>',
    ]
    for (const html of untouched)
      expect(await rewrite(html)).toBe(html)
  })

  it('#321 leaves script, style and comment text alone and localizes form actions', async () => {
    const untouched = [
      '<script>el.innerHTML = \'<a href="/y">z</a>\'</script>',
      '<script type="module">const s = "<a href=\\"/y\\">"</script>',
      '<style>/* <a href="/y"> */ a { color: red }</style>',
      '<!-- <a href="/y">z</a> -->',
    ]
    for (const html of untouched)
      expect(await rewrite(html)).toBe(html)
    expect(await rewrite('<script>x="<a href=\'/y\'>"</script><a href="/y">z</a>')).toBe('<script>x="<a href=\'/y\'>"</script><a href="/fr/y">z</a>')
    expect(await rewrite('<form method="post" action="/contact"><input name="a"></form>')).toBe('<form method="post" action="/fr/contact"><input name="a"></form>')
    expect(await rewrite('<form action="/_pru/action/x"></form>')).toBe('<form action="/_pru/action/x"></form>')
    expect(await rewrite('<form data-no-localize action="/contact"></form>')).toBe('<form data-no-localize action="/contact"></form>')
  })
})

describe('#288@prunellejs/i18n canonical redirect on dynamic prerendered and SSR routes', () => {
  const prerenderedBlog = {
    'src/routes/index.tsx': `export default function Home() { return <p>Home</p> }`,
    'src/routes/blog/[slug].tsx': `
      export const prerender = true
      export function paths() { return ['/blog/hello'] }
      export default function Post({ params, locals }: { params: { slug: string }, locals: { locale?: string } }) {
        return <p>{locals.locale}:{params.slug}</p>
      }
    `,
  }

  it('redirects non-canonical URLs of dynamic prerendered routes instead of answering 404', async () => {
    const unprefixed = await testApp({
      root: appWith('prunelle-i18n-dynpre-unprefixed-', prerenderedBlog),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })],
    })
    const redir301 = await unprefixed.get('/en/blog/hello?ref=nav')
    expect(redir301.status).toBe(301)
    expect(redir301.headers.get('location')).toBe('/blog/hello?ref=nav')
    expect((await unprefixed.get('/blog/hello')).status).toBe(200)
    expect((await unprefixed.get('/fr/blog/hello')).status).toBe(200)
    expect((await unprefixed.get('/en/blog/missing')).status).toBe(404)

    const prefixed = await testApp({
      root: appWith('prunelle-i18n-dynpre-prefixed-', prerenderedBlog),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true })],
    })
    const redir302 = await prefixed.get('/blog/hello?ref=nav')
    expect(redir302.status).toBe(302)
    expect(redir302.headers.get('location')).toBe('/en/blog/hello?ref=nav')
    expect((await prefixed.get('/en/blog/hello')).status).toBe(200)
    expect((await prefixed.get('/fr/blog/hello')).status).toBe(200)
    expect((await prefixed.get('/blog/missing')).status).toBe(404)
  })

  it('redirects dynamic SSR HTML routes without running load() or downstream middleware, while leaving sibling API routes alone', async () => {
    const counts = { loads: 0, pageviews: 0 }
    const counterPlugin = definePlugin({
      name: 'counter-analytics',
      server(api) {
        api.use(async (ctx, next) => {
          ;(ctx.locals as Record<string, unknown>).onLoad = () => {
            counts.loads++
          }
          const res = await next()
          if (res.status >= 200 && res.status < 300 && (res.headers.get('content-type') ?? '').startsWith('text/html'))
            counts.pageviews++
          return res
        })
      },
    })
    const ssrBlog = {
      'src/routes/index.tsx': `export default function Home() { return <p>Home</p> }`,
      'src/routes/posts/[slug].tsx': `
        export function load(ctx: { params: { slug: string }, locals: { onLoad?: () => void } }) {
          ctx.locals.onLoad?.()
          return { slug: ctx.params.slug }
        }
        export default function Post({ data }: { data: { slug: string } }) {
          return <p>SSR:{data.slug}</p>
        }
      `,
      'src/routes/posts/feed.ts': `export function GET() { return Response.json({ feed: true }) }`,
    }

    const unprefixed = await testApp({
      root: appWith('prunelle-i18n-dynssr-unprefixed-', ssrBlog),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }), counterPlugin],
    })
    const redir301 = await unprefixed.get('/en/posts/hello?x=1')
    expect(redir301.status).toBe(301)
    expect(redir301.headers.get('location')).toBe('/posts/hello?x=1')
    expect(counts).toEqual({ loads: 0, pageviews: 0 })

    const okUnprefixed = await unprefixed.get('/posts/hello')
    expect(okUnprefixed.status).toBe(200)
    expect(await okUnprefixed.text()).toContain('SSR:hello')
    expect(counts).toEqual({ loads: 1, pageviews: 1 })

    // Sibling static API route under /posts must NOT be mistaken for /posts/:slug
    const feedRes = await unprefixed.get('/en/posts/feed')
    expect(feedRes.status).toBe(200)
    expect(await feedRes.json()).toEqual({ feed: true })

    counts.loads = 0
    counts.pageviews = 0
    const prefixed = await testApp({
      root: appWith('prunelle-i18n-dynssr-prefixed-', ssrBlog),
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true }), counterPlugin],
    })
    const redir302 = await prefixed.get('/posts/hello?x=2')
    expect(redir302.status).toBe(302)
    expect(redir302.headers.get('location')).toBe('/en/posts/hello?x=2')
    expect(counts).toEqual({ loads: 0, pageviews: 0 })

    const okPrefixed = await prefixed.get('/en/posts/hello')
    expect(okPrefixed.status).toBe(200)
    expect(counts).toEqual({ loads: 1, pageviews: 1 })

    const feedPrefixed = await prefixed.get('/posts/feed')
    expect(feedPrefixed.status).toBe(200)
    expect(await feedPrefixed.json()).toEqual({ feed: true })
  })
})

describe('#301 @prunellejs/i18n <a href> localizer is linear and tokenizes attributes accurately', () => {
  const plugin = i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })
  const rewrite = async (html: string): Promise<string> => plugin.transformHtml!(html, { locals: { locale: 'fr' } } as never)

  it('stays linear on repeated unclosed <a tags', async () => {
    // Under 1 ms now and about 8 s for the backtracking scan it replaced, so a loaded machine tips neither side of 1 s (#513).
    const hostile = '<a '.repeat(32000)
    const start = performance.now()
    const out = await rewrite(hostile)
    const elapsed = performance.now() - start
    expect(out).toBe(hostile)
    expect(elapsed).toBeLessThan(1000)
  })

  it('does not treat data-no-localize inside attribute values as an opt-out attribute', async () => {
    expect(await rewrite('<a title="use data-no-localize here" href="/about">About</a>'))
      .toBe('<a title="use data-no-localize here" href="/fr/about">About</a>')
    expect(await rewrite(`<a title='data-no-localize' href='/about'>About</a>`))
      .toBe(`<a title='data-no-localize' href='/fr/about'>About</a>`)
    expect(await rewrite('<a title=data-no-localize href="/about">About</a>'))
      .toBe('<a title=data-no-localize href="/fr/about">About</a>')
    expect(await rewrite('<a data-no-localize-extra href="/about">About</a>'))
      .toBe('<a data-no-localize-extra href="/fr/about">About</a>')
  })

  it('localizes href immediately following a quoted attribute without whitespace, and still respects adjacent data-no-localize', async () => {
    expect(await rewrite('<a class="x"href="/about">About</a>'))
      .toBe('<a class="x"href="/fr/about">About</a>')
    expect(await rewrite(`<a class='x'href='/about'>About</a>`))
      .toBe(`<a class='x'href='/fr/about'>About</a>`)
    expect(await rewrite('<a title="a<b" href="/about">About</a>'))
      .toBe('<a title="a<b" href="/fr/about">About</a>')
    expect(await rewrite('<a class="x"data-no-localize href="/about">About</a>'))
      .toBe('<a class="x"data-no-localize href="/about">About</a>')
    expect(await rewrite('<a href="/about"data-no-localize>About</a>'))
      .toBe('<a href="/about"data-no-localize>About</a>')
  })
})

describe('#183 @prunellejs/i18n formatDate west of UTC and localizePath with queries/hashes', () => {
  it('formats ISO date-only strings as the written calendar date in timezones west and east of UTC', () => {
    const i18nPath = join(import.meta.dir, '../../plugin-i18n/src/index.ts')
    const script = `
      import { formatDate } from ${JSON.stringify(i18nPath)}
      console.log(JSON.stringify({
        en: formatDate('2026-03-29', 'en-US'),
        fr: formatDate('2026-03-29', 'fr-FR'),
        ym: formatDate('2026-03', 'en-US', { month: 'long', year: 'numeric' }),
        y: formatDate('2026', 'en-US', { year: 'numeric' }),
        explicitTz: formatDate('2026-03-29T02:00:00Z', 'en-US', { dateStyle: 'long', timeZone: 'America/New_York' }),
      }))
    `
    for (const tz of ['America/New_York', 'Pacific/Honolulu', 'UTC', 'Asia/Tokyo']) {
      const proc = Bun.spawnSync([process.execPath, '-e', script], {
        env: { ...process.env, TZ: tz },
      })
      expect(proc.exitCode).toBe(0)
      const parsed = JSON.parse(new TextDecoder().decode(proc.stdout).trim()) as Record<string, string>
      expect(parsed.en).toBe('March 29, 2026')
      expect(parsed.fr).toBe('29 mars 2026')
      expect(parsed.ym).toBe('March 2026')
      expect(parsed.y).toBe('2026')
      expect(parsed.explicitTz).toBe('March 28, 2026')
    }
    expect(formatDate('2026-03-29', 'en-US')).toBe('March 29, 2026')
  })

  it('does not double locale prefixes or add stray slashes on paths with query strings or hashes', async () => {
    const locales = ['en', 'fr']
    expect(stripLocalePrefix('/fr?x=1', locales)).toEqual({ locale: 'fr', path: '/?x=1' })
    expect(stripLocalePrefix('/fr#top', locales)).toEqual({ locale: 'fr', path: '/#top' })
    expect(stripLocalePrefix('/fr/about/?a=1/', locales)).toEqual({ locale: 'fr', path: '/about?a=1/' })

    expect(localizePath('/fr?x=1', 'fr', 'en', locales)).toBe('/fr?x=1')
    expect(localizePath('/fr?x=1', 'en', 'en', locales)).toBe('/?x=1')
    expect(localizePath('/fr?x=1', 'en', 'en', locales, true)).toBe('/en?x=1')
    expect(localizePath('/?a=1', 'fr', 'en', locales)).toBe('/fr?a=1')
    expect(localizePath('/#top', 'fr', 'en', locales)).toBe('/fr#top')
    expect(localizePath('/fr#top', 'fr', 'en', locales)).toBe('/fr#top')
    expect(localizePath('/fr/posts?page=2#list', 'en', 'en', locales)).toBe('/posts?page=2#list')
    expect(localizePath('/posts?page=2#list', 'fr', 'en', locales)).toBe('/fr/posts?page=2#list')

    // transformHtml matches localizePath for root links with query/hash
    const plugin = i18n({ locales, defaultLocale: 'en' })
    const out = await plugin.transformHtml!('<a href="/?a=1">Q</a><a href="/#top">H</a>', { locals: { locale: 'fr' } } as never)
    expect(out).toBe('<a href="/fr?a=1">Q</a><a href="/fr#top">H</a>')
  })
})

describe('a plugin HTML page\'s CSP hashes its own styles, not one in its body (#319)', () => {
  it('hashes the <style> in <head> and leaves a <style> echoed into <body> unhashed', async () => {
    const htmlHeaders = createHtmlHeaders(undefined, Object.fromEntries(buildSecurityHeaderEntries(undefined)))
    const hash = (css: string) => `'sha256-${new Bun.CryptoHasher('sha256').update(css).digest('base64')}'`
    const page = '<!DOCTYPE html><html><head><style>main{color:green}</style></head><body><p>q: <style>body{background:url(https://evil.example/x)}</style></p></body></html>'
    const res = await withPluginHtmlCsp(new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } }), htmlHeaders)
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toContain(hash('main{color:green}'))
    expect(csp).not.toContain(hash('body{background:url(https://evil.example/x)}'))
    expect(await res.text()).toBe(page)
  })
})

describe('#356 @prunellejs/i18n plurals, typed keys, Accept-Language and right-to-left', () => {
  const messages = {
    en: { notes: { zero: 'No notes', one: '{count} note', other: '{count} notes' }, files: { one: '{count} file', other: '{count} files' }, hi: 'Hi {name}, {total} items' },
    fr: { notes: { one: '{count} note', other: '{count} notes' }, hi: 'Salut {name}' },
    pl: { files: { one: '{count} plik', few: '{count} pliki', many: '{count} plików', other: '{count} pliku' } },
    de: { hi: 'Hallo {name}, {total} Dinge' },
  }

  it('picks a plural form by the locale\'s rules, the zero form first for 0', () => {
    expect(translate(messages, 'en', 'en', 'files', { count: 1 })).toBe('1 file')
    expect(translate(messages, 'en', 'en', 'files', { count: 0 })).toBe('0 files')
    expect(translate(messages, 'en', 'en', 'notes', { count: 0 })).toBe('No notes')
    // French counts 0 as singular, where English does not.
    expect(translate(messages, 'fr', 'en', 'notes', { count: 0 })).toBe('0 note')
    expect(translate(messages, 'pl', 'en', 'files', { count: 3 })).toBe('3 pliki')
    expect(translate(messages, 'pl', 'en', 'files', { count: 5 })).toBe('5 plików')
    expect(translate(messages, 'en', 'en', 'files')).toBe('{count} files')
  })

  it('reads a key the locale lacks in the default locale, by the default locale\'s rules', () => {
    expect(translate(messages, 'fr', 'en', 'files', { count: 0 })).toBe('0 files')
    expect(translate(messages, 'fr', 'en', 'nope')).toBe('nope')
  })

  it('fills placeholders, numbers in the locale\'s format, and leaves an unknown one as written', () => {
    expect(translate(messages, 'de', 'en', 'hi', { name: 'Ada', total: 1234 })).toBe('Hallo Ada, 1.234 Dinge')
    expect(translate(messages, 'en', 'en', 'hi', { name: 'Ada' })).toBe('Hi Ada, {total} items')
  })

  it('reports plural forms a locale uses but a message lacks, unknown forms, and a plain text where the default varies', () => {
    // Parsed, as messages read from a JSON file are: a literal with an unknown form fails to typecheck.
    const parsed: Messages = JSON.parse(`{
      "en": { "a": { "other": "x" }, "b": { "one": "x", "other": "y" }, "c": { "one": "x", "other": "y" } },
      "fr": { "b": "plain", "c": { "one": "x", "many": "x", "other": "y", "plural": "z" } },
      "pl": { "b": { "one": "x", "few": "y", "other": "z" } }
    }`)
    const problems = [...pluralProblems(parsed, ['en', 'fr', 'pl'], 'en')]
    expect(problems).toEqual([
      { level: 'warn', text: 'en: "a" lacks the plural forms one that en uses: add them, or every count falling there reads the "other" form' },
      { level: 'warn', text: 'fr: "b" is plain text where en varies it by count: give it the forms one, many, other' },
      { level: 'error', text: 'fr: "c" has "plural", which no language uses: name each form zero, one, two, few, many or other' },
      { level: 'warn', text: 'pl: "b" lacks the plural forms many that pl uses: add them, or every count falling there reads the "other" form' },
    ])
  })

  it('matches Accept-Language by weight, an exact tag before the same language', () => {
    expect(bestLocale('fr;q=0.5, de', ['fr', 'de'])).toBe('de')
    expect(bestLocale('de;q=0.5, fr;q=0.5', ['fr', 'de'])).toBe('de')
    expect(bestLocale('fr-CA', ['fr', 'fr-CA'])).toBe('fr-CA')
    expect(bestLocale('fr-CA', ['en', 'fr'])).toBe('fr')
    expect(bestLocale('fr', ['en', 'fr-CA'])).toBe('fr-CA')
    expect(bestLocale('fr;q=0, *', ['en', 'fr'])).toBeUndefined()
    expect(bestLocale(null, ['en'])).toBeUndefined()
  })

  it('knows a right-to-left locale by its language or its script', () => {
    expect(isRtl('ar')).toBe(true)
    expect(isRtl('he-IL')).toBe(true)
    expect(isRtl('pa-Arab')).toBe(true)
    expect(isRtl('ar-Latn')).toBe(false)
    expect(isRtl('fr')).toBe(false)
  })

  const pages = {
    'src/routes/index.tsx': `export default function Home() { return <p>Home</p> }`,
    'src/routes/about.tsx': `import type { PageProps } from 'prunelle'\nexport default function About({ locals }: PageProps) { return <a href={locals.switchLocale?.('fr')}>Français</a> }`,
  }
  const visit = (app: Awaited<ReturnType<typeof testApp>>, path: string, headers: Record<string, string>) => app.fetch(path, { headers, redirect: 'manual' })

  it('sends / to the visitor\'s language, their own choice winning, and varies the answer by both', async () => {
    const app = await testApp({ root: appWith('prunelle-i18n-detect-', pages), plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    const french = await visit(app, '/?x=1', { 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.5' })
    expect(french.status).toBe(302)
    expect(french.headers.get('location')).toBe('/fr?x=1')
    expect(french.headers.get('vary')).toContain('Accept-Language, Cookie')
    const english = await visit(app, '/', { 'accept-language': 'en' })
    expect(english.status).toBe(200)
    expect(english.headers.get('vary')).toContain('Accept-Language, Cookie')
    expect((await visit(app, '/', { 'accept-language': 'fr', 'cookie': 'pru-locale=en' })).status).toBe(200)
    expect((await visit(app, '/', { 'accept-language': 'en', 'cookie': 'pru-locale=fr' })).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/', { 'accept-language': 'fr', 'cookie': 'pru-locale=xx' })).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/about', { 'accept-language': 'fr' })).status).toBe(200)
    expect((await visit(app, '/fr', { 'accept-language': 'en' })).status).toBe(200)
  })

  it('sends / to the visitor\'s language with prefixDefault, and to the default without one', async () => {
    const app = await testApp({ root: appWith('prunelle-i18n-detect-p-', pages), plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', prefixDefault: true })] })
    expect((await visit(app, '/', { 'accept-language': 'fr' })).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/', {})).headers.get('location')).toBe('/en')
  })

  it('leaves / alone with detectLocale: false, and declares no cookie', async () => {
    const plugin = i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false })
    const app = await testApp({ root: appWith('prunelle-i18n-nodetect-', pages), plugins: [plugin] })
    expect((await visit(app, '/', { 'accept-language': 'fr' })).status).toBe(200)
    expect(plugin.cookies).toEqual([])
    expect(i18n({ locales: ['en'], defaultLocale: 'en' }).cookies).toEqual([expect.objectContaining({ name: 'pru-locale', category: 'essential' })])
  })

  it('switches locale on the same page through a link that keeps the choice, refusing another site as the return', async () => {
    const app = await testApp({ root: appWith('prunelle-i18n-switch-', pages), plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    const html = await (await app.get('/about?tab=2')).text()
    expect(html).toContain('href="/_i18n/switch?locale=fr&amp;to=%2Fabout%3Ftab%3D2"')
    const switched = await visit(app, '/_i18n/switch?locale=fr&to=%2Fabout%3Ftab%3D2', {})
    expect(switched.status).toBe(303)
    expect(switched.headers.get('location')).toBe('/fr/about?tab=2')
    expect(switched.headers.get('set-cookie')).toContain('pru-locale=fr')
    expect((await visit(app, '/_i18n/switch?locale=en&to=/fr/about', {})).headers.get('location')).toBe('/about')
    expect((await visit(app, '/_i18n/switch?locale=fr&to=//evil.example', {})).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/_i18n/switch?locale=fr&to=/%5Cevil.example', {})).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/_i18n/switch?locale=fr&to=/%09/evil.example', {})).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/_i18n/switch?locale=fr&to=/en/%5Cevil.example', {})).headers.get('location')).toBe('/fr')
    expect((await visit(app, '/_i18n/switch?locale=xx&to=/', {})).status).toBe(400)
  })

  it('writes dir="rtl" on a right-to-left locale\'s pages only', async () => {
    const app = await testApp({ root: appWith('prunelle-i18n-rtl-', pages), plugins: [i18n({ locales: ['en', 'ar'], defaultLocale: 'en' })] })
    expect(await (await app.get('/ar/about')).text()).toContain('<html lang="ar" dir="rtl"')
    expect(await (await app.get('/about')).text()).not.toContain('dir="rtl"')
  })

  it('writes the default locale\'s keys as types beside the routes folder, and reports plural problems in check', async () => {
    const dir = appWith('prunelle-i18n-keys-', { 'tsconfig.json': '{}', 'src/routes/index.tsx': '' })
    const parsed: Messages = JSON.parse('{ "en": { "b.title": "B", "a": { "one": "x", "other": "y" } }, "fr": { "b.title": "B", "a": { "one": "x", "other": "y", "plural": "z" } } }')
    const plugin = i18n({ locales: ['en', 'fr'], defaultLocale: 'en', messages: parsed })
    const errors: string[] = []
    const warnings: string[] = []
    await plugin.check!({ root: dir, routesDir: join(dir, 'src/routes'), publicDir: join(dir, 'public'), site: undefined, error: m => errors.push(m), warn: m => warnings.push(m) })
    expect(readFileSync(join(dir, 'src/prunelle-i18n.d.ts'), 'utf8')).toBe([
      '// Written by @prunellejs/i18n from the default locale\'s messages: the keys t() accepts. Edits are overwritten.',
      'export {}',
      '',
      'declare module \'@prunellejs/i18n\' {',
      '  interface I18nKeys {',
      '    "a": true',
      '    "b.title": true',
      '  }',
      '}',
      '',
    ].join('\n'))
    expect(errors).toEqual(['[i18n] fr: "a" has "plural", which no language uses: name each form zero, one, two, few, many or other'])
    expect(warnings).toEqual(['[i18n] fr: "a" lacks the plural forms many that fr uses: add them, or every count falling there reads the "other" form'])
  })
})
