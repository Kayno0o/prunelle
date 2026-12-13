// Regression tests for Issue #66 (runtime lifecycle, caching, streaming, compression, swap, HTTP polish)
// and Issue #64 (`requires()` enforcement on production `--static` builds).

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { i18n } from '../../plugin-i18n/src/index'
import { build } from '../src/build/index'
import { definePlugin } from '../src/plugins/index'
import { CompressionCache, compressedHtmlStream, maybeCompressResponse } from '../src/server/compress'
import { normalizeConsentConfig } from '../src/server/consent'
import { enforceRequestBodyLimit, makeRequestContext } from '../src/server/http'
import { createServer, createServerFromEmbedded } from '../src/server/index'
import { buildRouteCacheSpec, RouteCache, routeCacheKey } from '../src/server/route-cache'
import { startServer } from '../src/server/start'
import { STREAM_TAIL_MARK, streamDocument } from '../src/server/stream'
import { createRenderContext, recordInlineStyle, runWithRenderContext, Suspense } from '../src/ssr/context'
import { raw, ssrChild } from '../src/ssr/index'
import { finishRegion, Region } from '../src/ssr/region'
import { testApp } from '../src/test/index'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const tempDirs: string[] = []

function makeApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(REPO_ROOT, 'packages/prunelle'), join(dir, 'node_modules/prunelle'), 'dir')
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('#66 — 1. RouteCache: SWR middleware, host keys, singleflight, failure backoff, post-middleware cookies', () => {
  it('runs plugin and route middlewares when a stale gated route refreshes, so ctx.locals is preserved', async () => {
    const dir = makeApp('prunelle-66-swr-mw-', {
      'src/counter.ts': 'export let n = 0\nexport function bump() { return ++n }\n',
      'src/routes/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const mw: Middleware = (ctx, next) => {',
        '  ;(ctx.locals as Record<string, string>).dirTag = \'from-dir-mw\'',
        '  return next()',
        '}',
        'export default mw',
      ].join('\n'),
      'src/routes/index.tsx': [
        'import { bump } from \'../counter\'',
        'export const cache = { maxAge: \'50ms\', staleWhileRevalidate: \'500ms\' }',
        'export default function Home() {',
        '  return <main>Render #{bump()}</main>',
        '}',
      ].join('\n'),
    })

    const plugin = definePlugin({
      name: 'tenant-mw',
      server(api) {
        api.use((ctx, next) => {
          ;(ctx.locals as Record<string, string>).pluginTag = 'from-plugin-mw'
          return next()
        })
      },
      transformHtml(html, ctx) {
        const locals = ctx.locals as Record<string, string>
        return html.replace('</main>', `<span data-tags="${locals.pluginTag ?? 'MISSING'}:${locals.dirTag ?? 'MISSING'}"></span></main>`)
      },
    })

    await build({ root: dir, plugins: [plugin], minify: false })
    const app = await createServer({ root: dir, plugins: [plugin] })
    try {
      const first = await (await app.handle(new Request('http://tenant.test/'))).text()
      expect(first).toContain('Render #1')
      expect(first).toContain('data-tags="from-plugin-mw:from-dir-mw"')

      await Bun.sleep(70)
      // A route under _middleware.ts refreshes on the stale request that passed it, not in a background render (#394)
      const refreshed = await (await app.handle(new Request('http://tenant.test/'))).text()
      expect(refreshed).toContain('Render #2')
      expect(refreshed).toContain('data-tags="from-plugin-mw:from-dir-mw"')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('scopes cache keys by url.host to prevent cross-host cache poisoning', async () => {
    expect(routeCacheKey(new URL('https://a.example/p?x=1'))).toBe('a.example/p?x=1')
    expect(routeCacheKey(new URL('https://b.example/p?x=1'))).toBe('b.example/p?x=1')

    const dir = makeApp('prunelle-66-host-key-', {
      'src/routes/index.tsx': [
        'import type { PageProps } from \'prunelle/server\'',
        'export const cache = \'1h\'',
        'export default function Home({ url }: PageProps) {',
        '  return <main>Host: {url.host}</main>',
        '}',
      ].join('\n'),
    })

    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      const a = await (await app.handle(new Request('http://alpha.test/'))).text()
      const b = await (await app.handle(new Request('http://beta.test/'))).text()
      expect(a).toContain('Host: alpha.test')
      expect(b).toContain('Host: beta.test')

      const aHit = await app.handle(new Request('http://alpha.test/'))
      expect(aHit.headers.get('age')).toBe('0')
      expect(await aHit.text()).toContain('Host: alpha.test')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('deduplicates concurrent cold misses via singleflight and backs off on SWR failure', async () => {
    // 1. Unit test for SWR failure backoff cooldown
    const spec = buildRouteCacheSpec(50, 500)
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': spec.cacheControl }
    const cache = new RouteCache({ failureCooldownMs: 60_000 })
    cache.set('host/p', '<p>v1</p>', headers, spec, 1000)

    let attempts = 0
    const errs: unknown[] = []
    expect(cache.revalidate('host/p', async () => {
      attempts++
      throw new Error('upstream down')
    }, err => errs.push(err))).toBe(true)
    await Bun.sleep(10)
    expect(attempts).toBe(1)
    expect(errs.length).toBe(1)

    // Within cooldown: must NOT re-trigger. The times are passed in, so a slow runner cannot outlast the cooldown.
    expect(cache.revalidate('host/p', async () => { attempts++ }, err => errs.push(err), Date.now() + 59_000)).toBe(false)
    expect(attempts).toBe(1)

    // After cooldown expires: retries and succeeds
    expect(cache.revalidate('host/p', async () => { attempts++ }, err => errs.push(err), Date.now() + 60_001)).toBe(true)
    await Bun.sleep(10)
    expect(attempts).toBe(2)

    // 2. End-to-end singleflight deduplication on cold miss and expired entry
    const dir = makeApp('prunelle-66-singleflight-', {
      'src/counter.ts': 'export let loads = 0\nexport function bump() { return ++loads }\n',
      'src/routes/item.tsx': [
        'import { bump } from \'../counter\'',
        'export const cache = { maxAge: \'40ms\', staleWhileRevalidate: \'40ms\' }',
        'export async function load() {',
        '  const n = bump()',
        '  await Bun.sleep(35)',
        '  return { n }',
        '}',
        'export default function Item({ data }: { data: { n: number } }) {',
        '  return <main>Load #{data.n} {"pad ".repeat(80)}</main>',
        '}',
      ].join('\n'),
    })

    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      // 5 concurrent cold-miss requests (including HEAD and zstd) -> only 1 load()
      const responses = await Promise.all([
        app.handle(new Request('http://sf.test/item')),
        app.handle(new Request('http://sf.test/item', { headers: { 'accept-encoding': 'zstd' } })),
        app.handle(new Request('http://sf.test/item', { method: 'HEAD' })),
        app.handle(new Request('http://sf.test/item')),
        app.handle(new Request('http://sf.test/item')),
      ])
      expect(responses.every(r => r.status === 200)).toBe(true)
      const ids = new Set(responses.map(r => r.headers.get('x-request-id')))
      expect(ids.size).toBe(5)
      expect(await responses[0]!.text()).toContain('Load #1')
      expect(responses[1]!.headers.get('content-encoding')).toBe('zstd')
      const zstdText = new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await responses[1]!.arrayBuffer())))
      expect(zstdText).toContain('Load #1')
      expect(await responses[2]!.text()).toBe('')
      expect(await responses[3]!.text()).toContain('Load #1')
      expect(await responses[4]!.text()).toContain('Load #1')

      // Wait until fully expired (> 80ms) -> 3 concurrent expired misses -> still only 1 load() (#2)
      await Bun.sleep(100)
      const expired = await Promise.all([
        app.handle(new Request('http://sf.test/item')),
        app.handle(new Request('http://sf.test/item')),
        app.handle(new Request('http://sf.test/item')),
      ])
      for (const r of expired)
        expect(await r.text()).toContain('Load #2')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('replaces Cache-Control: public with private, no-store when a post-handler middleware sets a cookie', async () => {
    const dir = makeApp('prunelle-66-post-cookie-', {
      'src/routes/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const mw: Middleware = async (ctx, next) => {',
        '  const res = await next()',
        '  ctx.cookies.set(\'after\', \'1\')',
        '  return res',
        '}',
        'export default mw',
      ].join('\n'),
      'src/routes/index.tsx': [
        'export const cache = \'1h\'',
        'export default function Home() { return <main>Cached page</main> }',
      ].join('\n'),
    })

    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      const r1 = await app.handle(new Request('http://localhost/'))
      expect(r1.headers.getSetCookie().some(c => c.includes('after=1'))).toBe(true)
      expect(r1.headers.get('cache-control')).toBe('private, no-store')

      // Even on subsequent cache hit where post-middleware still sets a cookie, never emit public
      const r2 = await app.handle(new Request('http://localhost/'))
      expect(r2.headers.getSetCookie().some(c => c.includes('after=1'))).toBe(true)
      expect(r2.headers.get('cache-control')).toBe('private, no-store')
    }
    finally {
      await app.dispose?.()
    }
  })
})

describe('#66 — 2. Streaming <Suspense> & <Region>: chunk transforms, abort/HEAD guard, onError dedup, inline style warning', () => {
  it('applies plugin transformHtml (such as @prunellejs/i18n link rewriting) to resolved <Suspense> chunks', async () => {
    const dir = makeApp('prunelle-66-suspense-i18n-', {
      'src/routes/index.tsx': [
        'import { Suspense } from \'prunelle\'',
        'async function AsyncLinks() {',
        '  await Bun.sleep(10)',
        '  return <nav><a href="/about">About</a></nav>',
        '}',
        'export default function Home() {',
        '  return <main><a href="/top">Top</a><Suspense fallback={<p>wait</p>}><AsyncLinks /></Suspense></main>',
        '}',
      ].join('\n'),
    })

    const app = await testApp({
      root: dir,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })],
    })
    const res = await app.get('/fr')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('href="/fr/top"')
    expect(html).toContain('href="/fr/about"')
  })

  it('skips rendering late-resolving <Suspense> children on HEAD, client cancel, and timeout', async () => {
    // 1. Client cancel in streamDocument
    let lateRendered = false
    let resolveLate!: (val: unknown) => void
    const latePromise = new Promise((resolve) => { resolveLate = resolve })
    const lazyChild = {
      get __html() {
        lateRendered = true
        return '<p>LATE</p>'
      },
    }

    const rctxCancel = createRenderContext()
    const bodyCancel = runWithRenderContext(rctxCancel, () =>
      ssrChild(Suspense({ fallback: raw('<i>wait</i>'), children: latePromise as never })),
    )
    const stream = streamDocument(`<!DOCTYPE html><body>${bodyCancel}${STREAM_TAIL_MARK}</body></html>`, rctxCancel, 5000, () => {})
    const reader = stream.getReader()
    await reader.read() // opening shell
    await reader.cancel()
    resolveLate(lazyChild)
    await Bun.sleep(15)
    expect(rctxCancel.aborted).toBe(true)
    expect(lateRendered).toBe(false)

    // 2. Timeout in streamDocument
    let timeoutLateRendered = false
    let resolveTimeout!: (val: unknown) => void
    const timeoutPromise = new Promise((resolve) => { resolveTimeout = resolve })
    const lazyTimeoutChild = {
      get __html() {
        timeoutLateRendered = true
        return '<p>TOO-LATE</p>'
      },
    }
    const rctxTimeout = createRenderContext()
    const bodyTimeout = runWithRenderContext(rctxTimeout, () =>
      ssrChild(Suspense({ fallback: raw('<i>wait</i>'), error: raw('<p>timed-out</p>'), children: timeoutPromise as never })),
    )
    const timedStream = streamDocument(`<!DOCTYPE html><body>${bodyTimeout}${STREAM_TAIL_MARK}</body></html>`, rctxTimeout, 20, () => {})
    const timedHtml = await new Response(timedStream).text()
    expect(timedHtml).toContain('<p>timed-out</p>')
    resolveTimeout(lazyTimeoutChild)
    await Bun.sleep(15)
    expect(timeoutLateRendered).toBe(false)

    // 3. HEAD request on streamed route sets rctx.aborted and does not trigger unhandled rejection
    const dir = makeApp('prunelle-66-head-stream-', {
      'src/routes/index.tsx': [
        'import { Suspense } from \'prunelle\'',
        'async function Slow() {',
        '  await Bun.sleep(25)',
        '  ;(globalThis as { __headRendered?: number }).__headRendered = ((globalThis as { __headRendered?: number }).__headRendered ?? 0) + 1',
        '  return <p>slow</p>',
        '}',
        'async function SlowFail() {',
        '  await Bun.sleep(15)',
        '  throw new Error(\'head-rejected\')',
        '}',
        'export default function Home() {',
        '  return <main><Suspense fallback={<i>w</i>}><Slow /></Suspense><Suspense fallback={<i>w2</i>}><SlowFail /></Suspense></main>',
        '}',
      ].join('\n'),
    })
    const errors: unknown[] = []
    const app = await testApp({ root: dir, onError: info => errors.push(info.error) })
    const headRes = await app.fetch('/?h=1', { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')
    await Bun.sleep(50)
    // Neither onError nor unhandled rejection fired for the discarded HEAD stream
    expect(errors).toEqual([])
  })

  it('deduplicates onError in finishRegion when a chunk fails during awaitRegionDiscovery', async () => {
    const rctx = createRenderContext('target')
    runWithRenderContext(rctx, () => {
      // Chunk 0 fails during awaitRegionDiscovery; chunk 1 later renders <Region name="target">
      // containing chunk 0's placeholder so finishRegion encounters the same failed chunk again.
      const failingChunk = Bun.sleep(5).then(() => {
        throw new Error('inner-once')
      })
      const outer = Bun.sleep(20).then(() =>
        Region({
          name: 'target',
          children: raw('<pru-s id="k-s-0"><i>wait</i></pru-s>'),
        }),
      )
      ssrChild([
        Suspense({
          fallback: raw('<i>wait</i>'),
          error: () => raw('<p>err-fallback</p>'),
          children: failingChunk,
        }),
        Suspense({ fallback: raw('<i>outer</i>'), children: outer }),
      ])
    })

    const reported: string[] = []
    const html = await finishRegion(rctx, {
      streamTimeout: 500,
      onError: err => reported.push((err as Error).message),
    })
    expect(html).toBe('<p>err-fallback</p>')
    expect(reported).toEqual(['inner-once'])
    expect(rctx.aborted).toBe(true)
  })

  it('warns once when a new inline <style> is recorded after streaming headers were flushed', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const rctx = createRenderContext()
      rctx.headersFlushed = true
      runWithRenderContext(rctx, () => {
        recordInlineStyle('.late { color: red }')
        recordInlineStyle('.late2 { color: blue }')
      })
      const matches = warn.mock.calls.filter(c => String(c[0]).includes('inline <style>'))
      expect(matches).toHaveLength(1)
    }
    finally {
      warn.mockRestore()
    }
  })
})

