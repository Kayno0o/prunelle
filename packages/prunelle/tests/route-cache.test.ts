// Tests for Issue #6: `export const cache`, bounded SWR route cache, static cacheability inspection,
// `autoPrerender` / `--auto-prerender`, and private-read validation on cached routes.

import type { InspectReport } from '../src/cli/inspect'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Window } from 'happy-dom'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { formatInspectReport, inspectProject } from '../src/cli/inspect'
import { applyInvalidates } from '../src/dom/invalidate'
import { ACTION_ERROR_COOKIE, action } from '../src/server/action'
import { CompressionCache } from '../src/server/compress'
import { makeRequestContext } from '../src/server/http'
import { createServer, createServerFromEmbedded, definePlugin } from '../src/server/index'
import { cacheTargetMatcher } from '../src/server/cache-invalidation'
import { buildRouteCacheSpec, formatCacheSpec, markUrlDerivedLocals, parseCacheDuration, RouteCache, routeCacheKey, routeCacheKeyFromUrl, trackPrivateReads } from '../src/server/route-cache'
import { SQLITE_POLL_MS } from '../src/server/shared-store'
import { raw } from '../src/ssr/index'
import { testApp } from '../src/test/index'
import { analytics, plausible } from '../../plugin-analytics/src/index'
import { i18n } from '../../plugin-i18n/src/index'
import { seo } from '../../plugin-seo/src/index'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const CLI = resolve(import.meta.dir, '../src/cli/index.ts')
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

async function runCli(args: string[], cwd: string): Promise<{ code: number, out: string, err: string }> {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out, err }
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('#6 cache duration parsing and export validation', () => {
  it('parses duration strings, seconds numbers, and builds Cache-Control headers', () => {
    expect(parseCacheDuration('500ms')).toBe(500)
    expect(parseCacheDuration('30s')).toBe(30_000)
    expect(parseCacheDuration('5m')).toBe(300_000)
    expect(parseCacheDuration('1h')).toBe(3_600_000)
    expect(parseCacheDuration('1d')).toBe(86_400_000)
    expect(parseCacheDuration(60)).toBe(60_000)
    expect(parseCacheDuration(0, true)).toBe(0)
    expect(parseCacheDuration(0, false)).toBeUndefined()
    expect(parseCacheDuration(-5)).toBeUndefined()
    expect(parseCacheDuration('forever')).toBeUndefined()

    const halfSec = buildRouteCacheSpec(500)
    expect(halfSec.cacheControl).toBe('public, s-maxage=1, stale-while-revalidate=1')
    expect(formatCacheSpec(halfSec)).toBe('500ms')

    const custom = buildRouteCacheSpec(3_600_000, 86_400_000)
    expect(custom.cacheControl).toBe('public, s-maxage=3600, stale-while-revalidate=86400')
    expect(formatCacheSpec(custom)).toBe('1h,swr=1d')
  })

  it('rejects invalid or runtime `export const cache` values in both check and build', async () => {
    const cases: [string, string][] = [
      ['export const cache = \'forever\'', 'invalid cache duration'],
      ['export const cache = 0', 'invalid cache duration'],
      ['export const cache = false', 'invalid cache export'],
      ['const ttl = \'1h\'; export const cache = ttl.trim()', 'cache set at runtime'],
      ['export const cache = {}', 'missing "maxAge"'],
      ['export const cache = { maxAge: \'1h\', foo: \'2h\' }', 'unknown cache option "foo"'],
      ['export const cache = { maxAge: \'1h\', swr: \'2h\', staleWhileRevalidate: \'3h\' }', 'not both'],
    ]

    for (const [decl, expected] of cases) {
      const dir = makeApp('prunelle-cache-invalid-', {
        'src/routes/index.tsx': `${decl}\nexport default function Home() { return <main>ok</main> }\n`,
      })
      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked.ok).toBe(false)
      expect(checked.errors.some(e => e.includes(expected))).toBe(true)
      await expect(build({ root: dir, minify: false })).rejects.toThrow(expected)
    }
  })
})

describe('#6 RouteCache bounded LRU and SWR unit behavior', () => {
  it('enforces maxEntries and maxBytes LRU eviction (including compressed variants)', async () => {
    const spec = buildRouteCacheSpec(60_000)
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': spec.cacheControl }

    // 1. maxEntries LRU: touching /a keeps /a and evicts /b when /c arrives
    const byCount = new RouteCache({ maxEntries: 2, maxBytes: 1024 * 1024 })
    byCount.set('/a', '<p>a</p>', headers, spec, 1000)
    byCount.set('/b', '<p>b</p>', headers, spec, 1000)
    expect(byCount.lookup('/a', 1000)?.status).toBe('fresh')
    byCount.set('/c', '<p>c</p>', headers, spec, 1000)
    expect(byCount.size).toBe(2)
    expect(byCount.lookup('/a', 1000)?.status).toBe('fresh')
    expect(byCount.lookup('/b', 1000)).toBeUndefined()
    expect(byCount.lookup('/c', 1000)?.status).toBe('fresh')

    // 2. maxBytes LRU: storing entries and compressed variants never exceeds maxBytes
    const payload = `<main>${'hello prunelle route cache '.repeat(25)}</main>` // ~700 B
    const payloadBytes = Buffer.byteLength(payload, 'utf8')
    const maxBytes = Math.floor(payloadBytes * 1.5)
    const byBytes = new RouteCache({ maxEntries: 50, maxBytes })
    const compress = new CompressionCache()

    const e1 = byBytes.set('/one', payload, headers, spec, 1000)
    expect(e1).toBeDefined()
    expect(byBytes.bytes).toBe(payloadBytes)
    const res = byBytes.respondHit(e1!, new Request('http://localhost/one', { headers: { 'accept-encoding': 'zstd' } }), 'req-1', compress, 2500)
    expect(res.headers.get('age')).toBe('1')
    expect(res.headers.get('content-encoding')).toBe('zstd')
    expect(byBytes.bytes).toBeLessThanOrEqual(maxBytes)

    byBytes.set('/two', payload, headers, spec, 3000)
    expect(byBytes.bytes).toBeLessThanOrEqual(maxBytes)
    expect(byBytes.lookup('/one', 3000)).toBeUndefined()
    expect(byBytes.lookup('/two', 3000)?.status).toBe('fresh')

    // 3. Single oversized entry > maxBytes is skipped without wiping cache
    expect(byBytes.set('/huge', 'x'.repeat(maxBytes + 100), headers, spec, 3000)).toBeUndefined()
    expect(byBytes.lookup('/two', 3000)?.status).toBe('fresh')
  })

  it('transitions fresh -> stale -> expired, deduplicates revalidation, and catches errors cleanly', async () => {
    const spec = buildRouteCacheSpec(100, 200) // fresh [0..100), stale [100..300), expired >= 300
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': spec.cacheControl }
    const cache = new RouteCache()
    cache.set('/p', '<p>v1</p>', headers, spec, 1000)

    expect(cache.lookup('/p', 1050)?.status).toBe('fresh')
    expect(cache.lookup('/p', 1150)?.status).toBe('stale')

    let runs = 0
    const errors: unknown[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })

    expect(cache.revalidate('/p', async () => {
      runs++
      await gate
      throw new Error('bg-boom')
    }, err => errors.push(err))).toBe(true)
    // Deduplicated while in flight
    expect(cache.revalidate('/p', async () => { runs++ }, err => errors.push(err))).toBe(false)
    expect(cache.hasInflight('/p')).toBe(true)

    release()
    await Bun.sleep(15)
    expect(runs).toBe(1)
    expect(cache.hasInflight('/p')).toBe(false)
    expect(errors.length).toBe(1)
    expect((errors[0] as Error).message).toBe('bg-boom')

    // Expired entry is removed on lookup
    expect(cache.lookup('/p', 1300)).toBeUndefined()
    expect(cache.size).toBe(0)
  })
})

