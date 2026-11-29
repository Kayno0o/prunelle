// Regression tests for Milestone 4 server & SSR issues (#240, #176, #175, #174, #173).

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConsentConfig } from '../src/server/consent'
import { CookieStore } from '../src/server/cookies'
import { errorDetail } from '../src/server/errors'
import { rateLimitAddress } from '../src/server/rate-limit'
import { Router } from '../src/server/router'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'
import { safeRedirect } from '../src/server/security'
import { createStaticDirServer } from '../src/server/static-dir'
import { KEEP_SCROLL_SCRIPT } from '../src/ssr/navigation'
import { testApp } from '../src/test/index'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const tempDirs: string[] = []

function makeApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  for (const [file, content] of Object.entries(files)) {
    const abs = join(dir, file)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('#240 throwing error page fallback and duplicate head meta tags', () => {
  it('falls back to parent _error.tsx when a nested _error.tsx throws, then plain HTML if all throw', async () => {
    const root = makeApp('prunelle-240-error-chain-', {
      'src/routes/_layout.tsx': `
        export default function RootLayout({ children }: { children: unknown }) {
          return <div data-layout="root">{children}</div>
        }
      `,
      'src/routes/_error.tsx': `
        export default function RootError({ status }: { status: number }) {
          return <main data-error="root">Root Error {status}</main>
        }
      `,
      'src/routes/deep/_error.tsx': `
        export default function DeepError(): never {
          throw new Error('nested error page exploded')
        }
      `,
      'src/routes/deep/boom.tsx': `
        export default function DeepBoom(): never {
          throw new Error('route exploded')
        }
      `,
    })

    const app = await testApp({ root, onError: () => {} })
    const res = await app.get('/deep/boom')
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('data-layout="root"')
    expect(html).toContain('data-error="root"')
    expect(html).toContain('Root Error 500')

    // When all error pages throw, falls back to clean minimal HTML instead of plain text
    const allThrowRoot = makeApp('prunelle-240-all-throw-', {
      'src/routes/_error.tsx': `
        export default function RootError(): never {
          throw new Error('root error exploded')
        }
      `,
      'src/routes/deep/_error.tsx': `
        export default function DeepError(): never {
          throw new Error('deep error exploded')
        }
      `,
      'src/routes/deep/boom.tsx': `
        export default function DeepBoom(): never {
          throw new Error('route exploded')
        }
      `,
    })
    const allThrowApp = await testApp({ root: allThrowRoot, onError: () => {} })
    const fallbackRes = await allThrowApp.get('/deep/boom')
    expect(fallbackRes.status).toBe(500)
    expect(fallbackRes.headers.get('content-type')).toContain('text/html')
    const fallbackHtml = await fallbackRes.text()
    expect(fallbackHtml).toContain('<h1>500</h1>')
    expect(fallbackHtml).toContain('Internal Server Error')
  })

  it('deduplicates description, og:*, twitter:* and canonical in <Head> so the innermost wins', async () => {
    const root = makeApp('prunelle-240-head-dedupe-', {
      'src/routes/_layout.tsx': `
        import { Head } from 'prunelle'
        export default function Layout({ children }: { children: unknown }) {
          return (
            <>
              <Head>
                <title>Layout Title</title>
                <meta name="description" content="layout" />
                <meta property="og:title" content="Layout OG" />
                <meta property="og:site_name" content="SiteName" />
                <meta name="twitter:card" content="summary" />
                <link rel="canonical" href="https://example.test/layout" />
              </Head>
              <main>{children}</main>
            </>
          )
        }
      `,
      'src/routes/index.tsx': `
        import { Head } from 'prunelle'
        export default function Home() {
          return (
            <>
              <Head>
                <title>Page Title</title>
                <meta name="description" content="page" />
                <meta property="og:title" content="Page OG" />
                <meta name="twitter:card" content="summary_large_image" />
                <link rel="canonical" href="https://example.test/page" />
              </Head>
              <h1>Hi</h1>
            </>
          )
        }
      `,
    })

    const app = await testApp({ root })
    const html = await (await app.get('/')).text()
    expect(html).toContain('<title>Page Title</title>')
    expect(html).not.toContain('Layout Title')
    expect(html).toContain('content="page"')
    expect(html).not.toContain('content="layout"')
    expect(html).toContain('content="Page OG"')
    expect(html).not.toContain('content="Layout OG"')
    expect(html).toContain('content="SiteName"')
    expect(html).toContain('content="summary_large_image"')
    expect(html).not.toContain('content="summary"')
    expect(html).toContain('href="https://example.test/page"')
    expect(html).not.toContain('href="https://example.test/layout"')
  })
})

describe('#176 streamed <Suspense> <Head> warning and data-pru-keep-scroll', () => {
  it('warns naming the component when <Head> renders inside a streamed <Suspense> child', async () => {
    const root = makeApp('prunelle-176-head-suspense-', {
      'src/routes/_layout.tsx': `
        import { Head } from 'prunelle'
        export default function Layout({ children }: { children: unknown }) {
          return <><Head><title>Layout Title</title></Head><main>{children}</main></>
        }
      `,
      'src/routes/index.tsx': `
        import { Head, Suspense } from 'prunelle'
        async function LateSection() {
          await Bun.sleep(10)
          return <><Head><title>Late</title></Head><p>streamed</p></>
        }
        export default function Page() {
          return <Suspense fallback={<p>loading</p>}><LateSection /></Suspense>
        }
      `,
    })

    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = await testApp({ root })
      const html = await (await app.get('/')).text()
      expect(html).toContain('streamed')
      const headWarns = warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('<Head>') && m.includes('<Suspense>'))
      expect(headWarns).toHaveLength(1)
      expect(headWarns[0]).toContain('LateSection')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('emits the keep-scroll script on streamed <Suspense> pages when data-pru-keep-scroll is only inside a streamed chunk', async () => {
    const root = makeApp('prunelle-176-keep-scroll-suspense-', {
      'src/routes/index.tsx': `
        import { Suspense } from 'prunelle'
        async function ScrollPanel() {
          await Bun.sleep(5)
          return <div data-pru-keep-scroll="feed"><p>item</p></div>
        }
        export default function Page() {
          return <main><Suspense fallback={<p>loading</p>}><ScrollPanel /></Suspense></main>
        }
      `,
    })

    const app = await testApp({ root })
    const res = await app.get('/')
    const html = await res.text()
    expect(html).toContain('data-pru-keep-scroll="feed"')
    expect(html).toContain(`<script>${KEEP_SCROLL_SCRIPT}</script></body>`)
  })
})

describe('#175 reserved consent category names and HTML sanitizer closing tags / stray <', () => {
  it('refuses consent categories named redirect, action, or categories in normalizeConsentConfig', () => {
    expect(() => normalizeConsentConfig({ categories: ['analytics', 'redirect'] })).toThrow(/^prunelle: .*redirect/)
    expect(() => normalizeConsentConfig({ categories: ['analytics', 'action'] })).toThrow(/^prunelle: .*action/)
    expect(() => normalizeConsentConfig({ categories: ['categories'] })).toThrow(/^prunelle: .*categories/)
    expect(() => normalizeConsentConfig({ categories: { analytics: 'Analytics', redirect: 'Redirect' } })).toThrow(/^prunelle: .*redirect/)
  })

  it('drops unopened closing tags and escapes stray < that do not start a tag', () => {
    expect(sanitizeMarkdownHtml('x</div></main></section><p>y</p>')).toBe('x<p>y</p>')
    expect(sanitizeMarkdownHtml('<div><p>ok</p></div></div>')).toBe('<div><p>ok</p></div>')
    expect(sanitizeMarkdownHtml('<p>a <3 b</p><p>c > d</p>')).toBe('<p>a &lt;3 b</p><p>c > d</p>')
    expect(sanitizeMarkdownHtml('<p>x < y and z <= 5</p>')).toBe('<p>x &lt; y and z &lt;= 5</p>')
    expect(sanitizeMarkdownHtml('trailing <unclosed')).toBe('trailing &lt;unclosed')
  })
})

describe('#174 router empty segments, cookie lone surrogates, safeRedirect non-ASCII, and IPv4-mapped IPv6 rate-limit buckets', () => {
  it('refuses empty path segments in dynamic, multi-param, optional, and catch-all routes', () => {
    const router = new Router<string>()
    router.add('/blog/:slug', 'blog-post')
    router.add('/x/:a/:b', 'ab')
    router.add('/:lang?/shop', 'shop')
    router.add('/docs/*rest', 'docs')

    expect(router.match('/blog//')).toBeUndefined()
    expect(router.match('/x//b')).toBeUndefined()
    expect(router.match('//shop')).toBeUndefined()
    expect(router.match('/docs//a')).toBeUndefined()
    expect(router.match('/docs//')).toBeUndefined()

    // Valid paths still match as expected
    expect(router.match('/blog/hello')).toEqual({ data: 'blog-post', params: { slug: 'hello' } })
    expect(router.match('/shop')).toEqual({ data: 'shop', params: {} })
    expect(router.match('/fr/shop')).toEqual({ data: 'shop', params: { lang: 'fr' } })
    expect(router.match('/docs')).toEqual({ data: 'docs', params: { rest: '' } })
  })

  it('throws a clear prunelle error naming the cookie when a value contains a lone UTF-16 surrogate', () => {
    const store = new CookieStore(null, false)
    expect(() => store.set('session_note', '\ud800', { category: 'essential' })).toThrow(/^prunelle: .*session_note/)
    expect(() => store.set('session_note', '\udc00', { category: 'essential' })).toThrow(/^prunelle: .*session_note/)
    // Valid surrogate pairs still work
    store.set('emoji', '😀', { category: 'essential' })
    expect(store.get('emoji')).toBe('😀')
  })

  it('percent-encodes non-ASCII paths in safeRedirect so Location headers never throw, and falls back on lone surrogates', () => {
    const cafe = safeRedirect('/café')
    expect(cafe).toBe('/caf%C3%A9')
    expect(() => new Response(null, { status: 303, headers: { location: cafe } })).not.toThrow()

    const jp = safeRedirect('/日本語?q=東京#見出し')
    expect(jp).toBe('/%E6%97%A5%E6%9C%AC%E8%AA%9E?q=%E6%9D%B1%E4%BA%AC#%E8%A6%8B%E5%87%BA%E3%81%97')
    expect(() => new Response(null, { status: 303, headers: { location: jp } })).not.toThrow()

    // Already percent-encoded ASCII is not double-encoded
    expect(safeRedirect('/café/%20ok?a=1')).toBe('/caf%C3%A9/%20ok?a=1')
    // Lone surrogate falls back safely
    expect(safeRedirect('/\ud800', '/fallback')).toBe('/fallback')
  })

  it('normalizes IPv4-mapped IPv6 addresses in hex and expanded forms to their IPv4 address', () => {
    expect(rateLimitAddress('::ffff:c0a8:1')).toBe('192.168.0.1')
    expect(rateLimitAddress('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(rateLimitAddress('0:0:0:0:0:ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(rateLimitAddress('0:0:0:0:0:FFFF:C0A8:0001')).toBe('192.168.0.1')
    expect(rateLimitAddress('[::ffff:c0a8:1]:443')).toBe('192.168.0.1')
    expect(rateLimitAddress('::ffff:1.2.3.4')).toBe('1.2.3.4')
    // Pure IPv6 still uses /64
    expect(rateLimitAddress('::1')).toBe('0:0:0:0::/64')
    expect(rateLimitAddress('2001:0db8:0001:0002::5')).toBe('2001:db8:1:2::/64')
  })
})

describe('#173 route-cache 304 Vary, public/ MIME types, streamed HEAD Vary, and thrown Response in load()', () => {
  it('repeats Vary: Accept-Encoding on route-cache 304 Not Modified responses', async () => {
    const root = makeApp('prunelle-173-cache-304-vary-', {
      'src/routes/index.tsx': `
        export const cache = '1m'
        export default function Home() {
          return <main><h1>Cached Page</h1><p>{'hello '.repeat(80)}</p></main>
        }
      `,
    })

    const app = await testApp({ root })
    const first = await app.get('/', { 'accept-encoding': 'gzip' })
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(first.headers.get('vary')).toContain('Accept-Encoding')

    const second = await app.get('/', { 'if-none-match': etag!, 'accept-encoding': 'gzip' })
    expect(second.status).toBe(304)
    expect(second.headers.get('vary')).toContain('Accept-Encoding')
  })

  it('serves common public/ and static-dir file extensions with proper MIME types instead of application/octet-stream', async () => {
    const root = makeApp('prunelle-173-public-mime-', {
      'src/routes/index.tsx': 'export default function Home() { return <p>ok</p> }\n',
      'public/data.csv': 'a,b\n1,2\n',
      'public/cap.vtt': 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n',
      'public/song.mp3': 'fake-mp3',
      'public/sound.ogg': 'fake-ogg',
      'public/clip.m4a': 'fake-m4a',
      'public/archive.zip': 'fake-zip',
      'public/map.geojson': '{"type":"FeatureCollection","features":[]}',
    })

    const app = await testApp({ root })
    const expected: Record<string, string> = {
      '/data.csv': 'text/csv; charset=utf-8',
      '/cap.vtt': 'text/vtt; charset=utf-8',
      '/song.mp3': 'audio/mpeg',
      '/sound.ogg': 'audio/ogg',
      '/clip.m4a': 'audio/mp4',
      '/archive.zip': 'application/zip',
      '/map.geojson': 'application/geo+json; charset=utf-8',
    }
    for (const [path, mime] of Object.entries(expected)) {
      const res = await app.get(path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(mime)
    }

    // Static-dir server uses the exact same MIME table
    const staticApp = createStaticDirServer(join(root, 'public'), '/_pru', undefined, false, false)
    try {
      for (const [path, mime] of Object.entries(expected)) {
        const res = await staticApp.handle(new Request(`http://localhost${path}`))
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe(mime)
      }
    }
    finally {
      await staticApp.dispose?.()
    }
  })

  it('includes Vary: Accept-Encoding on HEAD requests to streamed <Suspense> pages', async () => {
    const root = makeApp('prunelle-173-stream-head-vary-', {
      'src/routes/index.tsx': `
        import { Suspense } from 'prunelle'
        async function Slow() {
          await Bun.sleep(5)
          return <p>done</p>
        }
        export default function Page() {
          return <main><Suspense fallback={<p>wait</p>}><Slow /></Suspense></main>
        }
      `,
    })

    const app = await testApp({ root })
    const getRes = await app.get('/', { 'accept-encoding': 'gzip' })
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('vary')).toContain('Accept-Encoding')

    const headRes = await app.fetch('/', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('vary')).toContain('Accept-Encoding')
    expect(await headRes.text()).toBe('')
  })

  it('reports a clear error telling the developer to return a Response instead of throwing it from load()', async () => {
    expect(errorDetail(new Response('gone', { status: 410 }))).toContain('return')
    expect(errorDetail(new Response('gone', { status: 410 }))).not.toContain('[object Response]')

    const root = makeApp('prunelle-173-throw-response-', {
      'src/routes/items/[id].tsx': `
        export async function load() {
          throw new Response('gone', { status: 410 })
        }
        export default function Item() { return <p>item</p> }
      `,
      'src/routes/static-throw.tsx': `
        export async function load() {
          throw new Response('gone', { status: 410 })
        }
        export default function StaticThrow() { return <p>x</p> }
      `,
    })

    const reported: string[] = []
    const app = await testApp({
      root,
      dev: true,
      onError: info => reported.push(info.error instanceof Error ? info.error.message : String(info.error)),
    })

    const dynRes = await app.get('/items/42')
    expect(dynRes.status).toBe(500)
    const dynText = await dynRes.text()
    expect(dynText).toContain('410')
    expect(dynText).toContain('return')
    expect(dynText).not.toContain('[object Response]')

    const staticRes = await app.get('/static-throw')
    expect(staticRes.status).toBe(500)
    const staticText = await staticRes.text()
    expect(staticText).toContain('410')
    expect(staticText).toContain('return')
    expect(staticText).not.toContain('[object Response]')

    expect(reported.every(m => m.includes('return') && !m.includes('[object Response]'))).toBe(true)
  })
})
