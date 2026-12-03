import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, createBuildCache } from '../src/build/index'
import { devServer } from '../src/dev/index'
import { images } from '../../plugin-images/src/plugin'
import { tailwind } from '../../plugin-tailwind/src/index'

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

describe('prunelle dev incremental client/server split, build-driven watch set, streaming & flat memory (#3548)', () => {
  it('skips client build on server-only edits and skips server build on client-only CSS edits', async () => {
    const dir = makeTemp('prunelle-dev-split-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })

    writeFileSync(join(dir, 'src/app.css'), 'body { color: rgb(1, 2, 3); }\n')
    writeFileSync(join(dir, 'src/components/Counter.tsx'), `
      import { signal } from 'prunelle'
      export default function Counter() {
        const count = signal(0)
        return <button onClick={() => count.value++}>{count.value}</button>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../app.css'
      import Counter from '../components/Counter'
      export default function Home() {
        return <main><h1>v1</h1><Counter /></main>
      }
    `)

    const srv = await devServer({ root: dir, port: 0 })
    try {
      const s0 = srv.stats()
      expect(s0.clientBuilds).toBe(1)
      expect(s0.serverBuilds).toBe(1)
      expect(s0.clientSkips).toBe(0)
      expect(s0.serverSkips).toBe(0)

      // 1. Server-only edit: change static SSR route copy without touching island or CSS
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        import '../app.css'
        import Counter from '../components/Counter'
        export default function Home() {
          return <main><h1>v2-server-only</h1><Counter /></main>
        }
      `)
      await srv.rebuild()
      const s1 = srv.stats()
      expect(s1.clientBuilds).toBe(1)
      expect(s1.clientSkips).toBeGreaterThanOrEqual(1)
      expect(s1.serverBuilds).toBe(2)
      expect(await (await fetch(srv.url)).text()).toContain('v2-server-only')

      // 2. Client-only CSS edit: server bundle is completely skipped!
      writeFileSync(join(dir, 'src/app.css'), 'body { color: rgb(9, 8, 7); }\n')
      await srv.rebuild()
      const s2 = srv.stats()
      expect(s2.clientBuilds).toBe(2)
      expect(s2.serverBuilds).toBe(2)
      expect(s2.serverSkips).toBeGreaterThanOrEqual(1)
      const html = await (await fetch(srv.url)).text()
      const cssHref = /<link[^>]+href="([^"]+\.css)"/.exec(html)?.[1]
      expect(cssHref).toBeDefined()
      expect(await (await fetch(`${srv.url}${cssHref}`)).text()).toContain('#090807')
    }
    finally {
      srv.stop()
    }
  })

  it('derives watch set from files the build actually read (including external workspace packages)', async () => {
    const dir = makeTemp('prunelle-dev-watch-graph-')
    const extPkgDir = makeTemp('prunelle-ext-pkg-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(extPkgDir, 'src'), { recursive: true })

    writeFileSync(join(extPkgDir, 'package.json'), JSON.stringify({ name: 'demo-shared', main: './src/index.ts' }))
    const extFile = join(extPkgDir, 'src/index.ts')
    writeFileSync(extFile, 'export const LABEL = "ext-v1"\n')
    symlinkSync(extPkgDir, join(dir, 'node_modules/demo-shared'))

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { LABEL } from 'demo-shared'
      export default function Home() {
        return <p>{LABEL}</p>
      }
    `)

    const srv = await devServer({ root: dir, port: 0 })
    try {
      expect(await (await fetch(srv.url)).text()).toMatch(/<p[^>]*>ext-v1<\/p>/)

      // Edit file OUTSIDE app `src/` inside symlinked workspace package — watcher must pick it up automatically!
      writeFileSync(extFile, 'export const LABEL = "ext-v2"\n')

      const deadline = Date.now() + 3000
      let html = ''
      while (Date.now() < deadline) {
        html = await (await fetch(srv.url)).text()
        if (/<p[^>]*>ext-v2<\/p>/.test(html))
          break
        await Bun.sleep(40)
      }
      expect(html).toMatch(/<p[^>]*>ext-v2<\/p>/)
    }
    finally {
      srv.stop()
    }
  })

  it('streams <Suspense> incrementally in prunelle dev while still injecting the reload script', async () => {
    const dir = makeTemp('prunelle-dev-suspense-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Suspense } from 'prunelle'

      async function SlowPanel() {
        await Bun.sleep(120)
        return <section>resolved-slow-chunk</section>
      }

      export default function Home() {
        return (
          <main>
            <h1>stream-head</h1>
            <Suspense fallback={<p>loading-fallback</p>}>
              <SlowPanel />
            </Suspense>
          </main>
        )
      }
    `)

    const srv = await devServer({ root: dir, port: 0 })
    try {
      const t0 = performance.now()
      const res = await fetch(srv.url)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBeNull()

      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let firstChunkAt = -1
      let full = ''
      let sawFallbackBeforeResolved = false

      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        const chunk = decoder.decode(value, { stream: true })
        full += chunk
        if (firstChunkAt === -1 && full.includes('loading-fallback')) {
          firstChunkAt = performance.now() - t0
          if (!full.includes('resolved-slow-chunk'))
            sawFallbackBeforeResolved = true
        }
      }
      const totalMs = performance.now() - t0

      expect(sawFallbackBeforeResolved).toBe(true)
      expect(firstChunkAt).toBeLessThan(totalMs - 40)
      expect(full).toContain('resolved-slow-chunk')
      expect(full).toContain('/_pru/dev-events')
    }
    finally {
      srv.stop()
    }
  })

  it('keeps heap memory and build directories bounded over 200 saves', async () => {
    const dir = makeTemp('prunelle-dev-mem200-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    const routeFile = join(dir, 'src/routes/index.tsx')
    writeFileSync(routeFile, 'export default function Home() { return <p>save-0</p> }\n')

    const srv = await devServer({ root: dir, port: 0 })
    try {
      let heapAfterWarmup = 0
      for (let i = 1; i <= 200; i++) {
        writeFileSync(routeFile, `export default function Home() { return <p>save-${i}</p> }\n`)
        await srv.rebuild()
        if (i === 20) {
          Bun.gc(true)
          heapAfterWarmup = process.memoryUsage().heapUsed
        }
      }

      Bun.gc(true)
      const heapAfter200 = process.memoryUsage().heapUsed
      const growthMb = (heapAfter200 - heapAfterWarmup) / (1024 * 1024)

      // About 3 MB over 180 saves; a copy of prunelle's runtime bundled into each save's server build kept about 44 MB.
      expect(growthMb).toBeLessThan(12)
      expect(await (await fetch(srv.url)).text()).toContain('save-200')

      // Old build directories are pruned (at most 2 kept + `server/`)
      const devEntries = readdirSync(join(dir, '.prunelle-dev'))
      const buildDirs = devEntries.filter(name => /^b\d+$/.test(name))
      expect(buildDirs.length).toBeLessThanOrEqual(2)
    }
    finally {
      srv.stop()
    }
  }, 30_000)

  it('#3633: preserves plugin-emitted client assets across cache.lastClient skips and guards @prunellejs/images pruneCache in dev mode', async () => {
    const dir = makeTemp('prunelle-3633-plugin-assets-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })

    // 1x1 valid PNG bytes
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    )
    writeFileSync(join(dir, 'src/assets/a.png'), pngBytes)
    writeFileSync(join(dir, 'src/assets/b.png'), pngBytes)

    // Pre-seed a stale-looking image cache file to verify pruneCache is skipped in dev mode
    const imgCacheDir = join(dir, '.prunelle-cache/images')
    mkdirSync(imgCacheDir, { recursive: true })
    const otherCachedVariant = join(imgCacheDir, 'unloaded-variant-320w.webp')
    writeFileSync(otherCachedVariant, 'cached-variant')

    writeFileSync(join(dir, 'src/components/Photo.tsx'), `
      import { signal } from 'prunelle'
      import photo from '../assets/a.png'
      export default function Photo() {
        const n = signal(0)
        return <button type="button" onClick={() => n.value++}><img src={photo.src} width={photo.width} height={photo.height} alt="" />{n.value}</button>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import Photo from '../components/Photo'
      export default function Home() {
        return <main><h1>v1</h1><Photo /></main>
      }
    `)

    // Plugin simulating bunPlugins collecting an asset on client pass only and emitting it in build(ctx)
    const clientOnlyAssetPlugin = (() => {
      let pending: Uint8Array | undefined
      return {
        name: 'test-client-asset',
        bunPlugins: ({ target }: { target: string }) => target !== 'client'
          ? []
          : [{
              name: 'capture-on-client',
              setup(b: import('bun').PluginBuilder) {
                b.onStart(() => {
                  pending = new TextEncoder().encode('client-only-emitted-ok')
                })
              },
            }],
        build(ctx: import('../src/plugins/index').BuildPluginContext) {
          if (pending !== undefined) {
            ctx.emitAsset('extra/client-only.txt', pending)
            pending = undefined
          }
        },
      }
    })()

    const cache = createBuildCache()
    const imgPlugin = images({ widths: [320], formats: ['webp'] })
    const m1 = await build({
      root: dir,
      outDir: '.dev-b1',
      dev: true,
      minify: false,
      prerender: false,
      copyPublic: false,
      cache,
      plugins: [imgPlugin, clientOnlyAssetPlugin],
    })
    expect(m1.assets).toContain('extra/client-only.txt')
    expect(existsSync(join(dir, '.dev-b1/client/extra/client-only.txt'))).toBe(true)
    // pruneCache MUST NOT delete unloaded variants in dev mode
    expect(existsSync(otherCachedVariant)).toBe(true)

    // Server-only edit: hits cache.lastClient so client bunPlugins does NOT re-run
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import Photo from '../components/Photo'
      export default function Home() {
        return <main><h1>v2-server-only</h1><Photo /></main>
      }
    `)
    const m2 = await build({
      root: dir,
      outDir: '.dev-b2',
      dev: true,
      minify: false,
      prerender: false,
      copyPublic: false,
      cache,
      plugins: [imgPlugin, clientOnlyAssetPlugin],
    })
    expect(cache.stats.clientSkips).toBe(1)
    expect(m2.assets).toContain('extra/client-only.txt')
    expect(existsSync(join(dir, '.dev-b2/client/extra/client-only.txt'))).toBe(true)
    const imgAssets = m2.assets.filter(a => a.startsWith('img/'))
    expect(imgAssets.length).toBeGreaterThan(0)
    for (const rel of imgAssets)
      expect(existsSync(join(dir, '.dev-b2/client', rel))).toBe(true)
    expect(existsSync(otherCachedVariant)).toBe(true)
  })

  it('invalidates cache.lastClient on static .tsx edits when a plugin sets affectsClientCss: true (#386)', async () => {
    const dir = makeTemp('prunelle-affects-client-css-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/app.css'), 'body { color: black; }\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../app.css'
      export default function Home() {
        return <main class="p-4">v1</main>
      }
    `)

    let cssPluginRuns = 0
    const cssScanningPlugin = {
      name: 'test-css-scanner',
      affectsClientCss: true,
      bunPlugins: ({ target }: { target: string }) => target !== 'client'
        ? []
        : [{
            name: 'scan-css',
            setup(b: import('bun').PluginBuilder) {
              b.onStart(() => { cssPluginRuns++ })
            },
          }],
    }

    const cache = createBuildCache()
    await build({ root: dir, outDir: '.dev-c1', dev: true, minify: false, prerender: false, copyPublic: false, cache, plugins: [cssScanningPlugin] })
    expect(cssPluginRuns).toBe(1)
    expect(cache.stats.clientBuilds).toBe(1)
    expect(cache.stats.clientSkips).toBe(0)

    // Unchanged rebuild still hits cache.lastClient
    await build({ root: dir, outDir: '.dev-c2', dev: true, minify: false, prerender: false, copyPublic: false, cache, plugins: [cssScanningPlugin] })
    expect(cssPluginRuns).toBe(1)
    expect(cache.stats.clientSkips).toBe(1)

    // Static .tsx edit invalidates cache.lastClient because affectsClientCss is true
    await Bun.sleep(20)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../app.css'
      export default function Home() {
        return <main class="p-8 bg-blue-500">v2</main>
      }
    `)
    await build({ root: dir, outDir: '.dev-c3', dev: true, minify: false, prerender: false, copyPublic: false, cache, plugins: [cssScanningPlugin] })
    expect(cssPluginRuns).toBe(2)
    expect(cache.stats.clientBuilds).toBe(2)
    expect(cache.stats.clientSkips).toBe(1)
  })

  it('#386: tailwind() rebuilds client CSS in prunelle dev when a static .tsx route adds a new utility class', async () => {
    const dir = makeTemp('prunelle-tw-dev-rebuild-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/app.css'), '@import "tailwindcss";\n')
    const routeFile = join(dir, 'src/routes/index.tsx')
    writeFileSync(routeFile, 'export default function Home() { return <main class="tw-v1">v1</main> }\n')

    const twMod = join(repoRoot, 'packages/plugin-tailwind/src/index.ts')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { readFileSync } from 'node:fs'
      import { tailwind } from ${JSON.stringify(twMod)}
      const mockTailwindPlugin = {
        name: 'mock-tailwind-scanner',
        setup(b: import('bun').PluginBuilder) {
          b.onLoad({ filter: /app\\.css$/ }, () => {
            const src = readFileSync(${JSON.stringify(routeFile)}, 'utf8')
            const rules = [...src.matchAll(/\\b(tw-[a-z0-9-]+)\\b/g)].map(m => \`.\${m[1]} { display: block; }\`).join('\\n')
            return { contents: rules || 'body { margin: 0; }', loader: 'css' as const }
          })
        },
      }
      export default { plugins: [tailwind({ bunPlugin: mockTailwindPlugin })] }
    `)

    expect(tailwind().affectsClientCss).toBe(true)

    const srv = await devServer({ root: dir, port: 0 })
    try {
      const readCss = async (): Promise<string> => {
        const html = await (await fetch(srv.url)).text()
        const href = /<link[^>]+href="([^"]+\.css)"/.exec(html)?.[1]
        expect(href).toBeDefined()
        return await (await fetch(`${srv.url}${href}`)).text()
      }

      const css1 = await readCss()
      expect(css1).toContain('.tw-v1')
      expect(css1).not.toContain('.tw-new-util')

      await Bun.sleep(20)
      writeFileSync(routeFile, 'export default function Home() { return <main class="tw-v1 tw-new-util">v2</main> }\n')
      await srv.rebuild()

      const css2 = await readCss()
      expect(css2).toContain('.tw-v1')
      expect(css2).toContain('.tw-new-util')
    }
    finally {
      srv.stop()
    }
  })

  it('#386: images() retains emittedAssets across dev cached rebuilds even when previous client/img is gone', async () => {
    const dir = makeTemp('prunelle-img-dev-retain-')
    linkPrunelle(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    )
    writeFileSync(join(dir, 'src/assets/hero.png'), pngBytes)
    writeFileSync(join(dir, 'src/app.css'), 'body { color: rgb(1, 2, 3); }\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../app.css'
      import hero from '../assets/hero.png'
      export default function Home() { return <main><img src={hero.src} width={hero.width} height={hero.height} alt="" /></main> }
    `)

    const cache = createBuildCache()
    const imgPlugin = images({ widths: [320], formats: ['webp'] })
    const m1 = await build({ root: dir, outDir: '.dev-r1', dev: true, minify: false, prerender: false, copyPublic: false, cache, plugins: [imgPlugin] })
    const imgAssets1 = m1.assets.filter(a => a.startsWith('img/'))
    expect(imgAssets1.length).toBeGreaterThan(0)

    // Remove previous client/img so restoreCachedPluginAssets cannot copy from disk; images() itself must re-emit on CSS-only rebuild
    rmSync(join(dir, '.dev-r1/client/img'), { recursive: true, force: true })
    await Bun.sleep(20)
    writeFileSync(join(dir, 'src/app.css'), 'body { color: rgb(4, 5, 6); }\n')

    const m2 = await build({ root: dir, outDir: '.dev-r2', dev: true, minify: false, prerender: false, copyPublic: false, cache, plugins: [imgPlugin] })
    expect(cache.stats.serverSkips).toBeGreaterThanOrEqual(1)
    for (const rel of imgAssets1) {
      expect(m2.assets).toContain(rel)
      expect(existsSync(join(dir, '.dev-r2/client', rel))).toBe(true)
    }
  })

  it('merges multiple USER_DATA_SERVICE providers via registerUserDataService and legacy provide() (#387)', async () => {
    const { createAppContext, registerUserDataService, USER_DATA_SERVICE } = await import('../src/plugins/index')
    const deleted: string[] = []
    const appCtx = createAppContext({ root: '/tmp', outDir: '/tmp/dist', publicDir: '/tmp/public', assetPrefix: '/_pru', dev: false })

    // Mix legacy api.provide() + registerUserDataService() + another api.provide()
    appCtx.provide(USER_DATA_SERVICE, {
      async exportUser(id) { return { posts: [`post-of-${id}`] } },
      async deleteUser(id) { deleted.push(`db:${id}`) },
    })
    registerUserDataService(appCtx, {
      async exportUser(id) { return { files: [`file-of-${id}`] } },
      async deleteUser(id) { deleted.push(`files:${id}`) },
    })
    appCtx.provide(USER_DATA_SERVICE, {
      async exportUser(id) { return { audit: [`audit-of-${id}`] } },
      async deleteUser(id) { deleted.push(`audit:${id}`) },
    })

    const merged = appCtx.inject(USER_DATA_SERVICE)!
    expect(await merged.exportUser('u42')).toEqual({
      posts: ['post-of-u42'],
      files: ['file-of-u42'],
      audit: ['audit-of-u42'],
    })
    await merged.deleteUser('u42')
    expect(deleted).toEqual(['db:u42', 'files:u42', 'audit:u42'])

    // Also works with a plain mock api (not backed by createAppContext)
    const bag = new Map<string, unknown>()
    const mockApi = {
      provide<T>(k: import('../src/plugins/services').ServiceKey<T>, v: T) { bag.set(k.name, v) },
      inject<T>(k: import('../src/plugins/services').ServiceKey<T>) { return bag.get(k.name) as T | undefined },
    }
    registerUserDataService(mockApi, { async exportUser() { return { a: 1 } }, async deleteUser() {} })
    registerUserDataService(mockApi, { async exportUser() { return { b: 2 } }, async deleteUser() {} })
    expect(await mockApi.inject(USER_DATA_SERVICE)!.exportUser('u1')).toEqual({ a: 1, b: 2 })
  })
})
