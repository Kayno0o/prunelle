import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { href, patchSearchParams, persisted, searchParam } from '../src/index'
import { build } from '../src/build/index'
import { createActionRegistry } from '../src/server/action-registry'
import { makeRequestContext } from '../src/server/http'
import { buildRouteCacheSpec, createServerFromEmbedded } from '../src/server/index'
import { perRequest, serveFile } from '../src/server/public'
import { runInRequest } from '../src/server/request-scope'
import { raw } from '../src/ssr/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-phase8-')

describe('#578: _layout.tsx receives parsed cookies in props', () => {
  it('passes cookies to _layout.tsx on fast-static routes, dynamic routes, and status pages without leaking across requests', async () => {
    const dir = fixtures.makeApp({
      'src/routes/_layout.tsx': `
        import type { LayoutProps } from 'prunelle'
        export default function Layout({ children, cookies }: LayoutProps) {
          const theme = cookies.get('theme') ?? 'light'
          const allKeys = Object.keys(cookies.all()).sort().join(',')
          return <div data-theme={theme} data-keys={allKeys}>{children}</div>
        }
      `,
      'src/routes/index.tsx': `
        export default function Home() {
          return <main>home</main>
        }
      `,
      'src/routes/items/[id].tsx': `
        import type { PageProps, RouteContext } from 'prunelle'
        export function load(ctx: RouteContext<'/items/[id]'>) {
          return { id: ctx.params.id }
        }
        export default function Item({ data }: PageProps<typeof load>) {
          return <main>item:{data.id}</main>
        }
      `,
      'src/routes/_404.tsx': `
        export default function NotFound() {
          return <main>missing</main>
        }
      `,
    })

    await using app = await testApp({ root: dir })

    // Fast-static route (no load, no middleware) still receives parsed cookies per request.
    const darkRes = await app.get('/', { cookie: 'theme=dark; lang=fr' })
    expect(darkRes.status).toBe(200)
    const darkHtml = await darkRes.text()
    expect(darkHtml).toContain('data-theme="dark"')
    expect(darkHtml).toContain('data-keys="lang,theme"')

    const lightRes = await app.get('/')
    expect(lightRes.status).toBe(200)
    const lightHtml = await lightRes.text()
    expect(lightHtml).toContain('data-theme="light"')
    expect(lightHtml).toContain('data-keys=""')

    // Dynamic route with load() also receives cookies in layout.
    const itemRes = await app.get('/items/42', { cookie: 'theme=velours' })
    expect(itemRes.status).toBe(200)
    const itemHtml = await itemRes.text()
    expect(itemHtml).toContain('data-theme="velours"')
    expect(itemHtml).toContain('item:42')

    // _404 status page wrapped in _layout.tsx also receives cookies.
    const missingRes = await app.get('/does-not-exist', { cookie: 'theme=night' })
    expect(missingRes.status).toBe(404)
    const missingHtml = await missingRes.text()
    expect(missingHtml).toContain('data-theme="night"')
    expect(missingHtml).toContain('missing')
  }, 30_000)

  it('keeps caching routes whose layout ignores cookies, and refuses to cache routes whose layout reads cookies', async () => {
    const dir = fixtures.makeApp({
      'src/routes/_layout.tsx': `
        import type { LayoutProps } from 'prunelle'
        export default function Layout({ children }: LayoutProps) {
          return <div class="shell">{children}</div>
        }
      `,
      'src/routes/cached.tsx': `
        export const cache = '5m'
        let renders = 0
        export function load() {
          return { n: ++renders }
        }
        export default function Cached({ data }: { data: { n: number } }) {
          return <main>render:{data.n}</main>
        }
      `,
    })

    await using app = await testApp({ root: dir })

    // Cached route with non-cookie layout MUST still hit cache on second request.
    const r1 = await app.get('/cached')
    const r2 = await app.get('/cached')
    expect(await r1.text()).toContain('render:1')
    expect(await r2.text()).toContain('render:1')
    expect(r2.headers.get('cache-control')).toContain('s-maxage=300')

    // Runtime privateTracker: a cached route whose layout reads cookies never caches or shares visitor HTML.
    const embedded = await createServerFromEmbedded({
      manifest: {
        runtimeScript: undefined,
        styles: [],
        routes: [{
          path: '/private',
          file: 'server/private.js',
          layouts: ['server/_layout.js'],
          middlewares: [],
          islandChunks: [],
          cache: buildRouteCacheSpec(60_000),
        }],
        actions: [],
        islands: {},
        assets: [],
        publicFiles: [],
      },
      modules: {
        'server/_layout.js': {
          default: ({ children, cookies }: { children: { __html: string }, cookies: { get(n: string): string | undefined } }) =>
            raw(`<section data-user="${cookies.get('user') ?? 'anon'}">${children.__html}</section>`),
        },
        'server/private.js': {
          default: () => raw('<main>secret</main>'),
        },
      },
      assets: {},
      dev: false,
    })
    try {
      const u1 = await embedded.handle(new Request('http://localhost/private', { headers: { cookie: 'user=alice' } }))
      expect(u1.headers.get('cache-control')).toBe('private, no-store')
      expect(await u1.text()).toContain('data-user="alice"')

      const u2 = await embedded.handle(new Request('http://localhost/private', { headers: { cookie: 'user=bob' } }))
      expect(u2.headers.get('cache-control')).toBe('private, no-store')
      expect(await u2.text()).toContain('data-user="bob"')
    }
    finally {
      await embedded.dispose?.()
    }

    // Static check rejects cached route whose layout directly reads cookies.
    const badDir = fixtures.makeApp({
      'src/routes/_layout.tsx': `
        import type { LayoutProps } from 'prunelle'
        export default function Layout({ children, cookies }: LayoutProps) {
          return <div data-theme={cookies.get('theme') ?? 'light'}>{children}</div>
        }
      `,
      'src/routes/index.tsx': `
        export const cache = '5m'
        export default function Page() { return <main>ok</main> }
      `,
    })
    await expect(build({ root: badDir })).rejects.toThrow('cookies')
  }, 30_000)
})