describe('#66 — 3. Compression: gzipFlushed cancel safety and Content-Length buffering cap', () => {
  it('handles early cancel and source error on gzip-compressed HTML stream without throwing or deadlocking', async () => {
    const cache = new CompressionCache()
    const encoder = new TextEncoder()
    let pushChunk!: (text: string) => void
    let closeSource!: () => void
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = text => controller.enqueue(encoder.encode(text))
        closeSource = () => controller.close()
        controller.enqueue(encoder.encode(`<!DOCTYPE html><body>${'initial '.repeat(60)}`))
      },
    })

    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } })
    const res = await compressedHtmlStream(source, 200, { 'content-type': 'text/html; charset=utf-8' }, req, cache)
    expect(res.headers.get('content-encoding')).toBe('gzip')

    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    // Cancel mid-stream — must not throw or hang
    await reader.cancel('client disconnected')
    expect(pushChunk).toBeDefined()
    expect(closeSource).toBeDefined()

    // Also test stream that errors cleanly while gzipFlushed is pulling
    const failingSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`<!DOCTYPE html><body>${'chunk '.repeat(60)}`))
      },
      pull(controller) {
        controller.error(new Error('upstream stream failed'))
      },
    })
    const errRes = await compressedHtmlStream(failingSource, 200, { 'content-type': 'text/html; charset=utf-8' }, req, cache)
    await expect(errRes.arrayBuffer()).rejects.toThrow('upstream stream failed')
  })

  it('enforces the 4 MiB cap when Content-Length is present instead of buffering large bodies in memory', async () => {
    const cache = new CompressionCache()
    const fiveMb = 5 * 1024 * 1024
    let pulls = 0
    const largeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new Uint8Array(1024))
        if (pulls >= 2)
          controller.close()
      },
    }, { highWaterMark: 0 })

    const req = new Request('http://localhost/export.json', { headers: { 'accept-encoding': 'zstd, gzip' } })
    const res = new Response(largeStream, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(fiveMb),
      },
    })

    const out = await maybeCompressResponse(res, req, cache)
    // Must pass straight through without eagerly buffering the stream
    expect(out.headers.get('content-encoding')).toBeNull()
    expect(out.headers.get('vary')).toContain('Accept-Encoding')
    expect(pulls).toBe(0)
    await out.body?.cancel()

    // Large HTML with Content-Length > 4 MiB stream-compresses instead of eager arrayBuffer()
    let htmlPulls = 0
    const largeHtmlStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        htmlPulls++
        controller.enqueue(new TextEncoder().encode('<p>hello</p>'))
        controller.close()
      },
    }, { highWaterMark: 0 })
    const htmlRes = new Response(largeHtmlStream, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(fiveMb),
      },
    })
    const outHtml = await maybeCompressResponse(htmlRes, req, cache)
    expect(outHtml.headers.get('content-encoding')).toBe('zstd')
    expect(htmlPulls).toBe(0)
    await outHtml.body?.cancel()
  })
})

