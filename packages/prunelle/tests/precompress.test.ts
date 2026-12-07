import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { distLocator, measureFirstLoad } from '../src/build/first-load'
import { build } from '../src/build/index'
import { brotliCacheDir, brotliSize, precompressFiles, pruneBrotliCache } from '../src/build/precompress'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { testApp } from '../src/test/index'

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

const DAY = 86_400_000
const PAGE = `<!doctype html><main>${'<p>The same paragraph, again and again.</p>'.repeat(40)}</main>`

function pageIn(dir: string, name: string, html = PAGE): string {
  const file = join(dir, name)
  writeFileSync(file, html)
  return file
}

function backdate(file: string, days: number): void {
  const at = new Date(Date.now() - days * DAY)
  utimesSync(file, at, at)
}

describe('brotli cache of the sidecars (#3684)', () => {
  it('writes the .br of a content compressed before from the cache, without compressing it again', async () => {
    const root = makeTemp('prunelle-3684-')
    await precompressFiles([pageIn(root, 'a.html')], 128, root)
    const [entry] = readdirSync(brotliCacheDir(root))
    writeFileSync(join(brotliCacheDir(root), entry!), 'from the cache')

    const again = pageIn(root, 'b.html')
    await precompressFiles([again], 128, root)

    expect(readFileSync(`${again}.br`, 'utf8')).toBe('from the cache')
    expect(readdirSync(brotliCacheDir(root))).toEqual([entry!])
  })

  it('compresses a changed content of the same length anew, beside the entry of the old one', async () => {
    const root = makeTemp('prunelle-3684-')
    await precompressFiles([pageIn(root, 'a.html')], 128, root)
    const changed = pageIn(root, 'a.html', PAGE.replace('<main>', '<menu>'))

    await precompressFiles([changed], 128, root)

    expect(brotliDecompressSync(readFileSync(`${changed}.br`)).toString()).toBe(PAGE.replace('<main>', '<menu>'))
    expect(readdirSync(brotliCacheDir(root))).toHaveLength(2)
  })

  it('removes an entry no build read for 7 days and keeps a younger one', async () => {
    const root = makeTemp('prunelle-3684-')
    await precompressFiles([pageIn(root, 'old.html'), pageIn(root, 'young.html', `${PAGE}<footer></footer>`)], 128, root)
    const dir = brotliCacheDir(root)
    const [first, second] = readdirSync(dir)
    backdate(join(dir, first!), 8)
    backdate(join(dir, second!), 6)

    expect(pruneBrotliCache(dir)).toBe(1)
    expect(readdirSync(dir)).toEqual([second!])
  })

  it('counts a cache hit as a use, so an entry read by each build stays', async () => {
    const root = makeTemp('prunelle-3684-')
    await precompressFiles([pageIn(root, 'a.html')], 128, root)
    const dir = brotliCacheDir(root)
    const [entry] = readdirSync(dir)
    backdate(join(dir, entry!), 6)

    await precompressFiles([pageIn(root, 'b.html')], 128, root)

    expect(pruneBrotliCache(dir, Date.now() + 2 * DAY)).toBe(0)
  })

  it('prunes the stale entries when a build writes its sidecars', async () => {
    const root = makeTemp('prunelle-3684-')
    await precompressFiles([pageIn(root, 'a.html')], 128, root)
    const dir = brotliCacheDir(root)
    const [entry] = readdirSync(dir)
    backdate(join(dir, entry!), 8)

    await precompressFiles([], 128, root)

    expect(readdirSync(dir)).toEqual([])
  })

  it('gives brotliSize from the cache of the app being built, and compresses outside a build', async () => {
    const root = makeTemp('prunelle-3684-')
    const ctx = createAppContext({ root, outDir: join(root, 'dist'), publicDir: join(root, 'dist/public'), assetPrefix: '/_pru', dev: false })
    await precompressFiles([pageIn(root, 'a.html')], 128, root)
    const [entry] = readdirSync(brotliCacheDir(root))
    writeFileSync(join(brotliCacheDir(root), entry!), 'twelve bytes')

    expect(await runWithAppContext(ctx, () => brotliSize(PAGE))).toBe(12)
    expect(await brotliSize(PAGE)).toBe(readFileSync(join(root, 'a.html.br')).byteLength)
  })

  it('measures the first load of an asset with no sidecar from the same cache', async () => {
    const root = makeTemp('prunelle-3684-')
    const ctx = createAppContext({ root, outDir: join(root, 'dist'), publicDir: join(root, 'dist/public'), assetPrefix: '/_pru', dev: false })
    await precompressFiles([pageIn(root, 'seed.css', `p{color:red}${'.a{margin:0}'.repeat(60)}`)], 128, root)
    const [entry] = readdirSync(brotliCacheDir(root))
    writeFileSync(join(brotliCacheDir(root), entry!), 'twelve bytes')
    const clientDir = join(root, 'client')
    mkdirSync(clientDir)
    writeFileSync(join(clientDir, 'app.css'), `p{color:red}${'.a{margin:0}'.repeat(60)}`)

    const load = runWithAppContext(ctx, () => measureFirstLoad(['/_pru/app.css'], distLocator({ clientDir, assetPrefix: '/_pru', publicDirs: [] })))

    expect(load.css).toBe(12)
  })

  it('keeps what the first-load measure compressed, so the sidecars written next reuse it', async () => {
    const root = makeTemp('prunelle-3684-')
    const ctx = createAppContext({ root, outDir: join(root, 'dist'), publicDir: join(root, 'dist/public'), assetPrefix: '/_pru', dev: false })
    const css = pageIn(root, 'app.css', `p{color:red}${'.a{margin:0}'.repeat(60)}`)

    runWithAppContext(ctx, () => measureFirstLoad(['/_pru/app.css'], distLocator({ clientDir: root, assetPrefix: '/_pru', publicDirs: [] })))

    expect(readdirSync(brotliCacheDir(root))).toHaveLength(1)
    expect(brotliDecompressSync(readFileSync(join(brotliCacheDir(root), readdirSync(brotliCacheDir(root))[0]!))).toString()).toBe(readFileSync(css, 'utf8'))
  })

  it('writes a self-ignoring .gitignore inside .prunelle-cache/ so git status lists nothing in it (#39)', async () => {
    const root = makeTemp('prunelle-39-')
    expect(Bun.spawnSync(['git', 'init'], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode).toBe(0)
    await precompressFiles([pageIn(root, 'a.html')], 128, root)

    expect(readFileSync(join(root, '.prunelle-cache/.gitignore'), 'utf8')).toBe('*\n')
    const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(status.exitCode).toBe(0)
    const untracked = new TextDecoder().decode(status.stdout).split('\n').filter(Boolean)
    expect(untracked.filter(line => line.includes('.prunelle-cache'))).toEqual([])
  })
})

describe('#127 sidecars of uncompressed font and icon formats', () => {
  it('writes .br and .gz next to a .ttf, .otf and .ico, and none next to a .woff2', async () => {
    const root = makeTemp('prunelle-127-')
    const files = ['a.ttf', 'a.otf', 'a.ico', 'a.woff2'].map(name => pageIn(root, name))
    await precompressFiles(files, 128, root)
    expect(readdirSync(root).filter(name => name.startsWith('a.')).sort()).toEqual(['a.ico', 'a.ico.br', 'a.ico.gz', 'a.otf', 'a.otf.br', 'a.otf.gz', 'a.ttf', 'a.ttf.br', 'a.ttf.gz', 'a.woff2'])
  })
})

describe('precompress option in build() and testApp()', () => {
  function sampleApp(): string {
    const root = makeTemp('prunelle-precompress-opt-')
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    mkdirSync(join(root, 'public'), { recursive: true })
    writeFileSync(join(root, 'public/site.css'), `body { margin: 0 } /* ${'compressible css text '.repeat(40)} */\n`)
    writeFileSync(join(root, 'src/routes/index.tsx'), `export const prerender = true\nexport default function Home() { return <main><p>${'Hello '.repeat(80)}</p></main> }\n`)
    return root
  }

  it('skips .br/.gz sidecars in build() when precompress: false (server and static)', async () => {
    const serverRoot = sampleApp()
    await build({ root: serverRoot, precompress: false })
    expect(existsSync(join(serverRoot, 'dist/public/site.css.br'))).toBe(false)
    expect(existsSync(join(serverRoot, 'dist/prerendered/index.html.br'))).toBe(false)
    expect(existsSync(brotliCacheDir(serverRoot))).toBe(false)

    const staticRoot = sampleApp()
    await build({ root: staticRoot, static: true, precompress: false })
    expect(existsSync(join(staticRoot, 'dist/index.html'))).toBe(true)
    expect(existsSync(join(staticRoot, 'dist/index.html.br'))).toBe(false)
    expect(existsSync(join(staticRoot, 'dist/site.css.br'))).toBe(false)
  })

  it('skips precompression by default in testApp() and writes sidecars when precompress: true', async () => {
    const root = sampleApp()
    await using fast = await testApp({ root })
    expect(existsSync(brotliCacheDir(root))).toBe(false)

    await using compressed = await testApp({ root, precompress: true })
    expect(existsSync(brotliCacheDir(root))).toBe(true)
    const res = await compressed.get('/site.css', { 'accept-encoding': 'br' })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect((await fast.get('/site.css')).status).toBe(200)
  })
})
