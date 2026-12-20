// Issue #69 (v0.5.2): @prunellejs/search pre-normalized WeakMap index, --compile buildData fallback,
// live index memoization, `$&` status replacement safety, and @prunellejs/images rsvg-convert limits,
// non-poisoned transient fallbacks, /og/ vs /img/ store separation, and strict .svg confinement.

import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SearchDocument, SearchIndex } from '@prunellejs/search'
import { buildSearchIndex, normalizeText, queryIndex, renderSearchPage, search } from '@prunellejs/search'
import { renderMarkdown } from '../../plugin-content/src/markdown'
import { persistedCardResolver, SHARE_CARD_CONFIG_SERVICE, shareCard } from '../../plugin-images/src/card'
import { runtimeStoreLimits, unusedOgAndMdCacheFiles } from '../../plugin-images/src/cache'
import { readImageDimensions } from '../../plugin-images/src/dimensions'
import { stripImageMetadata } from '../../plugin-images/src/metadata'
import { assembleImageAsset, encodeVariants, planVariantJobs } from '../../plugin-images/src/pipeline'
import { createMarkdownImageResolver, images, optimizeImageFile } from '../../plugin-images/src/plugin'
import {
  computeEtag,
  createRuntimeImageStore,
  encodeVariantToBytesAsync,
  rasterizeSvgToPngBytesAsync,
  RSVG_SLOTS,
  RUNTIME_IMAGE_STORE_SERVICE,
} from '../../plugin-images/src/runtime'
import { build } from '../src/build/index'
import { createAppContext, runWithAppContext } from '../src/plugins/index'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function buildCorpus(count: number): SearchIndex {
  const docs: SearchDocument[] = []
  for (let i = 0; i < count; i++) {
    const isSpecial = i === 250
    docs.push({
      url: `/docs/article-${i}`,
      title: isSpecial ? 'Café & Œuvre Architecture Guide' : `Guide numéro ${i}: Routing & Islands`,
      headings: isSpecial ? ['Configuration avancée', 'Résumé rapide'] : [`Section ${i}`, 'Performance notes'],
      tags: isSpecial ? ['café', 'architecture'] : ['docs', `topic-${i % 10}`],
      description: `Summary of article ${i} covering Bun-native web development.`,
      body: isSpecial
        ? 'Prunelle compiles TypeScript and TSX into minimal islands. Un bon café accompagne votre résumé technique et votre œuvre.'
        : `Article ${i} explains how Prunelle compiles pages with zero client JS by default. `.repeat(25),
      locale: i % 5 === 0 ? 'fr' : 'en',
    })
  }
  return buildSearchIndex(docs, { locale: 'en', generatedAt: '2026-01-01T00:00:00.000Z' })
}

describe('#69 @prunellejs/search — pre-normalized index, --compile buildData, and $& replacement', () => {
  it('queries a prepared 500-document index several times faster than a fresh one, and invalidates on length change', () => {
    const index = buildCorpus(500)

    // First query warms the WeakMap prepared cache
    const firstHits = queryIndex(index, 'cafe oeuvre')
    expect(firstHits.length).toBe(1)
    expect(firstHits[0]!.url).toBe('/docs/article-250')

    // Fresh and prepared queries alternate and each side keeps its median, so a load spike on a busy machine moves neither (#512): a prepared query runs about 15 times faster here.
    const queries = ['cafe oeuvre', 'islands', 'routing', 'nonexistenttermxyz', 'guide numero 42']
    const timed = (run: () => void): number => {
      const t0 = performance.now()
      run()
      return performance.now() - t0
    }
    const fresh: number[] = []
    const prepared: number[] = []
    for (let i = 0; i < 15; i++) {
      const query = queries[i % queries.length]!
      const other = buildCorpus(500)
      fresh.push(timed(() => queryIndex(other, query)))
      prepared.push(timed(() => queryIndex(index, query)))
    }
    const median = (samples: number[]): number => samples.sort((a, b) => a - b)[samples.length >> 1]!
    expect(median(prepared)).toBeLessThan(median(fresh) / 3)

    // Mutating documents.length invalidates the cached prepared entries
    index.documents.push({
      url: '/docs/fresh-addition',
      title: 'Zebrafisch Unique Entry',
      headings: ['Fresh'],
      excerpt: 'Newly pushed document after initial query.',
      locale: 'en',
    })
    const afterPush = queryIndex(index, 'zebrafisch')
    expect(afterPush.map(h => h.url)).toEqual(['/docs/fresh-addition'])

    // ASCII fast path and diacritic/ligature folding match expected outputs
    expect(normalizeText('  Hello   WORLD\t123  ')).toBe('hello world 123')
    expect(normalizeText('Café Œuvre Straße Łódź')).toBe('cafe oeuvre strasse lodz')
  })

  it('serves GET /search lazily from dist/public without duplicating indexes in manifest pluginData (#388)', async () => {
    const dir = makeTemp('prunelle-search-compile-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>Embedded Binary Search</title></Head><h1>Single Binary</h1><p>Works lazily from public index.</p></main>
      }
    `)

    const plugins = [search()]
    const manifest = await build({ root: dir, plugins })
    const pluginData = manifest.pluginData?.['@prunellejs/search']
    expect(pluginData).toBeDefined()
    expect(pluginData).not.toHaveProperty('indexes')
    expect(pluginData?.files).toEqual({ en: 'search-index/en.json' })

    const app = await createServer({ root: dir, plugins })
    try {
      const res = await app.handle(new Request('http://localhost/search?q=binary'))
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('Embedded <mark>Binary</mark> Search')
      expect(html).toContain('href="/"')
    }
    finally {
      await app.dispose?.()
    }

    // When dist/public is absent, server falls back cleanly to live index without throwing.
    rmSync(join(dir, 'dist/public'), { recursive: true, force: true })
    const fallbackApp = await createServer({ root: dir, plugins })
    try {
      const res = await fallbackApp.handle(new Request('http://localhost/search?q=binary'))
      expect(res.status).toBe(200)
    }
    finally {
      await fallbackApp.dispose?.()
    }
  })

  it('caches buildLiveIndex() fallback in non-dev mode instead of rebuilding on every request', async () => {
    const dir = makeTemp('prunelle-search-live-cache-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>Home</main> }\n')

    let documentCalls = 0
    const plugins = [
      search({
        documents: () => {
          documentCalls++
          return [{
            url: '/memoized',
            title: 'Memoized Live Doc',
            headings: [],
            body: 'Built once in production fallback mode.',
            locale: 'en',
          }]
        },
      }),
    ]

    const app = await testApp({ root: dir, plugins })
    try {
      const r1 = await app.get('/search?q=memoized')
      expect(r1.status).toBe(200)
      expect(await r1.text()).toContain('<mark>Memoized</mark> Live Doc')

      const r2 = await app.get('/search?q=fallback')
      expect(r2.status).toBe(200)
      expect(await r2.text()).toContain('Memoized Live Doc')

      const r3 = await app.get('/search?q=memoized&locale=fr')
      expect(r3.status).toBe(200)

      expect(documentCalls).toBe(1)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('does not expand $&, $\', or $` replacement patterns in renderSearchPage status text', () => {
    const trickyQuery = '$& $\' $` $1'

    const noResHtml = renderSearchPage({
      action: '/search',
      query: trickyQuery,
      locale: 'en',
      hits: [],
    })
    expect(noResHtml).toContain('No results for “$&amp; $&#x27; $` $1”.')
    expect(noResHtml).not.toContain('%q')

    const oneHit = [{
      url: '/a',
      title: 'A',
      excerpt: 'excerpt',
      score: 10,
      headings: [],
      locale: 'en',
      matchedTerms: ['a'],
    }]
    const oneResHtml = renderSearchPage({
      action: '/search',
      query: trickyQuery,
      locale: 'en',
      hits: oneHit,
    })
    expect(oneResHtml).toContain('1 result for “$&amp; $&#x27; $` $1”.')

    const manyResHtml = renderSearchPage({
      action: '/search',
      query: trickyQuery,
      locale: 'en',
      hits: [...oneHit, { ...oneHit[0]!, url: '/b' }],
    })
    expect(manyResHtml).toContain('2 results for “$&amp; $&#x27; $` $1”.')
  })
})

