import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { devServer } from '../src/dev/index'
import { createServer } from '../src/server/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeApp, makeTemp } = useTempFixtures()

describe('PrunellePlugin lifecycle hooks (check, watchPaths, addRouteStyle, addRouteHead) & @prunellejs/spa (#3522)', () => {
  it('runs plugin check(ctx) hooks during prunelle check (including @prunellejs/i18n missing keys)', async () => {
    const dir = makeTemp('prunelle-plugin-check-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() { return <h1>Hi</h1> }
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { i18n } from '@prunellejs/i18n'
      export default defineConfig({
        plugins: [
          i18n({
            locales: ['en', 'fr'],
            defaultLocale: 'en',
            messages: {
              en: { hello: 'Hello', bye: 'Goodbye' },
              fr: { hello: 'Bonjour' },
            },
          }),
          {
            name: 'custom-validator',
            check(ctx) {
              ctx.error('custom-validator: missing required manifest')
            },
          },
        ],
      })
    `)

    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('[i18n] fr: missing translation key "bye"'))).toBe(true)
    expect(res.errors.some(e => e.includes('custom-validator: missing required manifest'))).toBe(true)
  })

  it('applies BuildPluginContext.addRouteStyle() and addRouteHead() only to the target route', async () => {
    const dir = makeTemp('prunelle-route-hooks-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() { return <h1>Home</h1> }
    `)
    writeFileSync(join(dir, 'src/routes/pricing.tsx'), `
      export default function Pricing() { return <h1>Pricing</h1> }
    `)

    const routePlugin = {
      name: 'route-specific-plugin',
      build(ctx: import('../src/plugins/index').BuildPluginContext) {
        const href = ctx.emitAsset('pricing-extra.css', '.tier{font-weight:700}')
        ctx.addRouteStyle('/pricing', href)
        ctx.addRouteHead('/pricing', '<meta name="pricing-tier" content="pro">')
      },
    }

    await build({ root: dir, plugins: [routePlugin] })
    const app = await createServer({ root: dir, plugins: [routePlugin] })

    const homeHtml = await (await app.handle(new Request('http://localhost/'))).text()
    expect(homeHtml).not.toContain('pricing-extra.css')
    expect(homeHtml).not.toContain('pricing-tier')

    const pricingHtml = await (await app.handle(new Request('http://localhost/pricing'))).text()
    expect(pricingHtml).toContain('pricing-extra.css')
    expect(pricingHtml).toContain('<meta name="pricing-tier" content="pro">')
  })

  it('watches plugin-declared watchPaths in prunelle dev and rebuilds on change', async () => {
    const dir = makeTemp('prunelle-watch-paths-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'content'), { recursive: true })

    const notePath = join(dir, 'content/banner.txt')
    writeFileSync(notePath, 'Initial Banner')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      export default defineConfig({
        plugins: [{ name: 'content-watch', watchPaths: ['content'] }],
      })
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { readFileSync } from 'node:fs'
      export default function Home() {
        return <p>{readFileSync(${JSON.stringify(notePath)}, 'utf8')}</p>
      }
    `)

    const srv = await devServer({ root: dir, port: 0 })
    const ac = new AbortController()
    try {
      expect(await (await fetch(`${srv.url}/`)).text()).toContain('Initial Banner')

      const sseRes = await fetch(`${srv.url}/_pru/dev-events`, { signal: ac.signal })
      const reader = sseRes.body!.getReader()
      const dec = new TextDecoder()

      await Bun.sleep(60)
      writeFileSync(notePath, 'Updated Banner')

      let buf = ''
      const deadline = Date.now() + 4000
      while (!buf.includes('data: reload') && Date.now() < deadline) {
        const { done, value } = await reader.read()
        if (done)
          break
        buf += dec.decode(value)
      }
      expect(buf).toContain('data: reload')
      expect(await (await fetch(`${srv.url}/`)).text()).toContain('Updated Banner')
    }
    finally {
      ac.abort()
      srv.stop()
    }
  })

  it('supports @prunellejs/spa head stylesheet/meta diffing, AbortController cancellation, and prefetch cache', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    let fetchCount = 0
    try {
      document.documentElement.setAttribute('lang', 'en')
      document.head.innerHTML = [
        '<title>Home</title>',
        '<link rel="stylesheet" href="/_pru/shared.css">',
        '<link rel="stylesheet" href="/_pru/home.css">',
        '<meta name="description" content="Home desc">',
        '<link rel="canonical" href="http://localhost/">',
      ].join('')
      document.body.innerHTML = '<main>Home body</main><div data-persist="player" id="keep">LIVE</div>'

      // Stub fetch for /about, /slow, /fast
      const pages: Record<string, string> = {
        'http://localhost/about': `<!DOCTYPE html><html lang="fr"><head><title>About</title><link rel="stylesheet" href="/_pru/shared.css"><link rel="stylesheet" href="/_pru/about.css"><meta name="description" content="About desc"><link rel="canonical" href="http://localhost/about"></head><body><main>About body</main><div data-persist="player">REPLACED</div><section id="sec">Anchor</section></body></html>`,
        'http://localhost/fast': `<!DOCTYPE html><html lang="en"><head><title>Fast</title><link rel="stylesheet" href="/_pru/shared.css"></head><body><main>Fast Wins</main></body></html>`,
      }

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        fetchCount++
        if (url === 'http://localhost/slow') {
          return await new Promise<Response>((resolve, reject) => {
            const t = setTimeout(() => {
              resolve(new Response('<html><head><title>Slow</title></head><body>Slow</body></html>', {
                headers: { 'content-type': 'text/html' },
              }))
            }, 250)
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(t)
              reject(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
          })
        }
        const html = pages[url] ?? '<html><body>404</body></html>'
        const res = new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as typeof fetch

      // Auto-resolve stylesheet load events in Happy-DOM so prepareHeadStyles completes instantly
      const origAppend = document.head.appendChild.bind(document.head)
      document.head.appendChild = ((node: Node) => {
        const res = origAppend(node)
        if ((node as HTMLElement).tagName === 'LINK' && (node as HTMLLinkElement).rel === 'stylesheet')
          queueMicrotask(() => node.dispatchEvent(new Event('load')))
        return res
      }) as typeof document.head.appendChild

      const spa = await import(`../../plugin-spa/src/client.ts?hooksSpa=${Date.now()}`)

      // 1. Prefetch /about -> caches HTML, so navigate('/about') issues 0 extra fetches
      await spa.prefetch('http://localhost/about')
      expect(fetchCount).toBe(1)

      await spa.navigate('http://localhost/about#sec', true)
      expect(fetchCount).toBe(1) // Served straight from prefetch cache!
      expect(document.title).toBe('About')
      expect(document.documentElement.getAttribute('lang')).toBe('fr')
      expect(document.body.textContent).toContain('About body')
      // Persisted element survived intact!
      expect(document.getElementById('keep')?.textContent).toBe('LIVE')
      // Head diffing: shared.css kept, home.css removed, about.css added, meta & canonical synced!
      const hrefs = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(l => l.getAttribute('href'))
      expect(hrefs).toEqual(['/_pru/shared.css', '/_pru/about.css'])
      expect(document.head.querySelector('meta[name="description"]')?.getAttribute('content')).toBe('About desc')
      expect(document.head.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe('http://localhost/about')

      // 2. AbortController cancellation: /slow started then immediately superseded by /fast
      const pSlow = spa.navigate('http://localhost/slow', true)
      const pFast = spa.navigate('http://localhost/fast', true)
      await Promise.all([pSlow, pFast])
      expect(document.title).toBe('Fast')
      expect(document.body.textContent).toContain('Fast Wins')
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })
})

describe('build output confinement and dotfiles in public/', () => {
  function appWith(prefix: string, files: Record<string, string>): string {
    return makeApp({
      'src/routes/index.tsx': 'export default function Home() { return <h1>Hi</h1> }',
      ...files,
    }, { prefix, linkWorkspace: true })
  }

  it('refuses a plugin emitAsset path that climbs out of dist and names the plugin', async () => {
    const dir = appWith('prunelle-emit-asset-', {})
    const plugin = { name: 'sneaky', build(ctx: import('../src/plugins/index').BuildPluginContext) { ctx.emitAsset('../../escaped.txt', 'x') } }
    await expect(build({ root: dir, plugins: [plugin] })).rejects.toThrow('plugin "sneaky" emitAsset("../../escaped.txt") leaves the output folder')
    expect(existsSync(join(dir, 'escaped.txt'))).toBe(false)
  })

  it('refuses a plugin emitPublic path that climbs out of dist/public', async () => {
    const dir = appWith('prunelle-emit-public-', {})
    const plugin = { name: 'sneaky', build(ctx: import('../src/plugins/index').BuildPluginContext) { ctx.emitPublic('a/../../escaped.txt', 'x') } }
    await expect(build({ root: dir, plugins: [plugin] })).rejects.toThrow('plugin "sneaky" emitPublic("a/../../escaped.txt") leaves the output folder')
  })

  it('normalizes a nested relative emitAsset/emitPublic path in manifest, return URL, and server (#295)', async () => {
    const dir = appWith('prunelle-emit-nested-', {})
    let assetHref = ''
    let publicHref = ''
    const plugin = {
      name: 'fine',
      build(ctx: import('../src/plugins/index').BuildPluginContext) {
        assetHref = ctx.emitAsset('fonts/../fonts/a.txt', 'hello-asset')
        publicHref = ctx.emitPublic('a/../b.txt', 'hello-public')
      },
    }
    await build({ root: dir, plugins: [plugin] })
    const manifest = JSON.parse(readFileSync(join(dir, 'dist/manifest.json'), 'utf8')) as { assets: string[], publicFiles: string[] }
    expect(existsSync(join(dir, 'dist/client/fonts/a.txt'))).toBe(true)
    expect(existsSync(join(dir, 'dist/public/b.txt'))).toBe(true)
    expect(assetHref).toBe('/_pru/fonts/a.txt')
    expect(publicHref).toBe('/b.txt')
    expect(manifest.assets).toContain('fonts/a.txt')
    expect(manifest.assets).not.toContain('fonts/../fonts/a.txt')
    expect(manifest.publicFiles).toContain('b.txt')
    expect(manifest.publicFiles).not.toContain('a/../b.txt')

    const app = await createServer({ root: dir, plugins: [plugin] })
    const assetRes = await app.handle(new Request('http://localhost/_pru/fonts/a.txt'))
    expect(assetRes.status).toBe(200)
    expect(await assetRes.text()).toBe('hello-asset')
    const pubRes = await app.handle(new Request('http://localhost/b.txt'))
    expect(pubRes.status).toBe(200)
    expect(await pubRes.text()).toBe('hello-public')
  })

  it('leaves dotfiles out of dist/public except .well-known, and prunelle check warns about each', async () => {
    const dir = appWith('prunelle-public-dotfiles-', {
      'public/.env': 'SECRET=1',
      'public/.DS_Store': 'x',
      'public/assets/.hidden/a.txt': 'x',
      'public/.well-known/security.txt': 'Contact: mailto:a@b.fr',
      'public/robots.txt': 'User-agent: *',
    })
    await build({ root: dir })
    expect(existsSync(join(dir, 'dist/public/robots.txt'))).toBe(true)
    expect(existsSync(join(dir, 'dist/public/.well-known/security.txt'))).toBe(true)
    expect(existsSync(join(dir, 'dist/public/.env'))).toBe(false)
    expect(existsSync(join(dir, 'dist/public/.DS_Store'))).toBe(false)
    expect(existsSync(join(dir, 'dist/public/assets/.hidden/a.txt'))).toBe(false)
    const warnings = (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('security/public-dotfile'))
    expect(warnings.map(w => w.split(':')[0])).toEqual(['public/.DS_Store', 'public/.env', 'public/assets/.hidden/a.txt'])
  })

  it('prunelle check warns on a literal ctx.redirect to another site without { external: true }', async () => {
    const dir = appWith('prunelle-check-external-redirect-', {
      'src/routes/pay.ts': [
        'export function GET(ctx) { return ctx.redirect("https://pay.example/c/1", 303) }',
        'export function POST(ctx) { return ctx.redirect("//cdn.example/x") }',
        'export function PUT(ctx) { return ctx.redirect("https://pay.example/c/2", 303, { external: true }) }',
        'export function DELETE(ctx) { return ctx.redirect("/home") }',
        '',
      ].join('\n'),
    })
    const warnings = (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('security/external-redirect'))
    expect(warnings.map(w => w.split(': ')[0])).toEqual(['src/routes/pay.ts:1:38', 'src/routes/pay.ts:2:39'])
  })

  it('prunelle check warns on each security opt-out: security false, csp false, unsafe-inline and csrf = false', async () => {
    const warningsFor = async (security: string | undefined, routes: Record<string, string> = {}): Promise<string[]> => {
      const dir = appWith('prunelle-check-security-optout-', {
        ...(security !== undefined ? { 'prunelle.config.ts': `export default { security: ${security} }` } : {}),
        ...routes,
      })
      return (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[security/')).map(w => w.replace(/^[^[]*\[(security\/[a-z-]+)\].*$/, '$1'))
    }
    expect(await warningsFor(undefined)).toEqual([])
    expect(await warningsFor('{ csp: { "img-src": ["https://cdn.example"] }, frameOptions: "DENY" }')).toEqual([])
    expect(await warningsFor('false')).toEqual(['security/headers-off'])
    expect(await warningsFor('{ trustedTypes: false }')).toEqual(['security/trusted-types-off'])
    expect(await warningsFor('{ csp: false }')).toEqual(['security/csp-off'])
    expect(await warningsFor('{ csp: "default-src \'self\'; script-src \'self\' \'unsafe-inline\'; style-src-attr \'unsafe-inline\'" }')).toEqual(['security/unsafe-inline'])
    expect(await warningsFor('{ csp: "default-src \'self\'; style-src-attr \'unsafe-inline\'" }')).toEqual([])
    expect(await warningsFor(undefined, { 'src/routes/hook.ts': 'export const csrf = false\nexport function POST() { return new Response("ok") }\n' })).toEqual(['security/csrf-off'])
    // #354: a route that checks the sender's signature with verifyWebhook() is the case the rule allows.
    expect(await warningsFor(undefined, { 'src/routes/hook.ts': 'import { verifyWebhook } from "prunelle/server"\nexport const csrf = false\nexport async function POST({ request }) {\n  const body = await verifyWebhook(request, "github", process.env.GITHUB_WEBHOOK_SECRET)\n  return new Response(body === undefined ? "bad signature" : "ok", { status: body === undefined ? 400 : 200 })\n}\n' })).toEqual([])
  })

  it('prunelle check warns at each line of app code writing an HTML string, which the default CSP\'s Trusted Types refuse (#352)', async () => {
    const files = {
      'src/components/Board.tsx': [
        'export function Board(props: { html: string }) {',
        '  const el = document.createElement(\'div\')',
        '  el.innerHTML = props.html',
        '  el.outerHTML = props.html',
        '  el.insertAdjacentHTML(\'beforeend\', props.html)',
        '  new DOMParser().parseFromString(props.html, \'text/html\')',
        '  document.write(props.html)',
        '  document.createElement(\'iframe\').srcdoc = props.html',
        '  el.textContent = el.innerHTML',
        '  new WritableStream().getWriter().write(props.html)',
        '  const log = { write: (s: string) => s }',
        '  log.write(props.html)',
        '  // prunelle-ignore security/html-sink the string comes from our own sanitizer',
        '  el.innerHTML = props.html',
        '  return <div innerHTML={props.html} onClick={() => el.remove()} />',
        '}',
        '',
      ].join('\n'),
    }
    const lines = async (config?: string) => {
      const dir = appWith('prunelle-check-html-sink-', { ...files, ...config === undefined ? {} : { 'prunelle.config.ts': config } })
      return (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[security/html-sink]')).map(w => w.split(': ')[0])
    }
    expect(await lines()).toEqual([
      'src/components/Board.tsx:3:3',
      'src/components/Board.tsx:4:3',
      'src/components/Board.tsx:5:3',
      'src/components/Board.tsx:6:3',
      'src/components/Board.tsx:7:3',
      'src/components/Board.tsx:8:3',
    ])
    expect(await lines('export default { security: { trustedTypes: false } }')).toEqual([])
    expect(await lines('export default { security: { csp: "default-src \'self\'" } }')).toEqual([])
  })

  it('prunelle check leaves out the HTML strings server-only code writes, where no Trusted Types apply (#519)', async () => {
    const dir = appWith('prunelle-check-html-sink-server-', {
      'src/lib/opml.ts': 'export function feeds(xml: string) {\n  return new DOMParser().parseFromString(xml, \'text/xml\').querySelectorAll(\'outline\').length\n}\n',
      'src/routes/index.tsx': [
        'import { signal } from \'prunelle\'',
        'import { feeds } from \'../lib/opml\'',
        'export async function load() {',
        '  const doc = new DOMParser().parseFromString(\'<opml />\', \'text/xml\')',
        '  return { count: feeds(doc.documentElement.outerHTML) }',
        '}',
        'export function Preview(props: { html: string }) {',
        '  const open = signal(false)',
        '  return <div ref={(el: HTMLDivElement) => { el.innerHTML = props.html }} onClick={() => open.set(!open.get())} />',
        '}',
        'export default function Home({ data }: { data: { count: number } }) { return <main><p>{data.count}</p><Preview html="<b>hi</b>" /></main> }',
        '',
      ].join('\n'),
    })
    const lines = (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[security/html-sink]')).map(w => w.split(': ')[0])
    expect(lines).toEqual(['src/routes/index.tsx:9:46'])
  })

  it('a prunelle-ignore comment above export const csrf = false silences that route\'s csrf-off warning only', async () => {
    const dir = appWith('prunelle-check-csrf-off-ignore-', {
      'src/routes/api/pages.ts': '// prunelle-ignore security/csrf-off the bearer token is checked first\nexport const csrf = false\nexport function POST() { return new Response("ok") }\n',
      'src/routes/hook.ts': 'export const csrf = false\nexport function POST() { return new Response("ok") }\n',
    })
    const warnings = (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[security/csrf-off]'))
    expect(warnings.map(w => w.split(':')[0])).toEqual(['src/routes/hook.ts'])
  })

  it('prunelle check reports security/csrf-off for unsafe api.route(..., { csrf: false }) calls (#587)', async () => {
    const dir = appWith('prunelle-check-csrf-off-plugin-route-', {
      'src/plugins/unsafe.ts': [
        'import type { PrunellePlugin } from "prunelle/config"',
        'export const unsafePlugin: PrunellePlugin = {',
        '  name: "unsafe",',
        '  server(api) {',
        '    api.route("POST", "/a", () => new Response("ok"), { csrf: false })',
        '    api.route("PUT", "/b", () => new Response("ok"), { csrf: false })',
        '    api.route("PATCH", "/c", () => new Response("ok"), { csrf: false })',
        '    api.route("DELETE", "/d", () => new Response("ok"), { csrf: false })',
        '  },',
        '}',
        '',
      ].join('\n'),
      'src/plugins/safe-methods.ts': [
        'import type { PrunellePlugin } from "prunelle/config"',
        'export const safePlugin: PrunellePlugin = {',
        '  name: "safe",',
        '  server(api) {',
        '    api.route("GET", "/g", () => new Response("ok"), { csrf: false })',
        '    api.route("HEAD", "/h", () => new Response("ok"), { csrf: false })',
        '    api.route("OPTIONS", "/o", () => new Response("ok"), { csrf: false })',
        '    api.route("POST", "/on", () => new Response("ok"), { csrf: true })',
        '  },',
        '}',
        '',
      ].join('\n'),
      'src/plugins/ignored.ts': [
        'import type { PrunellePlugin } from "prunelle/config"',
        'export const ignoredPlugin: PrunellePlugin = {',
        '  name: "ignored",',
        '  server(api) {',
        '    // prunelle-ignore security/csrf-off bearer token verified inside handler',
        '    api.route("POST", "/token", () => new Response("ok"), { csrf: false })',
        '  },',
        '}',
        '',
      ].join('\n'),
      'src/plugins/webhook.ts': [
        'import type { PrunellePlugin } from "prunelle/config"',
        'import { verifyWebhook } from "prunelle/server"',
        'export const webhookPlugin: PrunellePlugin = {',
        '  name: "webhook",',
        '  server(api) {',
        '    api.route("POST", "/wh", async ({ request }) => {',
        '      const body = await verifyWebhook(request, "github", "secret")',
        '      return new Response(body ?? "bad", { status: body ? 200 : 400 })',
        '    }, { csrf: false })',
        '  },',
        '}',
        '',
      ].join('\n'),
      'node_modules/third-party-plugin/index.ts': [
        'export const depPlugin = {',
        '  name: "dep",',
        '  server(api: { route: (...args: unknown[]) => void }) {',
        '    api.route("POST", "/dep", () => new Response("ok"), { csrf: false })',
        '  },',
        '}',
        '',
      ].join('\n'),
      'prunelle.config.ts': 'import { depPlugin } from "./node_modules/third-party-plugin/index"\nexport default { plugins: [depPlugin] }\n',
    })
    const warnings = (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[security/csrf-off]'))
    expect(warnings.map(w => w.split(': ')[0])).toEqual([
      'src/plugins/unsafe.ts:5:5',
      'src/plugins/unsafe.ts:6:5',
      'src/plugins/unsafe.ts:7:5',
      'src/plugins/unsafe.ts:8:5',
    ])
  })
})
