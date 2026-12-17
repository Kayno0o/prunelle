---
title: "@prunellejs/content"
description: Zero-dependency Markdown collections with Bun.markdown & Bun.YAML, headless CMS loaders, Standard Schema validation, Shiki highlighting, MDX-lite TSX, and RSS.
section: plugins
order: 3
---

**Tier: stable.** A breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/content` turns folders of Markdown files — or entries fetched from any headless CMS or database — into typed, lazy-rendered collections using Bun's native Zig `Bun.markdown.html()` and `Bun.YAML.parse()` — **zero npm Markdown parser dependencies** and **0 KB** of client JS.

## Defining a collection

Define one collection and import it from `prunelle.config.ts`, index pages, and post pages alike. Use `render` to lazy-load Shiki highlighters and embedded TSX components only when a page actually renders Markdown:

```ts
// src/content.ts
import { defineCollection } from '@prunellejs/content'

export const posts = defineCollection({
  dir: 'src/content/posts',
  linkPrefix: '/blog',      // Populates entry.url, defaults posts.paths(), RSS, and @prunellejs/search
  localized: true,          // Reads <dir>/<locale>/<slug>.md
  defaultLocale: 'en',
  headingLinks: true,       // Wraps h2-h6 in self-referencing <a href="#id">
  schema: postSchema,       // Any Standard Schema validator
  render: async () => {
    const [{ highlight }, { Note }] = await Promise.all([
      import('./highlight'),
      import('./components/Note'),
    ])
    return { highlight, components: { Note } }
  },
})
```

In your detail route's `load()`, call `await entry.render()` once — `entry.html` and `entry.headings` are then cached synchronously. Routes and config hooks that only read frontmatter (`.all()`, `.paths()`, RSS, sitemaps) never load Shiki or TSX components.

## Loading from a headless CMS (`load`)

Pass `load` instead of `dir` to back a collection with any headless CMS (Directus, Strapi, Sanity, Payload, Ghost), REST API, or database using plain `fetch()` — no SDK required. Every loaded entry passes through the same Standard Schema validation (sync or async), Markdown rendering (`entry.render()`, `entry.html`, `entry.headings`, `wordCount`, `readingMinutes`, `highlight`, `components`), localization, `paths()`, `prunelle check`, and RSS pipeline.

```ts
// src/cms.ts
import { defineCollection } from '@prunellejs/content'

interface DirectusArticle {
  id: string
  slug: string
  title: string
  summary: string
  published_at: string
  tags?: string[]
  body: string
}