describe('#6 end-to-end `export const cache` on fast static and compiled routes', () => {
  it('serves cached static page on fast path with Cache-Control, Age, compression, and SWR revalidation', async () => {
    const dir = makeApp('prunelle-cache-fast-', {
      'src/counter.ts': 'export let renders = 0\nexport function bump() { return ++renders }\n',
      'src/routes/index.tsx': [
        'import { bump } from \'../counter\'',
        'export const cache = { maxAge: \'300ms\', staleWhileRevalidate: \'3s\' }',
        'export default function Home() {',
        '  const n = bump()',
        '  return <main><h1>Render {n}</h1><p>{"payload ".repeat(60)}</p></main>',
        '}',
      ].join('\n'),
    })

    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      // 1. Cold miss: renders #1, sets Cache-Control, no Age on miss
      const r1 = await app.handle(new Request('http://localhost/'))
      expect(r1.status).toBe(200)
      expect(r1.headers.get('cache-control')).toBe('public, s-maxage=1, stale-while-revalidate=3')
      expect(r1.headers.get('age')).toBeNull()
      expect(await r1.text()).toContain('Render 1')

      // 2. Fresh hit (including compressed zstd & HEAD): still Render 1, Age present
      const r2 = await app.handle(new Request('http://localhost/', { headers: { 'accept-encoding': 'zstd' } }))
      expect(r2.status).toBe(200)
      expect(r2.headers.get('age')).toBe('0')
      expect(r2.headers.get('content-encoding')).toBe('zstd')
      const body2 = new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await r2.arrayBuffer())))
      expect(body2).toContain('Render 1')

      const rHead = await app.handle(new Request('http://localhost/', { method: 'HEAD' }))
      expect(rHead.status).toBe(200)
      expect(rHead.headers.get('age')).toBe('0')
      expect(await rHead.text()).toBe('')

      // 3. Wait past maxAge (300ms) into SWR window: returns stale Render 1 immediately and refreshes in background
      await Bun.sleep(320)
      const [staleA, staleB] = await Promise.all([
        app.handle(new Request('http://localhost/')),
        app.handle(new Request('http://localhost/')),
      ])
      expect(await staleA.text()).toContain('Render 1')
      expect(await staleB.text()).toContain('Render 1')

      // 4. Once the background refresh lands, a hit serves Render 2 (stale hits meanwhile start no second render)
      let rFresh = await app.handle(new Request('http://localhost/'))
      let freshText = await rFresh.text()
      while (freshText.includes('Render 1')) {
        await Bun.sleep(5)
        rFresh = await app.handle(new Request('http://localhost/'))
        freshText = await rFresh.text()
      }
      expect(freshText).toContain('Render 2')
      expect(rFresh.headers.get('age')).toBe('0')

      // 5. Flash cookie and x-pru-region bypass the cache
      const rFlash = await app.handle(new Request('http://localhost/', {
        headers: { cookie: `${ACTION_ERROR_COOKIE}=1` },
      }))
      expect(rFlash.headers.get('age')).toBeNull()
      expect(await rFlash.text()).toContain('Render 3')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('caches dynamic routes with load() and <Head> by full URL, skips in dev:true and routeCache:false, and never caches Set-Cookie', async () => {
    const dir = makeApp('prunelle-cache-dyn-', {
      'src/state.ts': 'export const counts = new Map<string, number>()\nexport function nextCount(k: string) { const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); return n }\n',
      'src/routes/posts/[slug].tsx': [
        'import type { RouteContext } from \'prunelle/server\'',
        'import { Head } from \'prunelle\'',
        'import { nextCount } from \'../../state\'',
        'export const cache = \'1h\'',
        'export async function load(ctx: RouteContext<\'/posts/[slug]\'>) {',
        '  const key = `${ctx.params.slug}:${ctx.url.searchParams.get(\'v\') ?? \'0\'}`',
        '  return { slug: ctx.params.slug, n: nextCount(key) }',
        '}',
        'export default function Post({ data }: { data: { slug: string, n: number } }) {',
        '  return <article><Head><title>{data.slug}</title></Head><h1>{data.slug} #{data.n}</h1></article>',
        '}',
      ].join('\n'),
      'src/routes/cookie-mw/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const mw: Middleware = async (ctx, next) => { ctx.cookies.set(\'visited\', \'1\'); return next() }',
        'export default mw',
      ].join('\n'),
      'src/routes/cookie-mw/index.tsx': [
        'import { nextCount } from \'../../state\'',
        'export const cache = \'1h\'',
        'export default function CookieMwPage() {',
        '  return <main>Visit #{nextCount(\'mw\')}</main>',
        '}',
      ].join('\n'),
      'src/routes/members/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const mw: Middleware = (ctx, next) => ctx.request.headers.get(\'x-member\') === \'1\' ? next() : new Response(\'members only\', { status: 403 })',
        'export default mw',
      ].join('\n'),
      'src/routes/members/index.tsx': [
        'import { nextCount } from \'../../state\'',
        'export const cache = \'1h\'',
        'export default function MembersPage() {',
        '  return <main>Members #{nextCount(\'members\')}</main>',
        '}',
      ].join('\n'),
    })

    expect((await checkProject(dir, { skipTypecheck: true })).errors).toEqual([])
    await build({ root: dir, minify: false })

    // Production server: caches per slug & query string, never caches response with Set-Cookie
    const app = await createServer({ root: dir })
    try {
      const a1 = await app.handle(new Request('http://localhost/posts/alpha'))
      expect(a1.headers.get('cache-control')).toBe('public, s-maxage=3600, stale-while-revalidate=3600')
      expect(await a1.text()).toContain('alpha #1')

      const a2 = await app.handle(new Request('http://localhost/posts/alpha'))
      expect(a2.headers.get('age')).toBe('0')
      expect(await a2.text()).toContain('alpha #1')

      const aQuery = await app.handle(new Request('http://localhost/posts/alpha?v=2'))
      expect(aQuery.headers.get('age')).toBeNull()
      expect(await aQuery.text()).toContain('alpha #1')

      const b1 = await app.handle(new Request('http://localhost/posts/beta'))
      expect(await b1.text()).toContain('beta #1')

      // Middleware sets cookie -> response MUST NOT be cached
      const c1 = await app.handle(new Request('http://localhost/cookie-mw'))
      expect(c1.headers.getSetCookie()[0]).toContain('visited=1')
      expect(await c1.text()).toContain('Visit #1')
      const c2 = await app.handle(new Request('http://localhost/cookie-mw'))
      expect(c2.headers.get('age')).toBeNull()
      expect(await c2.text()).toContain('Visit #2')

      // A route an app middleware covers is cached by the server only: a CDN must not hand the allowed 200 to everyone
      const member = { headers: { 'x-member': '1' } }
      const m1 = await app.handle(new Request('http://localhost/members', member))
      expect(m1.headers.get('cache-control')).toBe('private, no-cache')
      expect(await m1.text()).toContain('Members #1')
      const m2 = await app.handle(new Request('http://localhost/members', member))
      expect(m2.headers.get('age')).toBe('0')
      expect(m2.headers.get('cache-control')).toBe('private, no-cache')
      expect(await m2.text()).toContain('Members #1')
      expect((await app.handle(new Request('http://localhost/members'))).status).toBe(403)
    }
    finally {
      await app.dispose?.()
    }

    // dev: true skips caching
    const devApp = await createServer({ root: dir, dev: true })
    try {
      const d1 = await devApp.handle(new Request('http://localhost/posts/devcheck'))
      const d2 = await devApp.handle(new Request('http://localhost/posts/devcheck'))
      expect(await d1.text()).toContain('devcheck #1')
      expect(await d2.text()).toContain('devcheck #2')
      expect(d2.headers.get('age')).toBeNull()
    }
    finally {
      await devApp.dispose?.()
    }

    // routeCache: false skips caching
    const disabledApp = await createServer({ root: dir, routeCache: false })
    try {
      const x1 = await disabledApp.handle(new Request('http://localhost/posts/off'))
      const x2 = await disabledApp.handle(new Request('http://localhost/posts/off'))
      expect(await x1.text()).toContain('off #1')
      expect(await x2.text()).toContain('off #2')
    }
    finally {
      await disabledApp.dispose?.()
    }
  })
})

describe('#6 private-read validation on cached routes (check + build parity)', () => {
  const cases: { name: string, files: Record<string, string>, expectedFile: string, expectedText: string }[] = [
    {
      name: 'load(ctx) reading ctx.cookies',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) {',
          '  return { sid: ctx.cookies.get(\'sid\') }',
          '}',
          'export default function Home({ data }: { data: { sid?: string } }) { return <p>{data.sid}</p> }',
        ].join('\n'),
      },
      expectedFile: 'src/routes/index.tsx:4:',
      expectedText: 'cached route reads ctx.cookies',
    },
    {
      name: 'load({ cookies }) destructuring cookies',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load({ cookies }: RequestContext) {',
          '  return { sid: cookies.get(\'sid\') }',
          '}',
          'export default function Home({ data }: { data: { sid?: string } }) { return <p>{data.sid}</p> }',
        ].join('\n'),
      },
      expectedFile: 'src/routes/index.tsx:3:',
      expectedText: 'cached route reads cookies',
    },
    {
      name: 'load(ctx) reading ctx.locals',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) {',
          '  return { u: ctx.locals }',
          '}',
          'export default function Home() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedFile: 'src/routes/index.tsx:4:',
      expectedText: 'cached route reads ctx.locals',
    },
    {
      name: 'load(ctx) reading request.headers.get(\'cookie\')',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) {',
          '  return { raw: ctx.request.headers.get(\'Cookie\') }',
          '}',
          'export default function Home() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedFile: 'src/routes/index.tsx:4:',
      expectedText: 'request.headers.get(\'cookie\')',
    },
    {
      name: 'page component reading locals',
      files: {
        'src/routes/index.tsx': [
          'import type { PageProps } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export default function Home({ locals }: PageProps) {',
          '  return <p>{String(Boolean(locals))}</p>',
          '}',
        ].join('\n'),
      },
      expectedFile: 'src/routes/index.tsx:3:',
      expectedText: 'cached route reads locals',
    },
    {
      name: 'ancestor _layout.tsx reading locals',
      files: {
        'src/routes/_layout.tsx': [
          'import type { LayoutProps } from \'prunelle/server\'',
          'export default function Layout({ children, locals }: LayoutProps) {',
          '  return <div>{Boolean(locals) ? \'in\' : \'out\'}{children}</div>',
          '}',
        ].join('\n'),
        'src/routes/pricing.tsx': [
          'export const cache = \'1h\'',
          'export default function Pricing() { return <main>Pricing</main> }',
        ].join('\n'),
      },
      expectedFile: 'src/routes/_layout.tsx:2:',
      expectedText: 'inherits layout reading locals',
    },
  ]

  for (const tc of cases) {
    it(`rejects ${tc.name} in both prunelle check and prunelle build`, async () => {
      const dir = makeApp('prunelle-cache-private-', tc.files)
      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked.ok).toBe(false)
      expect(checked.errors.some(e => e.startsWith(tc.expectedFile) && e.includes(tc.expectedText))).toBe(true)
      await expect(build({ root: dir, minify: false })).rejects.toThrow(tc.expectedText)
    })
  }
})

