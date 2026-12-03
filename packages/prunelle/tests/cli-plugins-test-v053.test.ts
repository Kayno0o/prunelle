// Regression tests for Issue #68 (v0.5.3): `prunelle mcp`, `prunelle render`, `prunelle inspect`,
// plugin ordering, document head escaping/sync, `testApp`, and `testBrowser`.

import type { BundleReport } from '../src/build/report'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seo } from '../../plugin-seo/src/index'
import { formatInspectReport, inspectProject } from '../src/cli/inspect'
import { createPrunelleMcpDispatcher } from '../src/cli/mcp'
import { formatRenderResultBytes, renderUrl, writeRenderResult } from '../src/cli/render'
import { definePlugin, resolvePlugins, serviceKey } from '../src/plugins/index'
import { createDocumentHooks } from '../src/server/document'
import { createRenderContext } from '../src/ssr/context'
import { testApp, testBrowser } from '../src/test/index'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const tempDirs: string[] = []

function makeTempApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return dir
}

async function callMcpTool<T = Record<string, unknown>>(
  dispatcher: ReturnType<typeof createPrunelleMcpDispatcher>,
  name: string,
  args?: Record<string, unknown>,
): Promise<{ isError: boolean, text: string, data?: T }> {
  const res = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, ...(args !== undefined ? { arguments: args } : {}) },
  }) as { result?: { content: { type: 'text', text: string }[], isError?: boolean } }
  const payload = res.result!
  const text = payload.content[0]!.text
  if (payload.isError === true)
    return { isError: true, text }
  return { isError: false, text, data: JSON.parse(text) as T }
}

function bumpMtime(file: string, offsetMs = 2000): void {
  const future = new Date(Date.now() + offsetMs)
  utimesSync(file, future, future)
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('Issue #68: prunelle mcp fixes', () => {
  it('reloads edited prunelle.config.ts and local config imports immediately without restarting MCP', async () => {
    const root = makeTempApp('prunelle-v053-mcp-fresh-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n',
      'src/local-plugin.ts': `
        export function makePlugin() {
          return {
            name: 'local-v1',
            server(api: { route: (m: string, p: string, h: () => Response) => void }) {
              api.route('GET', '/_v1', () => new Response('v1'))
            },
          }
        }
      `,
      'prunelle.config.ts': `
        import { makePlugin } from './src/local-plugin'
        export default { plugins: [makePlugin()] }
      `,
    })
    const dispatcher = createPrunelleMcpDispatcher({ root })

    const first = await callMcpTool<{ routes: { path: string }[], plugins: { name: string }[] }>(dispatcher, 'inspect')
    expect(first.isError).toBe(false)
    expect(first.data?.plugins.map(p => p.name)).toEqual(['local-v1'])
    expect(first.data?.routes.some(r => r.path === '/_v1')).toBe(true)

    // Edit local imported helper without changing prunelle.config.ts itself
    writeFileSync(join(root, 'src/local-plugin.ts'), `
      export function makePlugin() {
        return {
          name: 'local-v2',
          server(api: { route: (m: string, p: string, h: () => Response) => void }) {
            api.route('GET', '/_v2', () => new Response('v2'))
          },
        }
      }
    `)
    const afterHelperEdit = await callMcpTool<{ routes: { path: string }[], plugins: { name: string }[] }>(dispatcher, 'inspect')
    expect(afterHelperEdit.isError).toBe(false)
    expect(afterHelperEdit.data?.plugins.map(p => p.name)).toEqual(['local-v2'])
    expect(afterHelperEdit.data?.routes.some(r => r.path === '/_v2')).toBe(true)

    // Edit prunelle.config.ts directly -> reflected in check & inspect immediately
    writeFileSync(join(root, 'prunelle.config.ts'), `
      export default {
        plugins: [{ name: 'inline-v3' }],
      }
    `)
    const afterCfgEdit = await callMcpTool<{ plugins: { name: string }[] }>(dispatcher, 'inspect')
    expect(afterCfgEdit.isError).toBe(false)
    expect(afterCfgEdit.data?.plugins.map(p => p.name)).toEqual(['inline-v3'])
  })

  it('build_analyze leaves no .prunelle-cache directory behind when it did not exist beforehand', async () => {
    const root = makeTempApp('prunelle-v053-mcp-ro-', {
      'src/components/Counter.tsx': `
        import { signal } from 'prunelle'
        export function Counter() {
          const count = signal(0)
          return <button type="button" onClick={() => count.value++}>Count {count.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import { Counter } from '../components/Counter'
        export default function Home() {
          return <main><h1>Analyze RO</h1><p>${'padding '.repeat(80)}</p><Counter /></main>
        }
      `,
      'public/big.txt': 'hello world '.repeat(200),
    })
    expect(existsSync(join(root, '.prunelle-cache'))).toBe(false)

    const dispatcher = createPrunelleMcpDispatcher({ root, allowWrite: false })
    const res = await callMcpTool<{ routes: { path: string }[] }>(dispatcher, 'build_analyze')
    expect(res.isError).toBe(false)
    expect(res.data?.routes.some(r => r.path === '/')).toBe(true)
    expect(existsSync(join(root, 'dist'))).toBe(false)
    expect(existsSync(join(root, '.prunelle-cache'))).toBe(false)
  })

  it('runBuildTool respects custom config.outDir when args.outDir is omitted', async () => {
    const root = makeTempApp('prunelle-v053-mcp-outdir-', {
      'prunelle.config.ts': `export default { outDir: 'custom-build', compliance: { legalNotice: false } }\n`,
      'src/routes/index.tsx': 'export default function Home() { return <h1>Custom Out</h1> }\n',
    })
    const dispatcher = createPrunelleMcpDispatcher({ root, allowWrite: true })
    const res = await callMcpTool<{ ok: boolean, outDir: string }>(dispatcher, 'build')
    expect(res.isError).toBe(false)
    expect(res.data?.ok).toBe(true)
    expect(res.data?.outDir).toBe('custom-build')
    expect(existsSync(join(root, 'custom-build/manifest.json'))).toBe(true)
    expect(existsSync(join(root, 'dist'))).toBe(false)
  })
})

