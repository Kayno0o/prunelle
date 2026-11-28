// Issue #69 (v0.5.2): @prunellejs/search pre-normalized WeakMap index, --compile buildData fallback,
// live index memoization, `$&` status replacement safety, and @prunellejs/images rsvg-convert limits,
// non-poisoned transient fallbacks, /og/ vs /img/ store separation, and strict .svg confinement.

import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SearchDocument, SearchIndex } from '@prunellejs/search'
import { buildSearchIndex, normalizeText, queryIndex, renderSearchPage, search } from '@prunellejs/search'
import { shareCard } from '../../plugin-images/src/card'
import { images, optimizeImageFile } from '../../plugin-images/src/plugin'
import {
  computeEtag,
  createRuntimeImageStore,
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
  it('queries a 500-document index in well under 5 ms after WeakMap preparation and invalidates on length change', () => {
    const index = buildCorpus(500)

    // First query warms the WeakMap prepared cache
    const firstHits = queryIndex(index, 'cafe oeuvre')
    expect(firstHits.length).toBe(1)
    expect(firstHits[0]!.url).toBe('/docs/article-250')

    // Measure warm query latency over 20 runs on 500 documents
    const queries = ['cafe oeuvre', 'islands', 'routing', 'nonexistenttermxyz', 'guide numero 42']
    const t0 = performance.now()
    for (let i = 0; i < 20; i++)
      queryIndex(index, queries[i % queries.length]!)
    const avgMs = (performance.now() - t0) / 20
    expect(avgMs).toBeLessThan(5)

    // Mutating documents.length invalidates the cached prepared entries
    index.documents.push({
      url: '/docs/fresh-addition',
      title: 'Zebrafisch Unique Entry',
      headings: ['Fresh'],
      body: 'Newly pushed document after initial query.',
      locale: 'en',
    })
    const afterPush = queryIndex(index, 'zebrafisch')
    expect(afterPush.map(h => h.url)).toEqual(['/docs/fresh-addition'])

    // ASCII fast path and diacritic/ligature folding match expected outputs
    expect(normalizeText('  Hello   WORLD\t123  ')).toBe('hello world 123')
    expect(normalizeText('Café Œuvre Straße Łódź')).toBe('cafe oeuvre strasse lodz')
  })

  it('serves GET /search from buildData.indexes even when dist/public is absent (--compile single binary)', async () => {
    const dir = makeTemp('prunelle-search-compile-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>Embedded Binary Search</title></Head><h1>Single Binary</h1><p>Works without public directory on disk.</p></main>
      }
    `)

    const plugins = [search()]
    const manifest = await build({ root: dir, plugins })
    expect(manifest.pluginData?.['@prunellejs/search']).toBeDefined()

    // Remove dist/public completely to simulate a --compile single-binary runtime with no public files on disk
    rmSync(join(dir, 'dist/public'), { recursive: true, force: true })
    expect(existsSync(join(dir, 'dist/public'))).toBe(false)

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
        const asset = optimizeImageFile(pngFile, { widths: [1], formats: ['webp'], cacheDir: join(dir, 'cache') })
        return { cardUrl: card, imgUrl: asset.src }
      })

      // 1. shareCard: fail -> no-store SVG fallback -> retry -> immutable PNG
      const c1 = await store.serve(cardUrl, new Request(`http://localhost${cardUrl}`))
      expect(c1!.headers.get('content-type')).toBe('image/svg+xml')
      expect(c1!.headers.get('cache-control')).toBe('no-store')

      const c2 = await store.serve(cardUrl, new Request(`http://localhost${cardUrl}`))
      expect(c2!.headers.get('content-type')).toBe('image/png')
      expect(c2!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

      // 2. optimizeImageFile: fail -> no-store raw PNG fallback -> retry -> immutable WebP
      // Reset magickState since shareCard's first failure also fell through to magick!
      rmSync(magickState, { force: true })
      const i1 = await store.serve(imgUrl, new Request(`http://localhost${imgUrl}`))
      expect(i1!.headers.get('content-type')).toBe('image/png')
      expect(i1!.headers.get('cache-control')).toBe('no-store')

      const i2 = await store.serve(imgUrl, new Request(`http://localhost${imgUrl}`))
      expect(i2!.headers.get('content-type')).toBe('image/webp')
      expect(i2!.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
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

void images