describe('#158 cached route reading private data via helpers, aliases, or dynamic headers', () => {
  const indirectCases: { name: string, files: Record<string, string>, expectedText: string }[] = [
    {
      name: 'same-file helper reading c.cookies',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'function who(c: RequestContext) { return c.cookies.get(\'sid\') }',
          'export async function load(ctx: RequestContext) { return { u: who(ctx) } }',
          'export default function P({ data }: { data: { u?: string } }) { return <p>{data.u}</p> }',
        ].join('\n'),
      },
      expectedText: 'cookies',
    },
    {
      name: 'imported local helper reading c.cookies',
      files: {
        'src/lib/who.ts': 'import type { RequestContext } from \'prunelle/server\'\nexport function who(c: RequestContext) { return c.cookies.get(\'sid\') }\n',
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'import { who } from \'../lib/who\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) { return { u: who(ctx) } }',
          'export default function P({ data }: { data: { u?: string } }) { return <p>{data.u}</p> }',
        ].join('\n'),
      },
      expectedText: 'cookies',
    },
    {
      name: 'opaque helper call auth.getUser(ctx)',
      files: {
        'src/lib/auth.ts': 'export const auth = { getUser: (_ctx: unknown) => \'alice\' }\n',
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'import { auth } from \'../lib/auth\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) { return { u: auth.getUser(ctx) } }',
          'export default function P({ data }: { data: { u?: string } }) { return <p>{data.u}</p> }',
        ].join('\n'),
      },
      expectedText: 'auth.getUser',
    },
    {
      name: 'alias of ctx in load()',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) { const c = ctx; return { u: c.locals } }',
          'export default function P() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedText: 'locals',
    },
    {
      name: 'alias of props in page component',
      files: {
        'src/routes/index.tsx': [
          'import type { PageProps } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export default function P(props: PageProps) { const p = props; return <p>{String(Boolean(p.locals))}</p> }',
        ].join('\n'),
      },
      expectedText: 'locals',
    },
    {
      name: 'non-literal header key in headers.get(k)',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load(ctx: RequestContext) { const k = \'cookie\'; return { h: ctx.request.headers.get(k) } }',
          'export default function P() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedText: 'headers.get',
    },
    {
      name: 'Object.fromEntries(request.headers)',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load({ request }: RequestContext) { return { h: Object.fromEntries(request.headers) } }',
          'export default function P() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedText: 'headers',
    },
    {
      name: 'bracket access request.headers[\'Cookie\']',
      files: {
        'src/routes/index.tsx': [
          'import type { RequestContext } from \'prunelle/server\'',
          'export const cache = \'1h\'',
          'export async function load({ request }: RequestContext) { return { h: (request.headers as unknown as Record<string, string>)[\'Cookie\'] } }',
          'export default function P() { return <p>hi</p> }',
        ].join('\n'),
      },
      expectedText: 'headers',
    },
  ]

  for (const tc of indirectCases) {
    it(`rejects ${tc.name} in both prunelle check and prunelle build`, async () => {
      const dir = makeApp('prunelle-158-', tc.files)
      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked.ok).toBe(false)
      expect(checked.errors.some(e => e.includes(tc.expectedText))).toBe(true)
      await expect(build({ root: dir, minify: false })).rejects.toThrow(tc.expectedText)
    })
  }

  it('allows safe local helpers that only read ctx.params or safe literal headers', async () => {
    const dir = makeApp('prunelle-158-safe-', {
      'src/lib/slug.ts': 'import type { RequestContext } from \'prunelle/server\'\nexport function readSlug(c: RequestContext) { return c.params.slug ?? \'home\' }\n',
      'src/routes/index.tsx': [
        'import type { RequestContext } from \'prunelle/server\'',
        'import { readSlug } from \'../lib/slug\'',
        'export const cache = \'1h\'',
        'function readLang(c: RequestContext) { return c.request.headers.get(\'accept-language\') ?? \'en\' }',
        'export async function load(ctx: RequestContext) { return { slug: readSlug(ctx), lang: readLang(ctx) } }',
        'export default function P({ data }: { data: { slug: string, lang: string } }) { return <p>{data.slug}:{data.lang}</p> }',
      ].join('\n'),
    })
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors).toEqual([])
  })

  it('#402 allows a cached route whose helpers read their own fetch response headers, maps and records', async () => {
    const dir = makeApp('prunelle-402-', {
      'src/lib/feed.ts': [
        'export async function readFeed() {',
        '  const res = new Response(\'x\', { headers: { \'x-a\': \'1\' } })',
        '  const name = \'x-a\'',
        '  const all = [...res.headers.entries()]',
        '  const headers = new Map<string, string>([[\'a\', \'b\']])',
        '  return `${res.headers.get(name) ?? \'\'}${all.length}${[...headers.keys()].join()}`',
        '}',
        '',
      ].join('\n'),
      'src/routes/index.tsx': [
        'import { readFeed } from \'../lib/feed\'',
        'export const cache = \'1h\'',
        'export async function load() { const res = await fetch(\'http://localhost/x\').catch(() => new Response(\'\')); const k = \'x-b\'; return { f: await readFeed(), v: res.headers.get(k), e: [...res.headers.entries()].length } }',
        'export default function P({ data }: { data: { f: string } }) { return <p>{data.f}</p> }',
      ].join('\n'),
    })
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors).toEqual([])
  })

  it('#402 still refuses an imported module reading request.headers by a variable key', async () => {
    const dir = makeApp('prunelle-402-private-', {
      'src/lib/h.ts': 'export function read(request: Request, k: string) { return request.headers.get(k) }\n',
      'src/routes/index.tsx': [
        'import { read } from \'../lib/h\'',
        'export const cache = \'1h\'',
        'export async function load({ request }: { request: Request }) { return { h: read(request, \'cookie\') } }',
        'export default function P() { return <p>hi</p> }',
      ].join('\n'),
    })
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(false)
  })

  it('#402 still refuses a helper reading the cookie header of a request it takes under another name', async () => {
    const dir = makeApp('prunelle-402-renamed-', {
      'src/lib/h.ts': 'export function read(r: Request) { return r.headers.get(\'cookie\') }\n',
      'src/routes/index.tsx': [
        'import { read } from \'../lib/h\'',
        'export const cache = \'1h\'',
        'export async function load({ request }: { request: Request }) { return { h: read(request) } }',
        'export default function P() { return <p>hi</p> }',
      ].join('\n'),
    })
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(false)
  })

  it('guards the route cache at runtime so a route reading private request data never shares its HTML', async () => {
    const app = await createServerFromEmbedded({
      dev: false,
      manifest: {
        runtimeScript: undefined,
        styles: [],
        assets: [],
        publicFiles: [],
        actions: [],
        islands: {},
        routes: [
          {
            path: '/by-cookie',
            file: 'server/by-cookie.js',
            layouts: [],
            middlewares: [],
            isIsland: false,
            hasLoad: true,
            prerender: false,
            islandChunks: [],
            usesRenderContext: true,
            cache: buildRouteCacheSpec(60_000),
          },
          {
            path: '/by-header',
            file: 'server/by-header.js',
            layouts: [],
            middlewares: [],
            isIsland: false,
            hasLoad: true,
            prerender: false,
            islandChunks: [],
            usesRenderContext: true,
            cache: buildRouteCacheSpec(60_000),
          },
        ],
      },
      modules: {
        'server/by-cookie.js': {
          load: (ctx: { cookies: { get: (k: string) => string | undefined } }) => ({ user: ctx.cookies.get('user') ?? 'anon' }),
          default: ({ data }: { data: { user: string } }) => raw(`<main><p>Hello ${data.user}</p></main>`),
        },
        'server/by-header.js': {
          load: (ctx: { request: Request }) => ({ auth: ctx.request.headers.get('authorization') ?? 'none' }),
          default: ({ data }: { data: { auth: string } }) => raw(`<main><p>Auth ${data.auth}</p></main>`),
        },
      },
      assets: {},
    })
    try {
      const alice = await app.handle(new Request('http://localhost/by-cookie', { headers: { cookie: 'user=alice' } }))
      expect(await alice.text()).toContain('Hello alice')
      expect(alice.headers.get('cache-control')).toBe('private, no-store')
      const bob = await app.handle(new Request('http://localhost/by-cookie', { headers: { cookie: 'user=bob' } }))
      expect(await bob.text()).toContain('Hello bob')
      expect(bob.headers.get('age')).toBeNull()

      const a1 = await app.handle(new Request('http://localhost/by-header', { headers: { authorization: 'Bearer A' } }))
      expect(await a1.text()).toContain('Auth Bearer A')
      expect(a1.headers.get('cache-control')).toBe('private, no-store')
      const b1 = await app.handle(new Request('http://localhost/by-header', { headers: { authorization: 'Bearer B' } }))
      expect(await b1.text()).toContain('Auth Bearer B')
    }
    finally {
      await app.dispose?.()
    }
  })
})

describe('#6 static cacheability inspection and autoPrerender / --auto-prerender', () => {
  it('accurately detects cacheable vs non-cacheable routes in inspect and auto-prerenders eligible ones', async () => {
    const dir = makeApp('prunelle-cacheability-', {
      'src/components/Counter.tsx': [
        'import { signal } from \'prunelle\'',
        'export function Counter() {',
        '  const n = signal(0)',
        '  return <button type="button" onClick={() => { n.value = Date.now() }}>{n.value}</button>',
        '}',
      ].join('\n'),
      'src/components/LiveYear.tsx': [
        'export function LiveYear() { return <footer>{new Date().getFullYear()}</footer> }',
      ].join('\n'),
      'src/routes/_layout.tsx': [
        'import type { PrunelleChild } from \'prunelle\'',
        'export default function Layout({ children }: { children: PrunelleChild }) { return <main>{children}</main> }',
      ].join('\n'),
      // Cacheable static page with island & fixed Date literal
      'src/routes/about.tsx': [
        'import { Counter } from \'../components/Counter\'',
        'const founded = new Date(\'2025-01-01\').getUTCFullYear()',
        'export default function About() { return <section><h1>About {founded}</h1><Counter /></section> }',
      ].join('\n'),
      // Cacheable static page with explicit `export const cache` (autoPrerender should NOT prerender it)
      'src/routes/cached.tsx': [
        'export const cache = \'30m\'',
        'export default function Cached() { return <section><h1>Cached</h1></section> }',
      ].join('\n'),
      // Explicitly opted out via `prerender = false`
      'src/routes/no-pre.tsx': [
        'export const prerender = false',
        'export default function NoPre() { return <section><h1>NoPre</h1></section> }',
      ].join('\n'),
      // Reads `url`
      'src/routes/reads-url.tsx': [
        'import type { PageProps } from \'prunelle/server\'',
        'export default function ReadsUrl({ url }: PageProps) { return <p>{url.pathname}</p> }',
      ].join('\n'),
      // Imports local non-island reading clock `new Date()`
      'src/routes/reads-clock.tsx': [
        'import { LiveYear } from \'../components/LiveYear\'',
        'export default function ReadsClock() { return <section><LiveYear /></section> }',
      ].join('\n'),
      // Has `load()`
      'src/routes/with-load.tsx': [
        'export async function load() { return { ok: true } }',
        'export default function WithLoad({ data }: { data: { ok: boolean } }) { return <p>{String(data.ok)}</p> }',
      ].join('\n'),
      // Under `_middleware.ts`
      'src/routes/guarded/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const mw: Middleware = (_ctx, next) => next()',
        'export default mw',
      ].join('\n'),
      'src/routes/guarded/index.tsx': 'export default function Guarded() { return <p>guarded</p> }\n',
      // Dynamic route
      'src/routes/items/[id].tsx': 'export default function Item() { return <p>item</p> }\n',
    })

    const report: InspectReport = await inspectProject(dir)
    const byPath = new Map(report.routes.map(r => [r.path, r]))

    expect(byPath.get('/about')?.cacheable).toBe(true)
    expect(byPath.get('/cached')?.cacheable).toBe(true)
    expect(byPath.get('/cached')?.cache).toEqual({
      maxAgeMs: 1_800_000,
      swrMs: 1_800_000,
      cacheControl: 'public, s-maxage=1800, stale-while-revalidate=1800',
    })
    expect(byPath.get('/no-pre')?.cacheable).toBeUndefined()
    expect(byPath.get('/reads-url')?.cacheable).toBeUndefined()
    expect(byPath.get('/reads-clock')?.cacheable).toBeUndefined()
    expect(byPath.get('/with-load')?.cacheable).toBeUndefined()
    expect(byPath.get('/guarded')?.cacheable).toBeUndefined()
    expect(byPath.get('/items/:id')?.cacheable).toBeUndefined()

    const text = formatInspectReport(report)
    expect(text).toContain('/about  src/routes/about.tsx  cacheable')
    expect(text).toContain('/cached  src/routes/cached.tsx  cache=30m  cacheable')

    // Build with CLI `--auto-prerender`: only `/about` gets auto-prerendered
    const cli = await runCli(['build', '--auto-prerender'], dir)
    expect(cli.code).toBe(0)
    expect(existsSync(join(dir, 'dist/prerendered/about/index.html'))).toBe(true)
    expect(existsSync(join(dir, 'dist/prerendered/cached/index.html'))).toBe(false)
    expect(existsSync(join(dir, 'dist/prerendered/no-pre/index.html'))).toBe(false)
    expect(existsSync(join(dir, 'dist/prerendered/reads-url/index.html'))).toBe(false)
    expect(existsSync(join(dir, 'dist/prerendered/reads-clock/index.html'))).toBe(false)
    expect(existsSync(join(dir, 'dist/prerendered/with-load/index.html'))).toBe(false)
    expect(existsSync(join(dir, 'dist/prerendered/guarded/index.html'))).toBe(false)

    // Also works via `prunelle.config.ts` `autoPrerender: true`
    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { autoPrerender: true }\n')
    const manifest = await build({ root: dir, minify: false })
    const mByPath = new Map(manifest.routes.map(r => [r.path, r]))
    expect(mByPath.get('/about')?.prerender).toBe(true)
    expect(mByPath.get('/about')?.prerendered).toEqual({ '/about': 'prerendered/about/index.html' })
    expect(mByPath.get('/cached')?.prerender).toBe(false)
    expect(mByPath.get('/cached')?.cache?.maxAgeMs).toBe(1_800_000)
    expect(mByPath.get('/no-pre')?.prerender).toBe(false)
  })
})