describe('Issue #68: prunelle render fixes', () => {
  it('invalidates render cache on content/, messages/, and plugin.watchPaths edits', async () => {
    const root = makeTempApp('prunelle-v053-render-stamp-', {
      'content/hello.md': '# v1\n',
      'messages/en.json': '{"greeting":"hello v1"}\n',
      'extra/data.txt': 'alpha',
      'prunelle.config.ts': `
        export default {
          compliance: { legalNotice: false },
          plugins: [{ name: 'watcher', watchPaths: ['extra/data.txt'] }],
        }
      `,
      'src/routes/index.tsx': `
        import { readFileSync } from 'node:fs'
        import { join } from 'node:path'
        export function load() {
          return {
            md: readFileSync(join(${JSON.stringify('')}, 'content/hello.md'), 'utf8').trim(),
          }
        }
        export default function Home() {
          return <h1>Stamp Test</h1>
        }
      `,
    })
    // Point route load() cleanly at root via absolute paths
    writeFileSync(join(root, 'src/routes/index.tsx'), `
      import { readFileSync } from 'node:fs'
      export function load() {
        return {
          md: readFileSync(${JSON.stringify(join(root, 'content/hello.md'))}, 'utf8').trim(),
          msg: readFileSync(${JSON.stringify(join(root, 'messages/en.json'))}, 'utf8').trim(),
          extra: readFileSync(${JSON.stringify(join(root, 'extra/data.txt'))}, 'utf8').trim(),
        }
      }
      export default function Home({ data }: { data: { md: string, msg: string, extra: string } }) {
        return <p>{data.md}|{data.msg}|{data.extra}</p>
      }
    `)

    const r1 = await renderUrl({ root, url: '/' })
    expect(r1.reusedBuild).toBe(false)
    expect(r1.body).toContain('# v1')

    const r2 = await renderUrl({ root, url: '/' })
    expect(r2.reusedBuild).toBe(true)

    // Edit content/
    const mdFile = join(root, 'content/hello.md')
    writeFileSync(mdFile, '# v2\n')
    bumpMtime(mdFile, 2000)
    const r3 = await renderUrl({ root, url: '/' })
    expect(r3.reusedBuild).toBe(false)
    expect(r3.body).toContain('# v2')

    // Edit messages/
    const msgFile = join(root, 'messages/en.json')
    writeFileSync(msgFile, '{"greeting":"hello v2"}\n')
    bumpMtime(msgFile, 4000)
    const r4 = await renderUrl({ root, url: '/' })
    expect(r4.reusedBuild).toBe(false)
    expect(r4.body).toContain('hello v2')

    // Edit plugin.watchPaths file
    const extraFile = join(root, 'extra/data.txt')
    writeFileSync(extraFile, 'beta')
    bumpMtime(extraFile, 6000)
    const r5 = await renderUrl({ root, url: '/' })
    expect(r5.reusedBuild).toBe(false)
    expect(r5.body).toContain('beta')
  })

  it('skips build-time prerendering during renderUrl so rendering one URL does not prerender the whole site', async () => {
    const markerFile = join(tmpdir(), `prunelle-v053-prerender-marker-${Date.now()}.txt`)
    const root = makeTempApp('prunelle-v053-render-nopre-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>Fast Render</h1> }\n',
      'src/routes/heavy.tsx': `
        import { writeFileSync } from 'node:fs'
        export const prerender = true
        export function load() {
          writeFileSync(${JSON.stringify(markerFile)}, 'prerendered')
          return { ok: true }
        }
        export default function Heavy() { return <h1>Heavy</h1> }
      `,
    })
    try {
      const res = await renderUrl({ root, url: '/' })
      expect(res.status).toBe(200)
      expect(res.body).toContain('Fast Render')
      expect(existsSync(markerFile)).toBe(false)
    }
    finally {
      rmSync(markerFile, { force: true })
    }
  })

  it('handles concurrent renderUrl invocations safely via lock without clobbering the cached build', async () => {
    const root = makeTempApp('prunelle-v053-render-concurrent-', {
      'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n',
      'src/routes/about.tsx': 'export default function About() { return <h1>About</h1> }\n',
      'src/routes/api/ping.ts': 'export function GET() { return Response.json({ ok: true }) }\n',
    })

    const [a, b, c] = await Promise.all([
      renderUrl({ root, url: '/' }),
      renderUrl({ root, url: '/about' }),
      renderUrl({ root, url: '/api/ping' }),
    ])
    expect(a.status).toBe(200)
    expect(a.body).toContain('Home')
    expect(b.status).toBe(200)
    expect(b.body).toContain('About')
    expect(c.status).toBe(200)
    expect(JSON.parse(c.body)).toEqual({ ok: true })
    // Exactly one invocation built and the other two reused it cleanly
    expect([a.reusedBuild, b.reusedBuild, c.reusedBuild].filter(Boolean).length).toBe(2)
    expect(existsSync(join(root, '.prunelle-cache/render-build.lock'))).toBe(false)
  })

  it('preserves binary responses losslessly as Uint8Array bytes without UTF-8 corruption', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0xFE, 0x00, 0x80, 0xC3, 0x28])
    const root = makeTempApp('prunelle-v053-render-binary-', {
      'src/routes/api/icon.ts': `
        export function GET() {
          return new Response(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0xFE, 0x00, 0x80, 0xC3, 0x28]), {
            headers: { 'content-type': 'image/png' },
          })
        }
      `,
      'src/routes/api/logo.ts': `
        export function GET() {
          return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
            headers: { 'content-type': 'image/svg+xml' },
          })
        }
      `,
    })

    const png = await renderUrl({ root, url: '/api/icon' })
    expect(png.status).toBe(200)
    expect(png.isBinary).toBe(true)
    expect(png.bodyBytes).toEqual(pngBytes)
    expect(Buffer.from(png.body, 'base64')).toEqual(Buffer.from(pngBytes))

    const rawChunks: (string | Uint8Array)[] = []
    writeRenderResult(png, false, chunk => rawChunks.push(chunk))
    expect(rawChunks).toHaveLength(1)
    expect(rawChunks[0]).toBeInstanceOf(Uint8Array)
    expect(rawChunks[0]).toEqual(pngBytes)

    const withHeaders = formatRenderResultBytes(png, true)
    const splitIdx = Buffer.from(withHeaders).indexOf('\n\n')
    expect(splitIdx).toBeGreaterThan(0)
    expect(withHeaders.subarray(splitIdx + 2)).toEqual(pngBytes)

    // SVG is XML/text, NOT binary
    const svg = await renderUrl({ root, url: '/api/logo' })
    expect(svg.isBinary).toBe(false)
    expect(svg.body).toBe('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  })
})