describe('#66 & #64 — 4. Server swap, startup plugin failure cleanup, and --static requires() enforcement', () => {
  it('cleans up rateLimits and earlier plugins onShutdown hooks when a later plugin throws during server() startup', async () => {
    const dir = makeApp('prunelle-66-init-cleanup-', {
      'src/routes/index.tsx': 'export default function Home() { return <p>ok</p> }\n',
    })
    await build({ root: dir, minify: false })

    const events: string[] = []
    const p1 = definePlugin({
      name: 'first',
      server(api) {
        api.rateLimiter({ max: 10, windowMs: 1000 })
        api.onShutdown(() => {
          events.push('first-shutdown')
        })
      },
    })
    const p2 = definePlugin({
      name: 'second',
      server(api) {
        api.onShutdown(() => {
          events.push('second-shutdown')
        })
        throw new Error('plugin-2-init-boom')
      },
    })
    const p3 = definePlugin({
      name: 'third',
      server() {
        events.push('third-should-not-run')
      },
    })

    await expect(createServer({ root: dir, plugins: [p1, p2, p3] })).rejects.toThrow('plugin-2-init-boom')
    expect(events).toEqual(['first-shutdown', 'second-shutdown'])
  })

  it('enforces plugin requires() on production --static config while warning outside production (#64)', async () => {
    const plugin = definePlugin({
      name: 'needs-site',
      requires: ctx => (ctx.site ? [] : ['set site in prunelle.config.ts']),
    })
    const baseConfig = {
      manifest: {
        runtimeScript: undefined,
        styles: [],
        routes: [],
        actions: [],
        islands: {},
        assets: [],
        publicFiles: [],
      },
      modules: {},
      assets: {},
      plugins: [plugin],
    }

    // Production --static enforces requires() and throws
    await expect(createServerFromEmbedded({
      ...baseConfig,
      prerender: true,
      static: true,
      nodeEnv: 'production',
    })).rejects.toThrow('needs-site: set site in prunelle.config.ts')

    // Non-production --static warns and succeeds
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const testStatic = await createServerFromEmbedded({
        ...baseConfig,
        prerender: true,
        static: true,
        nodeEnv: 'test',
      })
      await testStatic.dispose?.()
      expect(warn.mock.calls.some(c => String(c[0]).includes('needs-site: set site in prunelle.config.ts'))).toBe(true)
    }
    finally {
      warn.mockRestore()
    }

    // Non-static prerender skips requires() even when nodeEnv is production
    const nonStaticPrerender = await createServerFromEmbedded({
      ...baseConfig,
      prerender: true,
      nodeEnv: 'production',
    })
    await nonStaticPrerender.dispose?.()
  })

  it('disposes cleanly on startServer().app.dispose() without leaking pending swap timers or hanging held requests', async () => {
    const dir = makeApp('prunelle-66-start-dispose-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>v1</h1> }\n',
    })
    const shutdownLog = join(dir, 'shutdown.log')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { appendFileSync } from 'node:fs'
      export default {
        plugins: [{
          name: 'track-dispose',
          server(api: { onShutdown: (fn: () => void) => void }) {
            api.onShutdown(() => appendFileSync(${JSON.stringify(shutdownLog)}, 'disposed\\n'))
          },
        }],
      }
    `)
    await build({ root: dir, minify: false })

    const { app, server } = await startServer({ root: dir, port: 0, hostname: '127.0.0.1' })
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('<h1>v1</h1>')

      // Trigger a swap (deleting dist/ starts the SWAP_TIMEOUT_MS hold timer), then dispose immediately
      rmSync(join(dir, 'dist'), { recursive: true, force: true })
      await Bun.sleep(30)
      await app.dispose?.()
      await server.stop(true)
    }
    finally {
      await server.stop(true)
    }
    expect(readFileSync(shutdownLog, 'utf8')).toBe('disposed\n')
  })

  it('sends the security headers on the 503 a request gets when the server is disposed mid-swap', async () => {
    const dir = makeApp('prunelle-start-503-headers-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>v1</h1> }\n',
    })
    await build({ root: dir, minify: false })
    const { app, server } = await startServer({ root: dir, port: 0, hostname: '127.0.0.1' })
    try {
      const normal = await fetch(`http://127.0.0.1:${server.port}/`)
      rmSync(join(dir, 'dist'), { recursive: true, force: true })
      await Bun.sleep(30)
      const held = fetch(`http://127.0.0.1:${server.port}/`)
      await Bun.sleep(30)
      await app.dispose?.()
      const res = await held
      expect(res.status).toBe(503)
      for (const name of ['x-content-type-options', 'x-frame-options', 'cross-origin-opener-policy', 'cross-origin-resource-policy', 'permissions-policy', 'referrer-policy'])
        expect([name, res.headers.get(name)]).toEqual([name, normal.headers.get(name)])
      expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    }
    finally {
      await server.stop(true)
    }
  })

  it('disposes v1 even when a second swap lands while v2 is still loading (again === true)', async () => {
    const dir = makeApp('prunelle-66-rapid-swap-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>v1</h1> }\n',
    })
    const shutdownLog = join(dir, 'rapid-shutdown.log')
    const writeVersion = (ver: string, delayMs: number): void => {
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <h1>${ver}</h1> }\n`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
        import { appendFileSync } from 'node:fs'
        export default {
          plugins: [{
            name: 'track-${ver}',
            async server(api: { onShutdown: (fn: () => void) => void }) {
              if (${delayMs} > 0)
                await Bun.sleep(${delayMs})
              api.onShutdown(() => appendFileSync(${JSON.stringify(shutdownLog)}, '${ver}\\n'))
            },
          }],
        }
      `)
    }

    // Prebuild v2 (slow init so v3 lands during its load) and v3 into side folders, then v1 into dist/
    writeVersion('v2', 120)
    await build({ root: dir, outDir: 'stage-v2', minify: false })
    writeVersion('v3', 0)
    await build({ root: dir, outDir: 'stage-v3', minify: false })
    writeVersion('v1', 0)
    await build({ root: dir, outDir: 'dist', minify: false })

    const { app, server } = await startServer({ root: dir, port: 0, hostname: '127.0.0.1' })
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toContain('<h1>v1</h1>')

      // Swap v2 in (triggers swapIn loading v2 for 120ms)
      renameSync(join(dir, 'dist'), join(dir, 'old-v1'))
      renameSync(join(dir, 'stage-v2'), join(dir, 'dist'))
      await Bun.sleep(30)
      // While v2 is still loading, swap v3 in (sets again = true!)
      renameSync(join(dir, 'dist'), join(dir, 'old-v2'))
      renameSync(join(dir, 'stage-v3'), join(dir, 'dist'))

      const deadline = Date.now() + 5000
      while (!(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).includes('<h1>v3</h1>')) {
        if (Date.now() > deadline)
          throw new Error('never served v3')
        await Bun.sleep(20)
      }
      await Bun.sleep(50)
      await app.dispose?.()
      await server.stop(true)
    }
    finally {
      await server.stop(true)
    }

    const disposed = readFileSync(shutdownLog, 'utf8').trim().split('\n')
    expect(disposed).toContain('v1')
    expect(disposed).toContain('v2')
    expect(disposed).toContain('v3')
  })

  it('forwards disableTimeout through app.handle() for SSE/streaming responses', async () => {
    const dir = makeApp('prunelle-66-disable-timeout-', {
      'src/routes/sse.ts': [
        'export function GET() {',
        '  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(\'data: hi\\n\\n\')); c.close() } })',
        '  return new Response(stream, { headers: { \'content-type\': \'text/event-stream\' } })',
        '}',
      ].join('\n'),
    })
    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      let disabled = false
      const res = await app.handle(new Request('http://localhost/sse'), undefined, () => { disabled = true })
      expect(res.status).toBe(200)
      expect(disabled).toBe(true)
      expect(await res.text()).toBe('data: hi\n\n')
    }
    finally {
      await app.dispose?.()
    }
  })
})

