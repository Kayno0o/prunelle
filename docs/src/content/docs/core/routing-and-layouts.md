---
title: Routing & Layouts
description: File-based routes, dynamic params, matchers, route groups, nested layouts, middleware, API endpoints, view transitions, prerendering, and route caching.
section: core
order: 3
---

Every file in `src/routes/` maps directly to a URL path on `Bun.serve()`.

## Route conventions

| File path | URL pattern | Type |
| :--- | :--- | :--- |
| `src/routes/index.tsx` | `/` | Page |
| `src/routes/about.tsx` | `/about` | Page |
| `src/routes/posts/[slug].tsx` | `/posts/:slug` | Dynamic param (`params.slug`) |
| `src/routes/users/[id=integer].tsx` | `/users/:id=integer` | Matched param (`integer`, `uuid`, `slug`, or `src/params/<name>.ts`) |
| `src/routes/[[lang]]/about.tsx` | `/:lang?/about` | Optional segment (`params.lang`: `string \| undefined`) |
| `src/routes/(marketing)/pricing.tsx` | `/pricing` | Route group (applies its `_layout.tsx` & `_middleware.ts`, adds no URL segment) |
| `src/routes/docs/[...slug].tsx` | `/docs/*slug` | Catch-all (`params.slug`; also supports `[...slug=slug]`) |
| `src/routes/api/users.ts` | `/api/users` | API route (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`) |
| `src/routes/_layout.tsx` | All sibling & nested routes | Nested layout (outer → inner) |
| `src/routes/_middleware.ts` | All sibling & nested routes | Request middleware (outer → inner) |
| `src/routes/_404.tsx` | Unmatched routes | 404 page (root or per-folder; emits `404.html` / `<folder>/404.html` in `--static`) |
| `src/routes/_error.tsx` | Uncaught route errors | Error page (root or per-folder; receives `{ error }`, whose message is `Internal Server Error` outside `prunelle dev`) |
| `src/routes/_401.tsx`, `_403.tsx`, `_429.tsx`, `_503.tsx` | Denied HTML requests | Status page (root or per-folder; receives `{ status, message, url, params, locals }`) |

Route precedence is `static > matched param > param > optional > catch-all`. Built-in matchers ship for `integer` (typed as `` `${number}` ``), `uuid` (typed as `` `${string}-${string}-${string}-${string}-${string}` ``), and `slug` (`string`). Add a custom matcher by creating `src/params/<name>.ts` exporting `match(value: string): boolean` (or a default function). When a matcher rejects a segment, matching falls through to the next route or 404. Unknown matchers, conflicting route patterns (including across `(group)/` folders), a file or folder name that is not one of the forms above (`pre-[id].tsx` puts text beside a parameter, `[[...rest]].tsx` is an optional catch-all: use `[id].tsx`, or `[...rest].tsx` plus an `index.tsx`), and unsupported status pages (such as `_418.tsx`) fail `prunelle check` and `prunelle build`.

Params arrive percent-decoded, so `/posts/caf%C3%A9` gives `params.slug === "café"`. A dynamic route never matches a segment containing an encoded `/`, `\`, or NUL, or a `.` / `..` segment: the request receives `404`, so params are safe to join into file paths. The same rule holds for static pages, `public/` files, and `prunelle start` serving a `--static` export (`/a%2fb.txt` never serves `a/b.txt`). A plugin route that needs such segments as text opts in with `encodedSlashes` (see [Plugin API](/docs/production/plugin-api)).

`_404.tsx`, `_error.tsx`, and status pages (`_401.tsx`, `_403.tsx`, `_429.tsx`, `_503.tsx`) can live at the root or in any subfolder (including `(group)/`). The nearest one wins and renders inside that folder's `_layout.tsx` chain. When a page, `load()`, or `_middleware.ts` calls `ctx.deny(status, message)` for a browser request (`Accept: text/html`), Prunelle renders the nearest `_<status>.tsx` (falling back to `_error.tsx`, then clean HTML) with that HTTP status; JSON requests receive `{ ok: false, status, error: message }`.

Every non-underscore file under `src/routes/` must export a page, a method handler, or an action (guarded by its folder's `_middleware.ts`). Helper modules without one fail `prunelle build` and `prunelle check` — move them outside `src/routes/` or prefix the file or folder with `_` (such as `_format.ts` or `_components/`). Special files fail the same way if they lack a default export.

## Data loading (`load` vs `async` page)

Use either an `async` route component (strictly server-only) or a sync route with `export async function load(ctx)`. `load()` returns data props, `notFound()` (which renders the nearest `_404.tsx` with HTTP `404`), or a `Response` (such as `ctx.redirect(...)`):

```tsx
// src/routes/posts/[slug].tsx
import type { PageProps, RouteContext } from 'prunelle'
import { Head } from 'prunelle'
import { notFound } from 'prunelle/server'
import { findPost } from '../../db'

export async function load(ctx: RouteContext<'/posts/[slug]'>) {
  const post = await findPost(ctx.params.slug)
  if (!post)
    return notFound()
  return { post }
}

export default function PostPage({ data }: PageProps<typeof load>) {
  return (
    <article>
      <Head><title>{data.post.title}</title></Head>
      <h1>{data.post.title}</h1>
    </article>
  )
}
```

When the page is an island, its `data` reaches the browser. The compiler sends only the top-level keys the page reads. When it cannot tell which keys those are, because `data` goes whole to a helper or a child component, it sends the whole `load()` result, and `prunelle build` and `prunelle check` warn. Export `clientData` to choose what is sent: a list of keys (`export const clientData = ['post']`) or a function returning it (`export const clientData = (data) => ({ title: data.post.title })`).

### A status and markup of its own (`ctx.status`)

`notFound()` renders the nearest `_404.tsx`. When a page has a not-found message of its own, a game that does not exist or a short link that expired, `load()` sets the status and the page renders its markup as usual:

```tsx
export async function load(ctx: RouteContext<'/game/[id]'>) {
  const game = await findGame(ctx.params.id)
  if (!game)
    ctx.status(404)
  return { game }
}

export default function GamePage({ data }: PageProps<typeof load>) {
  return data.game ? <h1>{data.game.name}</h1> : <p>This game does not exist.</p>
}
```

The response carries that status, with the layouts around the page, and the route cache never stores it. `ctx.status` takes an integer from 200 to 599, other than 204, 205 and the 3xx, which `ctx.redirect()` answers; anything else throws. A page marked `prerender = true` whose load sets a status is not prerendered: `prunelle build` warns with its URL and status, and the server renders it at request time. `prunelle build --static` fails on it, since a static host cannot answer a status for a file.

### The query string, typed (`export const query`)

A page that reads `?page=2` exports a Standard Schema (Zod, Valibot, ArkType) for its query string, and `load()` gets the parsed value as `ctx.query`:

```tsx
import * as v from 'valibot'

export const query = v.object({ page: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)), '1') })