describe('#579: perRequest(fn) per-request memoization', () => {
  it('memoizes sync, undefined, and async calls per request, passes through outside requests, evicts errors, and supports invalidate()', async () => {
    let calls = 0
    const getVal = perRequest(() => ++calls)

    // Outside a request: passes straight through without caching.
    expect(getVal()).toBe(1)
    expect(getVal()).toBe(2)
    getVal.invalidate() // safe no-op outside request

    const actions = createActionRegistry()
    const mkScope = () => ({ ctx: makeRequestContext(new Request('http://localhost/'), {}).ctx, actions })

    // Inside one request: runs once, even when invalidated and re-called.
    const scope1 = mkScope()
    runInRequest(scope1, () => {
      expect(getVal()).toBe(3)
      expect(getVal()).toBe(3)
      getVal.invalidate()
      expect(getVal()).toBe(4)
      expect(getVal()).toBe(4)
    })

    // Second request runs fresh.
    const scope2 = mkScope()
    runInRequest(scope2, () => {
      expect(getVal()).toBe(5)
    })

    // Undefined result is still memoized (runs once).
    let undefCalls = 0
    const getUndef = perRequest(() => {
      undefCalls++
      return undefined
    })
    runInRequest(mkScope(), () => {
      expect(getUndef()).toBeUndefined()
      expect(getUndef()).toBeUndefined()
      expect(undefCalls).toBe(1)
    })

    // Synchronous throw is NOT cached so retry succeeds.
    let failSync = true
    const flakySync = perRequest(() => {
      if (failSync) {
        failSync = false
        throw new Error('boom')
      }
      return 'ok'
    })
    runInRequest(mkScope(), () => {
      expect(() => flakySync()).toThrow('boom')
      expect(flakySync()).toBe('ok')
    })

    // Rejected promise is evicted so retry succeeds; concurrent calls share the same promise.
    let failAsync = true
    let asyncCalls = 0
    const flakyAsync = perRequest(async () => {
      asyncCalls++
      await Bun.sleep(5)
      if (failAsync) {
        failAsync = false
        throw new Error('async-boom')
      }
      return `ok-${asyncCalls}`
    })
    await runInRequest(mkScope(), async () => {
      await expect(flakyAsync()).rejects.toThrow('async-boom')
      const [a, b] = await Promise.all([flakyAsync(), flakyAsync()])
      expect(a).toBe('ok-2')
      expect(b).toBe('ok-2')
      expect(asyncCalls).toBe(2)
    })

    // Concurrent requests stay isolated.
    let reqCounter = 0
    const getReqTag = perRequest(async () => {
      const id = ++reqCounter
      await Bun.sleep(10)
      return `req-${id}`
    })
    const [rA, rB] = await Promise.all([
      runInRequest(mkScope(), async () => [await getReqTag(), await getReqTag()]),
      runInRequest(mkScope(), async () => [await getReqTag(), await getReqTag()]),
    ])
    expect(rA).toEqual(['req-1', 'req-1'])
    expect(rB).toEqual(['req-2', 'req-2'])
  })

  it('shares a single perRequest() call across _layout.tsx, load(), and page component, including fast-static routes', async () => {
    const dir = fixtures.makeApp({
      'src/lib/state.ts': `
        import { perRequest } from 'prunelle/server'
        let count = 0
        export const getToken = perRequest(() => \`tok-\${++count}\`)
      `,
      'src/routes/_layout.tsx': `
        import type { LayoutProps } from 'prunelle'
        import { getToken } from '../lib/state'
        export default function Layout({ children }: LayoutProps) {
          return <div data-layout-tok={getToken()}>{children}</div>
        }
      `,
      'src/routes/index.tsx': `
        import { getToken } from '../lib/state'
        export default function Home() {
          return <main data-page-tok={getToken()}>home</main>
        }
      `,
      'src/routes/with-load.tsx': `
        import type { PageProps } from 'prunelle'
        import { getToken } from '../lib/state'
        export function load() {
          return { loadTok: getToken() }
        }
        export default function WithLoad({ data }: PageProps<typeof load>) {
          return <main data-load-tok={data.loadTok} data-page-tok={getToken()}>loaded</main>
        }
      `,
    })

    await using app = await testApp({ root: dir })

    // Fast-static route (no load, no middleware): layout and page share the exact same token.
    const h1 = await (await app.get('/')).text()
    expect(h1).toContain('data-layout-tok="tok-1"')
    expect(h1).toContain('data-page-tok="tok-1"')

    const h2 = await (await app.get('/')).text()
    expect(h2).toContain('data-layout-tok="tok-2"')
    expect(h2).toContain('data-page-tok="tok-2"')

    // Route with load(): load, page, and layout all share tok-3.
    const h3 = await (await app.get('/with-load')).text()
    expect(h3).toContain('data-layout-tok="tok-3"')
    expect(h3).toContain('data-load-tok="tok-3"')
    expect(h3).toContain('data-page-tok="tok-3"')
  }, 30_000)
})