describe('#69 @prunellejs/images — rsvg-convert limits, fallback caching, LRU separation & .svg confinement', () => {
  it('caps concurrent rsvg-convert processes to RSVG_SLOTS and kills hanging processes on timeout', async () => {
    const dir = makeTemp('prunelle-rsvg-limits-')
    const bin = join(dir, 'bin')
    const runs = join(dir, 'runs')
    mkdirSync(bin)
    mkdirSync(runs)

    // 1. Concurrency test with fake rsvg-convert that holds a lock dir briefly and outputs a valid PNG
    const pngPath = join(dir, 'out.png')
    writeFileSync(pngPath, VALID_1X1_PNG)
    const fakeRsvg = join(bin, 'rsvg-convert')
    writeFileSync(fakeRsvg, `#!/bin/sh
mkdir "${runs}/run.$$"
ls -d "${runs}"/run.* | wc -l >> "${runs}/counts"
sleep 0.08
rmdir "${runs}/run.$$"
cat "${pngPath}"
`)
    chmodSync(fakeRsvg, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${bin}:/usr/bin:/bin`
    try {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'
      const results = await Promise.all(Array.from({ length: 10 }, () => rasterizeSvgToPngBytesAsync(svg)))
      expect(results.every(r => r !== undefined && r.byteLength === VALID_1X1_PNG.byteLength)).toBe(true)

      const counts = readFileSync(join(runs, 'counts'), 'utf8')
        .trim()
        .split('\n')
        .map(line => Number(line.trim()))
      expect(counts.length).toBe(10)
      expect(Math.max(...counts)).toBeLessThanOrEqual(RSVG_SLOTS)

      // 2. Timeout test: hanging rsvg-convert is killed and returns undefined quickly
      const hangBin = join(dir, 'hang-bin')
      mkdirSync(hangBin)
      const hangRsvg = join(hangBin, 'rsvg-convert')
      writeFileSync(hangRsvg, '#!/bin/sh\nexec sleep 10\n')
      chmodSync(hangRsvg, 0o755)

      process.env.PATH = hangBin
      const t0 = performance.now()
      const timedOut = await rasterizeSvgToPngBytesAsync(svg, { timeoutMs: 120 })
      const elapsed = performance.now() - t0
      expect(timedOut).toBeUndefined()
      expect(elapsed).toBeLessThan(2000)
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('serves transient fallback with Cache-Control: no-store without poisoning entry.resolved so subsequent requests retry', async () => {
    const store = createRuntimeImageStore(16)
    let attempts = 0
    store.setLazy('/og/retry-card.png', async () => {
      attempts++
      if (attempts === 1)
        return { body: '<svg/>', contentType: 'image/svg+xml', etag: computeEtag('<svg/>'), fallback: true }
      const png = new Uint8Array(VALID_1X1_PNG)
      return { body: png, contentType: 'image/png', etag: computeEtag(png) }
    })

    // First request hits transient failure -> fallback SVG with no-store, NOT pinned
    const r1 = await store.serve('/og/retry-card.png', new Request('http://localhost/og/retry-card.png'))
    expect(r1).toBeDefined()
    expect(r1!.headers.get('content-type')).toBe('image/svg+xml')
    expect(r1!.headers.get('cache-control')).toBe('no-store')
    expect(attempts).toBe(1)

    // Second request retries -> succeeds with immutable PNG
    const r2 = await store.serve('/og/retry-card.png', new Request('http://localhost/og/retry-card.png'))
    expect(r2).toBeDefined()
    expect(r2!.headers.get('content-type')).toBe('image/png')
    expect(r2!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(attempts).toBe(2)

    // Third request serves cached resolved PNG without calling loader again
    const r3 = await store.serve('/og/retry-card.png', new Request('http://localhost/og/retry-card.png'))
    expect(r3).toBeDefined()
    expect(r3!.headers.get('content-type')).toBe('image/png')
    expect(attempts).toBe(2)
  })

  it('retries shareCard() and optimizeImageFile() in runtime store after transient encoder failure', async () => {
    const dir = makeTemp('prunelle-img-retry-')
    const bin = join(dir, 'bin')
    const stateFile = join(dir, 'rsvg-count')
    const magickState = join(dir, 'magick-count')
    const pngFile = join(dir, 'fixture.png')
    mkdirSync(bin)
    writeFileSync(pngFile, VALID_1X1_PNG)

    // Fake rsvg-convert: fails on first call, returns PNG on second call
    const fakeRsvg = join(bin, 'rsvg-convert')
    writeFileSync(fakeRsvg, `#!/bin/sh
if [ ! -f "${stateFile}" ]; then
  echo 1 > "${stateFile}"
  exit 1
fi
cat "${pngFile}"
`)
    chmodSync(fakeRsvg, 0o755)

    // Fake magick: fails on first call, outputs bytes on second call
    const fakeMagick = join(bin, 'magick')
    writeFileSync(fakeMagick, `#!/bin/sh
if [ ! -f "${magickState}" ]; then
  echo 1 > "${magickState}"
  exit 1
fi
cat "${pngFile}"
`)
    chmodSync(fakeMagick, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${bin}:/usr/bin:/bin`
    try {
      const store = createRuntimeImageStore(16)
      const appCtx = createAppContext({
        root: dir,
        outDir: join(dir, 'dist'),
        publicDir: join(dir, 'dist/public'),
        assetPrefix: '/_pru',
        dev: false,
      })
      appCtx.provide(RUNTIME_IMAGE_STORE_SERVICE, store)

      const { cardUrl, imgUrl } = runWithAppContext(appCtx, () => {
        const card = shareCard({ title: 'Transient Card' })
        // AVIF uses magick on Linux so the failing fake magick exercises transient encoder retry.
        const asset = optimizeImageFile(pngFile, { widths: [1], formats: ['avif'], cacheDir: join(dir, 'cache') })
        return { cardUrl: card, imgUrl: asset.src }
      })

      // 1. shareCard: fail -> no-store SVG fallback -> retry -> immutable PNG
      const c1 = await store.serve(cardUrl, new Request(`http://localhost${cardUrl}`))
      expect(c1!.headers.get('content-type')).toBe('image/svg+xml')
      expect(c1!.headers.get('cache-control')).toBe('no-store')

      const c2 = await store.serve(cardUrl, new Request(`http://localhost${cardUrl}`))
      expect(c2!.headers.get('content-type')).toBe('image/png')
      expect(c2!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

      // 2. optimizeImageFile: fail -> no-store raw PNG fallback -> retry -> immutable AVIF
      // Reset magickState since shareCard's first failure also fell through to magick!
      rmSync(magickState, { force: true })
      const i1 = await store.serve(imgUrl, new Request(`http://localhost${imgUrl}`))
      expect(i1!.headers.get('content-type')).toBe('image/png')
      expect(i1!.headers.get('cache-control')).toBe('no-store')

      const i2 = await store.serve(imgUrl, new Request(`http://localhost${imgUrl}`))
      expect(i2!.headers.get('content-type')).toBe('image/avif')
      expect(i2!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('answers a share card URL in a fresh store (restart or another replica) from the SVG a page persisted (#321)', async () => {
    const dir = makeTemp('prunelle-og-restart-')
    const bin = join(dir, 'bin')
    const pngFile = join(dir, 'fixture.png')
    const cacheDir = join(dir, 'cache')
    mkdirSync(bin)
    writeFileSync(pngFile, VALID_1X1_PNG)
    const fakeRsvg = join(bin, 'rsvg-convert')
    writeFileSync(fakeRsvg, `#!/bin/sh\ncat "${pngFile}"\n`)
    chmodSync(fakeRsvg, 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${bin}:/usr/bin:/bin`
    try {
      const appCtx = createAppContext({ root: dir, outDir: join(dir, 'dist'), publicDir: join(dir, 'dist/public'), assetPrefix: '/_pru', dev: false })
      appCtx.provide(RUNTIME_IMAGE_STORE_SERVICE, createRuntimeImageStore(16))
      appCtx.provide(SHARE_CARD_CONFIG_SERVICE, { cacheDir })
      const url = runWithAppContext(appCtx, () => shareCard({ title: 'Survives Restart' }))

      const restarted = createRuntimeImageStore(16, 16, persistedCardResolver(cacheDir))
      const res = await restarted.serve(url, new Request(`http://localhost${url}`))
      expect(res!.status).toBe(200)
      expect(res!.headers.get('content-type')).toBe('image/png')
      expect(res!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

      expect(await restarted.serve('/og/never-rendered-abc.png', new Request('http://localhost/og/never-rendered-abc.png'))).toBeUndefined()
      expect(await restarted.serve('/og/..%2Fsecret.png', new Request('http://localhost/og/..%2Fsecret.png'))).toBeUndefined()
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('separates /og/ LRU eviction from the /img/ asset store so flooding /og/ never evicts /img/ entries', async () => {
    const store = createRuntimeImageStore(3)
    const imgBytes = new Uint8Array(VALID_1X1_PNG)
    store.setStatic('/img/hero-abc.webp', imgBytes, 'image/webp')
    store.setStatic('/img/banner-def.avif', imgBytes, 'image/avif')

    // Flood 20 unique /og/ URLs past the LRU cap of 3
    for (let i = 0; i < 20; i++)
      store.setStatic(`/og/card-${i}.svg`, `<svg>${i}</svg>`, 'image/svg+xml')

    // /og/ LRU evicted old cards and kept the 3 most recent
    expect(store.has('/og/card-0.svg')).toBe(false)
    expect(store.has('/og/card-16.svg')).toBe(false)
    expect(store.has('/og/card-17.svg')).toBe(true)
    expect(store.has('/og/card-18.svg')).toBe(true)
    expect(store.has('/og/card-19.svg')).toBe(true)

    // Live /img/ assets are completely untouched and still serve 200
    expect(store.has('/img/hero-abc.webp')).toBe(true)
    expect(store.has('/img/banner-def.avif')).toBe(true)
    const res = await store.serve('/img/hero-abc.webp', new Request('http://localhost/img/hero-abc.webp'))
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toBe('image/webp')
  })

  it('restricts readConfinedSvgImage() strictly to .svg files (case-insensitive) including symlink targets', () => {
    const dir = makeTemp('prunelle-card-svg-ext-')
    const outPub = join(dir, 'pub')
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    writeFileSync(join(dir, 'src/assets/secret.txt'), '<svg xmlns="http://www.w3.org/2000/svg"><text>LEAK_TXT</text></svg>')
    writeFileSync(join(dir, '.env'), 'DATA=<svg xmlns="http://www.w3.org/2000/svg"><text>LEAK_ENV</text></svg>')
    symlinkSync(join(dir, 'src/assets/secret.txt'), join(dir, 'src/assets/sneaky.svg'))
    writeFileSync(join(dir, 'src/assets/valid-logo.SVG'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>')

    const prevCwd = process.cwd()
    const prevPath = process.env.PATH
    process.chdir(dir)
    process.env.PATH = ''
    try {
      const txtCard = shareCard({ title: 'Txt Card', image: 'src/assets/secret.txt' }, { publicDir: outPub })
      const txtSvg = readFileSync(join(outPub, txtCard.slice(1)), 'utf8')
      expect(txtSvg).not.toContain('<image href=')

      const envCard = shareCard({ title: 'Env Card', image: '.env' }, { publicDir: outPub })
      const envSvg = readFileSync(join(outPub, envCard.slice(1)), 'utf8')
      expect(envSvg).not.toContain('<image href=')

      const symlinkCard = shareCard({ title: 'Symlink Card', image: 'src/assets/sneaky.svg' }, { publicDir: outPub })
      const symlinkSvg = readFileSync(join(outPub, symlinkCard.slice(1)), 'utf8')
      expect(symlinkSvg).not.toContain('<image href=')

      const validCard = shareCard({ title: 'Valid Card', image: 'src/assets/valid-logo.SVG' }, { publicDir: outPub })
      const validSvg = readFileSync(join(outPub, validCard.slice(1)), 'utf8')
      expect(validSvg).toContain('<image href="data:image/svg+xml;base64,')
    }
    finally {
      process.env.PATH = prevPath
      process.chdir(prevCwd)
    }
  })
})

describe('#102 @prunellejs/images strips EXIF from every file it ships', () => {
  const seg = (marker: number, payload: number[]) => [0xFF, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xFF, ...payload]
  // Little-endian TIFF whose IFD0 holds an Orientation and a GPS IFD pointer.
  const exif = (orientation: number) => seg(0xE1, [0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2A, 0, 8, 0, 0, 0, 2, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0x25, 0x88, 4, 0, 1, 0, 0, 0, 0x26, 0, 0, 0, 0, 0, 0, 0])
  const jfif = seg(0xE0, [0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
  const sof = seg(0xC0, [8, 0, 16, 0, 32, 1, 1, 0x11, 0])
  const scan = [0xFF, 0xDA, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0xFF, 0xD9]
  const jpeg = (...parts: number[][]) => new Uint8Array([0xFF, 0xD8, ...parts.flat()])
  const orientedSix = [0xFF, 0xE1, 0, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]
  const text = (s: string) => [...s].map(c => c.charCodeAt(0))
  const chunk = (type: string, data: number[]) => [0, 0, 0, data.length, ...text(type), ...data, 0, 0, 0, 0]
  const png = (...chunks: number[][]) => new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...chunks.flat()])
  const ihdr = chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
  const idat = chunk('IDAT', [1, 2, 3])
  const iend = chunk('IEND', [])

  it('drops EXIF, XMP, IPTC and comments from a JPEG, keeping its orientation after the JFIF header', () => {
    const xmp = seg(0xE1, text('http://ns.adobe.com/xap/1.0/\0<x/>'))
    const stripped = stripImageMetadata(jpeg(jfif, exif(6), xmp, seg(0xED, [1, 2]), seg(0xFE, text('Ada')), sof, scan))
    expect([...stripped.bytes]).toEqual([...jpeg(jfif, orientedSix, sof, scan)])
    expect(stripped.removed).toEqual(['exif', 'xmp', 'iptc', 'comment'])

    expect([...stripImageMetadata(jpeg(exif(6), sof, scan)).bytes]).toEqual([...jpeg(orientedSix, sof, scan)])
    expect([...stripImageMetadata(jpeg(jfif, exif(1), sof, scan)).bytes]).toEqual([...jpeg(jfif, sof, scan)])
  })

  it('returns a JPEG without metadata, or one it cannot read, as it came', () => {
    const clean = jpeg(jfif, sof, scan)
    expect(stripImageMetadata(clean)).toEqual({ bytes: clean, removed: [] })
    const truncated = jpeg(jfif, exif(6)).subarray(0, 30)
    expect(stripImageMetadata(truncated)).toEqual({ bytes: truncated, removed: [] })
  })

  it('strips EXIF across 0xFF fill bytes and standalone markers, and aborts cleanly on length < 2 (#203)', async () => {
    const paddedExif = jpeg(jfif, [0xFF, ...exif(6)], sof, scan)
    const strippedPadded = stripImageMetadata(paddedExif)
    expect(strippedPadded.removed).toEqual(['exif'])
    expect([...strippedPadded.bytes]).toEqual([...jpeg(jfif, orientedSix, sof, scan)])

    const withStandalone = jpeg([0xFF, 0x01], [0xFF, 0xD0], exif(1), sof, scan)
    const strippedStandalone = stripImageMetadata(withStandalone)
    expect(strippedStandalone.removed).toEqual(['exif'])
    expect([...strippedStandalone.bytes]).toEqual([...jpeg([0xFF, 0x01], [0xFF, 0xD0], sof, scan)])

    const eoiOnly = jpeg(exif(1), [0xFF, 0xD9])
    const strippedEoi = stripImageMetadata(eoiOnly)
    expect(strippedEoi.removed).toEqual(['exif'])
    expect([...strippedEoi.bytes]).toEqual([...jpeg([0xFF, 0xD9])])

    for (const badLen of [0, 1]) {
      const malformed = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, badLen, ...exif(1), ...sof, ...scan])
      expect(stripImageMetadata(malformed)).toEqual({ bytes: malformed, removed: [] })
    }

    const dir = makeTemp('prunelle-exif-padded-')
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'public/padded.jpg'), paddedExif)
    const warnings: string[] = []
    await images().check!({ root: dir, routesDir: join(dir, 'src/routes'), error: () => {}, warn: w => warnings.push(w) })
    expect(warnings).toEqual([
      '@prunellejs/images: public/padded.jpg carries EXIF metadata (GPS position, camera serial) that every visitor can download: import it from src/ so the build strips it, or strip it yourself (`magick public/padded.jpg +profile "!icc,*" public/padded.jpg`, which keeps the ICC colour profile).',
    ])
  })

  it('drops eXIf and text chunks from a PNG, and EXIF and XMP chunks from a WebP with their VP8X flags', () => {
    const pngStripped = stripImageMetadata(png(ihdr, chunk('eXIf', [1, 2]), chunk('tEXt', text('Author\0Ada')), chunk('iTXt', text('XML:com.adobe.xmp\0')), idat, iend))
    expect([...pngStripped.bytes]).toEqual([...png(ihdr, idat, iend)])
    expect(pngStripped.removed).toEqual(['exif', 'text', 'xmp'])

    const riff = (size: number) => [...text('RIFF'), size & 0xFF, size >> 8, 0, 0, ...text('WEBP')]
    const vp8x = (flags: number) => [...text('VP8X'), 10, 0, 0, 0, flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    const vp8 = [...text('VP8 '), 4, 0, 0, 0, 9, 9, 9, 9]
    // The odd-sized XMP chunk is padded to an even length before the frame that follows it.
    const webpStripped = stripImageMetadata(new Uint8Array([...riff(4 + 18 + 12 + 12 + 10), ...vp8x(0x1C), ...text('XMP '), 3, 0, 0, 0, 1, 2, 3, 0, ...vp8, ...text('EXIF'), 2, 0, 0, 0, 1, 2]))
    expect([...webpStripped.bytes]).toEqual([...riff(4 + 18 + 12), ...vp8x(0x10), ...vp8])
    expect(webpStripped.removed).toEqual(['xmp', 'exif'])
  })

  it('ships a stripped copy when ImageMagick is missing, and prunelle check names each public/ image still carrying EXIF', async () => {
    const dir = makeTemp('prunelle-exif-')
    const photo = join(dir, 'photo.jpg')
    writeFileSync(photo, jpeg(jfif, exif(6), sof, scan))
    const prevPath = process.env.PATH
    process.env.PATH = join(dir, 'no-bin')
    try {
      const out = join(dir, 'out')
      const asset = optimizeImageFile(photo, { outPublicDir: out, cacheDir: join(dir, 'cache') })
      expect([asset.width, asset.height]).toEqual([16, 32])
      expect([...readFileSync(join(out, asset.src))]).toEqual([...jpeg(jfif, orientedSix, sof, scan)])

      mkdirSync(join(dir, 'public/team'), { recursive: true })
      writeFileSync(join(dir, 'public/team/ada.jpg'), jpeg(jfif, exif(6), sof, scan))
      writeFileSync(join(dir, 'public/logo.jpg'), jpeg(jfif, sof, scan))
      writeFileSync(join(dir, 'public/chart.png'), png(ihdr, chunk('tEXt', text('Software\0GIMP')), idat, iend))
      writeFileSync(join(dir, 'public/notes.txt'), jpeg(jfif, exif(6), sof, scan))
      const warnings: string[] = []
      await images().check!({ root: dir, routesDir: join(dir, 'src/routes'), error: () => {}, warn: w => warnings.push(w) })
      expect(warnings).toEqual(['@prunellejs/images: public/team/ada.jpg carries EXIF metadata (GPS position, camera serial) that every visitor can download: import it from src/ so the build strips it, or strip it yourself (`magick public/team/ada.jpg +profile "!icc,*" public/team/ada.jpg`, which keeps the ICC colour profile).'])
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('#212 respects custom publicDir, sorts warnings deterministically, and skips directories/broken symlinks', async () => {
    const dir = makeTemp('prunelle-exif-212-')
    mkdirSync(join(dir, 'static/fake.jpg'), { recursive: true })
    writeFileSync(join(dir, 'static/z.jpg'), jpeg(jfif, exif(6), sof, scan))
    writeFileSync(join(dir, 'static/a.jpg'), jpeg(jfif, exif(6), sof, scan))
    symlinkSync(join(dir, 'static/does-not-exist.jpg'), join(dir, 'static/broken.jpg'))

    const warnings: string[] = []
    await images().check!({ root: dir, routesDir: join(dir, 'src/routes'), publicDir: join(dir, 'static'), error: () => {}, warn: w => warnings.push(w) })
    expect(warnings).toEqual([
      '@prunellejs/images: static/a.jpg carries EXIF metadata (GPS position, camera serial) that every visitor can download: import it from src/ so the build strips it, or strip it yourself (`magick static/a.jpg +profile "!icc,*" static/a.jpg`, which keeps the ICC colour profile).',
      '@prunellejs/images: static/z.jpg carries EXIF metadata (GPS position, camera serial) that every visitor can download: import it from src/ so the build strips it, or strip it yourself (`magick static/z.jpg +profile "!icc,*" static/z.jpg`, which keeps the ICC colour profile).',
    ])
  })

  it('a build without ImageMagick emits an imported photo without its EXIF', async () => {
    const dir = makeTemp('prunelle-exif-build-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/photo.jpg'), jpeg(jfif, exif(6), sof, scan))
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import photo from '../photo.jpg'\nexport default function Home() { return <img src={photo.src} alt="" width={photo.width} height={photo.height} /> }\n`)
    const prevPath = process.env.PATH
    process.env.PATH = join(dir, 'no-bin')
    let assets: string[]
    try {
      assets = (await build({ root: dir, plugins: [images()] })).assets.filter(a => a.endsWith('.jpg'))
    }
    finally {
      process.env.PATH = prevPath
    }
    expect(assets).toHaveLength(1)
    expect([...readFileSync(join(dir, 'dist/client', assets[0]!))]).toEqual([...jpeg(jfif, orientedSix, sof, scan)])
  })
})

describe('#257 @prunellejs/images prunes its og and md cache, sizes its stores and keeps the ICC profile', () => {
  // 16x12 JPEG: a Display P3 ICC profile and an EXIF whose GPS IFD holds a latitude.
  const PHOTO = Buffer.from('/9j/4QBkRXhpZgAASUkqAAgAAAACABIBAwABAAAAAQAAACWIBAABAAAAJgAAAAAAAAACAAEAAgACAAAATgAAAAIABQADAAAARAAAAAAAAAAwAAAAAQAAADMAAAABAAAAGAAAAAEAAAD/4AAQSkZJRgABAQAAAQABAAD/4gH0SUNDX1BST0ZJTEUAAQEAAAHkbm9uZQJAAABtbnRyUkdCIFhZWiAAAAAAAAAAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAAGJjcHJ0AAABVAAAAA13dHB0AAABZAAAABRyWFlaAAABeAAAABRnWFlaAAABjAAAABRiWFlaAAABoAAAABRyVFJDAAABtAAAABBnVFJDAAABxAAAABBiVFJDAAAB1AAAABBkZXNjAAAAAAAAAAhUZXN0IFAzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdGV4dAAAAABub25lAAAAAFhZWiAAAAAAAAD21gABAAAAANMtWFlaIAAAAAAAAIPeAAA9v////7hYWVogAAAAAAAASsEAALE0AAAKulhZWiAAAAAAAAAoOAAAEQ0AAMi7Y3VydgAAAAAAAAABAjMAAGN1cnYAAAAAAAAAAQIzAABjdXJ2AAAAAAAAAAECMwAA/9sAQwAQCwwODAoQDg0OEhEQExgoGhgWFhgxIyUdKDozPTw5Mzg3QEhcTkBEV0U3OFBtUVdfYmdoZz5NcXlwZHhcZWdj/9sAQwEREhIYFRgvGhovY0I4QmNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2Nj/8AAEQgADAAQAwEiAAIRAQMRAf/EABYAAQEBAAAAAAAAAAAAAAAAAAAEBv/EABkQAAEFAAAAAAAAAAAAAAAAAAABEhNRYf/EABQBAQAAAAAAAAAAAAAAAAAAAAX/xAAWEQADAAAAAAAAAAAAAAAAAAAAAxX/2gAMAwEAAhEDEQA/AM9Nom0geth62Ox1iNVh/9k=', 'base64')
  const has = (bytes: Uint8Array, text: string): boolean => Buffer.from(bytes).includes(text)

  it('removes the og and md cache files a prerendering build did not register, and keeps the ones it did', async () => {
    const dir = makeTemp('prunelle-prune-og-md-')
    const cacheDir = join(dir, '.prunelle-cache/images')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(dir, 'hero.png'), VALID_1X1_PNG)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { optimizeImageFile, shareCard } from ${JSON.stringify(join(import.meta.dir, '../../plugin-images/src/plugin.ts'))}
      export const prerender = true
      export default function Home() {
        const hero = optimizeImageFile(${JSON.stringify(join(dir, 'hero.png'))}, { cacheDir: ${JSON.stringify(cacheDir)}, widths: [1], formats: ['webp'] })
        return <main data-card={shareCard({ title: 'Kept Card' }, { cacheDir: ${JSON.stringify(cacheDir)} })}><img src={hero.src} width={hero.width} height={hero.height} alt="" /></main>
      }
    `)
    const stale = ['og-gone-1.png', 'md-gone-abc-640w.webp', 'md-gone-abc.json', 'gone-old-640w.webp']
    for (const name of stale)
      writeFileSync(join(cacheDir, name), 'x')

    const plugins = [images({ widths: [1], formats: ['webp'] })]
    const manifest = await build({ root: dir, plugins })
    const left = readdirSync(cacheDir)


    expect(left.some(name => name.startsWith('og-kept-card-'))).toBe(true)
    expect(left.some(name => /^md-hero-.*\.webp$/.test(name))).toBe(true)
    expect(left.some(name => /^md-hero-.*\.json$/.test(name))).toBe(true)
    expect(left).not.toContain('og-gone-1.png')
    expect(left).not.toContain('md-gone-abc-640w.webp')
    expect(left).not.toContain('md-gone-abc.json')
    // The plugin's own bundler cache is the build()-time prune's: untouched by this one.
    expect(left).toContain('gone-old-640w.webp')
    expect(manifest.pluginData?.['@prunellejs/images']).toMatchObject({ knownOg: 1, knownImg: 1 })

    // A build that prerenders nothing registered nothing, so it prunes nothing.
    writeFileSync(join(cacheDir, 'og-later-1.png'), 'x')
    await build({ root: dir, plugins, prerender: false })
    expect(existsSync(join(cacheDir, 'og-later-1.png'))).toBe(true)

    writeFileSync(join(cacheDir, 'og-later-2.png'), 'x')
    await build({ root: dir, plugins: [images({ widths: [1], formats: ['webp'], pruneCache: false })] })
    expect(existsSync(join(cacheDir, 'og-later-2.png'))).toBe(true)

    // A prerendered page with no image, in an app whose cache folder does not exist, builds.
    const bare = makeTemp('prunelle-prune-bare-')
    mkdirSync(join(bare, 'src/routes'), { recursive: true })
    writeFileSync(join(bare, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main>Hi</main> }\n')
    await expect(build({ root: bare, plugins })).resolves.toBeDefined()
    expect(existsSync(join(bare, '.prunelle-cache/images'))).toBe(false)
  })

  it('serves every card the page rendered at runtime when the build registered more than the floor', async () => {
    const dir = makeTemp('prunelle-store-size-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    const IMAGES = JSON.stringify(join(import.meta.dir, '../../plugin-images/src/plugin.ts'))
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { shareCard } from ${IMAGES}
      export const prerender = true
      export default function Home() {
        return <main>{Array.from({ length: 200 }, (_, i) => <i data-card={shareCard({ title: 'Built ' + i })} />)}</main>
      }
    `)
    writeFileSync(join(dir, 'src/routes/dyn.tsx'), `
      import { shareCard } from ${IMAGES}
      export default function Dyn() {
        return <main>{Array.from({ length: 300 }, (_, i) => <i data-card={shareCard({ title: 'Runtime ' + i })} />)}</main>
      }
    `)
    // Without rsvg-convert or ImageMagick a card is an SVG, which the build registers in a flash.
    const prevPath = process.env.PATH
    process.env.PATH = join(dir, 'no-bin')
    try {
      const plugins = [images()]
      await build({ root: dir, plugins })
      const app = await createServer({ root: dir, plugins })
      const html = await (await app.handle(new Request('http://localhost/dyn'))).text()
      const cards = [...html.matchAll(/data-card="(\/og\/[^"]+)"/g)].map(m => m[1]!)
      expect(cards).toHaveLength(300)
      const statuses = await Promise.all(cards.map(async card => (await app.handle(new Request(`http://localhost${card}`))).status))
      expect(statuses.filter(status => status !== 200)).toEqual([])
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('sizes both stores from what the build knows, under a floor, and evicts past the bound in each', async () => {
    expect(runtimeStoreLimits(undefined)).toEqual([256, 4096])
    expect(runtimeStoreLimits({ knownOg: 1000, knownImg: 10_000 })).toEqual([2000, 20_000])

    const store = createRuntimeImageStore(2, 3)
    for (let i = 0; i < 5; i++)
      store.setStatic(`/img/pic-${i}.webp`, new Uint8Array([i]), 'image/webp')
    for (const name of ['a', 'b', 'c'])
      store.setStatic(`/og/${name}.svg`, '<svg/>', 'image/svg+xml')
    expect(['/og/a.svg', '/og/b.svg', '/og/c.svg'].map(p => store.has(p))).toEqual([false, true, true])
    expect(['/img/pic-0.webp', '/img/pic-1.webp'].map(p => store.has(p))).toEqual([false, false])
    expect(['/img/pic-2.webp', '/img/pic-3.webp', '/img/pic-4.webp'].map(p => store.has(p))).toEqual([true, true, true])
    // A request refreshes an image, so a page's hero outlives the images registered after it.
    await store.serve('/img/pic-2.webp', new Request('http://localhost/img/pic-2.webp'))
    store.setStatic('/img/pic-5.webp', new Uint8Array([5]), 'image/webp')
    expect(store.has('/img/pic-2.webp')).toBe(true)
    expect(store.has('/img/pic-3.webp')).toBe(false)
  })

  it('keeps the ICC profile and drops EXIF and GPS from a variant, at build and at runtime', async () => {
    const dir = makeTemp('prunelle-icc-')
    const photo = join(dir, 'photo.jpg')
    writeFileSync(photo, PHOTO)
    expect(has(PHOTO, 'GPS') || has(PHOTO, 'Exif')).toBe(true)

    const jobs = planVariantJobs({ width: 16, height: 12 }, 'photo', 'h', dir, { widths: [], formats: ['avif', 'webp'], quality: 80, avifQuality: 55, cachePrefix: '' })
    expect((await encodeVariants(photo, jobs)).length).toBe(2)
    const webp = new Uint8Array(readFileSync(jobs.find(j => j.format === 'webp')!.cachedFile))
    const avif = new Uint8Array(readFileSync(jobs.find(j => j.format === 'avif')!.cachedFile))
    const runtimeWebp = (await encodeVariantToBytesAsync(photo, 16, 'webp', 80))!
    const runtimeAvif = (await encodeVariantToBytesAsync(photo, 16, 'avif', 55))!

    for (const bytes of [webp, runtimeWebp]) {
      expect(has(bytes, 'ICCP')).toBe(true)
      expect(has(bytes, 'EXIF')).toBe(false)
    }
    for (const bytes of [avif, runtimeAvif]) {
      expect(has(bytes, 'Test P3')).toBe(true)
      expect(has(bytes, 'Exif')).toBe(false)
    }
    for (const bytes of [webp, avif, runtimeWebp, runtimeAvif])
      expect(has(bytes, 'GPS')).toBe(false)
  })
})

describe('#170 @prunellejs/images handles SVG, ICO, BMP, and TIFF in Markdown without failing', () => {
  it('resolves SVG (with/without size), ICO, BMP, TIF, and TIFF without throwing', () => {
    const dir = makeTemp('prunelle-170-md-')
    const outPublicDir = join(dir, 'dist/public')
    const cacheDir = join(dir, '.cache')
    const mdFile = join(dir, 'post.md')

    // SVGs: explicit width/height, viewBox-only, and unsized
    writeFileSync(join(dir, 'sized.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40"/></svg>')
    writeFileSync(join(dir, 'vbox.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 60"><circle cx="40" cy="30" r="20"/></svg>')
    writeFileSync(join(dir, 'bare.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>')

    // Valid 32x32 ICO (1 entry)
    const ico = new Uint8Array(22)
    ico.set([0, 0, 1, 0, 1, 0, 32, 32])
    writeFileSync(join(dir, 'icon.ico'), ico)

    // Valid 16x12 BMP (BITMAPINFOHEADER)
    const bmp = new Uint8Array(54)
    bmp[0] = 0x42
    bmp[1] = 0x4D
    const bmpView = new DataView(bmp.buffer)
    bmpView.setUint32(14, 40, true)
    bmpView.setInt32(18, 16, true)
    bmpView.setInt32(22, 12, true)
    writeFileSync(join(dir, 'pic.bmp'), bmp)

    // Valid 24x18 little-endian TIFF (IFD0 with ImageWidth=24, ImageLength=18)
    const tiff = new Uint8Array(40)
    const tiffView = new DataView(tiff.buffer)
    tiffView.setUint16(0, 0x4949)
    tiffView.setUint16(2, 42, true)
    tiffView.setUint32(4, 8, true)
    tiffView.setUint16(8, 2, true)
    // Tag 0x0100 ImageWidth (LONG) = 24
    tiffView.setUint16(10, 0x0100, true)
    tiffView.setUint16(12, 4, true)
    tiffView.setUint32(14, 1, true)
    tiffView.setUint32(18, 24, true)
    // Tag 0x0101 ImageLength (LONG) = 18
    tiffView.setUint16(22, 0x0101, true)
    tiffView.setUint16(24, 4, true)
    tiffView.setUint32(26, 1, true)
    tiffView.setUint32(30, 18, true)
    writeFileSync(join(dir, 'scan.tif'), tiff)
    writeFileSync(join(dir, 'scan.tiff'), tiff)

    // Unreadable exotic ICO/BMP/TIFF fall back cleanly instead of throwing
    writeFileSync(join(dir, 'weird.ico'), 'not-an-ico')
    writeFileSync(join(dir, 'weird.bmp'), 'not-a-bmp')
    writeFileSync(join(dir, 'weird.tiff'), 'not-a-tiff')

    const resolver = createMarkdownImageResolver({ root: dir, outPublicDir, cacheDir })

    const sized = resolver('./sized.svg', mdFile)
    expect(sized?.src).toMatch(/^\/img\/sized-.*\.svg$/)
    expect(sized?.width).toBe(120)
    expect(sized?.height).toBe(40)
    expect(sized?.srcset).toBeUndefined()

    const vbox = resolver('./vbox.svg', mdFile)
    expect(vbox?.src).toMatch(/^\/img\/vbox-.*\.svg$/)
    expect(vbox?.width).toBe(80)
    expect(vbox?.height).toBe(60)

    const bare = resolver('./bare.svg', mdFile)
    expect(bare?.src).toMatch(/^\/img\/bare-.*\.svg$/)
    expect(bare?.width).toBeUndefined()
    expect(bare?.height).toBeUndefined()

    const icon = resolver('./icon.ico', mdFile)
    expect(icon?.src).toMatch(/^\/img\/icon-.*\.ico$/)
    expect(icon?.width).toBe(32)
    expect(icon?.height).toBe(32)

    const pic = resolver('./pic.bmp', mdFile)
    expect(pic?.width).toBe(16)
    expect(pic?.height).toBe(12)

    const tif = resolver('./scan.tif', mdFile)
    expect(tif?.width).toBe(24)
    expect(tif?.height).toBe(18)

    const tiffRes = resolver('./scan.tiff', mdFile)
    expect(tiffRes?.width).toBe(24)
    expect(tiffRes?.height).toBe(18)

    expect(resolver('./weird.ico', mdFile)).toBeUndefined()
    expect(resolver('./weird.bmp', mdFile)).toBeUndefined()
    expect(resolver('./weird.tiff', mdFile)).toBeUndefined()

    // Full Markdown render succeeds for all of them
    const md = [
      '![Sized](./sized.svg)',
      '![Bare](./bare.svg)',
      '![Icon](./icon.ico)',
      '![Weird](./weird.tiff)',
    ].join('\n\n')
    const rendered = renderMarkdown(md, { file: mdFile, resolveImage: resolver })
    expect(rendered.html).toContain('width="120" height="40"')
    expect(rendered.html).toContain('alt="Bare"')
    expect(rendered.html).not.toContain('width="0"')
    expect(rendered.html).toContain('src="./weird.tiff"')
  })
})

describe('#409 a Markdown image whose file name has a space, an accent or a percent sign is found', () => {
  it('resolves the percent-encoded src the renderer hands over', () => {
    const dir = makeTemp('prunelle-409-md-')
    const mdFile = join(dir, 'post.md')
    for (const name of ['plain.png', 'my image.png', 'café.png', '100%.png', 'a%20b.png'])
      writeFileSync(join(dir, name), VALID_1X1_PNG)
    const resolver = createMarkdownImageResolver({ root: dir, outPublicDir: join(dir, 'dist/public'), cacheDir: join(dir, '.cache') })
    const md = ['![a](./plain.png)', '![b](<./my image.png>)', '![c](./café.png)', '![d](<./100%.png>)', '![e](<./a%20b.png>)'].join('\n\n')
    const { html } = renderMarkdown(md, { file: mdFile, resolveImage: resolver })
    expect([...html.matchAll(/<img src="([^"]*)"/g)].map(m => m[1]!.startsWith('/img/'))).toEqual([true, true, true, true, true])
    expect(html).not.toContain('%20')
    expect(resolver('./nope image.png', mdFile)).toBeUndefined()
    expect(resolver('./%2e%2e/outside.png', mdFile)).toBeUndefined()
  })
})

describe('#171 rotated PNG, AVIF, and WebP dimensions and stripped orientation', () => {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xFFFFFFFF
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xFF]! ^ (c >>> 8)
    return (c ^ 0xFFFFFFFF) >>> 0
  }
  const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  // Little-endian TIFF with Orientation + a GPS IFD pointer (simulates real phone EXIF).
  const tiffWithGps = (orientation: number): Uint8Array => new Uint8Array([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x02, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, orientation, 0x00, 0x00, 0x00,
    0x25, 0x88, 0x04, 0x00, 0x01, 0x00, 0x00, 0x00, 0x26, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ])

  it('reads displayed dimensions of rotated PNG (orNT and eXIf) and AVIF (irot) matching magick -auto-orient variants', async () => {
    const dir = makeTemp('prunelle-171-orient-')
    const pngRightTop = join(dir, 'right-top.png')
    const avifRightTop = join(dir, 'right-top.avif')
    const avifLeftBottom = join(dir, 'left-bottom.avif')
    const avifBottomRight = join(dir, 'bottom-right.avif')

    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', '-orient', 'RightTop', pngRightTop]).exitCode).toBe(0)
    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', '-orient', 'RightTop', avifRightTop]).exitCode).toBe(0)
    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', '-orient', 'LeftBottom', avifLeftBottom]).exitCode).toBe(0)
    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', '-orient', 'BottomRight', avifBottomRight]).exitCode).toBe(0)

    const pngDims = readImageDimensions(new Uint8Array(readFileSync(pngRightTop)))
    expect(pngDims).toEqual({ width: 10, height: 20 })
    const avifRtDims = readImageDimensions(new Uint8Array(readFileSync(avifRightTop)))
    expect(avifRtDims).toEqual({ width: 10, height: 20 })
    expect(readImageDimensions(new Uint8Array(readFileSync(avifLeftBottom)))).toEqual({ width: 10, height: 20 })
    expect(readImageDimensions(new Uint8Array(readFileSync(avifBottomRight)))).toEqual({ width: 20, height: 10 })

    // Encoded variants match the reported displayed dimensions for both PNG and AVIF
    const cfg = { widths: [], formats: ['webp' as const], quality: 80, avifQuality: 55, cachePrefix: '' }
    for (const [label, src, dims] of [['png', pngRightTop, pngDims!], ['avif', avifRightTop, avifRtDims!]] as const) {
      const jobs = planVariantJobs(dims, label, 'h', dir, cfg)
      expect((await encodeVariants(src, jobs)).length).toBe(1)
      const variantDims = readImageDimensions(new Uint8Array(readFileSync(jobs[0]!.cachedFile)))
      expect(variantDims).toEqual({ width: 10, height: 20 })
    }
  })

  it('reads and preserves orientation in PNG eXIf and WebP EXIF when stripping metadata', () => {
    const dir = makeTemp('prunelle-171-strip-')

    // 1. PNG with eXIf (orientation 6 + GPS) and tEXt
    const basePng = join(dir, 'base.png')
    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', basePng]).exitCode).toBe(0)
    const pb = new Uint8Array(readFileSync(basePng))
    const exifChunk = pngChunk('eXIf', tiffWithGps(6))
    const pngWithExif = new Uint8Array(pb.length + exifChunk.length)
    pngWithExif.set(pb.subarray(0, 33), 0)
    pngWithExif.set(exifChunk, 33)
    pngWithExif.set(pb.subarray(33), 33 + exifChunk.length)

    expect(readImageDimensions(pngWithExif)).toEqual({ width: 10, height: 20 })
    const strippedPng = stripImageMetadata(pngWithExif)
    expect(strippedPng.removed).toContain('exif')
    expect(readImageDimensions(strippedPng.bytes)).toEqual({ width: 10, height: 20 })
    // Verify stripped PNG has valid CRC and ImageMagick sees RightTop (and GPS tag 0x8825 is gone)
    const strippedPngFile = join(dir, 'stripped.png')
    writeFileSync(strippedPngFile, strippedPng.bytes)
    const pngId = new TextDecoder().decode(Bun.spawnSync(['magick', 'identify', '-format', '%w %h %[orientation]', strippedPngFile]).stdout).trim()
    expect(pngId).toBe('20 10 RightTop')

    // 2. WebP with VP8X + XMP + EXIF (orientation 6 + GPS)
    const baseWebp = join(dir, 'base.webp')
    expect(Bun.spawnSync(['magick', '-size', '20x10', 'xc:red', baseWebp]).exitCode).toBe(0)
    const wb = new Uint8Array(readFileSync(baseWebp))
    const vp8Payload = wb.subarray(12)
    const vp8x = new Uint8Array([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x0C, 0, 0, 0, 19, 0, 0, 9, 0, 0])
    const xmp = new Uint8Array([0x58, 0x4D, 0x50, 0x20, 4, 0, 0, 0, 0x3C, 0x78, 0x2F, 0x3E])
    const exifData = tiffWithGps(6)
    const exifWebp = new Uint8Array(8 + exifData.length)
    exifWebp.set([0x45, 0x58, 0x49, 0x46])
    new DataView(exifWebp.buffer).setUint32(4, exifData.length, true)
    exifWebp.set(exifData, 8)
    const bodyLen = vp8x.length + xmp.length + vp8Payload.length + exifWebp.length
    const webpWithExif = new Uint8Array(12 + bodyLen)
    webpWithExif.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    new DataView(webpWithExif.buffer).setUint32(4, bodyLen + 4, true)
    webpWithExif.set(vp8x, 12)
    webpWithExif.set(xmp, 12 + vp8x.length)
    webpWithExif.set(vp8Payload, 12 + vp8x.length + xmp.length)
    webpWithExif.set(exifWebp, 12 + vp8x.length + xmp.length + vp8Payload.length)

    expect(readImageDimensions(webpWithExif)).toEqual({ width: 10, height: 20 })
    const strippedWebp = stripImageMetadata(webpWithExif)
    expect(strippedWebp.removed).toEqual(['xmp', 'exif'])
    expect(readImageDimensions(strippedWebp.bytes)).toEqual({ width: 10, height: 20 })
    // VP8X flags: XMP (0x04) cleared, EXIF (0x08) kept
    expect(strippedWebp.bytes[20]! & 0x0C).toBe(0x08)
    const strippedWebpFile = join(dir, 'stripped.webp')
    writeFileSync(strippedWebpFile, strippedWebp.bytes)
    const webpId = new TextDecoder().decode(Bun.spawnSync(['magick', 'identify', '-format', '%w %h %[orientation]', strippedWebpFile]).stdout).trim()
    expect(webpId).toBe('20 10 RightTop')
  })
})

describe('#190 shareCard wraps long titles, subtitles, and overlong words with ellipsis', () => {
  function extractSvgTexts(svg: string): string[] {
    return [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m => m[1]!)
  }

  it('fills the last line and appends an ellipsis on overflow, and breaks overlong words', () => {
    const dir = makeTemp('prunelle-190-card-wrap-')
    const outPub = join(dir, 'pub')
    const prevPath = process.env.PATH
    process.env.PATH = ''
    try {
      // Long title + long subtitle from #190
      const longUrl = shareCard({
        title: 'How we moved our whole billing system from a monolith to services without downtime',
        subtitle: 'A practical engineering guide to migrating critical billing things and databases across regions without losing events or breaking customers',
      }, { publicDir: outPub })
      const longSvg = readFileSync(join(outPub, longUrl.slice(1)), 'utf8')
      const longTexts = extractSvgTexts(longSvg)
      expect(longTexts.slice(0, 3)).toEqual([
        'How we moved our whole',
        'billing system from a',
        'monolith to services…',
      ])
      expect(longTexts.slice(3)).toEqual([
        'A practical engineering guide to migrating critical',
        'billing things and databases across regions without…',
      ])

      // Single word longer than line width is broken across lines and ellipsized if it exceeds maxLines
      const longWord = 'supercalifragilisticexpialidocious'.repeat(3) // 102 chars > 26 * 3
      const wordUrl = shareCard({ title: longWord }, { publicDir: outPub })
      const wordSvg = readFileSync(join(outPub, wordUrl.slice(1)), 'utf8')
      const wordTexts = extractSvgTexts(wordSvg)
      expect(wordTexts.length).toBe(3)
      for (const line of wordTexts)
        expect(Array.from(line).length).toBeLessThanOrEqual(26)
      expect(wordTexts[2]!.endsWith('…')).toBe(true)

      // Single overlong word that fits within maxLines has no ellipsis
      const mediumWord = 'a'.repeat(40)
      const medUrl = shareCard({ title: mediumWord }, { publicDir: outPub })
      const medSvg = readFileSync(join(outPub, medUrl.slice(1)), 'utf8')
      expect(extractSvgTexts(medSvg)).toEqual(['a'.repeat(26), 'a'.repeat(14)])

      // Short title that fits exactly has no ellipsis
      const exactTitle = `${'a'.repeat(26)} ${'b'.repeat(26)} ${'c'.repeat(26)}`
      const exactUrl = shareCard({ title: exactTitle }, { publicDir: outPub })
      const exactSvg = readFileSync(join(outPub, exactUrl.slice(1)), 'utf8')
      expect(extractSvgTexts(exactSvg)).toEqual(['a'.repeat(26), 'b'.repeat(26), 'c'.repeat(26)])

      // Last line at exact maxChars when more text remains stays within maxChars with ellipsis
      const exactOverflow = `${'a'.repeat(26)} ${'b'.repeat(26)} hello world again today xy more`
      const exactOverUrl = shareCard({ title: exactOverflow }, { publicDir: outPub })
      const exactOverSvg = readFileSync(join(outPub, exactOverUrl.slice(1)), 'utf8')
      const exactOverTexts = extractSvgTexts(exactOverSvg)
      expect(exactOverTexts.length).toBe(3)
      expect(exactOverTexts[2]).toBe('hello world again today…')
      expect(Array.from(exactOverTexts[2]!).length).toBeLessThanOrEqual(26)
    }
    finally {
      process.env.PATH = prevPath
    }
  })
})

describe('#386 @prunellejs/images — ogsrc retention, async failure safety, GIF pass-through, <Picture> & fallbackSrc cap', () => {
  // Minimal valid 2x3 GIF89a header + image descriptor
  const VALID_2X3_GIF = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x03, 0x00, 0x80, 0x00, 0x00,
    0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x2C, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00,
    0x03, 0x00, 0x00, 0x02, 0x02, 0x4C, 0x01, 0x00, 0x3B,
  ])

  it('preserves ogsrc-*.svg restart-survival files and runtime/ cache dir during pruneCache and unusedOgAndMdCacheFiles', async () => {
    expect(unusedOgAndMdCacheFiles(
      ['og-kept.png', 'og-stale.png', 'ogsrc-dyn-123.svg', 'md-stale-320w.webp', 'runtime'],
      ['og/kept.png'],
    )).toEqual(['og-stale.png', 'md-stale-320w.webp'])

    const dir = makeTemp('prunelle-ogsrc-prune-')
    const cacheDir = join(dir, '.prunelle-cache/images')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    mkdirSync(join(cacheDir, 'runtime'), { recursive: true })
    writeFileSync(join(dir, 'src/assets/hero.png'), VALID_1X1_PNG)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import hero from '../assets/hero.png'
      export const prerender = true
      export default function Home() { return <main><img src={hero.src} width={hero.width} height={hero.height} alt="" /></main> }
    `)
    writeFileSync(join(cacheDir, 'ogsrc-dynamic-card-abc.svg'), '<svg/>')
    writeFileSync(join(cacheDir, 'stale-imported-old.webp'), 'stale')
    writeFileSync(join(cacheDir, 'runtime/kept-runtime.webp'), 'rt')

    await build({ root: dir, plugins: [images({ widths: [1], formats: ['webp'] })] })

    expect(existsSync(join(cacheDir, 'ogsrc-dynamic-card-abc.svg'))).toBe(true)
    expect(existsSync(join(cacheDir, 'runtime/kept-runtime.webp'))).toBe(true)
    expect(existsSync(join(cacheDir, 'stale-imported-old.webp'))).toBe(false)
  })

  it('fails the build instead of leaving broken 404 URLs when async shareCard or optimizeImageFile encoding fails', async () => {
    const dir = makeTemp('prunelle-async-fail-')
    const failBin = join(dir, 'fail-bin')
    mkdirSync(failBin)
    writeFileSync(join(failBin, 'rsvg-convert'), '#!/bin/sh\nexit 1\n')
    writeFileSync(join(failBin, 'magick'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(failBin, 'rsvg-convert'), 0o755)
    chmodSync(join(failBin, 'magick'), 0o755)

    const prevPath = process.env.PATH
    process.env.PATH = `${failBin}:/usr/bin:/bin`
    try {
      // 1. shareCard rasterization failure during prerender build
      const cardApp = makeTemp('prunelle-card-fail-')
      mkdirSync(join(cardApp, 'src/routes'), { recursive: true })
      writeFileSync(join(cardApp, 'src/routes/index.tsx'), `
        import { shareCard } from ${JSON.stringify(join(import.meta.dir, '../../plugin-images/src/plugin.ts'))}
        export const prerender = true
        export default function Home() { return <main data-card={shareCard({ title: 'Broken Card' })} /> }
      `)
      await expect(build({ root: cardApp, plugins: [images()] })).rejects.toThrow('failed to rasterize')

      // 2. optimizeImageFile encoding failure during prerender build (AVIF needs magick on Linux)
      const mdApp = makeTemp('prunelle-md-fail-')
      mkdirSync(join(mdApp, 'src/routes'), { recursive: true })
      writeFileSync(join(mdApp, 'hero.png'), VALID_1X1_PNG)
      writeFileSync(join(mdApp, 'src/routes/index.tsx'), `
        import { optimizeImageFile } from ${JSON.stringify(join(import.meta.dir, '../../plugin-images/src/plugin.ts'))}
        export const prerender = true
        export default function Home() {
          const hero = optimizeImageFile(${JSON.stringify(join(mdApp, 'hero.png'))}, { widths: [1], formats: ['avif'] })
          return <main><img src={hero.src} width={hero.width} height={hero.height} alt="" /></main>
        }
      `)
      await expect(build({ root: mdApp, plugins: [images({ widths: [1], formats: ['avif'] })] })).rejects.toThrow('failed to encode')
    }
    finally {
      process.env.PATH = prevPath
    }
  })

  it('caps fallbackSrc width at <= 1280 and avoids duplicating webpSrcset on <Picture> <img>', async () => {
    const asset4k = assembleImageAsset(
      {
        width: 4000,
        height: 3000,
        files: [320, 640, 1280, 1920, 4000].flatMap(w => [
          { rel: `img/hero-abc-${w}w.avif`, width: w, format: 'avif' },
          { rel: `img/hero-abc-${w}w.webp`, width: w, format: 'webp' },
        ]),
      },
      '/tmp',
      '',
      '/_pru',
      () => {},
    )
    expect(asset4k.src).toBe('/_pru/img/hero-abc-1280w.webp')
    expect(asset4k.webpSrcset).toContain('4000w')

    // When all widths exceed 1280, picks the smallest available width
    const assetAllLarge = assembleImageAsset(
      {
        width: 2400,
        height: 1600,
        files: [
          { rel: 'img/big-abc-1600w.webp', width: 1600, format: 'webp' },
          { rel: 'img/big-abc-2400w.webp', width: 2400, format: 'webp' },
        ],
      },
      '/tmp',
      '',
      '/_pru',
      () => {},
    )
    expect(assetAllLarge.src).toBe('/_pru/img/big-abc-1600w.webp')

    // Render <Picture> in a real page and verify <img> has no duplicate srcset/sizes and uses capped fallback src
    const dir = makeTemp('prunelle-picture-nodup-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    writeFileSync(join(dir, 'src/assets/anim.gif'), VALID_2X3_GIF)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Picture } from ${JSON.stringify(join(import.meta.dir, '../../plugin-images/src/index.ts'))}
      import anim from '../assets/anim.gif'
      const hero = ${JSON.stringify(asset4k)}
      export const prerender = true
      export default function Home() {
        return (
          <main>
            <Picture src={hero} alt="Hero" sizes="100vw" />
            <img src={anim.src} width={anim.width} height={anim.height} alt="Anim" />
          </main>
        )
      }
    `)
    const manifest = await build({ root: dir, plugins: [images()], static: true })
    const html = readFileSync(join(dir, 'dist/index.html'), 'utf8')
    const pictureMatch = /<picture>([\s\S]*?)<\/picture>/.exec(html)
    expect(pictureMatch).not.toBeNull()
    const pictureHtml = pictureMatch![1]!
    expect(pictureHtml).toContain('<source type="image/avif"')
    expect(pictureHtml).toContain('<source type="image/webp"')
    const imgTag = /<img\b[^>]*>/.exec(pictureHtml)?.[0] ?? ''
    expect(imgTag).toContain('src="/_pru/img/hero-abc-1280w.webp"')
    expect(imgTag).not.toContain('srcset=')
    expect(imgTag).not.toContain('sizes=')

    // .gif import passed through as-is with parsed 2x3 dimensions
    expect(manifest.assets.some(a => a.startsWith('img/anim-') && a.endsWith('.gif'))).toBe(true)
    expect(html).toContain('width="2" height="3" alt="Anim"')
  })
})