export async function load(ctx: RouteContext<'/posts', typeof query>) {
  return { posts: await listPosts(ctx.query.page) }
}
```

A key that appears twice arrives as an array, and every value arrives as text, so the schema converts numbers itself. A query the schema refuses answers `400`, the same answer an action gives: a page for a browser, `{ ok: false, status: 400, error, fieldErrors }` for a client sending `Accept: application/json`. prunelle does not fall back to defaults on its own, because a silent fallback hides a broken link and asks for a second declaration of the defaults; put them in the schema (`v.optional(..., '1')` above), where a missing key is valid. The campaign parameters the route cache strips from its key (`utm_*`, `gclid`, `gbraid`, `wbraid`, `dclid`, `fbclid`, `msclkid`, `mc_cid`, `mc_eid`) are left out of the query the schema checks, so a strict schema does not refuse a link from an ad. The export needs a `load()` to read it, and `prunelle build` and `prunelle check` fail without one, and with `prerender = true`, which builds the page once with no query. A static export (`prunelle build --static`) builds every page once the same way, so it refuses a page with `query` too, while `autoPrerender` leaves such a page to render on each request.

### Route patterns are types

When the app has a `tsconfig.json`, `prunelle dev`, `prunelle build` and `prunelle check` write `src/prunelle-routes.d.ts` with the pattern of every route file. From then on `RouteContext<'/posts/[slug]'>`, `PageProps<'/posts/[slug]'>` and `href()` refuse a pattern that no route file serves, in the editor and in the typecheck of `prunelle check`, which writes the file before it typechecks. The templates keep the file out of git. The file also types `testApp().import(path)` with the modules the server bundles, and it describes one app: give each app its own tsconfig program, since one program over two apps fails with TS2717 on the module paths they share.

`href()`, from `prunelle`, builds the path of a route from its pattern and params, so a link follows the route when its folder is renamed:

```tsx
import { href } from 'prunelle'

