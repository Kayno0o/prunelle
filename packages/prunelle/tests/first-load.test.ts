import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import type { BuildPluginContext } from '../src/plugins/index'
import { analyzeBundleWeights, build, formatBundleReport } from '../src/build/index'
import { distLocator, firstLoadUrls, measureFirstLoad } from '../src/build/first-load'
import { createServer } from '../src/server/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const brotli = (text: string): number => brotliCompressSync(Buffer.from(text), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length
const bytes = (n: number, fill = 7): Uint8Array => new Uint8Array(n).fill(fill)

describe('first-load weight (#3644)', () => {
  it('reads what a browser fetches from the markup: stylesheets, preloads, scripts, one icon, images lazy or not', () => {
    const html = [
      '<link rel="icon" href="/f.ico"><link rel="icon" href="/f.svg" type="image/svg+xml">',
      '<link rel="preload" href="/_pru/a.woff2" as="font" crossorigin>',
      '<link rel="stylesheet" href="/_pru/a.css"><link rel="modulepreload" href="/_pru/m.js">',
      '<link rel="manifest" href="/m.webmanifest"><link rel="canonical" href="/x">',
      '<script type="module" src="/_pru/r.js"></script>',
      '<img src="/eager.png"><img src="/lazy.png" loading="lazy">',
    ].join('')
    expect(firstLoadUrls(html).sort()).toEqual(['/_pru/a.css', '/_pru/a.woff2', '/_pru/m.js', '/_pru/r.js', '/eager.png', '/f.svg', '/lazy.png'])
  })

  it('#120 takes the source a 1920px browser picks from a picture or srcset, frames, posters, and media only when it autoplays or preloads', () => {
    const urls = (html: string) => firstLoadUrls(html).sort()
    expect(urls('<img src="/s.jpg" srcset="/s-480.jpg 480w, /s-1280.jpg 1280w, /s-960.jpg 960w">')).toEqual(['/s-1280.jpg'])
    expect(urls('<img src="/d.jpg" srcset="/d-1x.jpg, /d-2x.jpg 2x">')).toEqual(['/d-2x.jpg'])
    expect(urls('<picture><source type="image/avif" srcset="/p.avif 640w, /p-big.avif 1280w"><source type="image/webp" srcset="/p.webp 640w"><img src="/p.jpg"></picture><img src="/after.png">')).toEqual(['/after.png', '/p-big.avif'])
    expect(urls('<picture><img src="/only.jpg"></picture>')).toEqual(['/only.jpg'])
    expect(urls('<video poster="/v.jpg" src="/v.mp4"></video>')).toEqual(['/v.jpg'])
    expect(urls('<video preload="none" poster="/n.jpg"><source src="/n.mp4"></video>')).toEqual(['/n.jpg'])
    expect(urls('<video autoplay muted><source src="/a.webm" type="video/webm"><source src="/a.mp4"></video>')).toEqual(['/a.webm'])
    expect(urls('<video autoplay src="/own.mp4"><source src="/ignored.mp4"></video>')).toEqual(['/own.mp4'])
    expect(urls('<audio preload="auto" src="/a.mp3"></audio><audio preload src="/b.mp3"></audio><audio src="/c.mp3"></audio>')).toEqual(['/a.mp3', '/b.mp3'])
    expect(urls('<video src="/x.mp4"></video><picture><source srcset="/after-video.avif"><img src="/no.jpg"></picture>')).toEqual(['/after-video.avif'])
    expect(urls('<iframe src="/embed" title="Map"></iframe>')).toEqual(['/embed'])
  })

  it('#120 counts each third-party URL a page or its stylesheet fetches as a request it cannot weigh, and a data: URL as none', () => {
    const dir = makeTemp('prunelle-first-load-ext-')
    const client = join(dir, 'client')
    mkdirSync(client, { recursive: true })
    writeFileSync(join(client, 'a.css'), 'a{background:url(https://cdn.example/bg.png)}b{background:url(data:image/png;base64,AA==)}@font-face{font-family:f;src:url(//fonts.example/f.woff2)}')
    const html = '<link rel="stylesheet" href="/_pru/a.css"><script src="https://cdn.example/x.js"></script><img src="https://cdn.example/bg.png"><img src="data:image/gif;base64,R0lGOD">'
    const result = measureFirstLoad(firstLoadUrls(html), distLocator({ clientDir: client, assetPrefix: '/_pru', publicDirs: [] }))
    expect({ files: result.files, external: result.external }).toEqual({ files: 1, external: 3 })
  })

  it('counts a preloaded font, a CSS url() font and a chunk a script imports, each once', () => {
    const dir = makeTemp('prunelle-first-load-')
    const client = join(dir, 'client')
    mkdirSync(join(client, 'fonts'), { recursive: true })
    writeFileSync(join(client, 'fonts/pre.woff2'), bytes(1000))
    writeFileSync(join(client, 'fonts/css.woff2'), bytes(2000, 9))
    writeFileSync(join(client, 'fonts/unused-fallback.woff'), bytes(4000, 3))
    const css = `@font-face{font-family:x;src:url("./fonts/css.woff2") format("woff2"),url(./fonts/unused-fallback.woff) format("woff")}@font-face{font-family:y;src:url(/_pru/fonts/pre.woff2)}${'a{color:red}'.repeat(50)}`
    const runtime = `import{a}from"./chunk.js";export{a};${'y'.repeat(2000)}`
    const chunk = `export const a=1;${'x'.repeat(3000)}`
    writeFileSync(join(client, 'a.css'), css)
    writeFileSync(join(client, 'runtime.js'), runtime)
    writeFileSync(join(client, 'chunk.js'), chunk)
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public/logo.png'), bytes(500, 5))

    const html = '<link rel="preload" href="/_pru/fonts/pre.woff2" as="font"><link rel="stylesheet" href="/_pru/a.css"><script type="module" src="/_pru/runtime.js"></script><img src="/logo.png">'
    const result = measureFirstLoad(firstLoadUrls(html), distLocator({ clientDir: client, assetPrefix: '/_pru', publicDirs: [join(dir, 'public')] }), 123, url => url.startsWith('/_pru/'))

    expect(result.html).toBe(123)
    expect(result.fonts).toBe(3000)
    expect(result.images).toBe(500)
    expect(result.css).toBe(brotli(css))
    expect(result.js).toBe(brotli(runtime) + brotli(chunk))
    expect(result.total).toBe(result.html + result.css + result.js + result.fonts + result.images + result.other)
    expect(result.files).toBe(6)
    // The hashed /_pru/ files stay cached for the next page; the page and the public logo do not.
    expect(result.cached).toBe(3000 + brotli(css) + brotli(runtime) + brotli(chunk))
  })

  it('reports fonts, preloads and a first-load total per route in --analyze', async () => {
    const dir = makeTemp('prunelle-first-load-build-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    const fonts = {
      name: 'fonts',
      build(ctx: BuildPluginContext) {
        const url = ctx.emitAsset('fonts/face.woff2', bytes(6000, 11))
        ctx.addHead(`<link rel="preload" href="${url}" as="font" type="font/woff2" crossorigin>`)
        ctx.addStyle(ctx.emitAsset('fonts.css', `@font-face{font-family:f;src:url(${url}) format("woff2")}`))
      },
    }
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() {
        return <p>Hi</p>
      }
    `)
    const outDir = join(dir, 'dist')
    const manifest = await build({ root: dir, outDir, minify: true, prerender: false, plugins: [fonts] })
    const report = analyzeBundleWeights(manifest, join(outDir, 'client'), '/_pru', undefined, undefined, [join(outDir, 'public')])
    const home = report.routes.find(r => r.path === '/')!
    // Preloaded and declared by the CSS url(): one file, counted once.
    expect(home.fonts).toBe(6000)
    expect(home.firstLoad).toBeGreaterThan(6000)
    expect(formatBundleReport(report)).toContain('First load')
  })

  it('counts brotli bytes for .ttf, .otf, .ico and .wasm assets without .br sidecars (#218)', () => {
    const dir = makeTemp('prunelle-first-load-exts-')
    const pub = join(dir, 'public')
    mkdirSync(pub, { recursive: true })
    const compressible = 'A'.repeat(2000)
    const compressedLen = brotli(compressible)
    expect(compressedLen).toBeLessThan(200)
    writeFileSync(join(pub, 'a.ttf'), compressible)
    writeFileSync(join(pub, 'b.otf'), compressible)
    writeFileSync(join(pub, 'favicon.ico'), compressible)
    writeFileSync(join(pub, 'mod.wasm'), compressible)

    const result = measureFirstLoad(
      ['/a.ttf', '/b.otf', '/favicon.ico', '/mod.wasm'],
      distLocator({ clientDir: join(dir, 'client'), assetPrefix: '/_pru', publicDirs: [pub] }),
    )
    expect(result.fonts).toBe(compressedLen * 2)
    expect(result.images).toBe(compressedLen)
    expect(result.other).toBe(compressedLen)
  })
})

describe('the runtime a plugin loads on every page (#3662)', () => {
  it('counts in the eager JS of a page with no island, as the page loads it', async () => {
    const dir = makeTemp('prunelle-client-entry-weight-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <main>static</main> }\n`)
    writeFileSync(join(dir, 'boot.ts'), `document.documentElement.dataset.boot = String(Date.now())\n`)
    const manifest = await build({ root: dir, minify: true, prerender: false, plugins: [{ name: 'boot', clientEntry: join(dir, 'boot.ts') }] })
    const app = await createServer({ root: dir, plugins: [{ name: 'boot', clientEntry: join(dir, 'boot.ts') }] })
    try {
      const html = await (await app.handle(new Request('http://localhost/'))).text()
      const row = analyzeBundleWeights(manifest, join(dir, 'dist/client')).routes.find(r => r.path === '/')!

      expect(firstLoadUrls(html).filter(url => url.endsWith('.js'))).toEqual([manifest.runtimeScript!])
      expect(row.jsFiles).toBe(1)
      expect(row.jsGzip).toBeGreaterThan(0)
    }
    finally {
      await app.dispose?.()
    }
  })
})