describe('#584: persisted.cookie SSR & request isolation', () => {
  it('reads per-request cookies safely for both module-level and component-level signals without cross-request bleed', async () => {
    const dir = fixtures.makeApp({
      'src/ui/appearance.ts': `
        import { persisted } from 'prunelle'
        export const sharedTheme = persisted.cookie('theme', 'light')
        export const sharedPrefs = persisted.cookie('prefs', { compact: false, cols: 3 })
      `,
      'src/components/ThemeBox.tsx': `
        import { persisted } from 'prunelle'
        import { sharedPrefs, sharedTheme } from '../ui/appearance'
        export function ThemeBox() {
          const density = persisted.cookie('density', 'cozy')
          const count = persisted.cookie('count', 10)
          return (
            <section
              data-theme={sharedTheme.value}
              data-density={density.value}
              data-count={String(count.value)}
              data-compact={String(sharedPrefs.value.compact)}
              data-cols={String(sharedPrefs.value.cols)}
            />
          )
        }
      `,
      'src/routes/index.tsx': `
        import { ThemeBox } from '../components/ThemeBox'
        export default function Home() {
          return <main><ThemeBox /></main>
        }
      `,
    })

    await using app = await testApp({ root: dir })

    const [resA, resB, resBad] = await Promise.all([
      app.get('/', { cookie: 'theme=dark; density=compact; count=42; prefs=%7B%22compact%22%3Atrue%2C%22cols%22%3A5%7D' }),
      app.get('/', { cookie: 'theme=sepia' }),
      app.get('/', { cookie: 'count=not-a-number; prefs=123' }),
    ])

    const htmlA = await resA.text()
    expect(htmlA).toContain('data-theme="dark"')
    expect(htmlA).toContain('data-density="compact"')
    expect(htmlA).toContain('data-count="42"')
    expect(htmlA).toContain('data-compact="true"')
    expect(htmlA).toContain('data-cols="5"')

    const htmlB = await resB.text()
    expect(htmlB).toContain('data-theme="sepia"')
    expect(htmlB).toContain('data-density="cozy"')
    expect(htmlB).toContain('data-count="10"')
    expect(htmlB).toContain('data-compact="false"')
    expect(htmlB).toContain('data-cols="3"')

    // Invalid JSON or wrong shape falls back to initial.
    const htmlBad = await resBad.text()
    expect(htmlBad).toContain('data-theme="light"')
    expect(htmlBad).toContain('data-count="10"')
    expect(htmlBad).toContain('data-compact="false"')
  }, 30_000)

  it('supports custom decode on SSR and flags persisted.cookie() on cached routes', async () => {
    const actions = createActionRegistry()
    const custom = persisted.cookie<'a' | 'b'>('mode', 'a', {
      decode: raw => (raw === 'b' ? 'b' : raw === 'a' ? 'a' : undefined),
    })

    const s1 = { ctx: makeRequestContext(new Request('http://localhost/', { headers: { cookie: 'mode=b' } }), {}).ctx, actions }
    const s2 = { ctx: makeRequestContext(new Request('http://localhost/', { headers: { cookie: 'mode=invalid' } }), {}).ctx, actions }
    expect(runInRequest(s1, () => custom.value)).toBe('b')
    expect(runInRequest(s2, () => custom.value)).toBe('a')

    // Build-time private-read check rejects cached route using persisted.cookie().
    const dir = fixtures.makeApp({
      'src/routes/cached-cookie.tsx': `
        import { persisted } from 'prunelle'
        export const cache = '5m'
        export default function Page() {
          const theme = persisted.cookie('theme', 'light')
          return <main>{theme.value}</main>
        }
      `,
    })
    await expect(build({ root: dir })).rejects.toThrow('persisted.cookie()')

    // Runtime privateTracker also refuses to cache a route that calls persisted.cookie().
    const runtimeCookie = persisted.cookie('theme', 'light')
    const embedded = await createServerFromEmbedded({
      manifest: {
        runtimeScript: undefined,
        styles: [],
        routes: [{
          path: '/p',
          file: 'server/p.js',
          layouts: [],
          middlewares: [],
          islandChunks: [],
          cache: buildRouteCacheSpec(60_000),
        }],
        actions: [],
        islands: {},
        assets: [],
        publicFiles: [],
      },
      modules: {
        'server/p.js': {
          default: () => raw(`<main data-theme="${runtimeCookie.value}"></main>`),
        },
      },
      assets: {},
      dev: false,
    })
    try {
      const r1 = await embedded.handle(new Request('http://localhost/p', { headers: { cookie: 'theme=dark' } }))
      expect(r1.headers.get('cache-control')).toBe('private, no-store')
      expect(await r1.text()).toContain('data-theme="dark"')
      const r2 = await embedded.handle(new Request('http://localhost/p', { headers: { cookie: 'theme=light' } }))
      expect(r2.headers.get('cache-control')).toBe('private, no-store')
      expect(await r2.text()).toContain('data-theme="light"')
    }
    finally {
      await embedded.dispose?.()
    }
  })
})