describe('#124 a revisit revalidates instead of downloading the page again, and tracking parameters share the cache', () => {
  it('serves a prerendered page with no-cache and an ETag, and answers 304 when it matches', async () => {
    const dir = makeApp('prunelle-124-pre-', {
      'src/routes/index.tsx': 'export const prerender = true\nexport default function Home() { return <main><h1>Home</h1></main> }\n',
    })
    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      const first = await app.handle(new Request('http://localhost/'))
      expect(first.headers.get('cache-control')).toBe('no-cache')
      const etag = first.headers.get('etag')!
      expect(etag).toMatch(/^(?:W\/)?".+"$/)
      const again = await app.handle(new Request('http://localhost/', { headers: { 'if-none-match': etag } }))
      expect(again.status).toBe(304)
    }
    finally {
      await app.dispose?.()
    }
  })

  it('gives a cached route an ETag on miss and hit, answers 304 on a match, and keys utm and click ids out', async () => {
    const dir = makeApp('prunelle-124-cache-', {
      'src/counter.ts': 'export let renders = 0\nexport function bump() { return ++renders }\n',
      'src/routes/index.tsx': [
        'import { bump } from \'../counter\'',
        'export const cache = { maxAge: \'1h\' }',
        'export default function Home() {',
        '  return <main><h1>Render {bump()}</h1></main>',
        '}',
      ].join('\n'),
    })
    await build({ root: dir, minify: false })
    const app = await createServer({ root: dir })
    try {
      const miss = await app.handle(new Request('http://localhost/'))
      const etag = miss.headers.get('etag')!
      expect(etag).toMatch(/^W\/".+"$/)
      const hit = await app.handle(new Request('http://localhost/?utm_source=a'))
      expect(hit.headers.get('age')).toBe('0')
      expect(hit.headers.get('etag')).toBe(etag)
      expect(await hit.text()).toContain('Render 1')
      const matched = await app.handle(new Request('http://localhost/?utm_source=b&gclid=1', { headers: { 'if-none-match': etag } }))
      expect(matched.status).toBe(304)
      expect(await matched.text()).toBe('')
      const other = await app.handle(new Request('http://localhost/', { headers: { 'if-none-match': 'W/"other"' } }))
      expect(other.status).toBe(200)
      expect(await (await app.handle(new Request('http://localhost/?page=2'))).text()).toContain('Render 2')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('drops utm_* and click ids from the key and keeps every other parameter in order', () => {
    expect(routeCacheKey(new URL('https://a.example/p?utm_source=x&utm_medium=y'))).toBe('a.example/p')
    expect(routeCacheKey(new URL('https://a.example/p?page=2&utm_medium=x&gclid=1&fbclid=2&msclkid=3&q=b'))).toBe('a.example/p?page=2&q=b')
    expect(routeCacheKey(new URL('https://a.example/p?utmost=1'))).toBe('a.example/p?utmost=1')
    expect(routeCacheKey(new URL('https://a.example/p?utm_source=x&utmost=1'))).toBe('a.example/p?utmost=1')
    expect(routeCacheKey(new URL('https://a.example/p'))).toBe('a.example/p')
  })

  it('#216 strips bare tracking params without = and preserves percent-encoding consistently', () => {
    expect(routeCacheKey(new URL('https://a.example/p?gclid'))).toBe(routeCacheKey(new URL('https://a.example/p')))
    expect(routeCacheKey(new URL('https://a.example/p?fbclid&page=2'))).toBe(routeCacheKey(new URL('https://a.example/p?page=2')))
    expect(routeCacheKey(new URL('https://a.example/p?page=2&mc_cid'))).toBe(routeCacheKey(new URL('https://a.example/p?page=2')))
    expect(routeCacheKey(new URL('https://a.example/p?utm_source'))).toBe(routeCacheKey(new URL('https://a.example/p')))
    expect(routeCacheKey(new URL('https://a.example/p?gclidfoo=1'))).toBe('a.example/p?gclidfoo=1')
    expect(routeCacheKey(new URL('https://a.example/p?q=hello%20world&utm_source=x'))).toBe(
      routeCacheKey(new URL('https://a.example/p?q=hello%20world')),
    )
    expect(routeCacheKey(new URL('https://a.example/p?flag&utm_medium=email'))).toBe(
      routeCacheKey(new URL('https://a.example/p?flag')),
    )
  })

  it('#521 strips a lone trailing ? in routeCacheKeyFromUrl to match routeCacheKey', () => {
    for (const url of [
      'http://app.example/a?',
      'http://app.example/?',
      'http://app.example/?#frag',
      'http://app.example/a?#top',
      'http://app.example/a?utm_source=x',
      'http://app.example/a?utm_source=x#top',
    ])
      expect(routeCacheKeyFromUrl(url)).toBe(routeCacheKey(new URL(url)))
    expect(routeCacheKeyFromUrl('http://app.example/a?')).toBe('app.example/a')
    expect(routeCacheKeyFromUrl('http://app.example/?#frag')).toBe('app.example/')
  })
})

describe('#229 route cache byte count after an entry is replaced or removed', () => {
  const spec = buildRouteCacheSpec(60_000)
  const html = `<main>${'hello prunelle '.repeat(100)}</main>`
  const zstd = (path: string): Request => new Request(`http://localhost${path}`, { headers: { 'accept-encoding': 'zstd' } })

  it('does not count the compressed variant of an entry a newer set replaced', () => {
    const cache = new RouteCache()
    const old = cache.set('/a', html, {}, spec, 1000)!
    cache.set('/a', html, {}, spec, 1000)
    const before = cache.bytes
    expect(cache.respondHit(old, zstd('/a'), 'r1', new CompressionCache(), 1000).headers.get('content-encoding')).toBe('zstd')
    expect(cache.bytes).toBe(before)
  })

  it('does not count the compressed variant of an entry that was deleted, expired or cleared', () => {
    const cache = new RouteCache()
    const compress = new CompressionCache()
    const deleted = cache.set('/d', html, {}, spec, 1000)!
    cache.delete('/d')
    cache.respondHit(deleted, zstd('/d'), 'r1', compress, 1000)
    const expired = cache.set('/e', html, {}, spec, 1000)!
    expect(cache.lookup('/e', 1000 + 2 * 60_000)).toBeUndefined()
    cache.respondHit(expired, zstd('/e'), 'r2', compress, 1000)
    const cleared = cache.set('/c', html, {}, spec, 1000)!
    cache.clear()
    cache.respondHit(cleared, zstd('/c'), 'r3', compress, 1000)
    expect(cache.bytes).toBe(0)
  })

  it('still counts the compressed variant of a stored entry', () => {
    const cache = new RouteCache()
    const entry = cache.set('/a', html, {}, spec, 1000)!
    const raw = cache.bytes
    cache.respondHit(entry, zstd('/a'), 'r1', new CompressionCache(), 1000)
    expect(cache.bytes).toBeGreaterThan(raw)
    expect(cache.bytes).toBe(entry.bytes)
  })
})

describe('#340 server code drops cached renders by path, subtree or tag', () => {
  const spec = buildRouteCacheSpec(60_000)
  const tagged = buildRouteCacheSpec(60_000, 60_000, ['posts'])

  it('matches a path, its trailing-slash twin, a subtree and a tag, and nothing else', () => {
    const exact = cacheTargetMatcher(['/posts/a'])
    expect(exact('/posts/a', [])).toBe(true)
    expect(exact('/posts/a/', [])).toBe(true)
    expect(exact('/posts/ab', [])).toBe(false)
    expect(exact('/posts', [])).toBe(false)
    const subtree = cacheTargetMatcher(['/posts/*'])
    expect(subtree('/posts', [])).toBe(true)
    expect(subtree('/posts/a/b', [])).toBe(true)
    expect(subtree('/postscript', [])).toBe(false)
    expect(cacheTargetMatcher(['/*'])('/anything', [])).toBe(true)
    expect(cacheTargetMatcher(['/*'])('/', [])).toBe(true)
    expect(cacheTargetMatcher(['/'])('/', [])).toBe(true)
    expect(cacheTargetMatcher(['/'])('/a', [])).toBe(false)
    expect(cacheTargetMatcher(['/café'])('/caf%C3%A9', [])).toBe(true)
    // A slug is a path as written: "%" and "#" in it name its own page; a literal "?" is escaped as "%3F".
    for (const [slug, served] of [['100%', '100%25'], ['what%3F', 'what%3F'], ['a#b', 'a%23b'], ['a%20b', 'a%20b'], ['a b', 'a%20b']] as const)
      expect(cacheTargetMatcher([`/posts/${slug}`])(`/posts/${served}`, [])).toBe(true)
    expect(cacheTargetMatcher(['/posts/100%/*'])('/posts/100%25/x', [])).toBe(true)
    const tag = cacheTargetMatcher([{ tag: 'posts' }])
    expect(tag('/x', ['news', 'posts'])).toBe(true)
    expect(tag('/posts', ['news'])).toBe(false)
  })

  it('refuses a target that would match nothing it names', () => {
    expect(() => cacheTargetMatcher(['posts'])).toThrow('prunelle: invalidateCache() takes a path starting with "/", not "posts": write \'/posts\', \'/posts/*\' for the pages under it, or { tag: \'...\' }.')
    expect(() => cacheTargetMatcher(['/posts?page=2'])).toThrow('without its query')
    expect(() => cacheTargetMatcher(['/posts?flag'])).toThrow('without its query')
    expect(() => cacheTargetMatcher(['/posts?'])).toThrow('without its query')
    expect(() => cacheTargetMatcher(['/posts/what?'])).toThrow('without its query')
    expect(() => cacheTargetMatcher(['/posts/*/edit'])).toThrow('a "*" only at the end')
    expect(() => cacheTargetMatcher([{ tag: '' }])).toThrow('an empty tag')
  })

  it('drops the matching entries of every host and query, keeps the others, and counts their bytes out', () => {
    const cache = new RouteCache()
    cache.set('a.test/posts/one', 'one', {}, spec, 1000)
    cache.set('b.test/posts/one?page=2', 'one, page 2', {}, spec, 1000)
    cache.set('a.test/about', 'about', {}, tagged, 1000)
    cache.set('a.test/contact', 'contact', {}, spec, 1000)
    const before = cache.generation
    expect(cache.invalidate(cacheTargetMatcher(['/posts/one', { tag: 'posts' }]))).toBe(3)
    expect(cache.lookup('a.test/posts/one', 1000)).toBeUndefined()
    expect(cache.lookup('b.test/posts/one?page=2', 1000)).toBeUndefined()
    expect(cache.lookup('a.test/about', 1000)).toBeUndefined()
    expect(cache.lookup('a.test/contact', 1000)?.entry.html).toBe('contact')
    expect(cache.bytes).toBe(7)
    expect(cache.generation).toBe(before + 1)
  })

  function invalidationApp(extra: Record<string, string> = {}): string {
    return makeApp('prunelle-cache-drop-', {
      'src/state.ts': 'export const counts = new Map<string, number>()\nexport function nextCount(k: string) { const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); return n }\n',
      'src/routes/posts/[slug].tsx': [
        'import type { RouteContext } from \'prunelle/server\'',
        'import { nextCount } from \'../../state\'',
        'export const cache = { maxAge: \'1h\', tags: [\'posts\'] }',
        'export async function load(ctx: RouteContext<\'/posts/[slug]\'>) {',
        '  await (globalThis as { cacheGate?: Promise<void> }).cacheGate',
        '  return { slug: ctx.params.slug, n: nextCount(ctx.params.slug) }',
        '}',
        'export default function Post({ data }: { data: { slug: string, n: number } }) {',
        '  return <h1>{data.slug} #{data.n}</h1>',
        '}',
      ].join('\n'),
      'src/routes/about.tsx': [
        'import { nextCount } from \'../state\'',
        'export const cache = \'1h\'',
        'export async function load() { return { n: nextCount(\'about\') } }',
        'export default function About({ data }: { data: { n: number } }) { return <h1>about #{data.n}</h1> }',
      ].join('\n'),
      'src/routes/drop.ts': [
        'import type { RouteContext } from \'prunelle/server\'',
        'import { invalidateCache } from \'prunelle/server\'',
        'export async function GET(ctx: RouteContext<\'/drop\'>) {',
        '  const path = ctx.url.searchParams.get(\'path\')',
        '  await invalidateCache(path === null ? { tag: ctx.url.searchParams.get(\'tag\') ?? \'\' } : path)',
        '  return new Response(\'dropped\')',
        '}',
      ].join('\n'),
      ...extra,
    })
  }

  const read = async (app: { get: (path: string) => Promise<Response> }, path: string): Promise<string> => (await (await app.get(path)).text()).match(/<h1>(.*?)<\/h1>/)?.[1] ?? ''

  it('renders a dropped page fresh on its next request and keeps the other pages cached', async () => {
    const dir = invalidationApp()
    expect((await checkProject(dir, { skipTypecheck: true })).errors).toEqual([])
    const app = await testApp({ root: dir })
    try {
      expect(await read(app, '/posts/a')).toBe('a #1')
      expect(await read(app, '/posts/b')).toBe('b #1')
      expect(await read(app, '/about')).toBe('about #1')
      await app.get('/drop?path=/posts/a')
      expect(await read(app, '/posts/a')).toBe('a #2')
      expect(await read(app, '/posts/b')).toBe('b #1')
      await app.get('/drop?tag=posts')
      expect(await read(app, '/posts/a')).toBe('a #3')
      expect(await read(app, '/posts/b')).toBe('b #2')
      expect(await read(app, '/about')).toBe('about #1')
      await app.get('/drop?path=/*')
      expect(await read(app, '/about')).toBe('about #2')
    }
    finally {
      await app.dispose()
    }
  })

  it('does not keep a render that started before the drop', async () => {
    const dir = invalidationApp()
    const app = await testApp({ root: dir })
    try {
      const opened = Promise.withResolvers<void>()
      Object.assign(globalThis, { cacheGate: opened.promise })
      const before = app.get('/posts/a')
      await Bun.sleep(20)
      await app.get('/drop?path=/posts/a')
      opened.resolve()
      expect(await (await before).text()).toContain('a #1')
      expect(await read(app, '/posts/a')).toBe('a #2')
    }
    finally {
      Object.assign(globalThis, { cacheGate: undefined })
      await app.dispose()
    }
  })

  it('does not hand a request made after the drop the render begun before it', async () => {
    const app = await testApp({ root: invalidationApp() })
    try {
      const opened = Promise.withResolvers<void>()
      Object.assign(globalThis, { cacheGate: opened.promise })
      const before = app.get('/posts/a')
      await Bun.sleep(20)
      await app.get('/drop?path=/posts/a')
      const after = app.get('/posts/a')
      await Bun.sleep(20)
      opened.resolve()
      expect(await (await before).text()).toContain('a #1')
      expect(await (await after).text()).toContain('a #2')
    }
    finally {
      Object.assign(globalThis, { cacheGate: undefined })
      await app.dispose()
    }
  })

  it('does not keep a background revalidation that started before the drop', async () => {
    const dir = invalidationApp({ 'src/routes/news.tsx': [
      'import { nextCount } from \'../state\'',
      'export const cache = { maxAge: \'200ms\', staleWhileRevalidate: \'1h\' }',
      'export async function load() { await (globalThis as { cacheGate?: Promise<void> }).cacheGate; return { n: nextCount(\'news\') } }',
      'export default function News({ data }: { data: { n: number } }) { return <h1>news #{data.n}</h1> }',
    ].join('\n') })
    const app = await testApp({ root: dir })
    try {
      expect(await read(app, '/news')).toBe('news #1')
      await Bun.sleep(250)
      const opened = Promise.withResolvers<void>()
      Object.assign(globalThis, { cacheGate: opened.promise })
      expect(await read(app, '/news')).toBe('news #1')
      await app.get('/drop?path=/news')
      opened.resolve()
      await Bun.sleep(50)
      Object.assign(globalThis, { cacheGate: undefined })
      expect(await read(app, '/news')).toBe('news #3')
    }
    finally {
      Object.assign(globalThis, { cacheGate: undefined })
      await app.dispose()
    }
  })

  it('drops the page in every process sharing the store', async () => {
    const dir = invalidationApp()
    const store = join(dir, 'shared.db')
    const one = await testApp({ root: dir, store })
    const two = await testApp({ root: dir, prebuilt: true, store })
    try {
      expect(await read(two, '/posts/a')).toBe('a #1')
      await one.get('/drop?tag=posts')
      const deadline = Date.now() + 2000
      let seen = await read(two, '/posts/a')
      while (seen === 'a #1' && Date.now() < deadline) {
        await Bun.sleep(20)
        seen = await read(two, '/posts/a')
      }
      expect(seen).toBe('a #2')
    }
    finally {
      await one.dispose()
      await two.dispose()
    }
  })

  it('reports a tag no route declares in prunelle check', async () => {
    const dir = invalidationApp({
      'src/routes/edit.ts': [
        'import { invalidateCache as drop } from \'prunelle/server\'',
        'export async function GET() { await drop({ tag: \'post\' }, { tag: \'posts\' }); return new Response(keep({ tag: \'other\' }).tag) }',
        'function keep(target: { tag: string }) { return target }',
      ].join('\n'),
    })
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.warnings.filter(w => w.includes('cache/unknown-tag'))).toEqual([
      'src/routes/edit.ts:2:42: warning: [cache/unknown-tag] invalidateCache() drops the tag "post", which no route declares, so it drops nothing: add it to the `tags` of a route\'s `export const cache`, or fix its name.',
    ])
  })

  it('rejects tags that are not a list of names written in the route', async () => {
    for (const [decl, expected] of [
      ['export const cache = { maxAge: \'1h\', tags: \'posts\' }', 'cache.tags must be a list of tag names'],
      ['const t = \'posts\'; export const cache = { maxAge: \'1h\', tags: [t] }', 'cache.tags must be a list of tag names'],
      ['export const cache = { maxAge: \'1h\', tags: [\'\'] }', 'cache.tags must be a list of tag names'],
    ]) {
      const dir = makeApp('prunelle-cache-tags-', { 'src/routes/index.tsx': `${decl!}\nexport default function Home() { return <main>ok</main> }\n` })
      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked.errors.some(e => e.includes(expected!))).toBe(true)
    }
    expect(formatCacheSpec(buildRouteCacheSpec(3_600_000, 3_600_000, ['posts', 'news']))).toBe('1h,tags=posts+news')
  })
})