describe('#66 — 5. HTTP & error handling polish: aborted upload, single-chunk body, HEAD errors, consent invalidation', () => {
  it('handles aborted client upload streams cleanly with 400 without triggering 500 notifyError, and handles single-chunk bodies', async () => {
    // 1. Unit test enforceRequestBodyLimit on aborted stream
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('ECONNRESET'))
      },
    })
    const abortedRes = await enforceRequestBodyLimit(new Request('http://localhost/upload', { method: 'POST', body: brokenStream }), 1024)
    expect(abortedRes).toEqual({ ok: false, aborted: true })

    // 2. Single-chunk body passes through cleanly
    const singleBuf = new TextEncoder().encode('hello single chunk')
    const singleStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(singleBuf)
        controller.close()
      },
    })
    const okRes = await enforceRequestBodyLimit(new Request('http://localhost/upload', { method: 'POST', body: singleStream }), 1024)
    expect(okRes.ok).toBe(true)
    if (okRes.ok)
      expect(await okRes.request.text()).toBe('hello single chunk')

    // 3. End-to-end: aborted POST body to API route returns 400 without firing onError
    const dir = makeApp('prunelle-66-aborted-post-', {
      'src/routes/api/upload.ts': [
        'export const csrf = false',
        'export async function POST({ request }: { request: Request }) {',
        '  return Response.json({ text: await request.text() })',
        '}',
      ].join('\n'),
    })
    const errors: unknown[] = []
    const app = await testApp({ root: dir, onError: info => errors.push(info.error) })
    const abortedPost = await app.fetch('/api/upload', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error('client aborted'))
        },
      }),
    })
    expect(abortedPost.status).toBe(400)
    expect(await abortedPost.json()).toEqual({ ok: false, status: 400, error: 'Bad Request' })
    expect(errors).toEqual([])
  })

  it('strips response bodies on HEAD requests for 404, 500, and ctx.deny() responses', async () => {
    const dir = makeApp('prunelle-66-head-errors-', {
      'src/routes/_404.tsx': 'export default function NotFound() { return <h1>Missing</h1> }\n',
      'src/routes/_error.tsx': 'export default function Err() { return <h1>Broken</h1> }\n',
      'src/routes/crash.tsx': 'export default function Crash() { throw new Error(\'boom\') }\n',
      'src/routes/denied.tsx': [
        'import type { RequestContext } from \'prunelle/server\'',
        'export function load(ctx: RequestContext) { return ctx.deny(403, \'Forbidden\') }',
        'export default function Denied() { return <p>no</p> }',
      ].join('\n'),
    })
    const app = await testApp({ root: dir, onError: () => {} })

    const head404 = await app.fetch('/missing-page', { method: 'HEAD' })
    expect(head404.status).toBe(404)
    expect(await head404.text()).toBe('')

    const head500 = await app.fetch('/crash', { method: 'HEAD' })
    expect(head500.status).toBe(500)
    expect(await head500.text()).toBe('')

    const head500Json = await app.fetch('/crash', { method: 'HEAD', headers: { accept: 'application/json' } })
    expect(head500Json.status).toBe(500)
    expect(await head500Json.text()).toBe('')

    const headDeny = await app.fetch('/denied', { method: 'HEAD', headers: { accept: 'text/html' } })
    expect(headDeny.status).toBe(403)
    expect(await headDeny.text()).toBe('')

    // Also verify plain fallbacks (app without _404/_error)
    const plainDir = makeApp('prunelle-66-head-plain-', {
      'src/routes/crash.tsx': 'export default function Crash() { throw new Error(\'boom\') }\n',
      'src/routes/denied.tsx': [
        'import type { RequestContext } from \'prunelle/server\'',
        'export function load(ctx: RequestContext) { return ctx.deny(403, \'Forbidden\') }',
        'export default function Denied() { return <p>no</p> }',
      ].join('\n'),
    })
    const plainApp = await testApp({ root: plainDir, onError: () => {} })
    expect((await plainApp.fetch('/nope', { method: 'HEAD' })).status).toBe(404)
    expect(await (await plainApp.fetch('/nope', { method: 'HEAD' })).text()).toBe('')
    expect((await plainApp.fetch('/crash', { method: 'HEAD' })).status).toBe(500)
    expect(await (await plainApp.fetch('/crash', { method: 'HEAD' })).text()).toBe('')
    expect((await plainApp.fetch('/denied', { method: 'HEAD', headers: { accept: 'text/html' } })).status).toBe(403)
    expect(await (await plainApp.fetch('/denied', { method: 'HEAD', headers: { accept: 'text/html' } })).text()).toBe('')
  })

  it('invalidates memoized ctx.consent immediately when ctx.cookies.set or delete mutates the consent cookie', () => {
    const consent = normalizeConsentConfig({ categories: ['analytics', 'marketing'] })!
    const { ctx } = makeRequestContext(new Request('http://localhost/'), {}, { consent })

    expect(ctx.consent.decided).toBe(false)
    expect(ctx.consent.has('analytics')).toBe(false)

    // Analytics cookie is blocked before consent
    ctx.cookies.set('ga', 'blocked', { category: 'analytics' })
    expect(ctx.cookies.get('ga')).toBeUndefined()

    // Mutating the consent cookie immediately invalidates cachedConsent
    ctx.cookies.set(consent.cookieName, 'v1:analytics', { category: 'essential' })
    expect(ctx.consent.decided).toBe(true)
    expect(ctx.consent.has('analytics')).toBe(true)
    expect(ctx.consent.has('marketing')).toBe(false)

    // Analytics cookie is now allowed in the same request
    ctx.cookies.set('ga', 'allowed', { category: 'analytics' })
    expect(ctx.cookies.get('ga')).toBe('allowed')

    // Deleting the consent cookie invalidates cachedConsent again
    ctx.cookies.delete(consent.cookieName)
    expect(ctx.consent.decided).toBe(false)
    expect(ctx.consent.has('analytics')).toBe(false)
  })
})