describe('#580: href() query params & searchParam() SSR', () => {
  it('builds query strings in href(), omitting null, undefined, and empty strings while keeping 0 and false', () => {
    expect(href('/search', { q: 'hello world', page: 2, active: false, zero: 0, empty: '', nil: null, undef: undefined }))
      .toBe('/search?q=hello+world&page=2&active=false&zero=0')
    expect(href('/search', undefined, { q: 'hi' })).toBe('/search?q=hi')
    expect(href('/search', {}, { q: 'hi' })).toBe('/search?q=hi')
    expect(href('/search', { a: null, b: undefined, c: '' })).toBe('/search')
    expect(href('/posts/[slug]', { slug: 'my post' }, { tab: 'comments', tag: ['ts', 'bun'], blank: '' }))
      .toBe('/posts/my%20post?tab=comments&tag=ts&tag=bun')
    expect(href('/[[lang]]/about', { lang: 'fr' }, { ref: 'nav' })).toBe('/fr/about?ref=nav')
    expect(href('/[[lang]]/about', undefined, { ref: 'nav' })).toBe('/about?ref=nav')
  })

  it('reads URL search params per request on SSR for module-level and component-level searchParam()', async () => {
    const dir = fixtures.makeApp({
      'src/ui/filters.ts': `
        import { searchParam } from 'prunelle'
        export const sharedQ = searchParam('q', '')
      `,
      'src/components/Filters.tsx': `
        import { searchParam } from 'prunelle'
        import { sharedQ } from '../ui/filters'
        export function Filters() {
          const page = searchParam('page', 1)
          const only = searchParam('only', false)
          const sort = searchParam('sort', 'name', { parse: raw => raw.toUpperCase() })
          return (
            <section
              data-q={sharedQ.value}
              data-page={String(page.value)}
              data-only={String(only.value)}
              data-sort={sort.value}
            />
          )
        }
      `,
      'src/routes/index.tsx': `
        import { Filters } from '../components/Filters'
        export default function Home() {
          return <main><Filters /></main>
        }
      `,
    })

    await using app = await testApp({ root: dir })

    const [r1, r2, rBad] = await Promise.all([
      app.get('/?q=fire&page=3&only=true&sort=hp'),
      app.get('/?q=water&only=0'),
      app.get('/?page=abc&only=maybe'),
    ])

    const h1 = await r1.text()
    expect(h1).toContain('data-q="fire"')
    expect(h1).toContain('data-page="3"')
    expect(h1).toContain('data-only="true"')
    expect(h1).toContain('data-sort="HP"')

    const h2 = await r2.text()
    expect(h2).toContain('data-q="water"')
    expect(h2).toContain('data-page="1"')
    expect(h2).toContain('data-only="false"')
    expect(h2).toContain('data-sort="name"')

    const hBad = await rBad.text()
    expect(hBad).toContain('data-page="1"')
    expect(hBad).toContain('data-only="false"')

    // Safe no-op on SSR.
    expect(() => patchSearchParams({ q: 'ignored' })).not.toThrow()

    // Direct SSR unit check for searchParam inside/outside runInRequest.
    const actions = createActionRegistry()
    const tag = searchParam('tag', 'all')
    expect(tag.value).toBe('all')
    const s = { ctx: makeRequestContext(new Request('http://localhost/?tag=fire'), {}).ctx, actions }
    expect(runInRequest(s, () => tag.value)).toBe('fire')
    expect(tag.value).toBe('all')
  }, 30_000)
})

