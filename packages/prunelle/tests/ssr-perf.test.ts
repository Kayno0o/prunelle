import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { compileSsr } from '../src/compiler/index'
import { createContext, useContext } from '../src/context'
import { nameSeed, signal } from '../src/reactivity/index'
import { CompressionCache, compressedHtmlResponse, withVaryAcceptEncoding } from '../src/server/compress'
import { CookieStore } from '../src/server/cookies'
import { createServer } from '../src/server/index'
import { createRenderContext, hasRenderedRegions, Head, runWithRenderContext, Suspense } from '../src/ssr/context'
import { esc, escAttr, raw, recordRenderedIsland, ssrChild, ssrIslandStatic } from '../src/ssr/index'
import { KEEP_SCROLL_SCRIPT } from '../src/ssr/navigation'
import { Region } from '../src/ssr/region'

function makeApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

describe('SSR & server hot-path optimizations', () => {
  it('compiles SSR loops to single-arg array pushes joined once with local row accumulators for nested loops', () => {
    const code = compileSsr('Grid.tsx', 'export function Grid({ rows }) { return <ul>{rows.map(r => <li><span>{r.name}</span><ul>{r.tags.map(t => <li>{t}</li>)}</ul></li>)}</ul> }').code
    expect(code).toContain('let _s1 = `<li><span>${__esc(r.name)}</span><ul>`;')
    expect(code).toContain('_s1 += `<li>${__esc(t)}</li>`;')
    expect(code).toContain('_o0.push(_s1);')
    expect(code).toContain('return _o0.join("");')
  })

  it('escapes text, attributes, and children consistently via direct escText/escAttr/ssrChild paths', () => {
    expect(esc('a & <b> "c"')).toBe('a &amp; &lt;b&gt; &quot;c&quot;')
    expect(esc(42)).toBe('42')
    expect(esc(null)).toBe('')
    expect(esc(false)).toBe('')
    expect(esc(raw('<b>ok</b>'))).toBe('<b>ok</b>')
    expect(esc(['x', '<y>', 1, null])).toBe('x&lt;y&gt;1')

    expect(escAttr('plain')).toBe('plain')
    expect(escAttr('a"b&<c>')).toBe('a&quot;b&amp;&lt;c&gt;')
    expect(escAttr(123)).toBe('123')

    expect(ssrChild('hello <world>')).toBe('hello &lt;world&gt;')
    expect(ssrChild(99)).toBe('99')
    expect(ssrChild(raw('<i>hi</i>'))).toBe('<i>hi</i>')
    expect(ssrChild(['a', '&', raw('<em>b</em>')])).toBe('a&amp;<em>b</em>')
  })

  it('isolates lazy RenderContext fields across requests without mutating shared empty sentinels', async () => {
    const ctx1 = createRenderContext()
    const ctx2 = createRenderContext()

    expect(hasRenderedRegions(ctx1)).toBe(false)
    expect(ctx1.headParts).toEqual([])
    expect(ctx1.pending).toEqual([])
    expect(ctx1.renderedIslands.size).toBe(0)

    runWithRenderContext(ctx1, () => {
      Head({ children: raw('<title>One</title><meta name="description" content="a">') })
      Suspense({ fallback: 'loading', children: Promise.resolve('done') })
      Region({ name: 'panel', children: 'body' })
      recordRenderedIsland('/_pru/a.js', 'load')
    })

    expect(ctx1.title).toBe('<title>One</title>')
    expect(ctx1.headParts).toEqual(['<meta name="description" content="a">'])
    expect(ctx1.pending).toHaveLength(1)
    expect(hasRenderedRegions(ctx1)).toBe(true)
    expect(ctx1.regionNames.has('panel')).toBe(true)
    expect(ctx1.renderedIslands.get('/_pru/a.js')).toBe(true)

    // Second request sees pristine empty state
    expect(ctx2.title).toBeUndefined()
    expect(ctx2.headParts).toEqual([])
    expect(ctx2.pending).toEqual([])
    expect(hasRenderedRegions(ctx2)).toBe(false)
    expect(ctx2.renderedIslands.size).toBe(0)
    await Promise.all(ctx1.pending.map(p => p.settled))
  })

  it('skips island scope allocation when no outer context exists, and still rejects outer context reads inside islands', () => {
    const Theme = createContext('light')

    const ctxPlain = createRenderContext()
    const plain = runWithRenderContext(ctxPlain, () =>
      ssrIslandStatic('/_pru/c.js', '<pru-island c="/_pru/c.js">', () => useContext(Theme), 'load', 'Card'),
    )
    expect(plain).toBe('<pru-island c="/_pru/c.js">light</pru-island>')
    expect(ctxPlain.seeds).toBeUndefined()

    const ctxProvided = createRenderContext()
    expect(() =>
      runWithRenderContext(ctxProvided, () =>
        Theme.Provider({
          value: 'dark',
          get children() {
            return raw(ssrIslandStatic('/_pru/c.js', '<pru-island c="/_pru/c.js">', () => useContext(Theme), 'load', 'Card'))
          },
        }),
      ),
    ).toThrow(/prunelle: <Card> reads a context provided outside the island/)
  })

  it('keeps island seeds lazy until a shared signal is written, then seeds and rolls back cleanly', () => {
    const shared = signal(10)
    nameSeed(shared, 's1', 'test.ts#shared')

    const cleanCtx = createRenderContext()
    runWithRenderContext(cleanCtx, () =>
      ssrIslandStatic('/_pru/a.js', '<pru-island c="/_pru/a.js">', () => String(shared.value), 'load', 'Reader'),
    )
    expect(cleanCtx.seeds).toBeUndefined()
    expect(shared.value).toBe(10)

    const writeCtx = createRenderContext()
    const html = runWithRenderContext(writeCtx, () =>
      ssrIslandStatic('/_pru/b.js', '<pru-island c="/_pru/b.js">', () => {
        shared.value = 42
        return String(shared.value)
      }, 'load', 'Writer'),
    )
    expect(html).toContain('42')
    expect(html).toContain(' s="[[&quot;s1&quot;,[],42]]"')
    expect(writeCtx.seeds?.out).toEqual([['s1', [], 42]])
    // Rolled back for subsequent requests
    expect(shared.value).toBe(10)
  })

  it('keeps CookieStore.#headers lazy until a cookie is set or deleted', () => {
    const store = new CookieStore('a=1; b=2')
    expect(store.get('a')).toBe('1')
    expect(store.hasChanges).toBe(false)
    const h1 = new Headers()
    store.applyTo(h1)
    expect(h1.getSetCookie()).toEqual([])

    store.set('c', '3', { category: 'essential' })
    expect(store.hasChanges).toBe(true)
    const h2 = new Headers()
    store.applyTo(h2)
    expect(h2.getSetCookie()).toHaveLength(1)
    expect(h2.getSetCookie()[0]).toContain('c=3')
  })

  it('merges requestId, serverTiming, and premerged Vary directly in compressedHtmlResponse without mutating baseHeaders', async () => {
    const cache = new CompressionCache()
    const base = withVaryAcceptEncoding({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private' })
    const snapshot = { ...base }
    const html = `<p>${'hello world '.repeat(40)}</p>`

    const plain = compressedHtmlResponse(html, 200, base, new Request('http://localhost/'), cache, true, {
      varyPremerged: true,
      skipMarkHandled: true,
      requestId: 'req-1',
      serverTiming: 'render;dur=0.10',
    })
    expect(plain.headers.get('x-request-id')).toBe('req-1')
    expect(plain.headers.get('server-timing')).toBe('render;dur=0.10')
    expect(plain.headers.get('vary')).toBe('Accept-Encoding')
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await plain.text()).toBe(html)

    const zstd = compressedHtmlResponse(html, 200, base, new Request('http://localhost/', { headers: { 'accept-encoding': 'zstd' } }), cache, true, {
      varyPremerged: true,
      skipMarkHandled: true,
      requestId: 'req-2',
    })
    expect(zstd.headers.get('x-request-id')).toBe('req-2')
    expect(zstd.headers.get('server-timing')).toBeNull()
    expect(zstd.headers.get('content-encoding')).toBe('zstd')
    expect(zstd.headers.get('vary')).toBe('Accept-Encoding')
    expect(new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await zstd.arrayBuffer())))).toBe(html)
    expect(base).toEqual(snapshot)
  })

  it('marks usesKeepScroll and usesRequestScope in build manifest and serves fast static routes correctly', async () => {
    const dir = makeApp('prunelle-ssr-perf-', {
      'src/routes/index.tsx': `
export default function Home() {
  return <main><h1>Fast</h1></main>
}
`,
      'src/routes/scroll.tsx': `
export default function Scroll() {
  return <main><ul data-pru-keep-scroll="list"><li>row</li></ul></main>
}
`,
      'src/routes/req.tsx': `
import { action } from 'prunelle/server'
export const ping = action(async (ctx) => ctx.url.pathname)
export default async function Req() {
  const res = await ping()
  return <main><p>{res.ok ? res.data : 'fail'}</p></main>
}
`,
      'src/routes/raw.tsx': `
export default function RawPage() {
  return <main innerHTML={'<div data-pru-keep-scroll="raw">ok</div>'} />
}
`,
    })
    try {
      const manifest = await build({ root: dir })
      const byPath = new Map(manifest.routes.map(r => [r.path, r]))
      expect(byPath.get('/')?.usesKeepScroll).toBe(false)
      expect(byPath.get('/')?.usesRequestScope).toBe(false)
      expect(byPath.get('/scroll')?.usesKeepScroll).toBeUndefined()
      expect(byPath.get('/raw')?.usesKeepScroll).toBeUndefined()
      expect(byPath.get('/req')?.usesRequestScope).toBeUndefined()

      const app = await createServer({ root: dir })
      try {
        const homeRes = await app.handle(new Request('http://localhost/'))
        expect(homeRes.status).toBe(200)
        expect(homeRes.headers.get('x-request-id')).toBeTruthy()
        const homeHtml = await homeRes.text()
        expect(homeHtml).toContain('<h1>Fast</h1>')
        expect(homeHtml).not.toContain(KEEP_SCROLL_SCRIPT)

        const scrollHtml = await (await app.handle(new Request('http://localhost/scroll'))).text()
        expect(scrollHtml).toContain(KEEP_SCROLL_SCRIPT)

        const rawHtml = await (await app.handle(new Request('http://localhost/raw'))).text()
        expect(rawHtml).toContain(KEEP_SCROLL_SCRIPT)

        const reqHtml = await (await app.handle(new Request('http://localhost/req'))).text()
        expect(reqHtml).toContain('<p>/req</p>')
      }
      finally {
        await app.dispose?.()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ssrHead keeps innermost <title>, deduplicates outer layout meta/canonical tags, and preserves same-block tags', async () => {
    const { ssrHead } = await import('../src/ssr/index')
    const { createRenderContext, runWithRenderContext } = await import('../src/ssr/context')
    const rctx = createRenderContext()
    runWithRenderContext(rctx, () => {
      // Inner page runs first
      ssrHead('<title>Inner</title>', [
        'meta:description', '<meta name="description" content="inner">',
        'meta:og:image', '<meta property="og:image" content="a.png">',
        'meta:og:image', '<meta property="og:image" content="b.png">',
        'link:canonical', '<link rel="canonical" href="https://example.com/inner">',
      ])
      // Outer layout runs second
      ssrHead('<title>Outer</title>', [
        'meta:description', '<meta name="description" content="outer">',
        'link:canonical', '<link rel="canonical" href="https://example.com/outer">',
        '', '<meta name="robots" content="index">',
      ])
    })
    expect(rctx.title).toBe('<title>Inner</title>')
    const joined = rctx.headParts.join('')
    expect(joined).toContain('content="inner"')
    expect(joined).not.toContain('content="outer"')
    expect(joined).toContain('a.png')
    expect(joined).toContain('b.png')
    expect(joined).toContain('/inner')
    expect(joined).not.toContain('/outer')
    expect(joined).toContain('name="robots"')
  })
})