describe('Issue #68: prunelle inspect fixes', () => {
  it('reports autoPrerender, local non-exported islands, status pages, custom param matchers, and shared appCtx services', async () => {
    const SHARED_SVC = serviceKey<{ prefix: string }>('test.inspect.shared')
    const root = makeTempApp('prunelle-v053-inspect-', {
      'src/params/sku.ts': `export function match(value: string): boolean { return /^[A-Z]{2}-\\d+$/.test(value) }\n`,
      'src/routes/_layout.tsx': 'export default function Layout({ children }: { children: unknown }) { return <main>{children}</main> }\n',
      'src/routes/_404.tsx': 'export default function NotFound() { return <h1>404</h1> }\n',
      'src/routes/admin/_401.tsx': 'export default function Unauthorized() { return <h1>401</h1> }\n',
      'src/routes/index.tsx': 'export default function Home() { return <h1>Static Home</h1> }\n',
      'src/routes/items/[code=sku].tsx': `
        import { signal } from 'prunelle'
        function LocalToggle() {
          const open = signal(false)
          return <button type="button" onClick={() => { open.value = !open.value }}>{open.value ? 'on' : 'off'}</button>
        }
        export default function Item({ params }: { params: { code: string } }) {
          return <section><h1>{params.code}</h1><LocalToggle /></section>
        }
      `,
      'prunelle.config.ts': `
        import { serviceKey } from 'prunelle/config'
        import { getAppContext } from ${JSON.stringify(join(PRUNELLE_PKG_DIR, 'src/plugins/context.ts'))}
        const KEY = serviceKey<{ prefix: string }>('test.inspect.shared')
        export default {
          autoPrerender: true,
          plugins: [
            {
              name: 'svc-provider',
              server(api: { provide: (k: unknown, v: unknown) => void }) {
                api.provide(KEY, { prefix: '/from-appctx' })
              },
            },
            {
              name: 'svc-consumer',
              after: ['svc-provider'],
              server(api: { route: (m: string, p: string, h: () => Response) => void }) {
                const svc = getAppContext()?.inject<{ prefix: string }>(KEY)
                if (svc !== undefined)
                  api.route('GET', svc.prefix, () => new Response('ok'))
              },
            },
          ],
        }
      `,
    })
    void SHARED_SVC

    const report = await inspectProject(root)

    // autoPrerender reflected on static cacheable index route
    const homeRoute = report.routes.find(r => r.path === '/')
    expect(homeRoute?.prerender).toBe(true)

    // Local non-exported island reports clean name and real interactivity reason
    const localIsland = report.islands.find(i => i.exportName === 'LocalToggle')
    expect(localIsland).toBeDefined()
    expect(localIsland?.file).toBe('src/routes/items/[code=sku].tsx')
    expect(localIsland?.reason).toMatch(/uses (signal|onClick)/)

    // Status pages & custom param matchers reported
    expect(report.statusPages).toEqual([
      { kind: '404', dirPattern: '/', file: 'src/routes/_404.tsx', layouts: ['src/routes/_layout.tsx'] },
      { kind: '401', dirPattern: '/admin', file: 'src/routes/admin/_401.tsx', layouts: ['src/routes/_layout.tsx'] },
    ])
    expect(report.paramMatchers).toEqual([
      { name: 'sku', file: 'src/params/sku.ts' },
    ])

    // Plugin route registered using getAppContext()?.inject() saw api.provide()
    expect(report.routes.some(r => r.path === '/from-appctx' && r.plugin === 'svc-consumer')).toBe(true)

    const formatted = formatInspectReport(report)
    expect(formatted).toContain('Status Pages (2):')
    expect(formatted).toContain('404  /  src/routes/_404.tsx')
    expect(formatted).toContain('Param Matchers (1):')
    expect(formatted).toContain('sku  src/params/sku.ts')
  })
})