describe('#384 routeCache SWR hardening for gated routes and invalidate cooldown reset', () => {
  it('clears failure cooldown on invalidate() so revalidation retries immediately', async () => {
    const cache = new RouteCache({ failureCooldownMs: 60_000 })
    const spec = buildRouteCacheSpec(100, 1000, ['posts'])
    cache.set('localhost/posts', '<h1>v1</h1>', { 'content-type': 'text/html' }, spec, 1000)

    let attempts = 0
    const errors: unknown[] = []
    expect(cache.revalidate('localhost/posts', async () => {
      attempts++
      throw new Error('upstream down')
    }, err => errors.push(err), 1200)).toBe(true)
    await Bun.sleep(20)
    expect(attempts).toBe(1)
    expect(errors).toHaveLength(1)

    // Still in failure cooldown -> suppressed.
    expect(cache.revalidate('localhost/posts', async () => { attempts++ }, () => {}, 1300)).toBe(false)
    expect(attempts).toBe(1)

    // After invalidate(), cooldown is cleared so revalidation runs immediately.
    cache.invalidate((_path, tags) => tags.includes('posts'))
    expect(cache.revalidate('localhost/posts', async () => { attempts++ }, () => {}, 1300)).toBe(true)
    await Bun.sleep(20)
    expect(attempts).toBe(2)
  })

  it('does not run unauthenticated cookie-less background SWR on dirMiddleware-gated cached routes', async () => {
    const dir = makeApp('prunelle-cache-gated-swr-', {
      'src/routes/members/_middleware.ts': [
        'import type { Middleware } from \'prunelle/server\'',
        'const g = globalThis as { gatedMwCalls?: number }',
        'const mw: Middleware = (ctx, next) => {',
        '  g.gatedMwCalls = (g.gatedMwCalls ?? 0) + 1',
        '  if (ctx.cookies.get(\'auth\') !== \'ok\') return new Response(\'Unauthorized\', { status: 401 })',
        '  return next()',
        '}',
        'export default mw',
      ].join('\n'),
      'src/routes/members/feed.tsx': [
        'export const cache = { maxAge: \'100ms\', staleWhileRevalidate: \'5s\' }',
        'const g = globalThis as { gatedRenderCount?: number }',
        'export function load() {',
        '  g.gatedRenderCount = (g.gatedRenderCount ?? 0) + 1',
        '  return { n: g.gatedRenderCount }',
        '}',
        'export default function Feed({ data }: { data: { n: number } }) { return <p>feed #{data.n}</p> }',
      ].join('\n'),
    })
    Object.assign(globalThis, { gatedMwCalls: 0, gatedRenderCount: 0 })
    const app = await testApp({ root: dir })
    // The cache's clock stands still, so a loaded machine cannot let the fresh entry go stale between two requests.
    app.clock.set(Date.now())
    try {
      // Unauthenticated request is blocked by middleware.
      expect((await app.get('/members/feed')).status).toBe(401)
      // Authenticated request populates cache (#1).
      const r1 = await app.get('/members/feed', { cookie: 'auth=ok' })
      expect(r1.status).toBe(200)
      expect(await r1.text()).toContain('feed #1')
      // Fresh hit serves cached #1 without re-rendering.
      const r2 = await app.get('/members/feed', { cookie: 'auth=ok' })
      expect(await r2.text()).toContain('feed #1')
      expect((globalThis as { gatedRenderCount?: number }).gatedRenderCount).toBe(1)

      // Stale: past the 100ms maxAge, inside the 5s SWR.
      app.clock.advance(150)
      const mwBefore = (globalThis as { gatedMwCalls?: number }).gatedMwCalls ?? 0
      // Stale hit revalidates synchronously on the authorized request (returns fresh #2 immediately, and no background unauthenticated request runs).
      const r3 = await app.get('/members/feed', { cookie: 'auth=ok' })
      expect(r3.status).toBe(200)
      expect(await r3.text()).toContain('feed #2')
      await Bun.sleep(60)
      // Only the single authorized middleware call happened (no extra cookie-less background SWR call), and cache now holds fresh #2!
      expect((globalThis as { gatedMwCalls?: number }).gatedMwCalls).toBe(mwBefore + 1)
      const r4 = await app.get('/members/feed', { cookie: 'auth=ok' })
      expect(await r4.text()).toContain('feed #2')
      expect((globalThis as { gatedRenderCount?: number }).gatedRenderCount).toBe(2)
    }
    finally {
      Object.assign(globalThis, { gatedMwCalls: undefined, gatedRenderCount: undefined })
      await app.dispose()
    }
  })
})