<a href={href('/posts/[slug]', { slug: post.slug })}>{post.title}</a>
<a href={href('/posts/[slug]', { slug: post.slug }, { tab: 'comments' })}>Comments</a>
<a href={href('/search', { q: 'bun', page: 2, empty: '' })}>Search</a>
```

Each param is encoded, an absent `[[lang]]` segment is left out, and a missing required param fails the typecheck. An optional query object appends `?key=value` pairs (passed as the second argument on routes with no path params, or the third on any route), dropping `null`, `undefined`, and `''` values while keeping `0`, `false`, and repeated array values. `ctx.redirect()` and an `href` attribute still take any string, since a plugin, a rewrite or `public/` serves paths that have no route file: `prunelle check` reports a literal path nothing serves as `[link/broken]`.

## API routes & `RequestContext`

Export HTTP verb handlers from any `.ts` file under `src/routes/`:

```ts
// src/routes/api/items.ts
import type { RequestContext } from 'prunelle/server'

export function GET(ctx: RequestContext) {
  return ctx.json({ items: [], ip: ctx.ip, requestId: ctx.requestId })
}

export async function POST(ctx: RequestContext) {
  const body = await ctx.request.json()
  if (!body?.name)
    return ctx.deny(400, 'name is required', { name: 'Required' })
  return ctx.json({ created: body.name }, { status: 201 })
}
```

Export `route()` from `prunelle/server` for per-method typed input validation, response schemas, auth metadata, per-route body limits, and per-route CORS:

```ts
// src/routes/api/items/[id=integer].ts
import { route } from 'prunelle/server'
import { z } from 'zod'

const querySchema = z.object({ fields: z.string().optional() })
const updateSchema = z.object({ name: z.string().min(1) })
const itemSchema = z.object({ id: z.string(), name: z.string() })

export const GET = route({
  schema: querySchema,
  response: itemSchema,
  handle(ctx) {
    // ctx.input is typed as { fields?: string | undefined }
    return ctx.json({ id: ctx.params.id, name: ctx.input.fields ?? 'default' })
  },
})

export const PUT = route({
  schema: updateSchema,
  response: { 200: itemSchema },
  security: 'bearer',
  maxBodySize: 2 * 1024 * 1024,
  cors: { origins: ['https://app.example'], methods: ['PUT'], allowHeaders: ['authorization', 'content-type'] },
  handle(ctx) {
    // ctx.input is typed as { name: string }
    return ctx.json({ id: ctx.params.id, name: ctx.input.name })
  },
})
```

`route()` validates `GET`/`HEAD` queries and `POST`/`PUT`/`PATCH`/`DELETE` bodies (JSON, `application/x-www-form-urlencoded`, and `multipart/form-data`), answering `400` with the same `{ ok: false, status: 400, error, fieldErrors, issues }` envelope actions use. `maxBodySize` raises or lowers the body limit for that method alone without relaxing any other route, and `cors` answers matching `OPTIONS` preflights with `204` and decorates responses (including error responses) on that route only. `api.route()` in plugins accepts the exact same `schema`, `response`, `security`, `maxBodySize`, and `cors` options.

Plain verb exports with a shared `export const schema = ...` continue to work for simple routes: it validates a JSON body (`POST`, `PUT`, `PATCH`, `DELETE`) or query (`GET`, `HEAD`) before the handler runs, setting `ctx.input` (typed `unknown`), and refuses non-JSON bodies with `400`.

```ts
export const schema = z.object({ name: z.string().min(1) })

