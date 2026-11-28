---
title: "@prunellejs/content"
description: Zero-dependency Markdown collections with Bun.markdown and Bun.YAML, Standard Schema frontmatter, Shiki highlighting, MDX-lite TSX, and RSS.
section: plugins
order: 3
---

`@prunellejs/content` turns folders of Markdown files into typed, lazy-rendered collections using Bun's native Zig `Bun.markdown.html()` and `Bun.YAML.parse()` — **zero npm Markdown parser dependencies** and **0 KB** of client JS.

## Defining a collection

Define one collection and import it from `prunelle.config.ts`, index pages, and post pages alike. Use `render` to lazy-load Shiki highlighters and embedded TSX components only when a page actually renders Markdown:

```ts
// src/content.ts
import { defineCollection } from '@prunellejs/content'

export const posts = defineCollection({
  dir: 'src/content/posts',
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

## Automatic `@prunellejs/images` optimization

When `@prunellejs/images` is enabled in `prunelle.config.ts`, relative Markdown images (`![Diagram](./img/arch.png)`) are automatically optimized using your `images()` widths, formats, quality, and disk cache — no manual `resolveImage` wiring needed. Pass `resolveImage: false` to opt out, or pass a custom `resolveImage` function to override.

## Fast lazy rendering & O(1) lookup

- `posts.all(locale)`, `posts.byTag(tag, locale)`, and `posts.paths('/posts', locale)` parse frontmatter only. Entries with `draft: true` appear in `prunelle dev` and `testApp({ dev: true })`, and are omitted from `prunelle build` and RSS feeds (pass `includeDrafts: false` to hide drafts in dev too).
- `entry.html`, `entry.headings`, `entry.wordCount`, and `entry.readingMinutes` render lazily and memoize on first access. Raw HTML inside Markdown is sanitized by default; pass `trusted: true` in collection or `render` options only for author-controlled files that intentionally embed raw HTML.
- `posts.get(slug, locale)` resolves `<dir>/<slug>.md` directly in O(1) without scanning other files in the directory.
- Low-level helpers `parseFrontmatter()`, `renderMarkdown()`, and `renderRss()` are also exported from `@prunellejs/content` for custom pipelines.

## Embedded TSX components (MDX-lite)

Use registered components directly inside `.md` files with string props, `{json}` expressions, or nested Markdown bodies:

```markdown
<Note title="Heads up">
Supports **bold**, lists, and fenced code blocks inside components.
</Note>
```

## RSS feeds (`content`)

`content({ feeds })` inherits `site` from top-level `prunelle.config.ts` (or accepts a per-feed `site`):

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