describe('#393 #394 #425 a cached route under plugin hooks and gates', () => {
  const counter = [
    'const g = globalThis as { gateRenders?: number }',
    'export const cache = { maxAge: \'100ms\', staleWhileRevalidate: \'5s\' }',
    'export function load() {',
    '  g.gateRenders = (g.gateRenders ?? 0) + 1',
    '  return { n: g.gateRenders }',
    '}',
    'export default function Page({ data }: { data: { n: number } }) { return <p>cached page #{data.n}</p> }',
  ].join('\n')
  const gate = definePlugin({
    name: 'gate',
    server(api) {
      api.use((ctx, next) => (ctx.request.headers.get('x-api-key') === 'k' ? next() : new Response('no', { status: 403 })), { scope: '/pm' })
      api.use((_ctx, next) => next(), { scope: '/free' })
    },
  })

  it('does not store or share a page whose plugin head or transformHtml read private request data', async () => {
    const reader = definePlugin({
      name: 'headreader',
      head(docHead, ctx) {
        if (ctx.consent?.has('analytics'))
          docHead.add('<meta name="consented" content="yes">')
      },
      transformHtml: (html, ctx) => (ctx.cookies.get('who') !== undefined ? html.replace('cached page', `hello ${ctx.cookies.get('who')}`) : html),
    })
    const dir = makeApp('prunelle-cache-hook-reads-', { 'src/routes/index.tsx': counter })
    const app = await testApp({ root: dir, plugins: [reader] })
    try {
      const a = await app.get('/', { cookie: 'who=alice' })
      expect(await a.text()).toContain('hello alice')
      expect(a.headers.get('cache-control')).toBe('private, no-store')
      const b = await app.get('/')
      const text = await b.text()
      expect(text).not.toContain('hello alice')
      expect(b.headers.get('age')).toBeNull()
    }
    finally {
      await app.dispose()
    }
  })

  it('sends the private cache-control on a dynamic route when a plugin scope covers one of its URLs', async () => {
    const vip = definePlugin({ name: 'vip', server(api) { api.use((ctx, next) => (ctx.request.headers.get('x-api-key') === 'k' ? next() : new Response('no', { status: 403 })), { scope: '/m/vip' }) } })
    const app = await testApp({ root: makeApp('prunelle-cache-plugin-gate-dyn-', { 'src/routes/m/[id].tsx': counter, 'src/routes/other/[id].tsx': counter }), plugins: [vip] })
    try {
      expect((await app.get('/m/vip', { 'x-api-key': 'k' })).headers.get('cache-control')).toBe('private, no-cache')
      expect((await app.get('/other/vip')).headers.get('cache-control')).toStartWith('public')
    }
    finally {
      await app.dispose()
    }
  })

  it('sends the private cache-control under a path-scoped plugin middleware, and keeps public under a kind-scoped one or none', async () => {
    const all = definePlugin({ name: 'all', server(api) { api.use((_ctx, next) => next()); api.use((_ctx, next) => next(), { scope: 'rendered' }) } })
    const files = { 'src/routes/pm.tsx': counter, 'src/routes/free.tsx': counter }
    const scoped = await testApp({ root: makeApp('prunelle-cache-plugin-gate-', files), plugins: [gate] })
    try {
      const pm = await scoped.get('/pm', { 'x-api-key': 'k' })
      expect(pm.headers.get('cache-control')).toBe('private, no-cache')
      expect((await scoped.get('/pm')).status).toBe(403)
      expect((await scoped.get('/free')).headers.get('cache-control')).toBe('private, no-cache')
    }
    finally {
      await scoped.dispose()
    }
    const everyRoute = await testApp({ root: makeApp('prunelle-cache-plugin-all-', files), plugins: [all] })
    try {
      expect((await everyRoute.get('/pm')).headers.get('cache-control')).toBe('public, s-maxage=1, stale-while-revalidate=5')
    }
    finally {
      await everyRoute.dispose()
    }
    const none = await testApp({ root: makeApp('prunelle-cache-no-gate-', files) })
    try {
      expect((await none.get('/pm')).headers.get('cache-control')).toBe('public, s-maxage=1, stale-while-revalidate=5')
    }
    finally {
      await none.dispose()
    }
  })

  it('still stores a cached route under i18n, seo and analytics web vitals, whose hooks read only what the URL decides', async () => {
    const files = {
      'prunelle.config.ts': `export default { lang: 'en', site: 'https://example.com', consent: { categories: ['analytics'] } }`,
      'src/routes/page.tsx': counter,
    }
    const app = await testApp({
      root: makeApp('prunelle-cache-first-party-hooks-', files),
      plugins: [
        i18n({ locales: ['en', 'fr'], defaultLocale: 'en', messages: { en: {}, fr: {} } }),
        seo({ name: 'Demo' }),
        analytics({ provider: plausible({ domain: 'example.com', fetch: async () => new Response('ok', { status: 202 }) }), webVitals: true, consentCategory: 'analytics' }),
      ],
    })
    try {
      for (const path of ['/page', '/fr/page']) {
        const first = await app.get(path)
        expect(first.headers.get('cache-control')).toStartWith('public')
        const again = await app.get(path)
        expect(again.headers.get('age')).not.toBeNull()
        expect(await again.text()).toBe(await first.text())
      }
    }
    finally {
      await app.dispose()
    }
  })

  it('refreshes a stale gated route on the request that passes the gate, whatever the gate reads', async () => {
    const dir = makeApp('prunelle-cache-gate-swr-', {
      'src/routes/pm.tsx': counter,
      'src/routes/dm/_middleware.ts': 'export default (ctx: { request: Request }, next: () => Promise<Response>) => (ctx.request.headers.get(\'x-api-key\') === \'k\' ? next() : new Response(\'no\', { status: 403 }))',
      'src/routes/dm/index.tsx': counter,
    })
    const app = await testApp({ root: dir, plugins: [gate] })
    try {
      for (const path of ['/pm', '/dm']) {
        Object.assign(globalThis, { gateRenders: 0 })
        const first = await app.get(path, { 'x-api-key': 'k' })
        expect(await first.text()).toContain('#1')
        await Bun.sleep(150)
        const stale = await app.get(path, { 'x-api-key': 'k' })
        expect(await stale.text()).toContain('#2')
        await Bun.sleep(30)
        expect(await (await app.get(path, { 'x-api-key': 'k' })).text()).toContain('#2')
      }
    }
    finally {
      Object.assign(globalThis, { gateRenders: undefined })
      await app.dispose()
    }
  })
})

