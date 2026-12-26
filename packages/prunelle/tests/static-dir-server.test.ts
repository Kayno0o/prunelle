import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { build } from '../src/build/index'
import { resolveServerConfig } from '../src/plugins/index'
import { CompressionCache, maybeCompressResponse } from '../src/server/compress'
import { createServer } from '../src/server/index'
import { createStaticDirServer } from '../src/server/static-dir'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// A file rewritten in place is listed again a moment later: waits for the answer whose ETag moved off `etag`.
async function answerOnceChanged(app: { handle: (r: Request) => Promise<Response> }, request: Request, etag: string | null): Promise<Response> {
  const deadline = Date.now() + 5000
  while (true) {
    const res = await app.handle(request.clone())
    if (res.headers.get('etag') !== etag || Date.now() > deadline)
      return res
    await Bun.sleep(10)
  }
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('createStaticDirServer boundary tests & ServerRuntimeConfig / rootLayoutFile (#3569)', () => {
  it('blocks path traversal, null bytes, and unsupported methods (405 + Allow)', async () => {
    const parent = makeTemp('prunelle-static-parent-')
    const outDir = join(parent, 'dist')
    mkdirSync(join(outDir, '_pru'), { recursive: true })
    writeFileSync(join(parent, 'secret.txt'), 'TOP_SECRET')
    writeFileSync(join(outDir, 'index.html'), '<!DOCTYPE html><h1>Home</h1>')

    const app = createStaticDirServer(outDir, '/_pru', undefined, true, false)

    // Path traversal attempts (raw, URL-encoded, double-dot, null byte) must never escape outDir
    for (const badPath of ['/../secret.txt', '/%2e%2e/secret.txt', '/sub/../../secret.txt', '/index%00.html', '/%c0%afsecret.txt']) {
      const res = await app.handle(new Request(`http://localhost${badPath}`))
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain('TOP_SECRET')
    }

    // Unsafe methods return 405 with Allow: GET, HEAD
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.handle(new Request('http://localhost/', { method }))
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('GET, HEAD')
    }
  })

  it('blocks symlink escapes outside outDir and never marks /_pru/%2e%2e/index.html as immutable (#3625)', async () => {
    const parent = makeTemp('prunelle-3625-static-sym-')
    const outDir = join(parent, 'dist')
    mkdirSync(join(outDir, '_pru'), { recursive: true })
    writeFileSync(join(parent, 'secret.txt'), 'SYMLINK_SECRET_DATA')
    writeFileSync(join(outDir, 'index.html'), '<!DOCTYPE html><h1>Home</h1>')
    writeFileSync(join(outDir, '_pru/app-123.js'), 'console.log(1)')
    symlinkSync(join(parent, 'secret.txt'), join(outDir, 'leak.txt'))
    symlinkSync(join(parent, 'secret.txt'), join(outDir, '404.html'))
    symlinkSync(join(parent, 'secret.txt'), join(outDir, '_pru/app-123.js.br'))

    const app = createStaticDirServer(outDir, '/_pru', undefined, true, false)

    // Symlink pointing outside outDir must be blocked (and symlinked 404.html outside outDir is ignored)
    const leakRes = await app.handle(new Request('http://localhost/leak.txt'))
    expect(leakRes.status).toBe(404)
    expect(await leakRes.text()).not.toContain('SYMLINK_SECRET_DATA')

    // Symlinked .br sidecar pointing outside outDir must never be served
    const sidecarRes = await app.handle(new Request('http://localhost/_pru/app-123.js', {
      headers: { 'accept-encoding': 'br' },
    }))
    expect(sidecarRes.status).toBe(200)
    expect(sidecarRes.headers.get('content-encoding')).not.toBe('br')
    expect(await sidecarRes.text()).toBe('console.log(1)')

    // Encoded dot-segment under assetPrefix must NOT receive immutable Cache-Control
    const traversalHtml = await app.handle(new Request('http://localhost/_pru/%2e%2e/index.html'))
    expect(traversalHtml.status).toBe(200)
    expect(traversalHtml.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    expect(traversalHtml.headers.get('cache-control')).not.toContain('immutable')

    // Real asset under assetPrefix still gets immutable Cache-Control
    const realAsset = await app.handle(new Request('http://localhost/_pru/app-123.js'))
    expect(realAsset.status).toBe(200)
    expect(realAsset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  })

  it('serves 304 ETag, precompressed .br/.gz sidecars, immutable asset headers, and custom 404.html', async () => {
    const outDir = makeTemp('prunelle-static-dir-')
    mkdirSync(join(outDir, '_pru'), { recursive: true })
    mkdirSync(join(outDir, 'about'), { recursive: true })

    const jsRaw = new TextEncoder().encode('export const hello = "world";\n'.repeat(40))
    const jsBr = new Uint8Array(brotliCompressSync(jsRaw))
    const jsGz = new Uint8Array(gzipSync(jsRaw))
    writeFileSync(join(outDir, '_pru/app-abc.js'), jsRaw)
    writeFileSync(join(outDir, '_pru/app-abc.js.br'), jsBr)
    writeFileSync(join(outDir, '_pru/app-abc.js.gz'), jsGz)
    writeFileSync(join(outDir, 'about/index.html'), '<!DOCTYPE html><h1>About</h1>')
    writeFileSync(join(outDir, '404.html'), '<!DOCTYPE html><h1>Custom Not Found</h1>')

    const app = createStaticDirServer(outDir, '/_pru', { hsts: true }, true, true)

    // 1. Clean URL resolves to about/index.html with ETag & 304 Not Modified
    const aboutRes = await app.handle(new Request('http://localhost/about'))
    expect(aboutRes.status).toBe(200)
    expect(await aboutRes.text()).toContain('<h1>About</h1>')
    expect(aboutRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
    const etag = aboutRes.headers.get('etag')
    expect(etag).toBeTruthy()

    const notMod = await app.handle(new Request('http://localhost/about', {
      headers: { 'if-none-match': etag! },
    }))
    expect(notMod.status).toBe(304)
    expect(await notMod.text()).toBe('')

    // 2. Precompressed .br and .gz sidecars under assetPrefix get immutable cache-control + Vary + weak ETag
    const brRes = await app.handle(new Request('http://localhost/_pru/app-abc.js', {
      headers: { 'accept-encoding': 'br, gzip' },
    }))
    expect(brRes.status).toBe(200)
    expect(brRes.headers.get('content-encoding')).toBe('br')
    expect(brRes.headers.get('vary')).toBe('Accept-Encoding')
    expect(brRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(new Uint8Array(await brRes.arrayBuffer())).toEqual(jsBr)

    const gzRes = await app.handle(new Request('http://localhost/_pru/app-abc.js', {
      headers: { 'accept-encoding': 'gzip' },
    }))
    expect(gzRes.status).toBe(200)
    expect(gzRes.headers.get('content-encoding')).toBe('gzip')
    expect(new Uint8Array(await gzRes.arrayBuffer())).toEqual(jsGz)

    // 3. HEAD returns empty body with headers intact
    const headRes = await app.handle(new Request('http://localhost/_pru/app-abc.js', { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')

    // 4. Missing route serves custom 404.html (and empty body on HEAD)
    const nfRes = await app.handle(new Request('http://localhost/does-not-exist'))
    expect(nfRes.status).toBe(404)
    expect(await nfRes.text()).toContain('Custom Not Found')

    const nfHead = await app.handle(new Request('http://localhost/does-not-exist', { method: 'HEAD' }))
    expect(nfHead.status).toBe(404)
    expect(await nfHead.text()).toBe('')

    // 5. HSTS header applied in production when trustProxy sees HTTPS
    const prevEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const httpsRes = await app.handle(new Request('http://localhost/about', {
        headers: { 'x-forwarded-proto': 'https' },
      }))
      expect(httpsRes.headers.get('strict-transport-security')).toContain('max-age=')
    }
    finally {
      if (prevEnv === undefined)
        delete process.env.NODE_ENV
      else
        process.env.NODE_ENV = prevEnv
    }
  })

  it('hashes each exported page\'s own <style> blocks into its CSP, following a page rewritten on disk (#3582)', async () => {
    const outDir = makeTemp('prunelle-static-style-')
    writeFileSync(join(outDir, 'index.html'), '<!DOCTYPE html><style>main{color:red}</style><main>Home</main>')
    writeFileSync(join(outDir, '404.html'), '<!DOCTYPE html><style>p{margin:0}</style><p>Missing</p>')
    const app = createStaticDirServer(outDir, '/_pru', undefined, false, false)

    const home = await app.handle(new Request('http://localhost/'))
    expect(home.headers.get('content-security-policy')).toContain(`style-src 'self' 'sha256-QK8MAt4MrFOW/FQqGlNxlus4F0HWVa0yK5CjfEJ3RGw=' 'sha256-ac1R1kU5izDDnXGpZrb2k+Dct4jThB3/YH1VfglrT3I='`)
    const missing = await app.handle(new Request('http://localhost/nope'))
    expect(missing.headers.get('content-security-policy')).toContain(`'sha256-QRQPRLGyxt3RJiKpYNjpkgHcmHU2PywsfL2e8oI0LQA='`)

    writeFileSync(join(outDir, 'index.html'), '<!DOCTYPE html><style>p{margin:0}</style><main>Home, edited</main>')
    const edited = await answerOnceChanged(app, new Request('http://localhost/'), home.headers.get('etag'))
    expect(await edited.text()).toContain('Home, edited')
    expect(edited.headers.get('content-security-policy')).toContain(`'sha256-QRQPRLGyxt3RJiKpYNjpkgHcmHU2PywsfL2e8oI0LQA='`)
    expect(edited.headers.get('content-security-policy')).not.toContain(`'sha256-ac1R1kU5izDDnXGpZrb2k+Dct4jThB3/YH1VfglrT3I='`)
  })

  it('answers HEAD with a file\'s length and serves a page added after startup (#3667)', async () => {
    const outDir = makeTemp('prunelle-static-table-')
    mkdirSync(join(outDir, '_pru'), { recursive: true })
    writeFileSync(join(outDir, 'index.html'), '<!DOCTYPE html><main>Home</main>')
    writeFileSync(join(outDir, '_pru/app-abc.js'), 'export const a = 1\n')
    const app = createStaticDirServer(outDir, '/_pru', undefined, false, false)

    const pageHead = await app.handle(new Request('http://localhost/', { method: 'HEAD' }))
    expect(pageHead.headers.get('content-length')).toBe('32')
    const assetHead = await app.handle(new Request('http://localhost/_pru/app-abc.js', { method: 'HEAD' }))
    expect(assetHead.headers.get('content-length')).toBe('19')

    // An encoded separator names no file here, as on a server build (#3669).
    expect((await app.handle(new Request('http://localhost/_pru%2fapp-abc.js'))).status).toBe(404)
    expect((await app.handle(new Request('http://localhost/later'))).status).toBe(404)
    writeFileSync(join(outDir, 'later.html'), '<!DOCTYPE html><main>Later</main>')
    const later = await answerOnceChanged(app, new Request('http://localhost/later'), null)
    expect(later.status).toBe(200)
    expect(await later.text()).toContain('Later')
  })

  it('serves an exported data file at its bare path only where no page answers there (#403)', async () => {
    const outDir = makeTemp('prunelle-static-data-alias-')
    mkdirSync(join(outDir, 'feed'), { recursive: true })
    mkdirSync(join(outDir, 'api'), { recursive: true })
    writeFileSync(join(outDir, 'report.csv'), 'a,b\n')
    writeFileSync(join(outDir, 'report.html'), '<!DOCTYPE html><main>Report page</main>')
    writeFileSync(join(outDir, 'feed.json'), '{"items":[]}')
    writeFileSync(join(outDir, 'feed/index.html'), '<!DOCTYPE html><main>Feed page</main>')
    writeFileSync(join(outDir, 'api/ping.json'), '{"ok":true}')
    const app = createStaticDirServer(outDir, '/_pru', undefined, false, false)

    expect(await (await app.handle(new Request('http://localhost/report'))).text()).toContain('Report page')
    expect(await (await app.handle(new Request('http://localhost/feed'))).text()).toContain('Feed page')
    expect(await (await app.handle(new Request('http://localhost/api/ping'))).text()).toBe('{"ok":true}')
  })

  it('stores rootLayoutFile explicitly: never leaks a subdirectory _layout.tsx into 404, and loads root _layout.tsx even with zero page routes', async () => {
    // Case A: only a subdirectory `admin/_layout.tsx` + root `_404.tsx` -> 404 MUST NOT render inside admin layout!
    const dirA = makeTemp('prunelle-sub-layout-404-')
    mkdirSync(join(dirA, 'src/routes/admin'), { recursive: true })
    writeFileSync(join(dirA, 'src/routes/admin/_layout.tsx'), `
      export default function AdminLayout({ children }: { children: unknown }) {
        return <div class="admin-only">{children}</div>
      }
    `)
    writeFileSync(join(dirA, 'src/routes/admin/index.tsx'), 'export default function Admin() { return <h1>Admin</h1> }\n')
    writeFileSync(join(dirA, 'src/routes/_404.tsx'), 'export default function NotFound() { return <h1>Missing</h1> }\n')

    const mA = await build({ root: dirA, minify: false })
    expect(mA.rootLayoutFile).toBeUndefined()
    const appA = await createServer({ root: dirA })
    const resA = await appA.handle(new Request('http://localhost/nope'))
    expect(resA.status).toBe(404)
    const htmlA = await resA.text()
    expect(htmlA).toContain('<h1>Missing</h1>')
    expect(htmlA).not.toContain('admin-only')

    // Case B: root `_layout.tsx` + `_404.tsx` with NO page routes -> 404 STILL wraps in root layout!
    const dirB = makeTemp('prunelle-root-layout-only-')
    mkdirSync(join(dirB, 'src/routes'), { recursive: true })
    writeFileSync(join(dirB, 'src/routes/_layout.tsx'), `
      export default function RootLayout({ children }: { children: unknown }) {
        return <div class="root-shell">{children}</div>
      }
    `)
    writeFileSync(join(dirB, 'src/routes/_404.tsx'), 'export default function NotFound() { return <h1>Lost</h1> }\n')

    const mB = await build({ root: dirB, minify: false })
    expect(mB.rootLayoutFile).toBeDefined()
    const appB = await createServer({ root: dirB })
    const resB = await appB.handle(new Request('http://localhost/anything'))
    expect(resB.status).toBe(404)
    const htmlB = await resB.text()
    expect(htmlB).toContain('root-shell')
    expect(htmlB).toContain('<h1>Lost</h1>')
  })

  it('resolveServerConfig merges fileConfig with overrides and testApp forwards compress & onError', async () => {
    const merged = resolveServerConfig(
      { site: 'https://a.test', lang: 'fr', compress: true, streamTimeout: 5000, port: 4000, outDir: 'build' },
      { lang: 'en', compress: false, site: undefined },
    )
    expect(merged.site).toBe('https://a.test')
    expect(merged.lang).toBe('en')
    expect(merged.compress).toBe(false)
    expect(merged.streamTimeout).toBe(5000)
    expect('port' in merged).toBe(false)
    expect('outDir' in merged).toBe(false)

    const dir = makeTemp('prunelle-testapp-cfg-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/boom.tsx'), `
      export function load() { throw new Error('kaboom-3569') }
      export default function Boom() { return <p>never</p> }
    `)
    const errors: unknown[] = []
    const app = await testApp({
      root: dir,
      compress: false,
      onError: info => errors.push(info.error),
    })
    const res = await app.get('/boom', { 'accept-encoding': 'zstd, gzip' })
    expect(res.status).toBe(500)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(errors.length).toBe(1)
  })

  it('maybeCompressResponse preserves all chunks on open streams without Bun.inspect', async () => {
    const cache = new CompressionCache()
    const req = new Request('http://localhost/stream', { headers: { 'accept-encoding': 'gzip' } })
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c
        c.enqueue(enc.encode('part-1:'))
      },
    })
    const res = new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    const out = await maybeCompressResponse(res, req, cache)
    expect(out.headers.get('content-encoding')).toBeNull()

    setTimeout(() => {
      ctrl.enqueue(enc.encode('part-2'))
      ctrl.close()
    }, 10)
    expect(await out.text()).toBe('part-1:part-2')
  })
})

describe('#236 a file the static dir server cannot serve is reported with its request', () => {
  const unreadable = (name: string, body: string): { app: ReturnType<typeof createStaticDirServer>, dir: string, errors: { url: string, error: unknown }[] } => {
    const dir = makeTemp('prunelle-static-236-')
    writeFileSync(join(dir, 'index.html'), '<h1>Home</h1>')
    writeFileSync(join(dir, name), body)
    const errors: { url: string, error: unknown }[] = []
    const app = createStaticDirServer(dir, '/_pru', undefined, true, false, false, { onError: info => errors.push({ url: info.request.url, error: info.error }) })
    return { app, dir, errors }
  }
  const replaceWithDir = (path: string): void => {
    rmSync(path)
    mkdirSync(path)
  }

  it('answers 500 and reports the error with the real request when the file cannot be read', async () => {
    const { app, dir, errors } = unreadable('data.txt', 'hello')
    // A directory where the listed file was: unlike chmod 0, it fails to read for root too, as CI runs.
    replaceWithDir(join(dir, 'data.txt'))
    try {
      const res = await app.handle(new Request('http://localhost/data.txt?x=1', { headers: { 'accept-encoding': 'gzip' } }))
      expect(res.status).toBe(500)
      expect(errors).toHaveLength(1)
      expect(errors[0]!.url).toBe('http://localhost/data.txt?x=1')
      expect((errors[0]!.error as { code?: string }).code).toBe('EISDIR')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('logs a file that fails while its body streams, which only Bun.serve sees', async () => {
    const { app, dir } = unreadable('late.txt', 'hello')
    replaceWithDir(join(dir, 'late.txt'))
    const logged: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => { logged.push(args) }
    const server = app.serve(0)
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/late.txt`, { headers: { 'accept-encoding': 'identity' } })
      expect(res.status).toBe(500)
      expect(logged.some(args => String(args[0]).includes('prunelle start'))).toBe(true)
    }
    finally {
      console.error = original
      await server.stop(true)
      await app.dispose?.()
    }
  })

  it('answers 404 without reporting when the file was removed after the listing', async () => {
    const { app, dir, errors } = unreadable('gone.txt', 'bye')
    rmSync(join(dir, 'gone.txt'))
    try {
      const res = await app.handle(new Request('http://localhost/gone.txt', { headers: { 'accept-encoding': 'gzip' } }))
      expect(res.status).toBe(404)
      expect(errors).toHaveLength(0)
    }
    finally {
      await app.dispose?.()
    }
  })

  it('serves incompressible assets over HTTP via native static routes with ETag 304, HEAD length, and 405 for POST', async () => {
    const outDir = makeTemp('prunelle-static-native-res-')
    mkdirSync(join(outDir, '_pru'), { recursive: true })
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    writeFileSync(join(outDir, '_pru/logo.png'), pngBytes)
    const app = createStaticDirServer(outDir, '/_pru', undefined, true, false)
    const server = app.serve(0, '127.0.0.1')
    try {
      const url = `http://127.0.0.1:${server.port}/_pru/logo.png`
      const getRes = await fetch(url)
      expect(getRes.status).toBe(200)
      expect(getRes.headers.get('content-type')).toBe('image/png')
      expect(getRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(pngBytes)
      const etag = getRes.headers.get('etag')!
      expect(etag).toBeTruthy()

      const notMod = await fetch(url, { headers: { 'if-none-match': etag } })
      expect(notMod.status).toBe(304)

      const headRes = await fetch(url, { method: 'HEAD' })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe(String(pngBytes.byteLength))

      const postRes = await fetch(url, { method: 'POST' })
      expect(postRes.status).toBe(405)
      expect(postRes.headers.get('allow')).toBe('GET, HEAD')
    }
    finally {
      await server.stop(true)
      await app.dispose?.()
    }
  })
})