export function POST(ctx: RequestContext) {
  const { name } = ctx.input as z.output<typeof schema>
  return ctx.json({ name })
}
```

Every `RequestContext` provides: `request`, `url`, `params`, `cookies`, `locals`, `ip`, `requestId`, `region`, `consent`, `input`, `json(data, init?)`, `text(body, init?)`, `redirect(location, status?)`, and `deny(status, message, fieldErrors?)`.

Any HTTP method outside the safe allowlist (`GET`, `HEAD`, `OPTIONS`) verifies `Origin` / `Sec-Fetch-Site` by default, and API routes only dispatch standard `HTTP_METHOD_EXPORTS` (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`). Export `export const csrf = false` in an API route to opt out of origin checks for external webhooks or bearer-token endpoints. `prunelle check` warns on each one (`[security/csrf-off]`), unless the route checks the sender's signature with `verifyWebhook()`. A bearer-token endpoint that verifies its token itself says so with `// prunelle-ignore security/csrf-off` on the line above the export.

### Serving files with HTTP Range (`serveFile`)

`serveFile(request, filePath, options?)` from `prunelle/server` streams a file from disk with `Bun.file()` without buffering it into memory:

```ts
// src/routes/media/[name].ts
import type { RouteContext } from 'prunelle/server'
import { join } from 'node:path'
import { serveFile } from 'prunelle/server'

export function GET(ctx: RouteContext<'/media/[name]'>) {
  return serveFile(ctx.request, join('storage/media', ctx.params.name), {
    headers: { 'cache-control': 'public, max-age=3600' },
  })
}
```

- A `GET` without `Range` answers `200` with `Accept-Ranges: bytes`, `Content-Length`, and an inferred `Content-Type` (override with `options.contentType` or `options.headers`).
- Bounded (`bytes=0-99`), open-ended (`bytes=100-`), and suffix (`bytes=-50`) ranges answer `206 Partial Content` with `Content-Range`, `Content-Length`, and a sliced `Bun.file()`.
- Unsatisfiable, multi-range, or malformed `Range` headers answer `416 Range Not Satisfiable` with `Content-Range: bytes */<size>`.
- `HEAD` answers matching headers with an empty body; a missing path or directory answers `404`.

### Per-request memoization (`perRequest`)

`perRequest(fn)` from `prunelle/server` caches `fn()` for the lifetime of the active HTTP request, so `_layout.tsx`, `load()`, the page, and server helpers share one call:

```ts
import { currentRequest, perRequest } from 'prunelle/server'

export const getViewer = perRequest(async () => {
  const sid = currentRequest()?.ctx.cookies.get('sid')
  return sid ? await loadViewer(sid) : null
})
```

- Outside an active request, the wrapper calls `fn()` directly without caching.
- A synchronous throw or a rejected promise is removed from the request cache so a retry can succeed.
- Call `getViewer.invalidate()` after a mutation in the same request to force the next call to re-run `fn()`.

### Webhooks

`verifyWebhook(request, scheme, secret)` from `prunelle/server` returns the request's body when its signature is valid, and `undefined` otherwise:

```ts
import type { RequestContext } from 'prunelle/server'
import { verifyWebhook } from 'prunelle/server'

export const csrf = false

export async function POST({ request }: RequestContext) {
  const body = await verifyWebhook(request, 'stripe', process.env.STRIPE_WEBHOOK_SECRET)
  if (body === undefined)
    return new Response('bad signature', { status: 400 })
  const event = JSON.parse(body)
  // …
  return new Response(null, { status: 204 })
}
```