describe('#436 scoped RouteCache invalidation, clear(), and lazy cache subscription', () => {
  const postsSpec = buildRouteCacheSpec(60_000, 60_000, ['posts'])
  const aboutSpec = buildRouteCacheSpec(60_000, 60_000, ['static'])

  it('scopes invalidate() for #inflight, #failedUntil, and active renders to matching entries only', async () => {
    const cache = new RouteCache({ failureCooldownMs: 60_000 })
    cache.set('localhost/posts/a', '<h1>a</h1>', {}, postsSpec, 1000)
    cache.set('localhost/about', '<h1>about</h1>', {}, aboutSpec, 1000)

    // Both keys fail revalidation and enter cooldown.
    let postRetries = 0
    let aboutRetries = 0
    cache.revalidate('localhost/posts/a', async () => { postRetries++; throw new Error('posts down') }, () => {}, 1100, postsSpec.tags)
    cache.revalidate('localhost/about', async () => { aboutRetries++; throw new Error('about down') }, () => {}, 1100, aboutSpec.tags)
    await Bun.sleep(20)
    expect(cache.revalidate('localhost/posts/a', async () => { postRetries++ }, () => {}, 1200, postsSpec.tags)).toBe(false)
    expect(cache.revalidate('localhost/about', async () => { aboutRetries++ }, () => {}, 1200, aboutSpec.tags)).toBe(false)

    // Both keys have active singleflight promises and active render handles.
    const postInflight = Promise.withResolvers<undefined>()
    const aboutInflight = Promise.withResolvers<undefined>()
    cache.trackInflight('localhost/posts/a', postInflight.promise, postsSpec.tags)
    cache.trackInflight('localhost/about', aboutInflight.promise, aboutSpec.tags)
    const postRender = cache.beginRender('localhost/posts/a', postsSpec.tags)
    const aboutRender = cache.beginRender('localhost/about', aboutSpec.tags)

    // Invalidating only `posts` leaves `about` completely intact.
    cache.invalidate(cacheTargetMatcher([{ tag: 'posts' }]))

    expect(cache.getInflight('localhost/posts/a')).toBeUndefined()
    expect(cache.getInflight('localhost/about')).toBe(aboutInflight.promise)
    expect(cache.revalidate('localhost/posts/a', async () => { postRetries++ }, () => {}, 1200, postsSpec.tags)).toBe(true)
    expect(cache.revalidate('localhost/about', async () => { aboutRetries++ }, () => {}, 1200, aboutSpec.tags)).toBe(false)
    expect(postRender.valid).toBe(false)
    expect(aboutRender.valid).toBe(true)
    expect(cache.set('localhost/posts/a', '<h1>stale</h1>', {}, postsSpec, 1200, postRender)).toBeUndefined()
    expect(cache.set('localhost/about', '<h1>fresh about</h1>', {}, aboutSpec, 1200, aboutRender)).toBeDefined()
    expect(cache.lookup('localhost/posts/a', 1200)).toBeUndefined()
    expect(cache.lookup('localhost/about', 1200)?.entry.html).toBe('<h1>fresh about</h1>')

    postRender.finish()
    aboutRender.finish()
    postInflight.resolve(undefined)
    aboutInflight.resolve(undefined)
    await Bun.sleep(20)
    expect(postRetries).toBe(2)
    expect(aboutRetries).toBe(1)
  })

  it('clear() bumps generation, drops inflight singleflight, and rejects active renders from storing', async () => {
    const cache = new RouteCache({ failureCooldownMs: 60_000 })
    cache.set('localhost/about', '<h1>v1</h1>', {}, aboutSpec, 1000)
    const inflight = Promise.withResolvers<undefined>()
    cache.trackInflight('localhost/about', inflight.promise, aboutSpec.tags)
    const render = cache.beginRender('localhost/about', aboutSpec.tags)
    const beforeGen = cache.generation

    cache.clear()

    expect(cache.size).toBe(0)
    expect(cache.bytes).toBe(0)
    expect(cache.generation).toBe(beforeGen + 1)
    expect(cache.getInflight('localhost/about')).toBeUndefined()
    expect(render.valid).toBe(false)
    expect(cache.set('localhost/about', '<h1>stale</h1>', {}, aboutSpec, 1100, render)).toBeUndefined()
    expect(cache.lookup('localhost/about', 1100)).toBeUndefined()
    render.finish()
    inflight.resolve(undefined)
  })

  it('keeps unrelated in-flight renders and singleflight cached when another route is invalidated', async () => {
    const dir = makeApp('prunelle-436-scoped-', {
      'src/state.ts': 'export const counts = new Map<string, number>()\nexport function nextCount(k: string) { const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); return n }\n',
      'src/routes/posts/[slug].tsx': [
        'import type { RouteContext } from \'prunelle/server\'',
        'import { nextCount } from \'../../state\'',
        'export const cache = { maxAge: \'1h\', tags: [\'posts\'] }',
        'export function load(ctx: RouteContext<\'/posts/[slug]\'>) { return { slug: ctx.params.slug, n: nextCount(ctx.params.slug) } }',
        'export default function Post({ data }: { data: { slug: string, n: number } }) { return <h1>{data.slug} #{data.n}</h1> }',
      ].join('\n'),
      'src/routes/about.tsx': [
        'import { nextCount } from \'../state\'',
        'export const cache = { maxAge: \'1h\', tags: [\'static\'] }',
        'export async function load() {',
        '  await (globalThis as { aboutGate?: Promise<void> }).aboutGate',
        '  return { n: nextCount(\'about\') }',
        '}',
        'export default function About({ data }: { data: { n: number } }) { return <h1>about #{data.n}</h1> }',
      ].join('\n'),
      'src/routes/drop.ts': [
        'import { invalidateCache } from \'prunelle/server\'',
        'export async function GET() { await invalidateCache({ tag: \'posts\' }); return new Response(\'ok\') }',
      ].join('\n'),
    })
    const app = await testApp({ root: dir })
    try {
      const gate = Promise.withResolvers<void>()
      Object.assign(globalThis, { aboutGate: gate.promise })
      // Start /about render (paused on gate)
      const firstAbout = app.get('/about')
      await Bun.sleep(20)
      // Invalidate unrelated `posts` tag while /about is in-flight
      await app.get('/drop')
      // Second /about request joins singleflight of the still-valid /about render
      const secondAbout = app.get('/about')
      await Bun.sleep(20)
      gate.resolve()
      expect(await (await firstAbout).text()).toContain('about #1')
      expect(await (await secondAbout).text()).toContain('about #1')
      // Third /about request is served from cache (still #1, with Age header)
      const thirdAbout = await app.get('/about')
      expect(thirdAbout.headers.get('age')).toBe('0')
      expect(await thirdAbout.text()).toContain('about #1')
    }
    finally {
      Object.assign(globalThis, { aboutGate: undefined })
      await app.dispose()
    }
  })

  it('does not subscribe to the shared store cache channel or poll SQLite when zero routes export cache', async () => {
    const dir = makeApp('prunelle-436-no-cache-', {
      'src/routes/index.tsx': 'export default function Home() { return <main>no cache</main> }\n',
    })
    const intervals = spyOn(globalThis, 'setInterval')
    const app = await testApp({ root: dir, store: join(dir, 'shared.db') })
    try {
      await Bun.sleep(40)
      expect(intervals.mock.calls.some(call => call[1] === SQLITE_POLL_MS)).toBe(false)
      expect((await app.get('/')).status).toBe(200)
    }
    finally {
      intervals.mockRestore()
      await app.dispose()
    }
  })

  it('tracks private header, bulk iteration, consent, ip, and non-URL locals reads without marking safe reads private', () => {
    const req = new Request('http://localhost/p', {
      headers: { 'accept-language': 'fr', 'cookie': 's=1', 'authorization': 'Bearer x' },
    })

    // Non-private header + URL-derived locals stay public
    const safe = makeRequestContext(req, { id: '1' })
    ;(safe.ctx.locals as Record<string, unknown>).locale = 'fr'
    markUrlDerivedLocals(safe.ctx.locals)
    const safeTracker = trackPrivateReads(safe.ctx)
    expect(safeTracker.ctx.request.headers.get('accept-language')).toBe('fr')
    expect((safeTracker.ctx.locals as Record<string, unknown>).locale).toBe('fr')
    expect(safeTracker.didReadPrivate()).toBe(false)

    // Private headers (`cookie`, `authorization`) and bulk iteration (`entries`, `Symbol.iterator`) mark private
    for (const read of [
      (t: ReturnType<typeof trackPrivateReads>) => t.ctx.request.headers.get('Cookie'),
      (t: ReturnType<typeof trackPrivateReads>) => t.ctx.request.headers.has('AUTHORIZATION'),
      (t: ReturnType<typeof trackPrivateReads>) => [...t.ctx.request.headers.entries()],
      (t: ReturnType<typeof trackPrivateReads>) => [...t.ctx.request.headers],
      (t: ReturnType<typeof trackPrivateReads>) => t.ctx.consent.has('analytics'),
      (t: ReturnType<typeof trackPrivateReads>) => t.ctx.ip,
      (t: ReturnType<typeof trackPrivateReads>) => (t.ctx.locals as Record<string, unknown>).user,
    ]) {
      const { ctx } = makeRequestContext(req, {})
      const tracker = trackPrivateReads(ctx)
      read(tracker)
      expect(tracker.didReadPrivate()).toBe(true)
    }
  })
})