export const articles = defineCollection({
  name: 'articles',
  schema: articleSchema,     // Sync or async Standard Schema validator
  headingLinks: true,
  async load() {
    const url = `${process.env.DIRECTUS_URL}/items/articles?filter[status][_eq]=published&fields=id,slug,title,summary,published_at,tags,body`
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${process.env.DIRECTUS_TOKEN}` },
    })
    if (!res.ok)
      throw new Error(`Directus returned HTTP ${res.status}`)
    const { data } = await res.json() as { data: DirectusArticle[] }
    return data.map(row => ({
      id: row.id,
      slug: row.slug,
      data: {
        title: row.title,
        description: row.summary,
        date: row.published_at,
        tags: row.tags ?? [],
      },
      body: row.body,
    }))
  },
})
```

`defineCollection({ load })` returns an `AsyncCollection<TData>` whose `all(locale?)`, `get(slug, locale?)`, `byTag(tag, locale?)`, and `paths(prefix?, locale?)` return Promises:

```tsx
// src/routes/articles/[slug].tsx
import { notFound } from 'prunelle/server'
import { articles } from '../../cms'

export const prerender = true
export function paths() { return articles.paths('/articles') }

export async function load({ params }: { params: { slug: string } }) {
  const article = await articles.get(params.slug)
  if (!article) return notFound()
  await article.render()
  return { article }
}
```

### Caching & localization

- **Build-time caching**: during `prunelle build`, `load()` runs **once per locale** and is shared across `paths()`, all prerendered pages, and RSS feeds.
- **Per-request caching**: on a running server, `load()` is cached per incoming request — layouts, `load()`, and pages share a single fetch, while the next request reads fresh data from your CMS. Requests that arrive while a load of the same locale is running share it. Call `articles.clearCache()` to invalidate cached entries for future reads without aborting in-flight requests.
- **Keeping results**: `ttlMs: 60_000` lets every request reuse the entries of a finished load for a minute, per locale. A failed load is not kept, so the next request tries again.
- **Timeouts**: `load({ locale, signal })` receives a signal to pass to `fetch()` or your database client. It aborts after `timeoutMs` (30 seconds by default), and the load then fails with a message naming the collection, even if the loader ignores the signal.
- **Offline checks**: in `prunelle check`, network or unreachable-source errors from a loader emit a warning instead of failing offline CI checks, while schema validation errors still fail the check.
- **Localized CMS entries**: set `localized: true` (and optionally `locales: ['en', 'fr']` for `prunelle check`). Your `load({ locale })` function can query the CMS for that locale directly, or return all locales with `locale` set on each item and Prunelle will filter to the requested locale automatically.

## Automatic `@prunellejs/images` optimization

When `@prunellejs/images` is enabled in `prunelle.config.ts`, relative Markdown images (`![Diagram](./img/arch.png)`) are automatically optimized using your `images()` widths, formats, quality, and disk cache — no manual `resolveImage` wiring needed. The first image of an entry loads eagerly, since it is often the page's largest paint, and the others lazily, unless `resolveImage` returns a `loading`. Pass `resolveImage: false` to opt out, or pass a custom `resolveImage` function to override.

## Accessible tables

Markdown tables come out ready for the RGAA: every header cell gets `scope="col"`, the first cell of each body row in a table of two columns or more becomes `<th scope="row">`, and a column's alignment is written as `style="text-align:…"` instead of the obsolete `align` attribute. Browsers bold a `th`, so a stylesheet that wants the first column plain sets `tbody th { font-weight: inherit }`.

## Fast lazy rendering & O(1) lookup

- `posts.all(locale)` and `posts.paths('/posts', locale)` (or `posts.paths()` when `linkPrefix` is set on `defineCollection`) parse frontmatter only. When `linkPrefix` is set on `defineCollection`, each entry also carries `entry.url`, RSS feeds inherit it automatically (unless a feed sets its own `linkPrefix`), and `@prunellejs/search` uses it without needing a feed. Entries with `draft: true` appear in `prunelle dev` and `testApp({ dev: true })`, and are omitted from `prunelle build` and RSS feeds (pass `includeDrafts: false` to hide drafts in dev too).
- `entry.html` and `entry.headings` render lazily and memoize on first access.
- `posts.get(slug, locale)` resolves `<dir>/<slug>.md` directly in O(1) without scanning other files in the directory.

## Embedded TSX components (MDX-lite)

Use registered components directly inside `.md` files with string props, `{json}` expressions, or nested Markdown bodies:

```markdown
<Note title="Heads up">
Supports **bold**, lists, and fenced code blocks inside components.
</Note>
```

A prop value must be a literal: `{someVar}` throws, naming the file and the prop. A capitalised tag that is not registered (`<Foo />`) or a registered component without its matching closing tag (`<Note>`) throws too, naming the file and the fix. TypeScript generics in prose like `Array<User>` are left alone, and components used inline inside a paragraph stay inline rather than splitting the paragraph. The props and nested object keys `__proto__`, `constructor` and `prototype` are never passed to a component.

## RSS feeds (`content`)

`content({ feeds })` works with both file-backed and loader-backed collections, inheriting `site` from top-level `prunelle.config.ts` (or accepting a per-feed `site`):

```ts
import { content } from '@prunellejs/content'
import { defineConfig } from 'prunelle/config'
import { posts } from './src/content'

export default defineConfig({
  site: 'https://example.com',
  plugins: [
    content({
      feeds: [{
        path: '/rss.xml',
        title: 'My Blog',
        description: 'Latest updates',
        collection: posts,
        linkPrefix: '/posts',
      }],
    }),
  ],
})
```

In production a feed of a file-backed collection is served from the file `prunelle build` wrote (with the static server's own `ETag`/`304`), not from a live route. A loader-backed feed keeps its live route, since its data changes without a rebuild, and `prunelle dev` keeps the live route for both.

For manual XML generation outside the plugin, use `renderRss(feed)` for file-backed collections or `await renderRssAsync(feed)` for either file-backed or loader-backed collections.