describe('Issue #68: plugin ordering & document head escaping/sync', () => {
  it('never false-positives distinct short scoped plugins as typos in optional after lists', () => {
    const mcp = definePlugin({ name: '@prunellejs/mcp' })
    const pwaConsumer = definePlugin({ name: 'custom-a', after: ['@prunellejs/pwa'] })
    expect(resolvePlugins([mcp, pwaConsumer]).map(p => p.name)).toEqual(['@prunellejs/mcp', 'custom-a'])

    const spa = definePlugin({ name: '@prunellejs/spa' })
    const seoConsumer = definePlugin({ name: 'custom-b', after: ['@prunellejs/seo'] })
    expect(resolvePlugins([spa, seoConsumer]).map(p => p.name)).toEqual(['@prunellejs/spa', 'custom-b'])

    // Real 1-edit typo in package name or scope typo still throws
    const seoPlug = definePlugin({ name: '@prunellejs/seo' })
    expect(() => resolvePlugins([seoPlug, definePlugin({ name: 'bad-pkg', after: ['@prunellejs/soe'] })])).toThrow('did you mean "@prunellejs/seo"?')

    const images = definePlugin({ name: '@prunellejs/images' })
    expect(() => resolvePlugins([images, definePlugin({ name: 'bad-scope', after: ['@prunelle/images'] })])).toThrow('did you mean "@prunellejs/images"?')
  })

  it('escapes raw head.title without double-escaping entities and keeps headHtml and lang/htmlAttrs.lang in sync', async () => {
    let seenHeadHtmlAfterTitleChange = ''
    let seenLangAfterHtmlAttrsMutation = ''

    const pluginA = definePlugin({
      name: 'plugin-a',
      head(head) {
        head.title = `${head.title} & </title><script>alert(1)</script>`
        head.htmlAttrs.lang = 'fr'
      },
    })
    const pluginB = definePlugin({
      name: 'plugin-b',
      head(head) {
        seenHeadHtmlAfterTitleChange = head.headHtml
        seenLangAfterHtmlAttrsMutation = head.lang
      },
    })

    const hooks = createDocumentHooks({
      plugins: [pluginA, pluginB],
      lang: 'en',
      trustProxy: false,
      notifyError: () => {},
    })

    const rctx = createRenderContext()
    rctx.title = '<title>Tom &amp; Jerry</title>'
    const url = new URL('http://localhost/')
    const resolved = await hooks.resolveDocumentHead(rctx, undefined, url)

    // No raw closing title tag or script tag; existing &amp; is NOT double-escaped into &amp;amp;
    expect(resolved.head).toBe('<title>Tom &amp; Jerry &amp; &lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>')
    expect(seenHeadHtmlAfterTitleChange).toContain('<title>Tom &amp; Jerry &amp; &lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>')
    expect(seenLangAfterHtmlAttrsMutation).toBe('fr')
    expect(resolved.lang).toBe('fr')
    expect(resolved.htmlAttrs.lang).toBe('fr')

    // Also verify @prunellejs/seo with `&` in name/titleTemplate does not double-escape
    const seoPlugin = seo({ name: 'Acme & Co', titleTemplate: '%s | Acme & Co', site: 'https://example.test' })
    const seoHooks = createDocumentHooks({
      plugins: [seoPlugin],
      lang: 'en',
      trustProxy: false,
      notifyError: () => {},
    })
    const rctx2 = createRenderContext()
    rctx2.title = '<title>R&amp;D</title>'
    const seoResolved = await seoHooks.resolveDocumentHead(rctx2, undefined, url)
    expect(seoResolved.head).toContain('<title>R&amp;D | Acme &amp; Co</title>')
    expect(seoResolved.head).not.toContain('&amp;amp;')
  })
})

