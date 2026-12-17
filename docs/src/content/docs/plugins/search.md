---
title: "@prunellejs/search"
description: Build-time per-locale full-text site search with 0 B JS on pages without search, lazy CommandPalette integration, and a zero-JS GET /search page.
section: plugins
order: 9
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/search` builds a compact, per-locale JSON search index at build time from your prerendered HTML pages and `@prunellejs/content` collections — **zero third-party services**, **zero npm dependencies**, and **0 B of client JS** on pages that do not render a search widget.

## Setup

Add `search()` to `prunelle.config.ts`. It automatically runs after `@prunellejs/i18n` and `@prunellejs/content` when installed:

```ts
import { content } from '@prunellejs/content'
import { i18n } from '@prunellejs/i18n'
import { search } from '@prunellejs/search'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  plugins: [
    i18n({ locales: ['en', 'fr'], defaultLocale: 'en' }),
    content(),
    search({
      indexPath: 'search-index', // Emits /search-index/<locale>.json (default)
      route: '/search',          // Zero-JS GET /search page (default; false to disable)
      exclude: ['/admin/*'],     // Optional paths or prefixes to omit
    }),
  ],
})
```

### What gets indexed

During `prunelle build` (both hybrid server builds and `--static` exports):

- **Prerendered HTML pages**: reads every prerendered page, skips `/404`, `/500`, `/api/*`, `noindex` pages, and `exclude` rules, strips `<script>`, `<style>`, `<nav>`, `<footer>`, and any element with `data-search-ignore`, then extracts `<title>`, `<h1>`–`<h3>` headings, main body text, and `<html lang>`.
- **`@prunellejs/content` collections**: pulls registered collections automatically, deduplicating and merging with prerendered pages by URL so titles, headings, tags, and body text stay in sync. An entry is indexed only when one of your routes serves its URL (`linkPrefix` + slug, or its `url` / `permalink` frontmatter), so a collection no route shows stays out. Entries marked `draft`, `search: false` or `noindex: true`, and those whose page is `noindex`, stay out too. A `url` starting with `//` or `/\` leads to another site, so the build warns and leaves the entry out.
- **The `/search` page** itself carries `<meta name="robots" content="noindex">`, so result pages stay out of search engines.
- **Per-locale JSON emission & lazy loading**: writes one `<indexPath>/<locale>.json` file per locale via `emitPublic` (serving both server builds and `--static` exports), the same file for the same pages so a browser's copy stays valid across deploys, and loads it lazily from `dist/public` on the first `GET /search` request without duplicating the index into `manifest.json`. The index is inverted: it holds the words of each body (a sorted vocabulary with the pages that contain each, with diacritics folded and French elision prefixes such as `l'` / `d'` / `qu'` stripped), not the body itself, plus the first 360 characters of the page as its excerpt. Queries binary-search the sorted vocabulary for exact, prefix, and stem matches (1–2 character queries match exact tokens only to avoid substring noise). On a 500-page site of about 4 KB per page that is a 311 KB gzip download instead of 825 KB, a first query in 3 ms instead of 119 ms, 0.3 ms per query instead of 4.2 ms, and 5 MB of server heap per locale instead of 57 MB. Stemming follows the language of the index, which is the `lang` of its pages (an `en-GB` index stems as `en`): French and English each have their own light stemmer (plurals, feminine and verb endings in French; plurals, `-ing`, `-ed` and a final `e` in English, so `server` and `header` stay whole), and any other language is matched on exact and prefix only. The same stemmer reads the index and the query. `highlightMatches(text, query, locale?)` and `renderHighlightedHtml(text, query, locale?)` take the language of the text the same way: without one they mark inflected forms by the French and English rules together, as they always did. A result shows the start of the page, not the sentence around the match, and the bonus a whole phrase earned in the body is gone; titles, headings, tags and URLs rank as before.

Mark any section you want excluded from search indexing with `data-search-ignore`:

```tsx
<aside data-search-ignore>Table of contents or promotional banner</aside>
```

## Zero-JS search page (`GET /search`)

Out of the box, `search()` mounts `GET /search` (and `/fr/search` when `@prunellejs/i18n` is active). It renders an accessible HTML5 page with `<form method="get" action="/search">`, `<input type="search" name="q">`, and `<mark>`-highlighted results — **0 B of JavaScript required**. One client may run 60 searches a minute (`rateLimit` changes it, `false` turns it off), and a query is read up to its first 8 distinct terms and 128 characters, so a long query cannot make one request scan the index thousands of times. In `prunelle build --static`, there is no server to handle `GET /search`, so the build warns unless you pass `route: false` and use `@prunellejs/search/client` instead.

To build your own custom `/search` page while reusing the exact same index, ranking, and highlighting engine without fetching your own index over HTTP, pass `route: false` and call `await getSearchIndex(locale?)` from `@prunellejs/search` inside `load()` or a route handler:

```ts
import { getSearchIndex, queryIndex, renderHighlightedHtml } from '@prunellejs/search'

export async function load(ctx) {
  const q = ctx.url.searchParams.get('q') ?? ''
  const index = await getSearchIndex() // defaults to the request's locale or defaultLocale
  return { q, hits: q ? queryIndex(index, q) : [] }
}
```

## Lazy `<CommandPalette>` integration

Plug `createSearchSource()` from `@prunellejs/search/client` directly into `<CommandPalette>` from `@prunellejs/ui`. The locale's JSON index is **never fetched on page load** — it downloads only once the user opens the palette (⌘K / Ctrl+K or trigger click), then stays cached in memory:

```tsx
import { createSearchSource, highlightLandingMatches } from '@prunellejs/search/client'
import { CommandPalette } from '@prunellejs/ui'
import { onMount } from 'prunelle'

export function SiteSearch() {
  onMount(() => {
    highlightLandingMatches()
  })
  return (
    <CommandPalette
      placeholder="Search docs…"
      source={createSearchSource({ highlightParam: true })}
    />
  )
}
```

## Programmatic client search (`searchSite()`)

Use `searchSite()` from `@prunellejs/search/client` to build custom interactive search boxes. The index loads lazily on the first call, detects `<html lang>` automatically, and scores matches diacritic-insensitively (**title > headings > body**):

```tsx
import { highlightMatches, searchSite } from '@prunellejs/search/client'

const hits = await searchSite('cafe routing', { limit: 10 })
// Each hit: { url, title, excerpt, score, headings, locale, matchedTerms }

const segments = highlightMatches(hits[0].excerpt, 'cafe routing')
// [{ text: 'Café', match: true }, { text: ' and ', match: false }, ...]
```

### Landing-page match highlighting

Pass `highlightParam: true` to `createSearchSource()` (or link to `/docs/page?highlight=query` or `#~:text=query`) and call `highlightLandingMatches()` on mount to wrap matching terms in `<mark data-search-highlight="true">` inside `<main>`:

```tsx
import { highlightLandingMatches } from '@prunellejs/search/client'
import { onMount } from 'prunelle'

onMount(() => {
  highlightLandingMatches()
})
```
