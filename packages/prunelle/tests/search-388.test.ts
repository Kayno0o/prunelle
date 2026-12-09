// Issue #388: @prunellejs/search — stop duplicating indexes in manifest pluginData,
// French elision stripping, binary-search prefix + FR/EN stemming, 1-2 char noise suppression,
// fallbackLocale precedence, stateless plugin hooks, and --static route warning.

import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContentCollectionDescriptor, ContentCollectionsService } from 'prunelle/config'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import type { SearchIndex } from '@prunellejs/search'
import {
  buildSearchIndex,
  extractHtmlDocument,
  highlightMatches,
  queryIndex,
  search,
  tokenize,
} from '@prunellejs/search'
import { clearSearchCache, createSearchSource, searchSite } from '@prunellejs/search/client'
import { i18n } from '../../plugin-i18n/src/index'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearSearchCache()
})

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function mockCollectionsPlugin(descriptors: readonly ContentCollectionDescriptor[]) {
  const service: ContentCollectionsService = { list: () => descriptors }
  return definePlugin({
    name: '@prunellejs/content',
    build(ctx) {
      ctx.provide(CONTENT_COLLECTIONS_SERVICE, service)
    },
    server(api) {
      api.provide(CONTENT_COLLECTIONS_SERVICE, service)
    },
  })
}

describe('#388 @prunellejs/search — no manifest index duplication & lazy disk loading', () => {
  it('omits full indexes from manifest pluginData and loads lazily from dist/public', async () => {
    const dir = makeTemp('prunelle-search-388-nodup-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>Compact Manifest Test</title></Head><p>UniqueBodyMarkerXYZ123</p></main>
      }
    `)

    const plugins = [search()]
    const manifest = await build({ root: dir, plugins })
    const pluginData = manifest.pluginData?.['@prunellejs/search']
    expect(pluginData).toBeDefined()
    expect(pluginData).not.toHaveProperty('indexes')
    expect(pluginData?.files).toEqual({ en: 'search-index/en.json' })

    const rawManifest = readFileSync(join(dir, 'dist/manifest.json'), 'utf8')
    expect(rawManifest).not.toContain('uniquebodymarkerxyz123')
    expect(rawManifest).not.toContain('UniqueBodyMarkerXYZ123')

    const diskIndex = JSON.parse(readFileSync(join(dir, 'dist/public/search-index/en.json'), 'utf8')) as SearchIndex
    expect(diskIndex.terms).toContain('uniquebodymarkerxyz123')

    const app = await createServer({ root: dir, plugins })
    try {
      const r1 = await app.handle(new Request('http://localhost/search?q=uniquebodymarkerxyz123'))
      expect(r1.status).toBe(200)
      expect(await r1.text()).toContain('Compact Manifest Test')

      // Cached in memory after first lazy read: removing the file on disk still serves the cached index.
      rmSync(join(dir, 'dist/public/search-index/en.json'))
      const r2 = await app.handle(new Request('http://localhost/search?q=uniquebodymarkerxyz123'))
      expect(r2.status).toBe(200)
      expect(await r2.text()).toContain('Compact Manifest Test')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('works cleanly in dev mode and --static export mode', async () => {
    const dir = makeTemp('prunelle-search-388-dev-static-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>Static And Dev</title></Head><p>L'accessibilité des composants.</p></main>
      }
    `)

    const devApp = await testApp({
      root: dir,
      dev: true,
      plugins: [search({ documents: [{ url: '/live', title: 'Live Doc', headings: [], body: 'Dev search works.', locale: 'en' }] })],
    })
    try {
      const jsonRes = await devApp.get('/search-index/en.json')
      expect(jsonRes.status).toBe(200)
      const idx = (await jsonRes.json()) as SearchIndex
      expect(idx.documents.map(d => d.url)).toEqual(['/live'])
      const htmlRes = await devApp.get('/search?q=live')
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('<mark>Live</mark> Doc')
    }
    finally {
      await devApp.app.dispose?.()
    }

    await build({ root: dir, plugins: [search({ route: false })], static: true })
    const staticFile = join(dir, 'dist/search-index/en.json')
    expect(existsSync(staticFile)).toBe(true)
    const staticIdx = JSON.parse(readFileSync(staticFile, 'utf8')) as SearchIndex
    expect(staticIdx.terms).toContain('accessibilite')
    expect(staticIdx.terms).not.toContain('l')
  })
})

