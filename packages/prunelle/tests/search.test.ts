// Issue #12: @prunellejs/search — build-time per-locale full-text site search,
// lazy CommandPalette integration, zero-JS GET /search, and 0 B JS on pages without search.

import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import type { ContentCollectionDescriptor, ContentCollectionsService } from 'prunelle/config'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { i18n } from '../../plugin-i18n/src/index'
import {
  buildLocaleIndexes,
  buildSearchIndex,
  extractHtmlDocument,
  extractMarkdownDocument,
  highlightMatches,
  queryIndex,
  renderHighlightedHtml,
  renderSearchPage,
  search,
} from '@prunellejs/search'
import type { SearchIndex } from '@prunellejs/search'
import type { LegacySearchIndex, SearchIndexDocument } from '@prunellejs/search/client'
import {
  clearSearchCache,
  createSearchSource,
  highlightLandingMatches,
  searchSite,
} from '@prunellejs/search/client'
import { matchesRoute } from '../../plugin-search/src/routes'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const SEARCH_CLIENT_ENTRY = join(import.meta.dir, '../../plugin-search/src/client.ts')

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
  const service: ContentCollectionsService = {
    list: () => descriptors,
  }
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

describe('#12 @prunellejs/search — engine, ranking, excerpts, and highlighting', () => {
  it('ranks title > heading > body and matches diacritics and prefixes insensitively', () => {
    const index = buildSearchIndex([
      {
        url: '/body-match',
        title: 'General Guide',
        headings: ['Overview'],
        body: 'You can visit a cozy Café after configuring your résumé.',
        locale: 'en',
      },
      {
        url: '/heading-match',
        title: 'Food Guide',
        headings: ['Best Café Spots'],
        body: 'Morning coffee shops across town.',
        locale: 'en',
      },
      {
        url: '/title-match',
        title: 'Café Culture',
        headings: ['History'],
        body: 'Espresso bars and roasters.',
        locale: 'en',
      },
      {
        url: '/ligature-match',
        title: 'Œuvre complète',
        headings: ['Introduction'],
        body: 'Anthologie française.',
        locale: 'fr',
      },
    ], { locale: 'en', generatedAt: '2026-01-01T00:00:00.000Z' })

    const cafeHits = queryIndex(index, 'cafe')
    expect(cafeHits.map(h => h.url)).toEqual(['/title-match', '/heading-match', '/body-match'])
    expect(cafeHits[0]!.score).toBeGreaterThan(cafeHits[1]!.score)
    expect(cafeHits[1]!.score).toBeGreaterThan(cafeHits[2]!.score)
    expect(cafeHits[0]!.matchedTerms).toEqual(['cafe'])

    // Prefix + diacritic matching on multi-term AND queries
    const prefixHits = queryIndex(index, 'cozy resu')
    expect(prefixHits.map(h => h.url)).toEqual(['/body-match'])
    expect(prefixHits[0]!.matchedTerms).toEqual(['cozy', 'resu'])

    // Ligature folding: "oeuvre" matches "Œuvre"
    const ligHits = queryIndex(index, 'oeuvre')
    expect(ligHits.map(h => h.url)).toEqual(['/ligature-match'])

    // Empty query yields no hits
    expect(queryIndex(index, '   ')).toEqual([])
  })

  it('reads only the first 8 distinct terms and the first 128 characters of a query, so one request cannot scan the index for thousands of terms', () => {
    const index = buildSearchIndex([{
      url: '/terms',
      title: 'Terms',
      headings: [],
      body: 'one two three four five six seven eight',
      locale: 'en',
    }])

    // A 9th term the document lacks would fail the AND match if it were read.
    const nine = queryIndex(index, 'one two three four five six seven eight nine')
    expect(nine.map(h => h.url)).toEqual(['/terms'])
    expect(nine[0]!.matchedTerms).toEqual(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'])

    // A term that starts past character 128 is not read either.
    const long = queryIndex(index, `one${' '.repeat(125)}zzz`)
    expect(long.map(h => h.url)).toEqual(['/terms'])
    expect(queryIndex(index, `one${' '.repeat(124)}zzz`)).toEqual([])
  })

  it('generates centered excerpts and diacritic-preserving highlight segments & safe HTML', () => {
    const longBody = `${'Introductory filler words here. '.repeat(8)}Prunelle builds compact Café indexes for instant résumé lookup without third-party SaaS.${' Trailing text continues here.'.repeat(6)}`
    const index = buildSearchIndex([{
      url: '/docs/search',
      title: 'Site Search <script>alert(1)</script>',
      headings: ['How it works'],
      body: longBody,
      locale: 'en',
    }])

    const [hit] = queryIndex(index, 'cafe resume', { excerptLength: 100 })
    expect(hit).toBeDefined()
    expect(hit!.excerpt).toContain('Café')
    expect(hit!.excerpt).toContain('résumé')
    expect(hit!.excerpt.startsWith('…')).toBe(true)
    expect(hit!.excerpt.endsWith('…')).toBe(true)

    const segments = highlightMatches('Le Café & le Résumé', 'cafe resume')
    expect(segments).toEqual([
      { text: 'Le ', match: false },
      { text: 'Café', match: true },
      { text: ' & le ', match: false },
      { text: 'Résumé', match: true },
    ])

    const safeHtml = renderHighlightedHtml('Site <Search> & Café', 'cafe')
    expect(safeHtml).toBe('Site &lt;Search&gt; &amp; <mark>Café</mark>')
  })

  it('extracts HTML stripping scripts, styles, nav, footer, and nested [data-search-ignore], and merges Markdown collections', () => {
    const html = `<!doctype html>
<html lang="fr">
<head>
  <title>Routage &amp; îlots</title>
  <meta name="description" content="Guide du routage">
  <style>.hidden { color: red; }</style>
</head>
<body>
  <nav><a href="/">Navigation IgnoredWord</a></nav>
  <main>
    <h1>Routage statique</h1>
    <p>Texte principal indexé.</p>
    <div data-search-ignore><div>Bloc ignoré SecretToken</div></div>
    <h2>Îlots automatiques</h2>
    <script>console.log('ScriptSecret')</script>
  </main>
  <footer>Pied de page FooterSecret</footer>
</body>
</html>`

    const doc = extractHtmlDocument(html, '/fr/docs/routage/')
    expect(doc).toBeDefined()
    expect(doc!.url).toBe('/fr/docs/routage')
    expect(doc!.locale).toBe('fr')
    expect(doc!.title).toBe('Routage & îlots')
    expect(doc!.headings).toEqual(['Routage statique', 'Îlots automatiques'])
    expect(doc!.body).toContain('Texte principal indexé.')
    expect(doc!.body).not.toContain('IgnoredWord')
    expect(doc!.body).not.toContain('SecretToken')
    expect(doc!.body).not.toContain('ScriptSecret')
    expect(doc!.body).not.toContain('FooterSecret')

    // Respects meta noindex
    const noindexDoc = extractHtmlDocument(
      '<html lang="en"><head><meta name="robots" content="noindex, nofollow"><title>Hidden</title></head><body><main>Private</main></body></html>',
      '/private',
    )
    expect(noindexDoc).toBeUndefined()

    // Extracts markdown and skips drafts
    const mdDoc = extractMarkdownDocument({
      slug: 'routage',
      locale: 'fr',
      data: { title: 'Routage & îlots', tags: ['prunelle', 'routing'] },
      body: '## Sections\n\nVoir [la doc](/docs) et `code`.\n\n```ts\nconst x = 1\n```',
    }, '/fr/docs/routage', 'fr')
    expect(mdDoc).toBeDefined()
    expect(mdDoc!.tags).toEqual(['prunelle', 'routing'])
    expect(mdDoc!.headings).toEqual(['Sections'])

    expect(extractMarkdownDocument({
      slug: 'wip',
      data: { title: 'Draft', draft: true },
      body: 'Not ready',
    }, '/wip', 'en')).toBeUndefined()

    // Merging deduplicates by URL and combines tags + headings
    const localeIndexes = buildLocaleIndexes([doc!, mdDoc!], { defaultLocale: 'en' })
    const frIdx = localeIndexes.get('fr')!
    expect(frIdx.documents.length).toBe(1)
    expect(frIdx.documents[0]!.tags).toEqual(['prunelle', 'routing'])
    expect(frIdx.documents[0]!.headings).toContain('Sections')
  })
})

describe('#12 @prunellejs/search — hybrid build, --static export, content collections, 0 B JS, and zero-JS /search', () => {
  function scaffoldSite(dir: string): void {
    mkdirSync(join(dir, 'src/routes/docs'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), `
      import type { PageProps } from 'prunelle/server'
      export const prerender = true
      export function paths() { return ['/blog/islands-guide'] }
      export default function Post({ params }: PageProps<{ slug: string }>) {
        return <article><h1>{params.slug}</h1></article>
      }
    `)

    writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
      import type { LayoutProps } from 'prunelle/server'
      export default function Layout({ children }: LayoutProps) {
        return (
          <div>
            <nav><a href="/">NavOnlyToken</a></nav>
            <main>{children}</main>
            <footer>FooterOnlyToken</footer>
          </div>
        )
      }
    `)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      import type { PageProps } from 'prunelle/server'
      export const prerender = true
      export default function Home({ locals }: PageProps) {
        const isFr = locals.locale === 'fr'
        return (
          <article>
            <Head><title>{isFr ? 'Accueil Prunelle' : 'Prunelle Home'}</title></Head>
            <h1>{isFr ? 'Bienvenue sur Prunelle' : 'Welcome to Prunelle'}</h1>
            <p>{isFr ? 'Framework Bun natif avec café et recherche locale.' : 'Bun-native framework with fast local site search.'}</p>
            <aside data-search-ignore>IgnoreMeBanner</aside>
          </article>
        )
      }
    `)

    writeFileSync(join(dir, 'src/routes/docs/routing.tsx'), `
      import { Head } from 'prunelle'
      import type { PageProps } from 'prunelle/server'
      export const prerender = true
      export default function Routing({ locals }: PageProps) {
        const isFr = locals.locale === 'fr'
        return (
          <article>
            <Head><title>{isFr ? 'Routage par fichiers' : 'File-Based Routing'}</title></Head>
            <h1>{isFr ? 'Routage par fichiers' : 'File-Based Routing'}</h1>
            <h2>{isFr ? 'Segments dynamiques' : 'Dynamic Segments'}</h2>
            <p>{isFr ? 'Chaque fichier sous src/routes devient une route.' : 'Every file in src/routes maps cleanly to a URL.'}</p>
          </article>
        )
      }
    `)

    writeFileSync(join(dir, 'src/routes/secret.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Secret() {
        return (
          <article>
            <Head><title>Secret Admin</title></Head>
            <p>ExcludedSecretBody</p>
          </article>
        )
      }
    `)

    writeFileSync(join(dir, 'src/routes/_404.tsx'), `
      import { Head } from 'prunelle'
      export default function NotFound() {
        return <article><Head><title>Missing 404</title></Head><p>Not found</p></article>
      }
    `)

    writeFileSync(join(dir, 'src/routes/api/ping.ts'), `
      export function GET() {
        return Response.json({ ok: true })
      }
    `)
  }

  function makeCollectionDescriptor(): ContentCollectionDescriptor {
    const enEntries = [
      {
        slug: 'islands-guide',
        locale: 'en',
        data: { title: 'Automatic Islands', description: 'Zero-directive hydration', tags: ['hydration', 'zero-js'] },
        body: '## How islands work\n\nPrunelle ships zero bytes of JS for static pages.',
      },
      {
        slug: 'draft-note',
        locale: 'en',
        data: { title: 'Unpublished Draft', draft: true },
        body: 'Should never be indexed.',
      },
    ]
    const frEntries = [
      {
        slug: 'islands-guide',
        locale: 'fr',
        data: { title: 'Îlots automatiques', description: 'Hydratation sans directive', tags: ['hydratation'] },
        body: '## Fonctionnement des îlots\n\nZéro octet de JavaScript sur les pages statiques.',
      },
    ]
    return {
      name: 'blog',
      linkPrefix: '/blog',
      localized: true,
      defaultLocale: 'en',
      locales: ['en', 'fr'],
      all(locale?: string) {
        return locale === 'fr' ? frEntries : enEntries
      },
      get(slug: string, locale?: string) {
        const list = locale === 'fr' ? frEntries : enEntries
        return list.find(e => e.slug === slug)
      },
      clearCache() {},
    }
  }

  it('builds per-locale indexes (prerendered + content collections), ships 0 B JS on non-search pages, and serves zero-JS GET /search', async () => {
    const dir = makeTemp('prunelle-search-hybrid-')
    scaffoldSite(dir)

    const plugins = [
      i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }),
      mockCollectionsPlugin([makeCollectionDescriptor()]),
      search({ exclude: ['/secret'] }),
    ]

    const manifest = await build({ root: dir, plugins })

    // 0 B of search/runtime JS on pages without interactive islands or search widgets!
    expect(manifest.runtimeScript).toBeUndefined()
    expect(manifest.runtimeOnEveryPage).toBe(false)
    expect(Object.keys(manifest.islands)).toEqual([])
    expect(manifest.publicFiles).toContain('search-index/en.json')
    expect(manifest.publicFiles).toContain('search-index/fr.json')
    expect(manifest.pluginData?.['@prunellejs/search']).toMatchObject({
      indexPath: 'search-index',
      defaultLocale: 'en',
      locales: ['en', 'fr'],
    })

    const enIndex = JSON.parse(readFileSync(join(dir, 'dist/public/search-index/en.json'), 'utf8')) as SearchIndex
    const frIndex = JSON.parse(readFileSync(join(dir, 'dist/public/search-index/fr.json'), 'utf8')) as SearchIndex

    expect(enIndex.locale).toBe('en')
    expect(enIndex.documents.map(d => d.url)).toEqual(['/', '/blog/islands-guide', '/docs/routing'])
    expect(enIndex.documents.some(d => d.url.includes('secret') || d.url.includes('404') || d.url.includes('api'))).toBe(false)
    expect(enIndex.version).toBe(2)
    expect(JSON.stringify(enIndex)).not.toMatch(/NavOnlyToken|FooterOnlyToken|IgnoreMeBanner/i)

    expect(frIndex.locale).toBe('fr')
    expect(frIndex.documents.map(d => d.url)).toEqual(['/fr', '/fr/blog/islands-guide', '/fr/docs/routing'])
    expect(frIndex.documents.find(d => d.url === '/fr/blog/islands-guide')!.title).toBe('Îlots automatiques')

    // Serve built app: verify public JSON indexes, 0 B JS on `/`, and zero-JS `GET /search` & `GET /fr/search`
    const app = await createServer({ root: dir, plugins })
    try {
      const homeHtml = await (await app.handle(new Request('http://localhost/'))).text()
      expect(homeHtml.match(/<script\b[^>]*\bsrc=/g)).toBeNull()

      const enJsonRes = await app.handle(new Request('http://localhost/search-index/en.json'))
      expect(enJsonRes.status).toBe(200)
      const servedEn = (await enJsonRes.json()) as SearchIndex
      expect(servedEn.documents.length).toBe(3)

      // Zero-JS GET /search?q=routing
      const searchRes = await app.handle(new Request('http://localhost/search?q=routing'))
      expect(searchRes.status).toBe(200)
      expect(searchRes.headers.get('content-type')).toContain('text/html')
      const searchHtml = await searchRes.text()
      expect(searchHtml).toContain('<form method="get" action="/search" role="search">')
      expect(searchHtml).toContain('value="routing"')
      expect(searchHtml).toContain('href="/docs/routing"')
      expect(searchHtml).toContain('<mark>Routing</mark>')
      expect(searchHtml).not.toContain('<script')

      // Localized zero-JS GET /fr/search?q=cafe (diacritic-insensitive!)
      const frSearchRes = await app.handle(new Request('http://localhost/fr/search?q=cafe'))
      expect(frSearchRes.status).toBe(200)
      const frSearchHtml = await frSearchRes.text()
      expect(frSearchHtml).toContain('<html lang="fr">')
      expect(frSearchHtml).toContain('action="/fr/search"')
      expect(frSearchHtml).toContain('<mark>café</mark>')
      expect(frSearchHtml).toContain('href="/fr"')
      expect(frSearchHtml).not.toContain('<script')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('emits per-locale indexes cleanly in --static export mode', async () => {
    const dir = makeTemp('prunelle-search-static-')
    scaffoldSite(dir)
    // Remove server-only API route for clean static export
    rmSync(join(dir, 'src/routes/api'), { recursive: true, force: true })

    const plugins = [
      i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }),
      mockCollectionsPlugin([makeCollectionDescriptor()]),
      search({ indexPath: '_pru/search', exclude: ['/secret'] }),
    ]

    await build({ root: dir, plugins, static: true })

    const enFile = join(dir, 'dist/_pru/search/en.json')
    const frFile = join(dir, 'dist/_pru/search/fr.json')
    expect(existsSync(enFile)).toBe(true)
    expect(existsSync(frFile)).toBe(true)

    const enIndex = JSON.parse(readFileSync(enFile, 'utf8')) as SearchIndex
    const frIndex = JSON.parse(readFileSync(frFile, 'utf8')) as SearchIndex
    expect(enIndex.documents.map(d => d.url)).toEqual(['/', '/blog/islands-guide', '/docs/routing'])
    expect(frIndex.documents.map(d => d.url)).toEqual(['/fr', '/fr/blog/islands-guide', '/fr/docs/routing'])
  })

  it('falls back to content collections on demand in dev mode for both GET /search and /search-index/<locale>.json', async () => {
    const dir = makeTemp('prunelle-search-dev-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Home</h1></main> }\n')
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), 'export default function Post() { return <main><h1>Post</h1></main> }\n')

    const authors: ContentCollectionDescriptor = { name: 'authors', localized: false, defaultLocale: 'en', all: () => [{ slug: 'ada', data: { title: 'Ada Islands' }, body: 'islands' }], get: () => undefined, clearCache() {} }
    const plugins = [
      mockCollectionsPlugin([makeCollectionDescriptor(), authors]),
      search(),
    ]
    const app = await testApp({ root: dir, plugins, dev: true })
    try {
      const htmlRes = await app.get('/search?q=islands')
      expect(htmlRes.status).toBe(200)
      const html = await htmlRes.text()
      expect(html).toContain('Automatic <mark>Islands</mark>')
      expect(html).toContain('/blog/islands-guide')

      const jsonRes = await app.get('/search-index/en.json')
      expect(jsonRes.status).toBe(200)
      const json = (await jsonRes.json()) as SearchIndex
      expect(json.documents.map(d => d.url)).toEqual(['/blog/islands-guide'])
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('rate-limits GET /search per client, 60 a minute by default, and takes `rateLimit` to change or disable it', async () => {
    const dir = makeTemp('prunelle-search-limit-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Home</h1></main> }\n')

    const statuses = async (plugin: ReturnType<typeof search>, count: number): Promise<number[]> => {
      const app = await testApp({ root: dir, plugins: [mockCollectionsPlugin([makeCollectionDescriptor()]), plugin], dev: true })
      try {
        const seen: number[] = []
        for (let i = 0; i < count; i++)
          seen.push((await app.get('/search?q=islands')).status)
        return seen
      }
      finally {
        await app.app.dispose?.()
      }
    }

    const byDefault = await statuses(search(), 61)
    expect(byDefault.slice(0, 60).every(s => s === 200)).toBe(true)
    expect(byDefault[60]).toBe(429)
    expect(await statuses(search({ rateLimit: { max: 1, windowMs: 60_000 } }), 2)).toEqual([200, 429])
    expect((await statuses(search({ rateLimit: false }), 61)).includes(429)).toBe(false)
  })
})

describe('#12 @prunellejs/search/client — lazy fetch, CommandPalette integration, and landing highlight', () => {
  it('lazily fetches the locale index ONLY once CommandPalette opens and caches subsequent queries', async () => {
    // Build a minimal app with a SearchIsland wrapping CommandPalette + createSearchSource so we test the real DOM-compiled client bundle!
    const dir = makeTemp('prunelle-search-palette-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/components/SearchIsland.tsx'), `
      import { onMount } from 'prunelle'
      import { mount } from 'prunelle/internal/dom'
      import { CommandPalette } from ${JSON.stringify(UI_ENTRY)}
      import { createSearchSource } from ${JSON.stringify(SEARCH_CLIENT_ENTRY)}

      ;(globalThis as Record<string, unknown>).__pruSearchMount = mount

      export function SearchIsland(props: { fetchImpl?: typeof globalThis.fetch }) {
        onMount(() => {})
        return <CommandPalette triggerLabel="Search docs" source={createSearchSource({ fetch: props.fetchImpl, highlightParam: true })} />
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { SearchIsland } from '../components/SearchIsland'
      export default function Page() {
        return <SearchIsland />
      }
    `)

    const manifest = await build({ root: dir, minify: false })
    const islandChunk = Object.entries(manifest.islands).find(([k]) => k.includes('SearchIsland'))?.[1]
    expect(islandChunk).toBeDefined()
    const chunkPath = join(dir, 'dist/client', islandChunk!.replace(/^\/_pru\//, ''))

    GlobalRegistrator.register()
    try {
      document.documentElement.lang = 'fr-FR'
      const frIndex: SearchIndex = buildSearchIndex([
          {
            url: '/fr/docs/routage',
            title: 'Routage par fichiers',
            headings: ['Segments dynamiques'],
            body: 'Chaque route de Prunelle est compilée statiquement.',
            locale: 'fr',
          },
          {
            url: '/fr/docs/cafe',
            title: 'Pause Café',
            headings: ['Expresso'],
            body: 'Un bon café accompagne toujours la lecture de la documentation.',
            locale: 'fr',
          },
        ], { locale: 'fr', generatedAt: '2026-01-01T00:00:00.000Z' })

      const requestedUrls: string[] = []
      const fakeFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        if (url === '/search-index/fr.json') {
          return new Response(JSON.stringify(frIndex), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('Not Found', { status: 404 })
      }) as typeof globalThis.fetch

      const chunkMod = await import(chunkPath) as { SearchIsland?: (props: Record<string, unknown>) => Node, default?: (props: Record<string, unknown>) => Node }
      const SearchIslandComp = chunkMod.SearchIsland ?? chunkMod.default!
      const mountFn = (globalThis as Record<string, unknown>).__pruSearchMount as (el: Element, render: () => Node) => () => void

      const host = document.createElement('div')
      document.body.appendChild(host)
      const dispose = mountFn(host, () => SearchIslandComp({ fetchImpl: fakeFetch }))

      try {
        // Mounted & closed: ZERO network requests!
        await Promise.resolve()
        expect(requestedUrls).toEqual([])

        // Open the palette via its trigger button -> triggers lazy fetch (tries fr-FR -> 404, falls back to fr.json -> 200)
        const trigger = host.querySelector<HTMLButtonElement>('[data-part="trigger"]')!
        trigger.click()
        await new Promise(resolve => setTimeout(resolve, 25))
        expect(requestedUrls).toEqual(['/search-index/fr-FR.json', '/search-index/fr.json'])

        // Type query -> uses cached index (NO extra fetch!), renders ranked results
        const input = host.querySelector<HTMLInputElement>('[data-part="input"]')!
        input.value = 'cafe'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 25))

        expect(requestedUrls).toEqual(['/search-index/fr-FR.json', '/search-index/fr.json'])
        const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        expect(options.length).toBe(1)
        expect(options[0]!.textContent).toContain('Pause Café')

        // Direct source.search also returns highlightParam href cleanly
        const directSource = createSearchSource({ fetch: fakeFetch, highlightParam: true })
        const items = await directSource.search('cafe')
        expect(items[0]!.href).toBe('/fr/docs/cafe?highlight=cafe')
      }
      finally {
        dispose()
        host.remove()
      }

      // searchSite() shares cache and returns ranked SearchHit[]
      const fetchCallsBefore = requestedUrls.length
      const hits = await searchSite('routage', { fetch: fakeFetch })
      expect(requestedUrls.length).toBe(fetchCallsBefore)
      expect(hits.map(h => h.url)).toEqual(['/fr/docs/routage'])

      // highlightLandingMatches() highlights inside <main> and skips [data-search-ignore] & <script>
      document.body.innerHTML = `
        <main>
          <p id="p1">Pause Café et caféine.</p>
          <div data-search-ignore><p id="p2">Café ignoré</p></div>
          <script>const s = 'Café'</script>
        </main>
      `
      const count = highlightLandingMatches({ query: 'cafe', scroll: false })
      expect(count).toBe(2)
      const marks = [...document.querySelectorAll('mark[data-search-highlight="true"]')]
      expect(marks.map(m => m.textContent)).toEqual(['Café', 'café'])
      expect(document.querySelector('#p2 mark')).toBeNull()
    }
    finally {
      GlobalRegistrator.unregister()
    }
  })
})

describe('#112 the standalone /search page is readable and labelled', () => {
  const chromePath = [process.env.BUN_CHROME_PATH, chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome']
    .find((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p)) ?? ''
  const html = renderSearchPage({
    action: '/search',
    query: 'bun',
    locale: 'en',
    hits: [{ url: '/a', title: 'Bun guide', excerpt: 'Run bun.', score: 1, headings: [], locale: 'en', matchedTerms: ['bun'] }],
  })

  it.skipIf(chromePath === '')('reaches 4.5:1 on the button, 3:1 on the field edge, shows the label and keeps the list in both schemes', async () => {
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.setContent(html)
        const seen = await page.evaluate(() => {
          const rgb = (c: string) => (c.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number)
          const lum = (c: string) => {
            const [r, g, b] = rgb(c).map((v) => {
              const s = v / 255
              return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
            })
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
          }
          const ratio = (a: string, b: string) => {
            const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
            return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100
          }
          const style = (sel: string) => getComputedStyle(document.querySelector(sel)!)
          const page = style('body').backgroundColor
          return {
            button: ratio(style('button[type=submit]').color, style('button[type=submit]').backgroundColor) >= 4.5,
            edge: ratio(style('input[type=search]').borderTopColor, page) >= 3,
            label: document.querySelector('label[for="pru-search-q"]')!.getBoundingClientRect().height > 1,
            list: document.querySelector('ol')!.getAttribute('role'),
          }
        })
        expect(seen, colorScheme).toEqual({ button: true, edge: true, label: true, list: 'list' })
      }
    }
    finally {
      await browser.close()
    }
  })
})

describe('#131 a build writes the same index for the same pages', () => {
  it('leaves the timestamp out unless one is given', () => {
    const docs = [{ url: '/a', title: 'A', headings: [], body: 'Alpha.', locale: 'en' }]
    expect(buildSearchIndex(docs)).toEqual({ version: 2, locale: 'en', documents: [{ url: '/a', title: 'A', headings: [], excerpt: 'Alpha.', locale: 'en' }], terms: ['alpha'], postings: [[0]] })
    expect([...buildLocaleIndexes(docs).values()][0]).not.toHaveProperty('generatedAt')
    expect(buildSearchIndex(docs, { generatedAt: '2026-01-01T00:00:00.000Z' }).generatedAt).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('#279 the index is inverted and keeps excerpts, not page bodies', () => {
  const doc = (url: string, title: string, body: string) => ({ url, title, headings: [], body, locale: 'en' })

  it('stores the lead of each body and a sorted vocabulary with gap-coded postings', () => {
    const tail = 'zzzfarawaytoken'
    const index = buildSearchIndex([
      doc('/a', 'A', `alpha beta alpha ${'filler '.repeat(120)}${tail}`),
      doc('/b', 'B', 'beta gamma'),
      doc('/c', 'C', `${'beta '.repeat(9)}delta`),
    ])
    expect(index.documents.every(d => !('body' in d))).toBe(true)
    expect(index.documents[0]!.excerpt.length).toBeLessThanOrEqual(360)
    expect(index.documents[0]!.excerpt.startsWith('alpha beta alpha')).toBe(true)
    expect(index.terms).toEqual([...index.terms].sort())
    expect(index.terms).toContain(tail)
    // alpha: doc 0 twice; beta: doc 0 once, doc 1 once, doc 2 nine times (kept as 6); each number is gap * 6 + count - 1.
    expect(index.postings[index.terms.indexOf('alpha')]).toEqual([1])
    expect(index.postings[index.terms.indexOf('beta')]).toEqual([0, 6, 11])
    expect(JSON.stringify(index).length).toBeLessThan(JSON.stringify(index.documents).length + 600)
  })

  it('finds a word deep in a body through the vocabulary and shows the lead of the page', () => {
    const index = buildSearchIndex([doc('/long', 'Long', `Opening words of the page. ${'filler '.repeat(300)}needleword`), doc('/other', 'Other', 'nothing here')])
    const [hit] = queryIndex(index, 'needleword')
    expect(hit!.url).toBe('/long')
    expect(hit!.excerpt.startsWith('Opening words of the page.')).toBe(true)
    expect(queryIndex(index, 'needle').map(h => h.url)).toEqual(['/long'])
    expect(queryIndex(index, 'eedlew').map(h => h.url)).toEqual(['/long'])
  })

  it('ranks a body match as an exact word, then a word prefix, then inside a word, with a bonus per extra hit', () => {
    const index = buildSearchIndex([
      doc('/once', 'Once', 'say alpha now'),
      doc('/thrice', 'Thrice', 'alpha alpha alpha'),
      doc('/prefix', 'Prefix', 'say alphabet now'),
      doc('/inside', 'Inside', 'say unalphabetical now'),
    ])
    const hits = queryIndex(index, 'alpha')
    expect(hits.map(h => [h.url, h.score])).toEqual([['/thrice', 3.8], ['/once', 3], ['/prefix', 2], ['/inside', 1]])
  })

  it('still answers from an index written with whole bodies (version 1)', () => {
    const legacy = { version: 1 as const, locale: 'en', documents: [doc('/old', 'Old', 'legacy body about espresso machines')] }
    expect(queryIndex(legacy, 'espresso').map(h => h.url)).toEqual(['/old'])
  })
})

describe('#147 search extraction runs in linear time on hostile input', () => {
  const timed = <T>(run: () => T): [number, T] => {
    const start = performance.now()
    const result = run()
    return [performance.now() - start, result]
  }
  const md = (body: string) => extractMarkdownDocument({ collection: 'docs', slug: 's', data: {}, body } as never, '/s', 'en')
  const page = (main: string, head = '') => extractHtmlDocument(`<html><head>${head}</head><body><main>${main}</main></body></html>`, '/x')

  it.each([
    ['a long heading line', `# a${' '.repeat(3000)}b`],
    ['a run of <', '<'.repeat(150_000)],
    ['a run of ![', '!['.repeat(40_000)],
    ['a run of [a](', '[a]('.repeat(50_000)],
  ])('Markdown: %s', (_name, body) => {
    const [ms] = timed(() => md(body))
    expect(ms).toBeLessThan(500)
  })

  it('a Markdown heading keeps a # that is no closing sequence', () => {
    expect(md('# C#\n\n# Title ##\n\n## Sub #tag\n\n# a    b   ')?.headings).toEqual(['C#', 'Title', 'Sub #tag', 'a b'])
  })

  it.each([
    ['a tag with no end', `<a${' '.repeat(6000)}x`, ''],
    ['unclosed headings', '<h1>a'.repeat(100_000), ''],
    ['unclosed comments', '<!--a'.repeat(40_000), ''],
    ['unclosed titles', 'x', '<title>a'.repeat(25_000)],
  ])('HTML: %s', (_name, main, head) => {
    const [ms] = timed(() => page(main, head))
    expect(ms).toBeLessThan(500)
  })

  it('HTML tags with attributes, self-closing or ignored still strip', () => {
    const doc = page('<h2 class="t">One</h2><p>a<br/>b <img src="x" alt="y" /></p><div data-search-ignore />c<div data-search-ignore>gone</div><!-- note -->d<h1>x<h1>y</h1><!-- open', '<title>T</title>')
    expect(doc?.title).toBe('T')
    expect(doc?.headings).toEqual(['One', 'x y'])
    expect(doc?.body).toBe('One a b c d x y <!-- open')
  })
})

describe('#192 search links only to routed, indexable pages on the site', () => {
  const collection = (name: string, entries: Array<{ slug: string, locale?: string, data: Record<string, unknown> }>, linkPrefix?: string): ContentCollectionDescriptor => ({
    name,
    ...(linkPrefix !== undefined ? { linkPrefix } : {}),
    localized: true,
    defaultLocale: 'en',
    locales: ['en', 'fr'],
    all: (locale?: string) => entries.filter(e => (e.locale ?? 'en') === (locale ?? 'en')).map(e => ({ locale: 'en', body: `${e.slug} body`, ...e })),
    get: () => undefined,
    clearCache() {},
  })

  it('leaves out unrouted collections, noindex pages and entries, and urls off the site, with a warning for those', async () => {
    const dir = makeTemp('prunelle-search-routed-')
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Home</h1></main> }\n')
    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), 'export default function Post() { return <main><h1>Post</h1></main> }\n')
    writeFileSync(join(dir, 'src/routes/hidden.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Hidden() {
        return <main><Head><meta name="robots" content="noindex" /></Head><h1>Hidden</h1></main>
      }
    `)
    const blog = collection('blog', [
      { slug: 'kept', data: { title: 'Kept' } },
      { slug: 'kept', locale: 'fr', data: { title: 'Gardé' } },
      { slug: 'quiet', data: { title: 'Quiet', noindex: true } },
      { slug: 'away', data: { title: 'Away', url: '//evil.example/x' } },
      { slug: 'slash', data: { title: 'Slash', url: '/\\evil.example' } },
      { slug: 'moved', data: { title: 'Moved', url: '/hidden' } },
    ], '/blog')
    const authors = collection('authors', [{ slug: 'ada', data: { title: 'Ada' } }])
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await build({ root: dir, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }), mockCollectionsPlugin([blog, authors]), search()] })
      const urls = (locale: string) => (JSON.parse(readFileSync(join(dir, `dist/public/search-index/${locale}.json`), 'utf8')) as SearchIndex).documents.map(d => d.url)
      expect(urls('en')).toEqual(['/blog/kept'])
      expect(urls('fr')).toEqual(['/fr/blog/kept'])
      const warned = warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('@prunellejs/search'))
      expect(warned).toEqual([
        '@prunellejs/search: blog/away has url "//evil.example/x", which a browser opens on another site, so it is left out of the index: give a path starting with a single /.',
        '@prunellejs/search: blog/slash has url "/\\\\evil.example", which a browser opens on another site, so it is left out of the index: give a path starting with a single /.',
      ])
    }
    finally {
      warn.mockRestore()
    }
  })

  it.each([
    ['/blog/:slug', '/blog/x', true],
    ['/blog/:slug', '/blog', false],
    ['/blog/:slug', '/blog/x/y', false],
    ['/about', '/about', true],
    ['/about', '/abouts', false],
    ['/blog/:page=integer?', '/blog', true],
    ['/blog/:page=integer?', '/blog/2', true],
    ['/:lang?/docs', '/docs', true],
    ['/:lang?/docs', '/fr/docs', true],
    ['/docs/*rest', '/docs', true],
    ['/docs/*rest', '/docs/a/b', true],
    ['/docs/*rest', '/other/a', false],
  ])('route %s fits %s: %p', (pattern, path, fits) => {
    expect(matchesRoute(pattern, path)).toBe(fits)
  })

  it('the search page tells crawlers not to index it', () => {
    expect(renderSearchPage({ action: '/search', query: 'x', locale: 'en', hits: [] })).toContain('<meta name="robots" content="noindex">')
  })

  it('re-exports SearchIndexDocument and LegacySearchIndex from @prunellejs/search/client (#302)', () => {
    const doc: SearchIndexDocument = { url: '/a', title: 'A', headings: [], excerpt: 'lead', locale: 'en' }
    const legacy: LegacySearchIndex = { version: 1, locale: 'en', documents: [{ url: '/a', title: 'A', headings: [], body: 'lead', locale: 'en' }] }
    expect(doc.url).toBe('/a')
    expect(queryIndex(legacy, 'lead')).toHaveLength(1)
  })

  it('falls back to the primary locale subtag when filtering regional locales (#184)', async () => {
    const frIdx = buildSearchIndex([
      { url: '/fr/faune', title: 'Éléphant', headings: [], body: 'Un éléphant dans la savane.', locale: 'fr' },
      { url: '/en/fauna', title: 'Elephant', headings: [], body: 'An elephant on the savanna.', locale: 'en' },
    ], { locale: 'fr' })

    expect(queryIndex(frIdx, 'elephant', { locale: 'fr-CA' }).map(h => h.url)).toEqual(['/fr/faune'])
    expect(queryIndex(frIdx, 'elephant', { locale: 'de-AT' })).toEqual([])

    const mixedIdx = buildSearchIndex([
      { url: '/fr-ca/faune', title: 'Éléphant du Québec', headings: [], body: 'Un éléphant.', locale: 'fr-CA' },
      { url: '/fr/faune', title: 'Éléphant', headings: [], body: 'Un éléphant.', locale: 'fr' },
    ], { locale: 'fr-CA' })
    expect(queryIndex(mixedIdx, 'elephant', { locale: 'fr-CA' }).map(h => h.url)).toEqual(['/fr-ca/faune'])

    const fakeFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/search-index/fr.json')
        return new Response(JSON.stringify(frIdx), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('Not Found', { status: 404 })
    }) as typeof globalThis.fetch

    const hits = await searchSite('elephant', { locale: 'fr-CA', fetch: fakeFetch })
    expect(hits.map(h => h.url)).toEqual(['/fr/faune'])

    const source = createSearchSource({ locale: 'fr-CA', fetch: fakeFetch })
    const items = await source.search('elephant')
    expect(items.map(i => i.href)).toEqual(['/fr/faune'])
  })

  it('excludes pages with bare <html data-search-ignore> from HTML extraction (#304)', () => {
    expect(extractHtmlDocument('<html data-search-ignore><head><title>Hidden</title></head><body><main>Secret</main></body></html>', '/hidden')).toBeUndefined()
    expect(extractHtmlDocument('<html lang="fr" data-search-ignore><body><main>Secret</main></body></html>', '/fr/hidden')).toBeUndefined()
  })
})