| `scheme` | Sender | Signed time |
| --- | --- | --- |
| `'standard'` | [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-id`, `webhook-timestamp`, `webhook-signature`): Svix, Resend, Clerk and others | `webhook-timestamp` |
| `'stripe'` | Stripe (`Stripe-Signature`) | `t=` |
| `'github'` | GitHub (`X-Hub-Signature-256`) | none |

- A signature is compared in constant time.
- A signed time more than 5 minutes from now is refused; `{ toleranceSeconds }` changes that.
- A missing secret throws, so an unset environment variable fails the first delivery instead of accepting every one.
- The body is read once, so parse the text it returns. A sender may deliver the same event twice: keep the event id (`webhook-id`, Stripe's `id`, GitHub's `X-GitHub-Delivery`) if handling it twice would do harm.

## Layouts & Middleware

Layouts receive `{ children, params, locals, url, cookies }` (`LayoutProps`):

```tsx
import type { LayoutProps } from 'prunelle'

export default function Layout({ children, locals, cookies }: LayoutProps) {
  const theme = cookies.get('theme') ?? 'light'
  return (
    <div class="shell" data-theme={theme}>
      <header>{locals.user ? 'Signed in' : 'Guest'}</header>
      <main>{children}</main>
    </div>
  )
}
```

Middleware in `_middleware.ts` runs outer-to-inner before matching routes and actions in that directory:

```ts
// src/routes/admin/_middleware.ts
import type { Middleware } from 'prunelle/server'

const middleware: Middleware = async (ctx, next) => {
  if (!ctx.locals.user?.isAdmin)
    return ctx.deny(403, 'Administrator access required')
  return next()
}

export default middleware
```

### Typing `ctx.locals` (`PrunelleLocals`)

Augment `PrunelleLocals` once in a `.d.ts` file (for example `src/env.d.ts`) to type `ctx.locals` and page/layout `locals` across your entire app:

```ts
// src/env.d.ts
declare module 'prunelle/server' {
  interface PrunelleLocals {
    user?: { id: string, email: string, isAdmin: boolean }
  }
}
export {}
```

## Page changes

Plain multi-page links stay **0 KB** of JavaScript, and Prunelle makes them feel seamless by default:

- **Cross-document view transitions**: Every page carries inline, CSP-hashed `@view-transition { navigation: auto }` inside `@media (prefers-reduced-motion: no-preference)`. To keep a shared header or sidebar still while content fades, give it a `view-transition-name` in CSS:

```css
header { view-transition-name: site-header; }
.side { view-transition-name: side; }
```

- **Speculation Rules prefetch on press**: Same-origin links are prefetched as the pointer or finger goes down on them (`eagerness: conservative`), a head start on the click that never downloads a page nobody opens. `prefetch: 'moderate'` fetches on hover instead, and on phones as links scroll into view. Prunelle automatically excludes external links, `/_pru/*` action URLs, `[download]`, `[rel~=nofollow]`, and any link or ancestor carrying `data-pru-no-prefetch` (use it on sign-out or state-changing links).
- **Opt-in prerender**: Prerendering executes `load()` before a click, so it is off by default. Configure all three in `prunelle.config.ts`:

```ts
export default defineConfig({
  navigation: {
    viewTransitions: true,    // false: plain browser repaint
    prefetch: 'conservative', // 'moderate' (on hover), 'eager', or false
    prerender: false,         // true is 'moderate'; also 'conservative' or 'eager'
  },
})
```

### Keeping a panel's scroll (`data-pru-keep-scroll`)

Browsers restore window scroll on back/forward, but not an inner scrolling sidebar. Mark any scrollable panel with a literal key:

```tsx
<nav class="contents" data-pru-keep-scroll="contents">...</nav>
```

When the next page renders an element with the same key, its scroll offset restores before first paint, and back/forward restores each history entry's offset. Pages without `data-pru-keep-scroll` ship nothing for it; marked pages receive one tiny CSP-hashed inline script. Duplicate keys on one page or non-literal keys are refused.

## Hybrid prerendering

Mark any static or dynamic route with `export const prerender = true`:

```tsx
export const prerender = true

export function paths() {
  return ['/posts/hello', '/posts/prunelle']
}
```

Dynamic routes with `prerender = true` must export `paths()` — without it, `prunelle check` and `prunelle build` fail at the `prerender` export. Requests for unlisted params return `404` instead of falling back to SSR, and so does a listed URL that answered other than `200` at build, which `prunelle build` warns about with its URL and status (a static page that does is served by the server instead). A `paths()` that throws fails the build, naming its route. Prerendering is skipped in `prunelle dev` so routes render on demand, and runs concurrently in `prunelle build` and `prunelle build --static`.

## Page language (`export const lang`)

`lang` in `prunelle.config.ts` sets `<html lang>` for every page. A page written in another language says so itself:

```tsx
// src/routes/accessibilite.tsx, on a site whose config says lang: 'en'
export const lang = 'fr'

export default function Accessibilite() {
  return <main><h1>Déclaration d'accessibilité</h1></main>
}
```

The page is served with `<html lang="fr">`, so screen readers read it with a French voice (RGAA criterion 8.4). The route's `lang` wins over plugin head hooks, `@prunellejs/i18n`'s included. The labels of `@prunellejs/ui` stay in the config's language. `prunelle check` and `prunelle build` refuse a `lang` that is not a language tag written in the file, such as `'french'`, `''` or a variable.

## A page without its layouts (`export const layouts = false`)

Layouts nest from the root, and a page normally cannot leave them. A vote screen, a shared link or a redirect page that must not show the site's header says so itself:

```tsx
// src/routes/vote/[id].tsx
export const layouts = false

export default function Vote() {
  return <main><h1>Vote</h1></main>
}
```

The page renders inside the document alone, with none of the `_layout.tsx` files above it, so a layout's styles and islands are not loaded for it either. The value must be the literal `false`: `prunelle check` and `prunelle build` refuse `true` or a variable.

## Slow responses (`export const idleTimeout`)

The server closes a connection that stays silent for 30 seconds. A streamed page or an event stream lifts that limit by itself, but a route that works a long time before its first byte, such as one printing a PDF, says how long it may take:

```ts
// src/routes/export.ts
export const idleTimeout = '5m'

export async function GET() {
  return new Response(await printPdf(), { headers: { 'content-type': 'application/pdf' } })
}
```

The value is a number of seconds or a duration string (`'90s'`, `'5m'`), and `0` removes the limit. It applies to that route's requests alone, from the moment its handler or page starts, under `prunelle start`, `prunelle dev` and the compiled binary; every other route keeps 30 seconds. `prunelle check` and `prunelle build` refuse a value that is not one of these written in the file, such as `-1`, `'soon'` or a variable.

## Route caching (`export const cache`) & auto-prerendering

Pages whose HTML can be shared across visitors can export `cache` — a duration string (`'30s'`, `'5m'`, `'1h'`, `'1d'`), a positive number of seconds, or `{ maxAge, staleWhileRevalidate?, staleIfError?, tags? }`:

```tsx
export const cache = '1h'
// or: export const cache = { maxAge: '5m', staleWhileRevalidate: '1h', staleIfError: '15m', tags: ['posts'] }

export async function load(ctx: RouteContext<'/category/[name]'>) {
  return { posts: await listPublicPosts(ctx.params.name) }
}
```

Prunelle stores 200 HTML responses (and their compressed variants) in a bounded in-memory LRU cache (`500` entries / `32 MiB` by default; tune or disable with `routeCache` in `prunelle.config.ts`), serving up to **329,749 req/s** gzip while emitting `Cache-Control: public, s-maxage=..., stale-while-revalidate=...` (plus `stale-if-error=...` when set) and `Age`. When `staleIfError` is set and a synchronous miss or revalidation throws an error while the entry is still inside its `staleIfError` window, Prunelle serves the stale cached HTML instead of a 500 and still reports the error to `onError` (explicit `notFound()` responses and `invalidateCache()` drops are never masked). A route under an app `_middleware.ts` or a plugin middleware scoped to a path (`api.use(mw, { scope: '/admin' })`) sends `Cache-Control: private, no-cache` instead: the middleware may let only some visitors in, so a CDN must not hand its 200 to everyone, while the server cache keeps serving it behind the middleware. Such a route refreshes once stale on the request that passes the middleware, since a background render has no cookie, header or address for the middleware to accept. Every cached response carries a weak `ETag`, so a revisit with a matching `If-None-Match` gets a `304` and no body. The cache key leaves out campaign and click parameters (`utm_*`, `gclid`, `gbraid`, `wbraid`, `dclid`, `fbclid`, `msclkid`, `mc_cid`, `mc_eid`), so a link from a newsletter or an ad reuses the page already rendered; a page that shows one of them has to read it on an uncached route. A plugin middleware scoped to a request kind (`all`, `rendered`, `dynamic`), as sessions, locales and analytics are, only feeds `ctx.locals`, which a cached page cannot read, so it keeps the public header. Once stale, hits on an ungated route keep answering immediately while one deduplicated background render refreshes the entry. Responses setting `Set-Cookie`, partial `<Region>` requests, flash-cookie requests, streamed `<Suspense>` responses, and `prunelle dev` bypass the cache.

To prevent leaking per-visitor state, `prunelle check` and `prunelle build` walk cached routes, ancestor `_layout.tsx` files (including layout `load()`), and imported local modules, failing whenever any of them reads `ctx.cookies`, `ctx.locals`, `ctx.consent`, `ctx.ip`, `Cookie`/`Authorization` headers, `getActionError()`, `persisted.cookie()`, or `<ConsentGate>`.

The walk also follows `ctx`, `props` and `request` through an alias (`const c = ctx`) and into a helper in the same file or in an imported local module, so `function who(c) { return c.cookies.get('sid') }` called as `who(ctx)` fails the same way. A call it cannot follow, such as `auth.getUser(ctx)`, fails too, because the callee may read anything. Headers count when the key is not a literal (`headers.get(key)`), when the whole set is read (`Object.fromEntries(request.headers)`, `headers.entries()`), or by bracket access (`request.headers['Cookie']`). A helper that reads only `ctx.params` or a literal header such as `accept-language` passes.

Analysis cannot see every read, so the server also checks at runtime. A cached route whose render touches `ctx.cookies`, `ctx.locals`, `ctx.consent`, `ctx.ip`, or the `Cookie` or `Authorization` header, from the page, a layout or a plugin `head` or `transformHtml` hook, is not stored: the response goes out with `Cache-Control: private, no-store`, and the next visitor gets a fresh render.

Static pages that export no `load()`, are not `async`, sit outside `_middleware.ts`, and read nothing from the request or clock are reported as `cacheable` by `prunelle inspect`. Enable `autoPrerender: true` in `prunelle.config.ts` (or pass `prunelle build --auto-prerender`) to prerender them automatically at build time.

### Dropping cached pages

A cached page shows what it rendered until it goes stale. When an action changes what a page shows, `invalidateCache()` from `prunelle/server` drops the render, and the next request renders the page fresh. A route can also declare tags, to drop every page it renders at once:

```tsx
// src/routes/index.tsx, which lists the latest posts
export const cache = { maxAge: '1h', tags: ['post-lists'] }
```

```ts
// src/routes/posts/actions.ts
import { action, invalidateCache } from 'prunelle/server'
import { z } from 'zod'

export const publish = action(z.object({ slug: z.string() }), async ({ slug }) => {
  await savePost(slug)
  await invalidateCache(`/posts/${slug}`, '/archive/*', { tag: 'post-lists' })
})
```

- A path drops that page for every host and query string, with or without its trailing slash. It is read as written, so a slug such as `100%` or `a#b` names its own page; any `?` throws (encode a literal `?` in a slug as `%3F`). `'/archive/*'` drops `/archive` and every page under it, and `'/*'` drops the whole cache.
- `{ tag: 'post-lists' }` drops every page of the routes whose `cache.tags` lists `post-lists`. `prunelle check` warns `cache/unknown-tag` when no route lists it.
- It runs from server code: an action, a route, a `load()`, a job or a plugin's server hook. Called anywhere else, it throws.
- A render already running when its page is dropped still answers its own request, but it is not stored, since it may have read the data before the change.
- With [`store`](/docs/production/deploy-and-compile#several-processes-one-store) set, every other process drops the same pages: within 200 ms on SQLite, on the next notification on Postgres. The promise settles once the store holds the message, and never rejects: a store it cannot reach is logged.
- It empties the server's cache, not a CDN's. A CDN keeps the page until the `s-maxage` it was sent with runs out.
- For server actions whose targets are known up front, pass `invalidates: ['/posts', { tag: 'post-lists' }]` in `action()` options to drop the server cache and refresh matching client `<Region>`s or `@prunellejs/spa` views automatically on success.
