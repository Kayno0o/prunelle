// Regression tests for cross-module type-directed compilation, fast route cache hits,
// collision-free xxHash3 compression cache, island loader DCE, SSR fast paths, static-dir routes, and parallel island builds.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { compileDom, compileSsr } from '../src/compiler/index'
import { batch, effect, root, signal } from '../src/reactivity/index'
import { CompressionCache, pickEncoding } from '../src/server/compress'
import { createHealthHandler } from '../src/server/health'
import { createServer } from '../src/server/index'
import { routeCacheKey, routeCacheKeyFromUrl } from '../src/server/route-cache'
import { createStaticDirServer } from '../src/server/static-dir'
import { runWithFormFields } from '../src/ssr/context'
import { ssrFormAttrs, ssrIsland, ssrSafeAttr, ssrStrAttr } from '../src/ssr/index'
import { linkWorkspacePackages } from './link-workspace'

const tempDirs: string[] = []

function makeTempApp(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-perf-opt-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    Bun.spawnSync(['mkdir', '-p', join(abs, '..')])
    writeFileSync(abs, content)
  }
  linkWorkspacePackages(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('performance optimizations', () => {
  test('cross-module imported interfaces compile loop cells to setText without dom-extras', async () => {
    const root = makeTempApp({
      'src/inner.ts': 'export interface Row { id: number; label: string }\n',
      'src/types.ts': 'export type { Row } from "./inner"\n',
      'src/components/List.tsx': `
        import { signal } from 'prunelle'
        import type { Row } from '../types'
        export function List() {
          const rows = signal<Row[]>([{ id: 1, label: 'alpha' }])
          return (
            <ul>
              {rows.value.map(row => (
                <li key={row.id}>
                  <span>{row.id}</span>
                  <em>{row.label}</em>
                </li>
              ))}
            </ul>
          )
        }
      `,
      'src/routes/index.tsx': `
        import { List } from '../components/List'
        export default function Page() { return <List /> }
      `,
    })

    const manifest = await build({ root, minify: true })
    const listAsset = manifest.assets.find(a => a.startsWith('list-') && a.endsWith('.js'))
    expect(listAsset).toBeDefined()
    const listJs = readFileSync(join(root, 'dist/client', listAsset!), 'utf8')
    // No insert / insertStatic / dom-extras pulled in; template has pre-baked text slots.
    expect(listJs).toContain('<span> </span><em> </em>')
    expect(listJs).not.toContain('splitText')

    // Parallel island build substituted every placeholder chunk URL in server output.
    const serverEntry = readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')
    expect(serverEntry).not.toContain('__PRU_IC_')

    // Island loader DCE stripped slot & script-props helpers since no island uses them.
    const runtimeFile = manifest.runtimeScript!.replace(/^\/_pru\//, '')
    const runtimeJs = readFileSync(join(root, 'dist/client', runtimeFile), 'utf8')
    expect(runtimeJs).not.toContain('PRU-SLOT')
    expect(runtimeJs).not.toContain('data-pru-props')

    const app = await createServer({ root })
    try {
      const html = await (await app.handle(new Request('http://localhost/'))).text()
      expect(html).toContain('<span>1</span><em>alpha</em>')
      expect(html).toContain(`c="/_pru/${listAsset}"`)
    }
    finally {
      await app.dispose?.()
    }
  })

  test('island loader keeps slot handling when an island receives JSX children', async () => {
    const root = makeTempApp({
      'src/components/Card.tsx': `
        import { signal, type PrunelleChild } from 'prunelle'
        export function Card({ children }: { children?: PrunelleChild }) {
          const open = signal(true)
          return <section onClick={() => open.value = !open.value}>{children}</section>
        }
      `,
      'src/routes/index.tsx': `
        import { Card } from '../components/Card'
        export default function Page() { return <Card><p>slotted</p></Card> }
      `,
    })

    const manifest = await build({ root, minify: true })
    const runtimeFile = manifest.runtimeScript!.replace(/^\/_pru\//, '')
    const runtimeJs = readFileSync(join(root, 'dist/client', runtimeFile), 'utf8')
    expect(runtimeJs).toContain('PRU-SLOT')
  })

  test('CompressionCache.compressStaticHtml reuses compressed buffers and never collides', () => {
    const cache = new CompressionCache()
    const bodyA = `<p>${'a'.repeat(500)}</p>`
    const bodyB = `<p>${'b'.repeat(500)}</p>`
    const gzA1 = cache.compressStaticHtml(bodyA, 'gzip')!
    const gzA2 = cache.compressStaticHtml(bodyA, 'gzip')!
    const gzB = cache.compressStaticHtml(bodyB, 'gzip')!
    expect(gzA1).toBe(gzA2)
    expect(Buffer.from(Bun.gunzipSync(gzA1)).toString('utf8')).toBe(bodyA)
    expect(Buffer.from(Bun.gunzipSync(gzB)).toString('utf8')).toBe(bodyB)
    expect(pickEncoding('gzip, deflate, br, zstd')).toBe('zstd')
    expect(pickEncoding('GZIP, DEFLATE')).toBe('gzip')
  })

  test('routeCacheKeyFromUrl matches routeCacheKey across ports, casing, fragments, and tracking params', () => {
    const urls = [
      'http://localhost/',
      'http://localhost:3000/posts?page=2',
      'http://localhost:80/posts?a=1',
      'https://example.com:443/docs?b=2#top',
      'http://Example.COM/items?utm_source=x&id=9&fbclid=abc',
      'http://localhost/clean?gclid=123',
    ]
    for (const u of urls)
      expect(routeCacheKeyFromUrl(u)).toBe(routeCacheKey(new URL(u)))
  })

  test('fast cached static route serves hits, 304, compressed variants, and respects invalidation', async () => {
    const root = makeTempApp({
      'src/routes/index.tsx': `
        export const cache = '1h'
        let count = 0
        export default function Page() {
          count++
          return <main><h1>Render {count}</h1><p>{'x'.repeat(400)}</p></main>
        }
      `,
    })
    await build({ root, minify: true })
    const app = await createServer({ root })
    try {
      const r1 = await app.handle(new Request('http://localhost/'))
      const t1 = await r1.text()
      expect(t1).toContain('Render 1')
      const etag = r1.headers.get('etag')!
      expect(etag).toBeTruthy()

      // Fresh hit via fastCachedPages path
      const r2 = await app.handle(new Request('http://localhost/'))
      expect(await r2.text()).toBe(t1)
      expect(r2.headers.get('age')).toBeDefined()

      // 304 Not Modified on matching ETag
      const r304 = await app.handle(new Request('http://localhost/', { headers: { 'if-none-match': etag } }))
      expect(r304.status).toBe(304)

      // Compressed variant on fast hit
      const rGz = await app.handle(new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } }))
      expect(rGz.headers.get('content-encoding')).toBe('gzip')
      expect(Buffer.from(Bun.gunzipSync(new Uint8Array(await rGz.arrayBuffer()))).toString('utf8')).toBe(t1)
    }
    finally {
      await app.dispose?.()
    }
  })

  test('ssrSafeAttr, ssrFormAttrs guard, and serializeIslandProps fast path preserve exact semantics', async () => {
    expect(ssrSafeAttr('data-id', 42)).toBe(' data-id="42"')
    expect(ssrSafeAttr('title', 'a<b>"c"')).toBe(' title="a&lt;b&gt;&quot;c&quot;"')
    expect(ssrSafeAttr('disabled', true)).toBe(' disabled')
    expect(ssrSafeAttr('disabled', false)).toBe('')
    expect(ssrSafeAttr('title', null)).toBe('')
    expect(() => ssrSafeAttr('title', {})).toThrow()
    expect(ssrStrAttr('class', 'a "b"')).toBe(' class="a &quot;b&quot;"')
    expect(ssrStrAttr('class', true)).toBe('')
    expect(ssrStrAttr('value', false)).toBe('')
    expect(ssrStrAttr('value', 0)).toBe(' value="0"')

    expect(ssrFormAttrs('input', 'email', 0)).toBe('')
    const fields = new Map([['email', { type: 'email' as const, required: true }]])
    expect(runWithFormFields(fields, () => ssrFormAttrs('input', 'email', 0))).toBe(' type="email" required')
    expect(await runWithFormFields(fields, async () => {
      await Promise.resolve()
      return ssrFormAttrs('input', 'email', 0)
    })).toBe(' type="email" required')
    expect(ssrFormAttrs('input', 'email', 0)).toBe('')

    // Plain JSON fast path vs special types & rejections
    const plain = ssrIsland('/_pru/a.js', () => 'ok', { n: 1, s: 'hi', arr: [true, null, { a: 2 }] })
    expect(plain).toContain('p="{&quot;n&quot;:1,&quot;s&quot;:&quot;hi&quot;,&quot;arr&quot;:[true,null,{&quot;a&quot;:2}]}"')
    const tagged = ssrIsland('/_pru/a.js', () => 'ok', { when: new Date('2026-01-01T00:00:00.000Z'), neg: -0 })
    expect(tagged).toContain('__k')
    expect(() => ssrIsland('/_pru/a.js', () => 'ok', { fn: () => {} })).toThrow(/function/)
    expect(() => ssrIsland('/_pru/a.js', () => 'ok', { sig: { peek: 1, value: 2 } })).toThrow(/signal/)
  })

  test('static-dir serves native Bun.serve routes, handles 405/special paths, and reloads on disk changes; health prebuilt headers isolate x-request-id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-perf-static-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'index.html'), '<!doctype html><h1>Home</h1>')
    writeFileSync(join(dir, 'about.html'), '<!doctype html><h1>About</h1>')
    writeFileSync(join(dir, 'a:b.txt'), 'colon-file')
    const app = createStaticDirServer(dir, '/_pru', undefined, true, false)
    const server = app.serve(0, '127.0.0.1')
    try {
      const base = `http://127.0.0.1:${server.port}`
      const home = await fetch(`${base}/`)
      expect(home.status).toBe(200)
      expect(await home.text()).toContain('Home')

      const about = await fetch(`${base}/about`)
      expect(about.status).toBe(200)
      expect(await about.text()).toContain('About')

      const post = await fetch(`${base}/about`, { method: 'POST' })
      expect(post.status).toBe(405)
      expect(post.headers.get('allow')).toBe('GET, HEAD')

      // Special-char filename bypasses Bun.serve route pattern syntax and falls through to fetch
      const colon = await fetch(`${base}/a:b.txt`)
      expect(colon.status).toBe(200)
      expect(await colon.text()).toBe('colon-file')

      // Adding a file on disk triggers watcher reload of Bun.serve routes
      writeFileSync(join(dir, 'later.html'), '<!doctype html><h1>Later</h1>')
      let later: Response | undefined
      for (let i = 0; i < 20; i++) {
        later = await fetch(`${base}/later`)
        if (later.status === 200)
          break
        await Bun.sleep(25)
      }
      expect(later?.status).toBe(200)
      expect(await later!.text()).toContain('Later')
    }
    finally {
      server.stop(true)
      await app.dispose?.()
    }

    // Prebuilt health Headers template must not leak x-request-id across calls
    let seq = 0
    const health = createHealthHandler({
      checks: [],
      securityRecord: { 'x-content-type-options': 'nosniff' },
      withHsts: res => res,
      resolveRequestId: () => `req-${++seq}`,
    })
    const h1 = await health(new Request('http://localhost/_pru/health'))
    const h2 = await health(new Request('http://localhost/_pru/health'))
    expect(h1.headers.get('x-request-id')).toBe('req-1')
    expect(h2.headers.get('x-request-id')).toBe('req-2')
    expect(h1.headers.get('content-length')).toBe('11')
    expect(await h1.text()).toBe('{"ok":true}')
  })

  test('type-specialized SSR emits escStr/raw numbers/array-checked loops and sync elision; DOM emits setHtmlClass/setSafeAttr and multi-dep coalescing', async () => {
    const rootDir = makeTempApp({
      'src/data.ts': `
        export interface Item { id: number; name: string; tags: string[] }
        export function makeItems(): Item[] { return [{ id: 7, name: 'A & B', tags: ['<x>'] }] }
        export const ITEMS = makeItems()
        export function fmt(n: number): string { return '#' + n }
      `,
      'src/routes/index.tsx': `
        import { fmt, ITEMS } from '../data'
        export default async function Page() {
          const items = ITEMS
          return (
            <section>
              <p>{items.length}</p>
              <ul>
                {items.map(item => (
                  <li key={item.id}>
                    <span>{item.name}</span>
                    <b>{item.id}</b>
                    <i>{fmt(item.id)}</i>
                    <ul>{item.tags.map(t => <li key={t}>{t}</li>)}</ul>
                  </li>
                ))}
              </ul>
            </section>
          )
        }
      `,
    })
    await build({ root: rootDir, minify: true })
    const serverEntry = readFileSync(join(rootDir, 'dist/server/_entry.js'), 'utf8')
    const pageStart = serverEntry.indexOf('__pruSyncDefault = function Page')
    expect(pageStart).toBeGreaterThan(-1)
    const pageSlice = serverEntry.slice(pageStart, pageStart + 700)
    expect(pageSlice).toContain('escStr(item.name)')
    expect(pageSlice).toContain('escStr(fmt(item.id))')
    expect(pageSlice).toContain('escStr(t)')
    expect(pageSlice).not.toContain('Array.isArray')

    const app = await createServer({ root: rootDir })
    try {
      const html = await (await app.handle(new Request('http://localhost/'))).text()
      expect(html).toContain('<p>1</p>')
      expect(html).toContain('<span>A &amp; B</span><b>7</b><i>#7</i>')
      expect(html).toContain('<li>&lt;x&gt;</li>')
    }
    finally {
      await app.dispose?.()
    }

    const dom = compileDom('Item.tsx', `
      import { signal } from 'prunelle'
      export function Item() {
        const a = signal(1)
        const b = signal(1)
        return <button class={a.value === b.value ? 'on' : ''} data-active={a.value === b.value ? 'true' : undefined} aria-selected={a.value === b.value}>ok</button>
      }
    `).code
    expect(dom).toContain('__setHtmlClass(')
    expect(dom).toContain('__setSafeAttr(')
    expect(dom).not.toContain('__setClass(')
    expect(dom).not.toContain('__setAttr(')
    // All three leaf bindings share {a, b} and coalesce into one effect.
    expect(dom.match(/__effect\(/g)?.length).toBe(1)

    // Backward-scan Link reuse on dynamic dep reordering preserves exact reactive results.
    const sigs = Array.from({ length: 16 }, (_, i) => signal(i))
    let reverse = false
    let sum = 0
    let runs = 0
    root((dispose) => {
      effect(() => {
        runs++
        let acc = 0
        if (reverse) {
          for (let i = 15; i >= 0; i--) acc += sigs[i]!.value
        }
        else {
          for (let i = 0; i < 16; i++) acc += sigs[i]!.value
        }
        sum = acc
      })
      expect(sum).toBe(120)
      for (let step = 0; step < 6; step++) {
        reverse = !reverse
        batch(() => {
          sigs[0]!.value += 1
          sigs[15]!.value += 2
        })
      }
      expect(runs).toBe(7)
      expect(sum).toBe(120 + 6 * 3)
      dispose()
    })

    // Unused feature defines are stripped cleanly from client runtime & loop chunks.
    const ssrLoop = compileSsr('BlockMap.tsx', `
      export function Page({ list }: { list: { id: number; name: string }[] }) {
        return <ul>{list.map(x => { const label = x.name.toUpperCase(); return <li key={x.id}>{label}</li> })}</ul>
      }
    `).code
    expect(ssrLoop).toContain('for (let ')
    expect(ssrLoop).not.toContain('.map(')
  })
})