describe('staleIfError fallback on export const cache', () => {
  it('emits stale-if-error in Cache-Control and serves stale HTML when load() throws after maxAge, without masking notFound() or surviving invalidateCache()', async () => {
    const dir = makeApp('prunelle-stale-if-error-', {
      'src/state.ts': [
        'export const state = { n: 0, mode: \'ok\' as \'ok\' | \'throw\' | \'notfound\' }',
      ].join('\n'),
      'src/routes/feed.tsx': [
        'import { notFound } from \'prunelle/server\'',
        'import { state } from \'../state\'',
        'export const cache = { maxAge: \'60ms\', staleWhileRevalidate: \'0s\', staleIfError: \'180ms\', tags: [\'feed\'] }',
        'export async function load() {',
        '  if (state.mode === \'throw\') throw new Error(\'upstream down\')',
        '  if (state.mode === \'notfound\') return notFound()',
        '  state.n++',
        '  return { n: state.n }',
        '}',
        'export default function Feed({ data }: { data: { n: number } }) { return <main>feed #{data.n}</main> }',
      ].join('\n'),
      'src/routes/set.ts': [
        'import type { RequestContext } from \'prunelle/server\'',
        'import { invalidateCache } from \'prunelle/server\'',
        'import { state } from \'../state\'',
        'export async function GET(ctx: RequestContext) {',
        '  const mode = ctx.url.searchParams.get(\'mode\')',
        '  if (mode === \'ok\' || mode === \'throw\' || mode === \'notfound\') state.mode = mode',
        '  if (ctx.url.searchParams.get(\'drop\') === \'1\') await invalidateCache({ tag: \'feed\' })',
        '  return new Response(\'ok\')',
        '}',
      ].join('\n'),
    })
    const errors: string[] = []
    const app = await testApp({
      root: dir,
      onError: (info) => { errors.push(info.error instanceof Error ? info.error.message : String(info.error)) },
    })
    try {
      const first = await app.get('/feed')
      expect(first.status).toBe(200)
      expect(first.headers.get('cache-control')).toContain('stale-if-error=1')
      expect(await first.text()).toContain('feed #1')

      // Check buildRouteCacheSpec formats multi-second staleIfError in Cache-Control.
      const spec = buildRouteCacheSpec(60_000, 120_000, [], 300_000)
      expect(spec.staleIfErrorMs).toBe(300_000)
      expect(spec.cacheControl).toBe('public, s-maxage=60, stale-while-revalidate=120, stale-if-error=300')

      // Wait past maxAge (60ms) while still within staleIfError (60ms + 180ms = 240ms), then break load().
      await Bun.sleep(80)
      await app.get('/set?mode=throw')
      const fallback = await app.get('/feed')
      expect(fallback.status).toBe(200)
      expect(await fallback.text()).toContain('feed #1')
      expect(errors).toContain('upstream down')

      // Explicit notFound() is never masked by stale-if-error.
      await app.get('/set?mode=notfound')
      const missing = await app.get('/feed')
      expect(missing.status).toBe(404)

      // Explicit invalidateCache() drops the fallback entry too, so throwing now returns 500.
      await app.get('/set?mode=throw&drop=1')
      const afterDrop = await app.get('/feed')
      expect(afterDrop.status).toBe(500)

      // Re-prime cache and verify expiry past staleIfError returns 500.
      await app.get('/set?mode=ok')
      const fresh = await app.get('/feed')
      expect(fresh.status).toBe(200)
      expect(await fresh.text()).toContain('feed #2')

      await app.get('/set?mode=throw')
      await Bun.sleep(270)
      const expired = await app.get('/feed')
      expect(expired.status).toBe(500)
    }
    finally {
      await app.dispose()
    }
  })
})

describe('action({ invalidates }) server & client invalidation', () => {
  it('validates invalidates targets at definition time', () => {
    expect(() => action(() => 'ok', { invalidates: ['posts'] })).toThrow(/starts? with "\/"|starting with "\/"/)
    expect(() => action(() => 'ok', { invalidates: [{ tag: '' }] })).toThrow(/empty tag/)
    const valid = action(() => 'ok', { invalidates: ['/posts', { tag: 'posts' }] })
    expect(valid.invalidates).toEqual(['/posts', { tag: 'posts' }])
  })

  it('invalidates cached routes on success (HTTP JSON, form submit, programmatic) and never on deny/validation/throw', async () => {
    const dir = makeApp('prunelle-action-invalidates-', {
      'src/state.ts': 'export let version = 1\nexport function bump() { version++ }\n',
      'src/actions/posts.ts': [
        'import { action } from \'prunelle/server\'',
        'import { bump } from \'../state\'',
        'const schema = {',
        '  \'~standard\': {',
        '    version: 1 as const,',
        '    vendor: \'test\',',
        '    validate: (v: unknown) => {',
        '      const o = v as { title?: string, mode?: string }',
        '      return typeof o?.title === \'string\' && o.title.length >= 2',
        '        ? { value: { title: o.title, mode: o.mode } }',
        '        : { issues: [{ message: \'Too short\', path: [\'title\'] }] }',
        '    },',
        '  },',
        '}',
        'export const savePost = action(schema, (input, ctx) => {',
        '  if (input.mode === \'deny\') return ctx.deny(403, \'Forbidden\')',
        '  if (input.mode === \'throw\') throw new Error(\'boom\')',
        '  bump()',
        '  return { saved: input.title }',
        '}, { invalidates: [\'/posts\', { tag: \'sidebar\' }] })',
      ].join('\n'),
      'src/routes/posts.tsx': [
        'import { version } from \'../state\'',
        'import { savePost } from \'../actions/posts\'',
        'export const cache = { maxAge: \'1h\', tags: [\'posts\'] }',
        'export default function Posts() { return <main data-v={String(version)}>posts v{version}<form action={savePost} method="post"><input name="title" /><button type="submit">Save</button></form></main> }',
      ].join('\n'),
      'src/routes/sidebar.tsx': [
        'import { version } from \'../state\'',
        'export const cache = { maxAge: \'1h\', tags: [\'sidebar\'] }',
        'export default function Sidebar() { return <aside>sidebar v{version}</aside> }',
      ].join('\n'),
      'src/routes/other.tsx': [
        'import { version } from \'../state\'',
        'export const cache = { maxAge: \'1h\', tags: [\'other\'] }',
        'export default function Other() { return <p>other v{version}</p> }',
      ].join('\n'),
      'src/routes/api/run.ts': [
        'import { savePost } from \'../../actions/posts\'',
        'export async function POST() { return Response.json(await savePost({ title: \'From API\' })) }',
      ].join('\n'),
    })
    const app = await testApp({ root: dir })
    try {
      const { savePost } = await app.import('src/actions/posts.ts') as { savePost: { url: string } }
      // Prime all 3 cached routes at v1.
      expect(await (await app.get('/posts')).text()).toContain('posts v1')
      expect(await (await app.get('/sidebar')).text()).toContain('sidebar v1')
      expect(await (await app.get('/other')).text()).toContain('other v1')

      // Validation error does NOT invalidate or emit x-pru-invalidates.
      const invalidRes = await app.submit(savePost as never, { title: 'a' })
      expect(invalidRes.status).toBe(400)
      expect(invalidRes.headers.get('x-pru-invalidates')).toBeNull()
      expect(await (await app.get('/posts')).text()).toContain('posts v1')

      // ctx.deny() does NOT invalidate or emit x-pru-invalidates.
      const denyRes = await app.submit(savePost as never, { title: 'Hello', mode: 'deny' })
      expect(denyRes.status).toBe(403)
      expect(denyRes.headers.get('x-pru-invalidates')).toBeNull()
      expect(await (await app.get('/posts')).text()).toContain('posts v1')

      // Thrown handler error does NOT invalidate.
      const throwRes = await app.submit(savePost as never, { title: 'Hello', mode: 'throw' })
      expect(throwRes.status).toBe(500)
      expect(throwRes.headers.get('x-pru-invalidates')).toBeNull()
      expect(await (await app.get('/posts')).text()).toContain('posts v1')

      // Successful JSON submit invalidates /posts and { tag: 'sidebar' } (leaving /other cached at v1) and sets x-pru-invalidates.
      const okRes = await app.submit(savePost as never, { title: 'Hello' })
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('x-pru-invalidates')).toBe(JSON.stringify(['/posts', { tag: 'sidebar' }]))
      expect(await (await app.get('/posts')).text()).toContain('posts v2')
      expect(await (await app.get('/sidebar')).text()).toContain('sidebar v2')
      expect(await (await app.get('/other')).text()).toContain('other v1')

      // Programmatic server call also invalidates server cache.
      const apiRes = await app.post('/api/run', {})
      expect(apiRes.status).toBe(200)
      expect(await (await app.get('/posts')).text()).toContain('posts v3')
      expect(await (await app.get('/sidebar')).text()).toContain('sidebar v3')
      expect(await (await app.get('/other')).text()).toContain('other v1')
    }
    finally {
      await app.dispose()
    }
  })

  it('client applyInvalidates dispatches pru:invalidate and refreshes matching regions or SPA views without duplicate fetches', async () => {
    const win = new Window({ url: 'http://localhost/posts/42' })
    const g = globalThis as Record<string, unknown>
    const saved = { window: g.window, document: g.document, location: g.location, CustomEvent: g.CustomEvent, CSS: g.CSS, __pruR: g.__pruR, __pruI: g.__pruI }
    try {
      win.document.body.innerHTML = '<section data-pru-region="feed"><div data-pru-region="nested"></div></section><aside data-pru-region="sidebar"></aside>'
      Object.assign(g, {
        window: win,
        document: win.document,
        location: win.location,
        CustomEvent: win.CustomEvent,
        CSS: { escape: (s: string) => s },
      })
      const events: unknown[] = []
      win.addEventListener('pru:invalidate', e => events.push((e as unknown as CustomEvent).detail))

      // Non-SPA page: tag refreshes matching region; path prefix refreshes top-level regions only (not nested child).
      const refreshed: string[] = []
      g.__pruR = (name: string) => refreshed.push(name)
      g.__pruI = undefined

      applyInvalidates(JSON.stringify([{ tag: 'sidebar' }]))
      expect(refreshed).toEqual(['sidebar'])
      expect(events).toEqual([{ targets: [{ tag: 'sidebar' }] }])

      refreshed.length = 0
      applyInvalidates(JSON.stringify(['/posts/*']))
      expect(refreshed).toEqual(['feed', 'sidebar'])

      // Non-matching path refreshes nothing.
      refreshed.length = 0
      applyInvalidates(JSON.stringify(['/settings']))
      expect(refreshed).toEqual([])

      // With SPA active: tag owned by a mounted region refreshes ONLY that region (no full SPA reload); path match or unmatched tag triggers SPA invalidate once.
      let spaCalls = 0
      g.__pruI = () => { spaCalls++ }

      refreshed.length = 0
      applyInvalidates(JSON.stringify([{ tag: 'sidebar' }]))
      expect(refreshed).toEqual(['sidebar'])
      expect(spaCalls).toBe(0)

      refreshed.length = 0
      applyInvalidates(JSON.stringify(['/posts/*']))
      expect(refreshed).toEqual([])
      expect(spaCalls).toBe(1)

      refreshed.length = 0
      applyInvalidates(JSON.stringify([{ tag: 'unmounted-tag' }]))
      expect(refreshed).toEqual([])
      expect(spaCalls).toBe(2)
    }
    finally {
      Object.assign(g, saved)
      await win.happyDOM.close()
    }
  })
})
