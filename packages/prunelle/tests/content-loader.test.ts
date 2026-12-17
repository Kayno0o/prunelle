import type { ContentCollectionDescriptor } from 'prunelle/config'
import type { StandardSchemaV1 } from 'prunelle/server'
import { afterAll, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { content, defineCollection, renderRss, renderRssAsync } from '../../plugin-content/src/index'
import { discoverAppCollections, registeredCollections } from '../../plugin-content/src/registry'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { createAppContext, runWithAppContext } from '../src/plugins/index'
import { runInRequest } from '../src/server/request-scope'
import { testApp } from '../src/test/index'

const CONTENT_PKG = join(import.meta.dir, '../../plugin-content/src/index.ts')
const CONFIG_PKG = join(import.meta.dir, '../src/plugins/public.ts')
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

interface ArticleData {
  title: string
  date: string
  description: string
  tags: string[]
  draft: boolean
}

const articleSchema: StandardSchemaV1<unknown, ArticleData> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(raw) {
      const o = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const issues: Array<{ message: string, path: string[] }> = []
      if (typeof o.title !== 'string' || o.title.trim() === '')
        issues.push({ message: 'title is required', path: ['title'] })
      if (typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date))
        issues.push({ message: 'date must be YYYY-MM-DD', path: ['date'] })
      if (issues.length > 0)
        return { issues }
      return {
        value: {
          title: o.title as string,
          date: o.date as string,
          description: typeof o.description === 'string' ? o.description : '',
          tags: Array.isArray(o.tags) ? o.tags.map(String) : [],
          draft: o.draft === true,
        },
      }
    },
  },
}

const asyncArticleSchema: StandardSchemaV1<unknown, { title: string, verified: boolean }> = {
  '~standard': {
    version: 1,
    vendor: 'test-async',
    async validate(raw) {
      await Promise.resolve()
      const o = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      if (typeof o.title !== 'string' || o.title.trim() === '')
        return { issues: [{ message: 'async title required', path: ['title'] }] }
      return { value: { title: o.title, verified: true } }
    },
  },
}