describe('#388 @prunellejs/search — French elisions, FR/EN stemming, binary search, and 1-2 char filtering', () => {
  it('strips French elision prefixes with both straight and curly apostrophes without mangling inner apostrophes', () => {
    expect(tokenize(`l'accessibilité d’authentification qu'on c'est s’inscrire n'importe j’aime m'envoyer t’aider`)).toEqual([
      'accessibilite',
      'authentification',
      'on',
      'est',
      'inscrire',
      'importe',
      'aime',
      'envoyer',
      'aider',
    ])
    // Apostrophes inside words are not French elision prefixes.
    expect(tokenize(`aujourd'hui don't it's`)).toEqual(['aujourd', 'hui', 'don', 't', 'it', 's'])

    const index = buildSearchIndex([
      {
        url: '/fr/a11y',
        title: `L'accessibilité web`,
        headings: [`Guide d’authentification`],
        body: `Découvrez l'accessibilité et l’écoconception sans qu'on ajoute de scripts.`,
        locale: 'fr',
      },
    ], { locale: 'fr' })

    expect(index.terms).toContain('accessibilite')
    expect(index.terms).toContain('ecoconception')
    expect(index.terms).not.toContain('l')
    expect(index.terms).not.toContain('qu')

    expect(queryIndex(index, `l'accessibilité`).map(h => h.url)).toEqual(['/fr/a11y'])
    expect(queryIndex(index, 'accessibilite').map(h => h.url)).toEqual(['/fr/a11y'])
    expect(queryIndex(index, `d’authentification`).map(h => h.url)).toEqual(['/fr/a11y'])

    expect(highlightMatches(`Guide de l'accessibilité`, `l'accessibilité`)).toEqual([
      { text: `Guide de l'`, match: false },
      { text: 'accessibilité', match: true },
    ])
  })

  it('matches French and English plurals and inflections symmetrically without over-stemming', () => {
    const index = buildSearchIndex([
      { url: '/composant', title: 'Composant UI', headings: [], body: 'Un composant accessible et un formulaire rapide.', locale: 'fr' },
      { url: '/journal', title: 'Journal', headings: [], body: 'Consulter le journal, le réseau et le jeu local.', locale: 'fr' },
      { url: '/journaliste', title: 'Journaliste', headings: [], body: 'Article de journaliste sur le métier.', locale: 'fr' },
      { url: '/connect', title: 'Connexion', headings: [], body: 'La personne connectée peut se connecter.', locale: 'fr' },
    ])
    const english = buildSearchIndex([
      { url: '/policy', title: 'Security Policy', headings: [], body: 'Define a strict policy for each box and class.', locale: 'en' },
      { url: '/route', title: 'Route Handler', headings: [], body: 'Configure a route and cache while running.', locale: 'en' },
      { url: '/routine', title: 'Daily Routine', headings: [], body: 'A quiet morning routine on the carpet.', locale: 'en' },
    ])

    // FR plurals & irregular -aux/-eaux/-eux
    expect(queryIndex(index, 'composants').map(h => h.url)).toEqual(['/composant'])
    expect(queryIndex(index, 'formulaires').map(h => h.url)).toEqual(['/composant'])
    expect(queryIndex(index, 'journaux').map(h => h.url)).toEqual(['/journal'])
    expect(queryIndex(index, 'réseaux').map(h => h.url)).toEqual(['/journal'])
    expect(queryIndex(index, 'jeux').map(h => h.url)).toEqual(['/journal'])
    expect(queryIndex(index, 'locaux').map(h => h.url)).toEqual(['/journal'])
    // Reverse direction: singular query matches plural/inflected content
    expect(queryIndex(index, 'connecté').map(h => h.url)).toEqual(['/connect'])

    // EN plurals & verb inflections
    expect(queryIndex(english, 'policies').map(h => h.url)).toEqual(['/policy'])
    expect(queryIndex(english, 'boxes').map(h => h.url)).toEqual(['/policy'])
    expect(queryIndex(english, 'classes').map(h => h.url)).toEqual(['/policy'])
    expect(queryIndex(english, 'routes').map(h => h.url)).toEqual(['/route'])
    expect(queryIndex(english, 'routing').map(h => h.url)).toEqual(['/route'])
    expect(queryIndex(english, 'cached').map(h => h.url)).toEqual(['/route'])
    expect(queryIndex(english, 'run').map(h => h.url)).toEqual(['/route'])

    // No over-stemming false positives
    expect(queryIndex(index, 'journaux').some(h => h.url === '/journaliste')).toBe(false)
    expect(queryIndex(english, 'routes').some(h => h.url === '/routine')).toBe(false)
    expect(queryIndex(english, 'cares')).toEqual([])

    // Stem highlighting falls back cleanly when exact plural isn't in text
    expect(highlightMatches('Un composant accessible', 'composants', 'fr')).toEqual([
      { text: 'Un ', match: false },
      { text: 'composant', match: true },
      { text: ' accessible', match: false },
    ])
  })

  it('drops noisy 1-2 char substring/prefix matches while keeping exact matches across all fields', () => {
    const index = buildSearchIndex([
      { url: '/docs/js', title: 'JS Runtime', headings: ['Using JS'], tags: ['js'], body: 'Write plain JS code.', locale: 'en' },
      { url: '/docs/json', title: 'JSON Schema', headings: ['Parsing JSON'], tags: ['json'], body: 'JavaScript objects and json files.', locale: 'en' },
      { url: '/docs/ui', title: 'UI Kit', headings: ['Accessible UI'], tags: ['ui'], body: 'Build with UI primitives.', locale: 'en' },
      { url: '/docs/guide', title: 'Build Guide', headings: ['Quick Suite'], tags: ['guide'], body: 'Follow this guide to build a suite.', locale: 'en' },
    ])

    expect(queryIndex(index, 'js').map(h => h.url)).toEqual(['/docs/js'])
    expect(queryIndex(index, 'ui').map(h => h.url)).toEqual(['/docs/ui'])
    // Single-letter exact token matches only docs that actually contain standalone "a"
    expect(queryIndex(index, 'a').map(h => h.url)).toEqual(['/docs/guide'])
    expect(queryIndex(index, 'z')).toEqual([])

    // Highlighting 1-2 char terms matches whole words only, never substrings inside words
    expect(highlightMatches('Use JS not JSON', 'js')).toEqual([
      { text: 'Use ', match: false },
      { text: 'JS', match: true },
      { text: ' not JSON', match: false },
    ])
  })

  it('binary-searches large vocabularies quickly and stays consistent with @prunellejs/search/client', async () => {
    const vocab = Array.from({ length: 15_000 }, (_, i) => `word${String(i).padStart(5, '0')}`).join(' ')
    const index = buildSearchIndex([
      { url: '/big', title: 'Big Corpus', headings: [], body: `${vocab} l'accessibilité composants`, locale: 'fr' },
    ], { locale: 'fr', maxBodyLength: 200_000 })

    expect(index.terms.length).toBeGreaterThan(15_000)

    const t0 = performance.now()
    for (let i = 0; i < 50; i++)
      queryIndex(index, 'word14999')
    expect((performance.now() - t0) / 50).toBeLessThan(2)

    expect(queryIndex(index, 'word14999').map(h => h.url)).toEqual(['/big'])
    expect(queryIndex(index, 'word1499').map(h => h.url)).toEqual(['/big'])
    expect(queryIndex(index, 'ord1499')).toEqual([])

    const fakeFetch: typeof globalThis.fetch = Object.assign(
      async () => new Response(JSON.stringify(index), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      { preconnect: () => {} },
    )

    const clientHits = await searchSite(`l'accessibilité composant`, { locale: 'fr', fetch: fakeFetch })
    expect(clientHits.map(h => h.url)).toEqual(['/big'])

    const source = createSearchSource({ locale: 'fr', fetch: fakeFetch })
    const items = await source.search('accessibilite')
    expect(items.map(i => i.href)).toEqual(['/big'])
  })
})

describe('#388 @prunellejs/search — fallbackLocale precedence', () => {
  it('prefers <html lang> over fallbackLocale and uses fallbackLocale only when <html lang> is absent or empty', () => {
    const frHtml = '<html lang="fr"><head><title>Accessibilité</title></head><body><main>Contenu</main></body></html>'
    const noLangHtml = '<html><head><title>Sans langue</title></head><body><main>Contenu</main></body></html>'
    const blankLangHtml = '<html lang="   "><head><title>Vide</title></head><body><main>Contenu</main></body></html>'

    expect(extractHtmlDocument(frHtml, '/accessibilite', { fallbackLocale: 'en' })?.locale).toBe('fr')
    expect(extractHtmlDocument(noLangHtml, '/about', { fallbackLocale: 'fr' })?.locale).toBe('fr')
    expect(extractHtmlDocument(blankLangHtml, '/about', { fallbackLocale: 'de' })?.locale).toBe('de')
    expect(extractHtmlDocument(noLangHtml, '/about')?.locale).toBe('en')
    expect(extractHtmlDocument(noLangHtml, '/about', { fallbackLocale: '   ' })?.locale).toBe('en')
  })

  it('indexes a French <html lang="fr"> page under fr even when search({ defaultLocale: "en" }) is set', async () => {
    const dir = makeTemp('prunelle-search-388-lang-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>English Home</title></Head><p>Hello world</p></main>
      }
    `)
    writeFileSync(join(dir, 'src/routes/accessibilite.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function A11y() {
        return <main><Head><title>Déclaration</title></Head><p>Déclaration d'accessibilité</p></main>
      }
    `)
    const frPageLangPlugin = definePlugin({
      name: 'test-fr-a11y-lang',
      head(head, ctx) {
        if (ctx.url.pathname === '/accessibilite')
          head.lang = 'fr'
      },
    })

    const manifest = await build({
      root: dir,
      plugins: [frPageLangPlugin, search({ defaultLocale: 'en' })],
    })
    expect(manifest.publicFiles).toContain('search-index/en.json')
    expect(manifest.publicFiles).toContain('search-index/fr.json')

    const frIndex = JSON.parse(readFileSync(join(dir, 'dist/public/search-index/fr.json'), 'utf8')) as SearchIndex
    const enIndex = JSON.parse(readFileSync(join(dir, 'dist/public/search-index/en.json'), 'utf8')) as SearchIndex
    expect(frIndex.documents.map(d => d.url)).toEqual(['/accessibilite'])
    expect(enIndex.documents.map(d => d.url)).toEqual(['/'])
  })
})