describe('#590: serveFile() HTTP Range (206/416) file serving', () => {
  const dir = fixtures.makeTemp('prunelle-serve-file-')
  const samplePath = join(dir, 'sample.txt')
  const emptyPath = join(dir, 'empty.bin')
  const subDir = join(dir, 'subdir')
  const content = '0123456789abcdefghijABCDEFGHIJ' // 30 bytes
  writeFileSync(samplePath, content)
  writeFileSync(emptyPath, '')
  mkdirSync(subDir)

  it('serves 200 with Accept-Ranges, Content-Length, and inferred Content-Type when no Range header is sent', async () => {
    const res = await serveFile(new Request('http://localhost/sample.txt'), samplePath)
    expect(res.status).toBe(200)
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-length')).toBe('30')
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe(content)
  })

  it('serves 206 Partial Content for bounded, open-ended, clamped, and suffix byte ranges', async () => {
    const bounded = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=0-9' } }), samplePath)
    expect(bounded.status).toBe(206)
    expect(bounded.headers.get('accept-ranges')).toBe('bytes')
    expect(bounded.headers.get('content-range')).toBe('bytes 0-9/30')
    expect(bounded.headers.get('content-length')).toBe('10')
    expect(await bounded.text()).toBe('0123456789')

    const openEnded = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=20-' } }), samplePath)
    expect(openEnded.status).toBe(206)
    expect(openEnded.headers.get('content-range')).toBe('bytes 20-29/30')
    expect(openEnded.headers.get('content-length')).toBe('10')
    expect(await openEnded.text()).toBe('ABCDEFGHIJ')

    const suffix = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=-5' } }), samplePath)
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 25-29/30')
    expect(suffix.headers.get('content-length')).toBe('5')
    expect(await suffix.text()).toBe('FGHIJ')

    const largeSuffix = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=-999' } }), samplePath)
    expect(largeSuffix.status).toBe(206)
    expect(largeSuffix.headers.get('content-range')).toBe('bytes 0-29/30')
    expect(largeSuffix.headers.get('content-length')).toBe('30')
    expect(await largeSuffix.text()).toBe(content)

    const clamped = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=25-999' } }), samplePath)
    expect(clamped.status).toBe(206)
    expect(clamped.headers.get('content-range')).toBe('bytes 25-29/30')
    expect(clamped.headers.get('content-length')).toBe('5')
    expect(await clamped.text()).toBe('FGHIJ')
  })

  it('returns 416 Range Not Satisfiable with Content-Range bytes */<size> for unsatisfiable or malformed ranges', async () => {
    for (const bad of ['bytes=30-', 'bytes=9999-', 'bytes=15-10', 'bytes=-0', 'bytes=-', 'bytes=0-1, 2-3', 'items=0-5', 'garbage']) {
      const res = await serveFile(new Request('http://localhost/f', { headers: { range: bad } }), samplePath)
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe('bytes */30')
      expect(await res.text()).toBe('')
    }
  })

  it('handles HEAD, missing files, directories, 0-byte files, and custom contentType/headers', async () => {
    const headFull = await serveFile(new Request('http://localhost/f', { method: 'HEAD' }), samplePath, {
      contentType: 'application/octet-stream',
      headers: { 'cache-control': 'public, max-age=60', 'content-disposition': 'attachment; filename="a.bin"' },
    })
    expect(headFull.status).toBe(200)
    expect(headFull.headers.get('content-length')).toBe('30')
    expect(headFull.headers.get('content-type')).toBe('application/octet-stream')
    expect(headFull.headers.get('cache-control')).toBe('public, max-age=60')
    expect(headFull.headers.get('content-disposition')).toBe('attachment; filename="a.bin"')
    expect(await headFull.text()).toBe('')

    const headRange = await serveFile(new Request('http://localhost/f', { method: 'HEAD', headers: { range: 'bytes=0-4' } }), samplePath)
    expect(headRange.status).toBe(206)
    expect(headRange.headers.get('content-range')).toBe('bytes 0-4/30')
    expect(headRange.headers.get('content-length')).toBe('5')
    expect(await headRange.text()).toBe('')

    const missing = await serveFile(new Request('http://localhost/f'), join(dir, 'nope.txt'))
    expect(missing.status).toBe(404)

    const dirRes = await serveFile(new Request('http://localhost/f'), subDir)
    expect(dirRes.status).toBe(404)

    const emptyOk = await serveFile(new Request('http://localhost/f'), emptyPath)
    expect(emptyOk.status).toBe(200)
    expect(emptyOk.headers.get('content-length')).toBe('0')
    expect(emptyOk.headers.get('accept-ranges')).toBe('bytes')

    const emptyRange = await serveFile(new Request('http://localhost/f', { headers: { range: 'bytes=0-0' } }), emptyPath)
    expect(emptyRange.status).toBe(416)
    expect(emptyRange.headers.get('content-range')).toBe('bytes */0')
  })
})