describe('@prunellejs/content — Loader-backed collections (#26) & CONTENT_COLLECTIONS_SERVICE', () => {
  it('validates loaded entries against sync and async Standard Schemas with clear errors', async () => {
    const articles = defineCollection({
      name: 'articles',
      schema: articleSchema,
      async load() {
        return [
          {
            id: 'cms-1',
            slug: 'older',
            data: { title: 'Older Post', date: '2026-01-10', description: 'First', tags: ['bun'] },
            body: 'Hello world.',
          },
          {
            id: 'cms-2',
            slug: '/newer/',
            data: { title: 'Newer Post', date: '2026-06-15', description: 'Second', tags: ['cms', 'bun'] },
            body: 'Latest updates.',
          },
          {
            slug: 'wip',
            data: { title: 'Draft Entry', date: '2026-07-01', draft: true },
            body: 'Hidden draft.',
          },
        ]
      },
    })

    expect(articles.dir).toBeUndefined()
    expect(articles.name).toBe('articles')

    const all = await articles.all()
    expect(all.map(e => e.slug)).toEqual(['newer', 'older'])
    expect(all[0]!.file).toBe('cms-2')
    expect(all[0]!.data.title).toBe('Newer Post')
    expect(await articles.paths('/articles')).toEqual(['/articles/newer', '/articles/older'])
    expect((await articles.byTag('CMS')).map(e => e.slug)).toEqual(['newer'])
    expect((await articles.get('older'))?.data.title).toBe('Older Post')
    expect(await articles.get('wip')).toBeUndefined()
    expect(await articles.get('missing')).toBeUndefined()

    // Invalid entry data throws a descriptive error naming collection, slug, and field
    const broken = defineCollection({
      name: 'broken-posts',
      schema: articleSchema,
      load: () => [{ slug: 'bad-one', data: { title: '', date: 'nope' } }],
    })
    await expect(broken.all()).rejects.toThrow(
      '@prunellejs/content: invalid entry "bad-one" in collection "broken-posts": title: title is required; date: date must be YYYY-MM-DD',
    )

    // Missing slug throws a descriptive error
    const missingSlug = defineCollection({
      name: 'no-slug',
      load: () => [{ slug: '   ', data: { title: 'Hi' } }],
    })
    await expect(missingSlug.all()).rejects.toThrow(
      '@prunellejs/content: entry in collection "no-slug" is missing a non-empty string "slug".',
    )

    // Async Standard Schema works seamlessly
    const asyncCol = defineCollection({
      name: 'async-validated',
      schema: asyncArticleSchema,
      load: async () => [{ slug: 'ok', data: { title: 'Verified Title' }, body: 'Body' }],
    })
    const entry = await asyncCol.get('ok')
    expect(entry?.data).toEqual({ title: 'Verified Title', verified: true })
    expect(entry?.file).toBe('async-validated:ok')

    const asyncInvalid = defineCollection({
      name: 'async-invalid',
      schema: asyncArticleSchema,
      load: async () => [{ slug: 'bad', data: {} }],
    })
    await expect(asyncInvalid.all()).rejects.toThrow(
      '@prunellejs/content: invalid entry "bad" in collection "async-invalid": title: async title required',
    )
  })

  it('renders Markdown bodies through the full pipeline (highlight, components, headingLinks, resolveImage, lazy render, sanitize)', async () => {
    let renderFactoryCalls = 0
    const col = defineCollection({
      name: 'docs',
      headingLinks: true,
      resolveImage: src => ({ src: `https://cdn.example.com/${src.replace(/^\.\//, '')}`, width: 640, height: 360 }),
      render: async () => {
        renderFactoryCalls++
        return {
          highlight: (code, lang) => `<pre data-lang="${lang ?? 'text'}"><code>${code}</code></pre>`,
          components: {
            Callout: ({ kind, children }: { kind: string, children: { __html: string } }) =>
              `<aside data-callout="${kind}">${children.__html}</aside>`,
          },
        }
      },
      async load() {
        return [{
          slug: 'guide',
          data: { title: 'Guide' },
          body: [
            '## Quick Start',
            '',
            '![Hero](./hero.png)',
            '',
            '<Callout kind="tip">',
            'Use **Prunelle** collections.',
            '</Callout>',
            '',
            '```ts',
            'const x = 1',
            '```',
            '',
            '<script>alert(1)</script>',
          ].join('\n'),
        }]
      },
    })

    const entry = (await col.get('guide'))!
    expect(renderFactoryCalls).toBe(0)
    expect(entry.wordCount).toBeGreaterThan(5)
    expect(entry.readingMinutes).toBe(1)
    expect(() => entry.html).toThrow(/await entry\.render\(\)/)

    const rendered = await entry.render()
    expect(renderFactoryCalls).toBe(1)
    expect(rendered.html).toContain('<h2 id="quick-start"><a href="#quick-start">Quick Start</a></h2>')
    expect(rendered.html).toContain('src="https://cdn.example.com/hero.png"')
    expect(rendered.html).toContain('<aside data-callout="tip"><p>Use <strong>Prunelle</strong> collections.</p></aside>')
    expect(rendered.html).toContain('<pre data-lang="ts"><code>const x = 1</code></pre>')
    expect(rendered.html).not.toContain('<script>')
    expect(rendered.headings).toEqual([{ level: 2, id: 'quick-start', text: 'Quick Start' }])

    // Cached synchronously after render()
    expect(entry.html).toBe(rendered.html)
    expect(entry.headings).toEqual(rendered.headings)
    await entry.render()
    expect(renderFactoryCalls).toBe(1)
  })

  it('supports localized loaded collections via both load({ locale }) and entry.locale filtering', async () => {
    const requestedLocales: Array<string | undefined> = []

    // Pattern A: load({ locale }) fetches per-locale from CMS
    const perLocale = defineCollection({
      name: 'per-locale',
      localized: true,
      defaultLocale: 'en',
      locales: ['en', 'fr'],
      async load(ctx) {
        requestedLocales.push(ctx?.locale)
        if (ctx?.locale === 'fr')
          return [{ slug: 'bonjour', data: { title: 'Bonjour' }, body: 'Salut' }]
        return [{ slug: 'hello', data: { title: 'Hello' }, body: 'Hi' }]
      },
    })

    const enEntries = await perLocale.all()
    const frEntries = await perLocale.all('fr')
    expect(requestedLocales).toEqual(['en', 'fr'])
    expect(enEntries.map(e => ({ slug: e.slug, locale: e.locale }))).toEqual([{ slug: 'hello', locale: 'en' }])
    expect(frEntries.map(e => ({ slug: e.slug, locale: e.locale }))).toEqual([{ slug: 'bonjour', locale: 'fr' }])
    expect(await perLocale.paths('/fr/blog', 'fr')).toEqual(['/fr/blog/bonjour'])

    // Pattern B: load() returns all locales with entry.locale set; Prunelle filters automatically
    const allLocales = defineCollection({
      name: 'all-locales',
      localized: true,
      defaultLocale: 'en',
      locales: ['en', 'fr'],
      async load() {
        return [
          { slug: 'intro', locale: 'en', data: { title: 'Introduction' }, body: 'English' },
          { slug: 'intro', locale: 'fr', data: { title: 'Présentation' }, body: 'Français' },
        ]
      },
    })

    expect((await allLocales.get('intro', 'en'))?.data.title).toBe('Introduction')
    expect((await allLocales.get('intro', 'fr'))?.data.title).toBe('Présentation')
    expect((await allLocales.all('fr')).map(e => e.slug)).toEqual(['intro'])
  })

  it('generates RSS feeds from loaded collections at build time and serves fresh ETag responses at runtime', async () => {
    const dir = makeTemp('prunelle-loader-rss-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

    let version = 1
    const cmsPosts = defineCollection({
      name: 'cms-posts',
      schema: articleSchema,
      async load() {
        const items = [
          {
            slug: 'launch',
            data: { title: `Launch v${version}`, date: '2026-11-20', description: 'First release', tags: ['news'] },
            body: 'We launched.',
          },
          {
            slug: 'secret',
            data: { title: 'Secret Draft', date: '2026-11-25', draft: true },
            body: 'Do not publish.',
          },
        ]
        if (version >= 2) {
          items.push({
            slug: 'followup',
            data: { title: 'Follow-up Post', date: '2026-11-26', description: 'Second release', tags: ['news'] },
            body: 'Fresh from CMS.',
          })
        }
        return items
      },
    })

    // Sync renderRss refuses an AsyncCollection clearly; renderRssAsync works
    expect(() => renderRss({
      title: 'CMS Feed',
      description: 'Feed',
      site: 'https://example.com',
      collection: cmsPosts as never,
    })).toThrow(/renderRssAsync/)

    const directXml = await renderRssAsync({
      title: 'CMS Feed',
      description: 'Feed',
      site: 'https://example.com',
      linkPrefix: '/articles',
      collection: cmsPosts,
      mapItem: entry => ({
        title: entry.data.title,
        description: entry.data.description,
        date: entry.data.date,
      }),
    })
    expect(directXml).toContain('<title>Launch v1</title>')
    expect(directXml).toContain('<link>https://example.com/articles/launch</link>')
    expect(directXml).not.toContain('Secret Draft')

    const plugin = content({
      feeds: [{
        path: '/rss.xml',
        title: 'CMS Blog',
        description: 'Live CMS feed',
        site: 'https://example.com',
        linkPrefix: '/articles',
        collection: cmsPosts,
      }],
    })

    // 1. Static build emits /rss.xml from loaded collection
    await build({ root: dir, plugins: [plugin], static: true })
    const staticRss = readFileSync(join(dir, 'dist/rss.xml'), 'utf8')
    expect(staticRss).toContain('<title>Launch v1</title>')
    expect(staticRss).not.toContain('Secret Draft')

    // 2. Runtime server serves /rss.xml with ETag / 304 and picks up fresh CMS updates
    const app = await testApp({ root: dir, plugins: [plugin] })
    const res1 = await app.get('/rss.xml')
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-type')).toContain('application/rss+xml')
    const etag1 = res1.headers.get('etag')!
    expect(etag1).toBeTruthy()
    expect(await res1.text()).toContain('<title>Launch v1</title>')

    const res304 = await app.get('/rss.xml', { 'if-none-match': etag1 })
    expect(res304.status).toBe(304)

    version = 2
    const res2 = await app.get('/rss.xml', { 'if-none-match': etag1 })
    expect(res2.status).toBe(200)
    const xml2 = await res2.text()
    expect(xml2).toContain('<title>Launch v2</title>')
    expect(xml2).toContain('<title>Follow-up Post</title>')
  })

  it('validates discovered loader-backed collections during prunelle check', async () => {
    const dir = makeTemp('prunelle-loader-check-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(dir, 'src/cms.ts'), `
      import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}
      const schema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          async validate(raw: unknown) {
            const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
            const issues: Array<{ message: string, path: string[] }> = []
            if (typeof o.title !== 'string' || o.title.trim() === '')
              issues.push({ message: 'title is required', path: ['title'] })
            if (issues.length > 0)
              return { issues }
            return { value: { title: o.title } }
          },
        },
      }
      export const cmsArticles = defineCollection({
        name: 'cms-articles',
        localized: true,
        locales: ['en', 'fr'],
        schema,
        async load(ctx) {
          if (ctx?.locale === 'fr')
            return [{ slug: 'cassé', data: { title: '' } }]
          return [
            { slug: 'good', data: { title: 'Valid EN' } },
            { slug: 'broken-en', data: { title: '' } },
          ]
        },
      })
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(CONTENT_PKG)}
      export default { plugins: [content()] }
    `)

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(false)
    expect(checked.errors.some(e => e.includes('collection "cms-articles" entry "broken-en" (en): title: title is required'))).toBe(true)
    expect(checked.errors.some(e => e.includes('collection "cms-articles" entry "cassé" (fr): title: title is required'))).toBe(true)
  })

  it('caches loader calls once per build across paths() and all prerendered pages, and once per request at runtime', async () => {
    const dir = makeTemp('prunelle-loader-cache-')
    mkdirSync(join(dir, 'src/routes/articles'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/live'), { recursive: true })

    const counterFile = join(dir, 'counts.json')
    writeFileSync(counterFile, JSON.stringify({ buildLoads: 0, liveLoads: 0, revision: 1 }))

    writeFileSync(join(dir, 'src/cms.ts'), `
      import { readFileSync, writeFileSync } from 'node:fs'
      import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}

      const COUNTER_FILE = ${JSON.stringify(counterFile)}
      function bump(field: 'buildLoads' | 'liveLoads'): number {
        const state = JSON.parse(readFileSync(COUNTER_FILE, 'utf8')) as { buildLoads: number, liveLoads: number, revision: number }
        state[field]++
        writeFileSync(COUNTER_FILE, JSON.stringify(state))
        return state.revision
      }

      export const staticArticles = defineCollection({
        name: 'static-articles',
        async load() {
          bump('buildLoads')
          return [
            { slug: 'alpha', data: { title: 'Alpha', date: '2026-01-01' }, body: '## Alpha Body' },
            { slug: 'beta', data: { title: 'Beta', date: '2026-01-02' }, body: '## Beta Body' },
            { slug: 'gamma', data: { title: 'Gamma', date: '2026-01-03' }, body: '## Gamma Body' },
          ]
        },
      })

      export const liveArticles = defineCollection({
        name: 'live-articles',
        async load() {
          const rev = bump('liveLoads')
          return [
            { slug: 'alpha', data: { title: 'Live Alpha rev-' + rev, date: '2026-01-01' }, body: 'Rev ' + rev },
            { slug: 'beta', data: { title: 'Live Beta rev-' + rev, date: '2026-01-02' }, body: 'Rev ' + rev },
          ]
        },
      })
    `)

    // Prerendered route using staticArticles
    writeFileSync(join(dir, 'src/routes/articles/[slug].tsx'), `
      import { notFound } from 'prunelle/server'
      import { staticArticles } from '../../cms'

      export const prerender = true
      export function paths() { return staticArticles.paths('/articles') }

      export async function load({ params }: { params: { slug: string } }) {
        const all = await staticArticles.all()
        const entry = await staticArticles.get(params.slug)
        if (!entry) return notFound()
        return { title: String(entry.data.title), html: entry.html, count: all.length }
      }

      export default function ArticlePage({ data }: { data: { title: string, html: string, count: number } }) {
        return <article data-count={data.count}><h1>{data.title}</h1><div innerHTML={data.html} /></article>
      }
    `)

    // Live runtime layout + page both querying liveArticles in the same request
    writeFileSync(join(dir, 'src/routes/live/_layout.tsx'), `
      import type { PrunelleChild } from 'prunelle'
      import { liveArticles } from '../../cms'

      export default async function LiveLayout({ children }: { children: PrunelleChild }) {
        const list = await liveArticles.all()
        return <section data-nav={list.map(e => String(e.data.title)).join(',')}>{children}</section>
      }
    `)
    writeFileSync(join(dir, 'src/routes/live/[slug].tsx'), `
      import { notFound } from 'prunelle/server'
      import { liveArticles } from '../../cms'

      export async function load({ params }: { params: { slug: string } }) {
        const entry = await liveArticles.get(params.slug)
        if (!entry) return notFound()
        return { title: String(entry.data.title) }
      }

      export default async function LiveArticle({ params, data }: { params: { slug: string }, data: { title: string } }) {
        const again = await liveArticles.get(params.slug)
        return <main><h1>{data.title}</h1><p>{String(again?.data.title ?? '')}</p></main>
      }
    `)

    // 1. Build-time caching: paths() + 3 prerendered pages call load() ONCE total
    await build({ root: dir, plugins: [content()] })
    const afterBuild = JSON.parse(readFileSync(counterFile, 'utf8')) as { buildLoads: number, liveLoads: number, revision: number }
    expect(afterBuild.buildLoads).toBe(1)
    expect(existsSync(join(dir, 'dist/prerendered/articles/alpha/index.html'))).toBe(true)
    expect(existsSync(join(dir, 'dist/prerendered/articles/beta/index.html'))).toBe(true)
    expect(existsSync(join(dir, 'dist/prerendered/articles/gamma/index.html'))).toBe(true)

    // 2. Runtime per-request caching: layout + load() + page call load() ONCE for Request 1,
    //    then Request 2 calls load() fresh and sees updated revision!
    const app = await testApp({ root: dir, plugins: [content()], prebuilt: false })
    writeFileSync(counterFile, JSON.stringify({ buildLoads: 0, liveLoads: 0, revision: 1 }))

    const req1 = await app.get('/live/alpha')
    expect(req1.status).toBe(200)
    const html1 = await req1.text()
    expect(html1).toContain('<h1>Live Alpha rev-1</h1>')
    expect(html1).toContain('data-nav="Live Beta rev-1,Live Alpha rev-1"')
    expect(JSON.parse(readFileSync(counterFile, 'utf8')).liveLoads).toBe(1)

    // Advance CMS revision before Request 2
    writeFileSync(counterFile, JSON.stringify({ buildLoads: 0, liveLoads: 1, revision: 2 }))
    const req2 = await app.get('/live/beta')
    expect(req2.status).toBe(200)
    const html2 = await req2.text()
    expect(html2).toContain('<h1>Live Beta rev-2</h1>')
    expect(html2).toContain('data-nav="Live Beta rev-2,Live Alpha rev-2"')
    expect(JSON.parse(readFileSync(counterFile, 'utf8')).liveLoads).toBe(2)

    // 3. clearCache() drops cached build-scoped entries
    let clearTestCalls = 0
    const clearable = defineCollection({
      name: 'clearable',
      load: async () => {
        clearTestCalls++
        return [{ slug: 'item', data: { title: `Run ${clearTestCalls}` } }]
      },
    })
    const appCtx = createAppContext({ root: dir, outDir: join(dir, 'dist'), publicDir: join(dir, 'dist/public'), assetPrefix: '/_pru', dev: false })
    await runWithAppContext(appCtx, async () => {
      expect((await clearable.get('item'))?.data.title).toBe('Run 1')
      expect((await clearable.all())[0]?.data.title).toBe('Run 1')
      expect(clearTestCalls).toBe(1)
      clearable.clearCache()
      expect((await clearable.get('item'))?.data.title).toBe('Run 2')
      expect(clearTestCalls).toBe(2)
    })
  })

  it('provides CONTENT_COLLECTIONS_SERVICE in build, afterPrerender, server, and check hooks (including discover)', async () => {
    const dir = makeTemp('prunelle-collections-service-')
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(postsDir, 'hello.md'), '---\ntitle: File Post\ndate: 2026-05-01\n---\nFrom disk.\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

    const fileCol = defineCollection({
      dir: postsDir,
      schema: articleSchema,
    })
    const cmsCol = defineCollection({
      name: 'cms-news',
      localized: true,
      defaultLocale: 'fr',
      locales: ['fr', 'en'],
      schema: articleSchema,
      async load(ctx) {
        return [{
          slug: 'actu',
          locale: ctx?.locale ?? 'fr',
          data: { title: 'Actualité', date: '2026-05-02', description: 'News' },
          body: 'Contenu CMS.',
        }]
      },
    })

    const observed: Record<string, readonly ContentCollectionDescriptor[] | undefined> = {}
    let discoveredFromService: readonly ContentCollectionDescriptor[] | undefined

    const observerPlugin = definePlugin({
      name: 'test-observer',
      after: ['@prunellejs/content'],
      async build(ctx) {
        const svc = ctx.inject(CONTENT_COLLECTIONS_SERVICE)
        observed.build = svc ? await svc.list(ctx.root) : undefined
      },
      async afterPrerender(ctx) {
        const svc = ctx.inject(CONTENT_COLLECTIONS_SERVICE)
        observed.afterPrerender = svc ? await svc.list(ctx.root) : undefined
      },
      async server(api) {
        const svc = api.inject(CONTENT_COLLECTIONS_SERVICE)
        observed.server = svc ? await svc.list(api.root) : undefined
      },
      async check(ctx) {
        const svc = ctx.inject?.(CONTENT_COLLECTIONS_SERVICE)
        observed.check = svc ? await svc.list(ctx.root) : undefined
        if (svc?.discover !== undefined)
          discoveredFromService = await svc.discover(ctx.root)
      },
    })

    const contentPlugin = content({
      collections: [cmsCol],
      feeds: [{
        path: '/rss.xml',
        title: 'Blog',
        description: 'Feed',
        site: 'https://example.com',
        linkPrefix: '/blog',
        collection: fileCol,
      }],
    })

    await testApp({ root: dir, plugins: [contentPlugin, observerPlugin] })

    for (const hook of ['build', 'afterPrerender', 'server'] as const) {
      const list = observed[hook]
      expect(list).toBeDefined()
      const fileDesc = list!.find(d => d.name === 'posts')
      const cmsDesc = list!.find(d => d.name === 'cms-news')
      expect(fileDesc).toBeDefined()
      expect(fileDesc!.dir).toBe(postsDir)
      expect(fileDesc!.linkPrefix).toBe('/blog')
      expect(fileDesc!.localized).toBe(false)
      expect(fileDesc!.schema).toBe(articleSchema)

      expect(cmsDesc).toBeDefined()
      expect(cmsDesc!.dir).toBeUndefined()
      expect(cmsDesc!.localized).toBe(true)
      expect(cmsDesc!.defaultLocale).toBe('fr')
      expect(cmsDesc!.locales).toEqual(['fr', 'en'])
      expect(cmsDesc!.schema).toBe(articleSchema)
    }

    // Verify descriptor all() / get() work for both sync and async collections
    const serverList = observed.server!
    const fileEntries = await serverList.find(d => d.name === 'posts')!.all()
    expect(fileEntries.map(e => ({ slug: e.slug, title: e.data.title }))).toEqual([{ slug: 'hello', title: 'File Post' }])
    const cmsEntry = await serverList.find(d => d.name === 'cms-news')!.get('actu', 'fr')
    expect(cmsEntry?.data.title).toBe('Actualité')
    expect(cmsEntry?.body).toBe('Contenu CMS.')

    // Verify check() hook receives CONTENT_COLLECTIONS_SERVICE and discover() finds src/ collections
    writeFileSync(join(dir, 'src/extra.ts'), `
      import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}
      export const discoveredCol = defineCollection({
        name: 'discovered-cms',
        load: async () => [{ slug: 'one', data: { title: 'Discovered' } }],
      })
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from ${JSON.stringify(CONFIG_PKG)}
      import { content } from ${JSON.stringify(CONTENT_PKG)}
      let seenSvc: unknown
      export default {
        plugins: [
          content(),
          definePlugin({
            name: 'check-observer',
            after: ['@prunellejs/content'],
            async check(ctx) {
              const svc = ctx.inject?.(CONTENT_COLLECTIONS_SERVICE)
              seenSvc = svc
              if (!svc) ctx.error('missing CONTENT_COLLECTIONS_SERVICE in check')
              const list = svc ? await svc.list(ctx.root) : []
              if (!list.some(d => d.name === 'discovered-cms'))
                ctx.error('discovered-cms missing from list()')
              const disc = svc?.discover ? await svc.discover(ctx.root) : []
              if (!disc.some(d => d.name === 'discovered-cms'))
                ctx.error('discovered-cms missing from discover()')
            },
          }),
        ],
      }
      void seenSvc
    `)

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors).toEqual([])
    expect(checked.ok).toBe(true)
    void discoveredFromService
  })
})

describe('#196 loader collections share loads across requests and time out', () => {
  // Each call is its own request, as the server runs a page.
  const inRequest = <T>(fn: () => Promise<T>): Promise<T> => runInRequest({ ctx: {} as never, actions: {} as never }, fn)

  it('keeps the entries of a load for ttlMs across requests, then loads again', async () => {
    setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      let loads = 0
      const col = defineCollection({ name: 'ttl', ttlMs: 60_000, load: async () => [{ slug: 'a', data: { n: ++loads } }] })
      expect((await inRequest(() => col.get('a')))?.data.n).toBe(1)
      setSystemTime(new Date('2026-01-01T00:00:59.999Z'))
      expect((await inRequest(() => col.get('a')))?.data.n).toBe(1)
      setSystemTime(new Date('2026-01-01T00:01:00Z'))
      expect((await inRequest(() => col.get('a')))?.data.n).toBe(2)
    }
    finally {
      setSystemTime()
    }
  })

  it('loads on each request without ttlMs', async () => {
    let loads = 0
    const col = defineCollection({ name: 'fresh', load: async () => [{ slug: 'a', data: { n: ++loads } }] })
    expect((await inRequest(() => col.get('a')))?.data.n).toBe(1)
    expect((await inRequest(() => col.get('a')))?.data.n).toBe(2)
  })

  it('shares a load in flight between concurrent requests of one locale', async () => {
    const loads: Array<string | undefined> = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const col = defineCollection({
      name: 'dedupe',
      localized: true,
      defaultLocale: 'en',
      load: async ({ locale }) => {
        loads.push(locale)
        await gate
        return [{ slug: 'a', data: {} }]
      },
    })
    const pending = [inRequest(() => col.all()), inRequest(() => col.all()), inRequest(() => col.all('fr'))]
    release()
    expect((await Promise.all(pending)).map(entries => entries.length)).toEqual([1, 1, 1])
    expect(loads).toEqual(['en', 'fr'])
  })

  it('does not keep a failed load', async () => {
    let loads = 0
    const col = defineCollection({
      name: 'flaky',
      ttlMs: 60_000,
      load: async () => {
        if (++loads === 1)
          throw new Error('upstream down')
        return [{ slug: 'a', data: {} }]
      },
    })
    await expect(inRequest(() => col.all())).rejects.toThrow('upstream down')
    expect(await inRequest(() => col.all())).toHaveLength(1)
  })

  it('rejects a load that runs past timeoutMs and aborts its signal, even when the loader ignores it', async () => {
    let seen: AbortSignal | undefined
    const col = defineCollection({
      name: 'slow',
      timeoutMs: 20,
      load: ({ signal }) => {
        seen = signal
        return new Promise(() => {})
      },
    })
    await expect(inRequest(() => col.all())).rejects.toThrow('@prunellejs/content: collection "slow" loader took over 20 ms: raise timeoutMs, or make the source answer sooner.')
    expect(seen?.aborted).toBe(true)
  })

  it('lets an in-flight load finish when clearCache() is called, while future reads start fresh (#388)', async () => {
    let seen: AbortSignal | undefined
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let loads = 0
    const col = defineCollection({
      name: 'reload',
      load: async ({ signal }) => {
        const n = ++loads
        if (n === 1) {
          seen = signal
          await gate
        }
        return [{ slug: `v${n}`, data: { n } }]
      },
    })
    const pending = inRequest(() => col.all())
    col.clearCache()
    expect(seen?.aborted).toBe(false)
    const fresh = await inRequest(() => col.all())
    expect(fresh.map(e => e.slug)).toEqual(['v2'])
    release()
    const inFlight = await pending
    expect(inFlight.map(e => e.slug)).toEqual(['v1'])
    expect(seen?.aborted).toBe(false)
  })

  it('refuses a ttlMs or timeoutMs that is not a usable duration', () => {
    expect(() => defineCollection({ name: 'x', timeoutMs: 0, load: () => [] })).toThrow('@prunellejs/content: collection "x" has timeoutMs 0: give a positive number of milliseconds.')
    expect(() => defineCollection({ name: 'x', timeoutMs: Infinity, load: () => [] })).toThrow('@prunellejs/content: collection "x" has timeoutMs Infinity: give a positive number of milliseconds.')
    expect(() => defineCollection({ name: 'x', ttlMs: -1, load: () => [] })).toThrow('@prunellejs/content: collection "x" has ttlMs -1: give 0 or a positive number of milliseconds.')
    expect(() => defineCollection({ name: 'x', ttlMs: Number.NaN, load: () => [] })).toThrow('@prunellejs/content: collection "x" has ttlMs NaN: give 0 or a positive number of milliseconds.')
    expect(() => defineCollection({ name: 'x', ttlMs: 0, timeoutMs: 1, load: () => [] })).not.toThrow()
    expect(() => defineCollection({ name: 'x', ttlMs: Infinity, load: () => [] })).not.toThrow()
  })

  it('keeps the load that replaced a cleared one without poisoning the new cache (#388)', async () => {
    let loads = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const col = defineCollection({
      name: 'replaced',
      ttlMs: 60_000,
      load: async () => {
        const n = ++loads
        if (n === 1)
          await firstGate
        return [{ slug: 'a', data: { n } }]
      },
    })
    const first = inRequest(() => col.all())
    col.clearCache()
    const replacing = inRequest(() => col.all())
    expect((await replacing)[0]?.data.n).toBe(2)
    releaseFirst()
    expect((await first)[0]?.data.n).toBe(1)
    // Cached value stays the replacement (2), not the late-finishing stale load (1).
    expect((await inRequest(() => col.all()))[0]?.data.n).toBe(2)
    expect(loads).toBe(2)
  })
})

describe('#221 collection discovery reports broken files and rereads only what changed', () => {
  const names = (root: string): string[] => [...registeredCollections.entries()]
    .filter(([key]) => key.startsWith(`${root}\0`))
    .map(([, col]) => String(col.name))
    .sort()
  const collectionFile = (name: string, extra = ''): string => `import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}\n${extra}export const col = defineCollection({ name: ${JSON.stringify(name)}, load: () => [] })\n`

  it('warns once about a collection file that fails to import, then finds it once fixed', async () => {
    const dir = makeTemp('prunelle-discover-broken-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    const broken = join(dir, 'src/broken.ts')
    writeFileSync(broken, collectionFile('fixed-later', `import './missing-module'\n`))
    writeFileSync(join(dir, 'src/routes/page.tsx'), `import './missing-too'\nexport default function Page() { return <p>x</p> }\n`)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await discoverAppCollections(dir)
      await discoverAppCollections(dir)
      const messages = warn.mock.calls.map(args => String(args[0]))
      expect(messages).toHaveLength(1)
      expect(messages[0]).toStartWith('@prunellejs/content: src/broken.ts calls defineCollection but could not be imported, so its collections are left out: ')
      expect(messages[0]).toContain('missing-module')
      expect(names(dir)).toEqual([])

      writeFileSync(broken, collectionFile('fixed-later'))
      utimesSync(broken, new Date(), new Date(Date.now() + 5_000))
      await discoverAppCollections(dir)
      expect(names(dir)).toEqual(['fixed-later'])
      expect(warn).toHaveBeenCalledTimes(1)
    }
    finally {
      warn.mockRestore()
    }
  })

  it('finds a file that gained a defineCollection call since the last discovery', async () => {
    const dir = makeTemp('prunelle-discover-new-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    const later = join(dir, 'src/later.ts')
    writeFileSync(later, 'export const nothing = 1\n')
    const firstSeen = new Date('2026-01-01T00:00:00Z')
    utimesSync(later, firstSeen, firstSeen)
    await discoverAppCollections(dir)
    expect(names(dir)).toEqual([])
    // Same mtime: discovery does not read the file again.
    writeFileSync(later, collectionFile('grown'))
    utimesSync(later, firstSeen, firstSeen)
    await discoverAppCollections(dir)
    expect(names(dir)).toEqual([])
    utimesSync(later, new Date(), new Date(Date.now() + 5_000))
    writeFileSync(join(dir, 'src/added.ts'), collectionFile('added'))
    await discoverAppCollections(dir)
    expect(names(dir)).toEqual(['added', 'grown'])
  })
})

describe('#223 a loader-backed feed keeps its runtime route over the prebuilt file', () => {
  it('serves the live feed after a build wrote rss.xml', async () => {
    const dir = makeTemp('prunelle-loader-rss-prebuilt-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
    const title = 'Built'
    const cms = defineCollection({
      name: 'cms-223',
      schema: articleSchema,
      async load() {
        return [{ slug: 'one', data: { title, date: '2026-11-20' }, body: 'x' }]
      },
    })
    const plugin = content({ feeds: [{ path: '/rss.xml', title: 'T', description: 'D', site: 'https://example.com', collection: cms }] })
    await build({ root: dir, plugins: [plugin] })
    expect(readFileSync(join(dir, 'dist/public/rss.xml'), 'utf8')).toContain('<title>Built</title>')
    writeFileSync(join(dir, 'dist/public/rss.xml'), '<rss>prebuilt marker</rss>')
    const app = await testApp({ root: dir, plugins: [plugin], prebuilt: true })
    expect(await (await app.get('/rss.xml')).text()).toContain('<title>Built</title>')
  })

  it('loader-backed defineCollection({ linkPrefix }) sets entry.url, paths(), RSS links, and descriptor linkPrefix (#543)', async () => {
    const cms = defineCollection({
      name: 'cms-articles',
      linkPrefix: '/articles',
      schema: articleSchema,
      async load() {
        return [{ slug: 'one', data: { title: 'One', date: '2026-11-20' }, body: 'Hi' }]
      },
    })
    expect(cms.linkPrefix).toBe('/articles')
    const all = await cms.all()
    expect(all[0]!.url).toBe('/articles/one')
    expect((await cms.get('one'))!.url).toBe('/articles/one')
    expect(await cms.paths()).toEqual(['/articles/one'])
    expect(await cms.paths('/custom')).toEqual(['/custom/one'])
    const xml = await renderRssAsync({ title: 'CMS', description: 'D', site: 'https://example.com', collection: cms })
    expect(xml).toContain('<link>https://example.com/articles/one</link>')
  })
})