describe('#388 @prunellejs/search — stateless plugin hooks & --static warning', () => {
  it('does not leak i18n or content services across separate builds/servers reusing one search() instance', async () => {
    const sharedSearch = search()

    const dirA = makeTemp('prunelle-search-388-state-a-')
    mkdirSync(join(dirA, 'src/routes/blog'), { recursive: true })
    writeFileSync(join(dirA, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>App A</h1></main> }\n')
    writeFileSync(join(dirA, 'src/routes/blog/[slug].tsx'), 'export default function Post() { return <main><h1>Post</h1></main> }\n')

    const colA: ContentCollectionDescriptor = {
      name: 'blog',
      linkPrefix: '/blog',
      localized: false,
      defaultLocale: 'en',
      all: () => [{ slug: 'leaked', data: { title: 'Leaked From App A' }, body: 'AppALeakToken' }],
      get: () => undefined,
      clearCache() {},
    }
    await build({
      root: dirA,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }), mockCollectionsPlugin([colA]), sharedSearch],
    })

    // Second app reuses `sharedSearch` WITHOUT i18n or content plugins.
    const dirB = makeTemp('prunelle-search-388-state-b-')
    mkdirSync(join(dirB, 'src/routes'), { recursive: true })
    writeFileSync(join(dirB, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>App B</h1></main> }\n')

    const manifestB = await build({ root: dirB, plugins: [sharedSearch] })
    expect(manifestB.publicFiles).toContain('search-index/en.json')
    expect(manifestB.publicFiles).not.toContain('search-index/fr.json')
    const idxB = JSON.parse(readFileSync(join(dirB, 'dist/public/search-index/en.json'), 'utf8')) as SearchIndex
    expect(idxB.documents.map(d => d.url)).toEqual(['/'])
    expect(JSON.stringify(idxB)).not.toContain('AppALeakToken')

    // Dev server reusing `sharedSearch` without content/i18n must not see App A's collection either.
    const appB = await testApp({ root: dirB, dev: true, plugins: [sharedSearch] })
    try {
      const res = await appB.get('/search?q=AppALeakToken')
      expect(res.status).toBe(200)
      expect(await res.text()).not.toContain('Leaked From App A')
    }
    finally {
      await appB.app.dispose?.()
    }
  })

  it('warns in --static mode when GET /search route is left enabled, and stays silent with route: false or non-static builds', async () => {
    const dir = makeTemp('prunelle-search-388-static-warn-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return <main><Head><title>Static Site</title></Head><p>Hello</p></main>
      }
    `)

    const captureSearchWarnings = async (opts: { static?: boolean, plugin: ReturnType<typeof search> }): Promise<string[]> => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await build({ root: dir, plugins: [opts.plugin], static: opts.static })
        return warn.mock.calls.map(c => String(c[0])).filter(msg => msg.startsWith('@prunellejs/search:'))
      }
      finally {
        warn.mockRestore()
      }
    }

    const staticDefaultWarnings = await captureSearchWarnings({ static: true, plugin: search() })
    expect(staticDefaultWarnings).toHaveLength(1)
    expect(staticDefaultWarnings[0]).toContain('--static')
    expect(staticDefaultWarnings[0]).toContain('GET /search')
    expect(staticDefaultWarnings[0]).toContain('route: false')
    expect(staticDefaultWarnings[0]).toContain('@prunellejs/search/client')

    const staticCustomRouteWarnings = await captureSearchWarnings({ static: true, plugin: search({ route: '/find' }) })
    expect(staticCustomRouteWarnings).toHaveLength(1)
    expect(staticCustomRouteWarnings[0]).toContain('GET /find')

    expect(await captureSearchWarnings({ static: true, plugin: search({ route: false }) })).toEqual([])
    expect(await captureSearchWarnings({ static: false, plugin: search() })).toEqual([])
  })
})