describe('Issue #68: testApp & testBrowser fixes', () => {
  it('forwards BuildOptions, supports dispose / asyncDispose, guards cookies, derives origin, and respects doFetch init', async () => {
    let shutdownCount = 0
    let analyzedReport: BundleReport | undefined
    const root = makeTempApp('prunelle-v053-testapp-', {
      'custom-public/hello.txt': 'from-custom-public',
      'src/routes/index.tsx': 'export default function Home() { return <h1>Static Page</h1> }\n',
      'src/routes/api/cookies.ts': `
        export function GET() {
          const headers = new Headers()
          headers.append('set-cookie', 'bad=100%ZZ; Path=/')
          headers.append('set-cookie', 'keep=alive; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/')
          headers.append('set-cookie', 'neg=gone; Max-Age=-5; Path=/')
          headers.append('set-cookie', 'old=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/')
          return new Response('ok', { headers })
        }
      `,
      'src/routes/api/echo.ts': `
        import type { RequestContext } from 'prunelle/server'
        export async function POST(ctx: RequestContext) {
          return ctx.json({
            origin: ctx.request.headers.get('origin'),
            custom: ctx.request.headers.get('x-custom'),
            body: await ctx.request.text(),
          })
        }
      `,
    })

    const shutdownPlugin = definePlugin({
      name: 'shutdown-tracker',
      server(api) {
        api.onShutdown(() => {
          shutdownCount++
        })
      },
    })

    {
      await using app = await testApp({
        root,
        publicDir: 'custom-public',
        autoPrerender: true,
        prerender: false,
        plugins: [shutdownPlugin],
        onAnalyze: (r) => {
          analyzedReport = r
        },
      })

      expect(analyzedReport).toBeDefined()
      // autoPrerender marked route as prerender: true, while prerender: false skipped writing prerendered files
      const idxRoute = app.manifest?.routes.find(r => r.path === '/')
      expect(idxRoute?.prerender).toBe(true)
      expect(idxRoute?.prerendered).toBeUndefined()

      // Custom publicDir forwarded
      const pubRes = await app.get('/hello.txt')
      expect(pubRes.status).toBe(200)
      expect(await pubRes.text()).toBe('from-custom-public')

      // Cookie handling: malformed %, negative Max-Age, past Expires, Max-Age precedence
      app.cookies.set('neg', 'before')
      app.cookies.set('old', 'before')
      const cookieRes = await app.get('/api/cookies')
      expect(cookieRes.status).toBe(200)
      expect(app.cookies.get('bad')).toBe('100%ZZ')
      expect(app.cookies.get('keep')).toBe('alive')
      expect(app.cookies.has('neg')).toBe(false)
      expect(app.cookies.has('old')).toBe(false)

      // post() derives Origin from absolute URL
      const postRes = await app.post('https://app.example.test/api/echo', { hi: 1 })
      expect(postRes.status).toBe(200)
      const postJson = await postRes.json() as { origin: string | null }
      expect(postJson.origin).toBe('https://app.example.test')

      // doFetch(Request, init) respects init overrides
      const baseReq = new Request('http://localhost/api/echo', { method: 'GET' })
      const overrideRes = await app.fetch(baseReq, {
        method: 'POST',
        headers: { 'origin': 'http://localhost', 'x-custom': 'overridden' },
        body: 'payload-123',
      })
      expect(overrideRes.status).toBe(200)
      const overrideJson = await overrideRes.json() as { origin: string | null, custom: string | null, body: string }
      expect(overrideJson).toEqual({ origin: 'http://localhost', custom: 'overridden', body: 'payload-123' })

      // dispose() is idempotent
      await app.dispose()
      expect(shutdownCount).toBe(1)
    }
    // asyncDispose after explicit dispose does not double-run shutdown hooks
    expect(shutdownCount).toBe(1)
  })

  it('testBrowser ignores media(...) islands on load, exposes live page.url, and closes context on open failure', async () => {
    const root = makeTempApp('prunelle-v053-browser-', {
      'src/components/DesktopOnly.tsx': `
        import { signal } from 'prunelle'
        export const hydrate = 'media((min-width: 99999px))'
        export function DesktopOnly() {
          const n = signal(0)
          return <button id="desktop-btn" type="button" onClick={() => n.value++}>{n.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import { DesktopOnly } from '../components/DesktopOnly'
        export default function Home() {
          return <main><h1>Media Test</h1><DesktopOnly /><a id="next-link" href="/next">Next</a></main>
        }
      `,
      'src/routes/next.tsx': 'export default function Next() { return <main><h1 id="next-heading">Next Page</h1></main> }\n',
    })

    const browser = await testBrowser({ root, timeout: 4000 })
    try {
      // Does not time out waiting for a non-matching media(...) island to hydrate
      const page = await browser.open('/')
      try {
        expect(page.url).toBe(`${browser.origin}/`)
        await page.click('#next-link')
        await page.waitFor('#next-heading')
        // Live getter reflects the new URL after navigation
        expect(page.url).toBe(`${browser.origin}/next`)
        expect(page.errors).toEqual([])
      }
      finally {
        await page.close()
      }

      // Navigation failure closes context cleanly without leaking
      await expect(browser.open('http://127.0.0.1:1/unreachable')).rejects.toThrow()
    }
    finally {
      await browser.close()
    }
  }, 30_000)
})
