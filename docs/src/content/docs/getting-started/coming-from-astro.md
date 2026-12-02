---
title: Coming from Astro
description: What each Astro concept becomes in Prunelle, one blog post page moved over, and the Astro habits the compiler refuses.
section: getting-started
order: 4
---

Astro and Prunelle agree on the important part: pages render on the server and ship no JavaScript unless a component needs it. The differences are in who decides and in the file format. A Prunelle file is plain TSX with no `---` fence, and a component becomes an island because it uses state or a handler, not because its call site says `client:load`.

## Concepts side by side

| Astro | Prunelle |
| --- | --- |
| `src/pages/` | `src/routes/`, same file-to-URL mapping: `[slug].tsx`, `[...path].tsx` |
| `.astro` file with a `---` frontmatter block | `.tsx` file: the frontmatter code goes above the component, or in its body |
| `Astro.props`, `Astro.params` | the component's parameters: `{ params, url, locals, data }` for a page |
| `<slot />`, named slots | `children`, and props holding JSX for the named ones |
| A layout component wrapped by hand | `_layout.tsx` in a folder wraps every page under it, outer to inner |
| `<head>` written in the layout | `<Head><title>…</title></Head>` from `prunelle`, anywhere in the page |
| `<Counter client:load />` | `<Counter />`: it is an island because it calls `signal()` or sets `onClick` |
| `client:visible`, `client:idle`, `client:media` | `$hydrate="visible"`, `"idle"`, `"media(max-width: 768px)"` on the tag |
| `client:only` | `$hydrate="client"` |
| React, Vue or Svelte components | Prunelle TSX: `signal()` for state, `onMount()` for effects (see [Signals & Reactivity](/docs/core/signals-and-reactivity)) |
| `class:list={[…]}` | one string in `class` |
| `set:html={html}` | `innerHTML={html}` |
| Content collections, `getCollection()`, `getEntry()` | `@prunellejs/content`: `defineCollection({ dir, schema })`, then `posts.all()` and `posts.get(slug)` |
| `getStaticPaths()` | `export const prerender = true` and `export function paths()` returning the URLs |
| Code at the top of a page that fetches data | `export async function load(ctx)`, whose result the page reads as `data` |
| `Astro.redirect('/login')` | `return ctx.redirect('/login')` from `load()`, a route or middleware |
| Endpoint `src/pages/api/feed.json.ts` exporting `GET({ params, request })` | `src/routes/api/feed.json.ts` exporting `GET(ctx)`, which returns a `Response` |
| `src/middleware.ts` with `onRequest` and `sequence()` | `_middleware.ts` in any folder of `src/routes/`, run outer to inner for the routes under it |
| `Astro.locals` | `ctx.locals`, typed by `declare module 'prunelle/server' { interface PrunelleLocals { … } }` |
| Astro Actions | `action(schema, handler)` from `prunelle/server`, posted by a plain `<form action={fn} method="post">` |
| `output: 'static'` | `prunelle build --static` |
| `output: 'server'` with an adapter | `prunelle build`, then `prunelle start`, or one binary with `--compile` |

Zod schemas work unchanged in a collection's `schema` and in actions: Prunelle takes any [Standard Schema](https://standardschema.dev) validator.

## One page moved over

A blog post page in Astro, with a like button written in React and hydrated when it scrolls into view:

```astro
---
// src/pages/blog/[slug].astro
import { getCollection, render } from 'astro:content'
import Layout from '../../layouts/Layout.astro'
import Likes from '../../components/Likes.jsx'

export async function getStaticPaths() {
  const posts = await getCollection('blog')
  return posts.map(post => ({ params: { slug: post.id }, props: { post } }))
}

const { post } = Astro.props
const { Content } = await render(post)
---
<Layout title={post.data.title}>
  <h1>{post.data.title}</h1>
  <Content />
  <Likes client:visible />
</Layout>
```

In Prunelle, the collection is declared once and registered in the config:

```ts
// src/posts.ts
import { defineCollection } from '@prunellejs/content'
import { z } from 'zod'

export const posts = defineCollection({
  dir: 'src/content/blog',
  schema: z.object({ title: z.string(), date: z.string() }),
})
```

```ts
// prunelle.config.ts
import { content } from '@prunellejs/content'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'en',
  plugins: [content()],
})
```

The page lists its URLs with `paths()`, reads its post in `load()`, and leaves the layout to `src/routes/_layout.tsx`:

```tsx
// src/routes/blog/[slug].tsx
import type { PageProps, RouteContext } from 'prunelle/server'
import { Head } from 'prunelle'
import { notFound } from 'prunelle/server'
import { Likes } from '../../components/Likes'
import { posts } from '../../posts'

export const prerender = true
export function paths() {
  return posts.paths('/blog')
}

export async function load({ params }: RouteContext<'/blog/[slug]'>) {
  const post = posts.get(params.slug)
  if (post === undefined)
    return notFound()
  return { title: post.data.title, html: post.html }
}

export default function Post({ data }: PageProps<typeof load>) {
  return (
    <>
      <Head><title>{data.title}</title></Head>
      <h1>{data.title}</h1>
      <div innerHTML={data.html} />
      <Likes $hydrate="visible" />
    </>
  )
}
```

The like button needs no directive and no React:

```tsx
// src/components/Likes.tsx
import { signal } from 'prunelle'

export function Likes() {
  const likes = signal(0)
  return <button type="button" onClick={() => likes.value++}>{likes.value} likes</button>
}
```

`Likes` is an island because it calls `signal()` and sets `onClick`. The page around it stays static HTML, and the browser downloads the button's code only once it scrolls into view. Without `$hydrate`, it would hydrate as the page loads.

## What the compiler refuses

These Astro habits stop the build with the Prunelle spelling, and each error links back to this page:

- a `---` frontmatter block at the top of a file;
- `client:load`, `client:visible`, `client:idle`, `client:only` and `client:media` (the error names the `$hydrate` mode);
- `class:list`, `set:html`, `set:text` and any other `name:` directive;
- `<slot>`;
- `export function getStaticPaths()` in a route (the error says to export `paths()`).

`prunelle check` reports them all at once, with the file and line of each.
