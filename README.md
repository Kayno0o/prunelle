# Prunelle

**Write standard TypeScript & JSX. Zero `'use client'`, zero `client:load`.**
Static UI compiles to `0 KB` HTML strings; interactive components automatically become signal islands, and a page with one counter ships 3.1 KB of JS over the network (`bench-app`). Built natively on Bun with single-binary production deploys and a strict `PrunellePlugin` boundary.

---

prunelle began as kay v2: an app on kay v2 moves with `bunx @prunellejs/upgrade`.

## Performance

<!-- bench:start -->
Measured on 2026-12-18 (AMD Ryzen 5 7600 6-Core Processor, Bun 1.4.5, headless Chromium 156.0.8078.4, median of 3) by `bun run bench:compare`: every app renders the same markup from the same data, built and measured by one harness on one machine. prunelle 0.13.0, kay 1.112.2, solid-js 1.9.17, @solidjs/start 2.2.5, svelte 5.57.1, @sveltejs/kit 3.5.2, astro 7.3.8, next 16.4.6, nuxt 4.6.2. The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.

| Metric | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Kind | full framework | full framework | bare library | full framework | bare library | full framework | full framework | full framework | full framework |
| Clean build | **82.0 ms** | 446 ms (496 ms with `kay check`) | 142 ms | 2,809 ms | 88.2 ms | 815 ms | 690 ms | 2,188 ms | 2,198 ms |
| Build output (raw) | 43.9 KB | 201.1 KB | **20.8 KB** | 514.6 KB | 59.4 KB | 506.5 KB | 479.1 KB | 1044.0 KB | 2295.6 KB |
| Products page JS sent | **3.1 KB** | 10.0 KB | 7.4 KB | 30.6 KB | 20.0 KB | 33.7 KB | 7.8 KB | 112.5 KB | 68.7 KB |
| Table page JS sent | **6.0 KB** | 12.1 KB | 7.4 KB | 15.3 KB | 20.0 KB | 33.9 KB | 8.7 KB | 113.4 KB | 64.9 KB |
| Products page renders/s | **9,273** | 3,575 | 1,722 | 424 | 3,413 | 1,020 | 1,901 | not measured | 570 |
| Table: create 10,000 rows | **217.6 ms** | 237.0 ms | 227.9 ms | 231.7 ms | 233.8 ms | 241.3 ms | 223.7 ms | 348.6 ms | 246.8 ms |
| Table: replace 1,000 rows | **22.1 ms** | 24.0 ms | 24.6 ms | 23.7 ms | 25.4 ms | 25.2 ms | 24.9 ms | 28.8 ms | 26.4 ms |
| Table: select row | **0.20 ms** | 0.30 ms | 0.30 ms | 0.30 ms | 0.80 ms | 0.70 ms | 0.30 ms | 1.3 ms | 0.60 ms |
<!-- bench:end -->

Every framework builds and renders the same 500-product page and 10,000-row table (`bench-app` for prunelle, one app per competitor under `bench-compare/apps`), and one harness measures them all: `bun run bench:compare`, about 30 minutes with its default 3 runs. JS sent is what crossed the network, in the encoding the server sent it. The method, the per-page figures and the real-app migrations are on the [Benchmarks](docs/src/content/docs/production/benchmarks.md) page.

---

## Quick Example

### Interactive Island (`src/components/Counter.tsx`)
No directives needed — using `signal` or an event handler automatically marks the component as an island. prunelle decides per component, not per file: a page can declare `Counter` itself and stay static, shipping only the counter.

```tsx
import { signal } from 'prunelle'

export function Counter({ start = 0 }: { start?: number }) {
  const count = signal(start)
  return (
    <button type="button" onClick={() => count.value++}>
      Clicked {count.value}
    </button>
  )
}
```

### Server Page (`src/routes/index.tsx`) — `0 KB` JS
`async` route components run strictly on the server:

```tsx
import { Head } from 'prunelle'
import { Counter } from '../components/Counter'
import { db } from '../db'

export default async function Home() {
  const posts = await db.posts.list()
  return (
    <>
      <Head><title>Blog</title></Head>
      <h1>Posts</h1>
      <Counter start={0} />
      <ul>
        {posts.map(post => (
          <li key={post.id}><a href={`/posts/${post.slug}`}>{post.title}</a></li>
        ))}
      </ul>
    </>
  )
}
```

### Unified Server Action (`src/actions/posts.ts`)
Accepts any [Standard Schema](https://standardschema.dev) validator (Zod, Valibot, ArkType, TypeBox). Works both as a zero-JS progressive `<form action={createPost} method="post">` and as a typed island RPC (`await createPost(data)`), with server code automatically stripped from client bundles and CSRF verified:

```ts
import { action } from 'prunelle/server'
import { z } from 'zod'

export const createPost = action(
  z.object({ title: z.string().min(1) }),
  async (input, ctx) => {
    const post = await db.posts.create(input)
    return { id: post.id }
  },
)
```

`ref={animate('slide')}` animates a conditional or a keyed list row in and out (0 B on pages that do not use it, nothing under `prefers-reduced-motion: reduce`).

An island that loads its own data uses `resource(() => page.value, (page, { signal }) => fetch(..., { signal }))`, or passes an action as the fetcher: it re-runs when `page` changes, aborts the run it replaces, and gives `value`, `loading` and `error` as signals.

### Smooth page changes, `0 KB` JS
Every page fades into the next with a cross-document view transition (off under reduced motion), and same-origin links are prefetched on press through Speculation Rules (`navigation: { prerender: true }` opts into prerender; `data-pru-no-prefetch` opts a link out). Both are inline, hashed in the CSP (prefetch is one `<script type="speculationrules">` JSON block, which runs no code but is a `<script>` tag in the page) and turned off in `prunelle.config.ts` with `navigation: { viewTransitions: false, prefetch: false }`. `data-pru-keep-scroll="side"` on a scrolling panel keeps its offset across plain page loads and on back/forward, with one small inline script only on pages that use it.

### Cookie policy, `0 KB` JS
`<CookieTable />` lists every cookie the site sets, with its purpose, consent category and lifetime, as the CNIL asks a cookie policy to: prunelle's own, each plugin's, and the app's, read at build time from `ctx.cookies.set(name, value, { category, purpose, maxAge })`. `prunelle check` reports a call whose purpose or lifetime it cannot read.

### Privacy notice and record of processing
`prunelle rgpd --draft` writes the French privacy notice and the RGPD art. 30 record from what each plugin declares it processes and from the app's forms that collect an email or a phone number. Every detail nobody declared is left as `[à compléter : ...]`, and `prunelle check` reports the notice until none is left.

### Several processes, one store
`store: 'data/app.db'` (or a `postgres://` URL) in `prunelle.config.ts` gives every process of the app one database for its rate limits, its cache drops and its `@prunellejs/live` messages: a client gets the same limit whichever process answers, a page `invalidateCache()` drops renders fresh on every process, and a message published on one process reaches the streams of all of them. On a SQLite file, `@prunellejs/auth` and `@prunellejs/jobs` keep their accounts and queues there too unless given their own. Without it, each process keeps them in memory, as before.

### Called from another origin
`cors: { origins: ['https://front.example'] }` in `prunelle.config.ts` lets a front end on another domain call the app's routes: prunelle answers the browser's preflight, adds the CORS headers to every response, and lets those origins through the CSRF check, so they are listed once. Without it, no other origin may call the app.

### Webhooks
`verifyWebhook(request, 'stripe', process.env.STRIPE_WEBHOOK_SECRET)` in a route with `export const csrf = false` returns the body when the Stripe, GitHub or Standard Webhooks signature holds and was made within 5 minutes, and `undefined` otherwise. `prunelle check` stops warning that the route skips the cross-site check once it calls it.

---

## Modular Ecosystem (`PrunellePlugin`)

Core holds the compiler, runtime, router, SSR and build. Every optional capability plugs in cleanly through `prunelle.config.ts`. A stable package breaks only in a minor release, at most one every two weeks; an experimental one may break in any minor until it has been hardened, and `prunelle check` names the experimental plugins an app uses.

| Package | Tier | Purpose | Notes |
| :--- | :--- | :--- | :--- |
| **`prunelle`** | stable | Compiler, linked-list signals, DOM runtime, router, SSR/Suspense, actions, build/compile, `prunelle/test` | 2 runtime deps (`oxc-parser`, `@kaynooo/cli-kit` for the CLI) |
| **`@prunellejs/ui`** | stable | Platform-first headless primitives (forms, overlays, tabs, tables, pagination, avatar, QR code, tooltip, copy button, file drop) + 6 tokenized pure CSS `@layer pru-ui` Grammars (`prunelle`, `editorial`, `workshop`, `console`, `soft`, `orbit`) with per-component route CSS, `prunelle ui-eject`, and keyboard-accessible drag and drop (`@prunellejs/ui/dnd`, 0 B on pages that never drag) | Zero JS recipe engine, zero Tailwind lock-in |
| **`@prunellejs/auth`** | experimental | Argon2id passwords, hashed DB sessions, email verification, magic links, OAuth 2.0 + PKCE (GitHub/Discord/Google), TOTP 2FA + recovery codes, passkeys (WebAuthn), organizations & `auth.guard({ org, role })`, RGPD JSON & ZIP (`Bun.Archive`) export and deletion, inactive accounts deleted after a warning mail, `bun:sqlite` store | Zero external deps |
| **`@prunellejs/jobs`** | experimental | Durable job queues on `bun:sqlite` or Postgres (`createJobs()`), Standard Schema typed handlers, dedup keys, retries/backoff, single-process cron `schedule()`, graceful `onShutdown()` drain, `drainJobs()` test helper | Zero external deps |
| **`@prunellejs/openapi`** | experimental | OpenAPI 3.1 document of the server actions and the API routes that declare a `schema`, from the JSON Schema they already have; off until installed, dev-only unless `production: true`, limited by route prefix or `exclude` | Zero external deps |
| **`@prunellejs/otel`** | experimental | OpenTelemetry traces over OTLP/HTTP JSON: each request a server span, its middleware, load, render and stream phases child spans, W3C `traceparent` continued, batched with a bounded queue | Zero external deps |
| **`@prunellejs/db`** | experimental | `db.sql` tagged templates on Bun.SQL (SQLite or Postgres, the app's `store` by default), plain `.sql` migrations applied once each (`prunelle db migrate`), and a `db/schema.ts` whose personal columns `@prunellejs/auth` exports and erases with the account, purged past their retention | Zero external deps |
| **`@prunellejs/files`** | experimental | File upload storage (`diskFiles`, `s3Files` on Bun's built-in S3 client, `memoryFiles`), magic-byte MIME sniffing, public & expiring signed URLs, RGPD `deleteWhere(prefix)`, path-traversal defense | Zero external deps |
| **`@prunellejs/pwa`** | experimental | Offline service worker caching the build's assets and public pages, never a private one (no JS bundle, a 104 B inline registration), RFC 8291/8292 Web Push (`pwa.push()`, `@prunellejs/pwa/client`), `prunelle pwa-vapid`, manifest installability checks | Zero external deps |
| **`@prunellejs/live`** | experimental | Typed real-time SSE & WebSocket rooms (`.on()` schema-validated handlers switch a room to WebSocket automatically) reaching every process through the app's `store`, microtask-coalesced presence, `useLive()` browser signal hook with typed `send()` | Zero external deps |
| **`@prunellejs/content`** | stable | `Bun.markdown` GFM file (`dir`) & headless CMS (`load`) collections, YAML frontmatter + Standard Schema, lazy `render()`, heading TOC, `paths()` prerender, RSS XML | Zero external deps; code highlighting is a hook you wire to your own Shiki |
| **`@prunellejs/search`** | experimental | First-party per-locale build-time site search, zero-JS `GET /search` page, lazy `CommandPalette` source & `searchSite()` | Zero external deps, 0 B on non-search pages |
| **`@prunellejs/analytics`** | experimental | Server-side audience measurement designed for the CNIL exemption (Plausible/Umami/Matomo/custom), tracking-cookie-free daily hash, consent-aware events & optional Web Vitals; `prunelle check` warns when a no-consent collector is not on the site's own host | Zero external deps, 0 B JS for page views (a prefetched or prerendered page carries one inline beacon) |
| **`@prunellejs/mcp`** | experimental | MCP server over the JSON-only subset of Streamable HTTP (`2025-03-26`: every `POST` answers `application/json`, `GET` answers `405`, no SSE stream) exposing typed `action()` tools with schema compaction, shared schemas, `resources`, output shaping, and `prunelle mcp-footprint` | Zero external deps |
| **`@prunellejs/mail`** | experimental | TSX email components (Outlook & dark mode), `MAIL_URL` (`smtp://`, `smtps://`, `resend://`, `postmark://`) on Bun sockets, `@prunellejs/jobs` retries, dev `/_pru/mail` outbox + template previews | Zero external deps |
| **`@prunellejs/images`** | stable | Build-time responsive AVIF/WebP pipeline (`Bun.Image` native WebP/JPEG/PNG + zero-JS ThumbHash `placeholder="blur"`) + content-hash cache + `<Picture>`, uploads and allowed remote images resized on request, `processImage()` & `createPlaceholder()`, + OG `shareCard()` | Zero npm deps; WebP/JPEG/PNG run natively via `Bun.Image` (`magick` only for AVIF on Linux or `shareCard()` PNGs) |
| **`@prunellejs/icons`** | stable | Virtual `~icons/<set>/<name>` imports + browser-pure `<Icon>`, your `.svg` folders as sets, `prunelle icons-find` search by name, word or typo | Bring your Iconify sets (`@iconify-json/<set>` or `@iconify/json`, optional peer) or your own `.svg` folders |
| **`@prunellejs/seo`** | stable | `titleTemplate`, OpenGraph/Twitter meta, JSON-LD, sitemap and robots.txt | Zero external deps |
| **`@prunellejs/tailwind`** | stable | Tailwind v4 CSS integration (auto-loads `bun-plugin-tailwind`) | Opt-in; you install `bun-plugin-tailwind` (optional peer) |
| **`@prunellejs/spa`** | experimental | Opt-in progressive `spa()` navigation with automatic nested `_layout.tsx` persistence, `useNavigation()`, `beforeNavigate`/`afterNavigate`, `invalidate()`, SPA POST forms, and `[data-persist]` (`<Region>` partial swaps are built into core `prunelle`) | Opt-in |
| **`@prunellejs/upgrade`** | experimental | One-shot `bunx @prunellejs/upgrade` moving an app written for kay v2 onto prunelle (dependencies, config, imports, names, wire names, build and CI files) | Not a plugin: run once, then remove |
| **`@prunellejs/i18n`** | stable | Locale URL rewriting, plurals and typed keys, `Accept-Language` on `/`, right-to-left, localized HTML & `prunelle i18n-check` | Zero external deps |

---

## Examples

- **[`examples/showcase`](examples/showcase)** — Live `@prunellejs/ui` Grammar Switcher (`prunelle` / `editorial` / `workshop` / `console` / `soft` / `orbit` / `bare`), every UI primitive, and guarded `@prunellejs/auth` routes.
- **[`examples/noticeboard`](examples/noticeboard)** — Full-stack real-time app combining `@prunellejs/auth`, `@prunellejs/live` (SSE presence & live push), `@prunellejs/mail`, `@prunellejs/ui`, Standard-Schema `action()`, and `bun:sqlite`.

```sh
cd examples/showcase && bun run dev
cd examples/noticeboard && bun run dev
```

## CLI Commands

```sh
bunx prunelle new my-app [--template minimal|fullstack|blog|app|plugin]  # Scaffold an app (with .mcp.json & prunelle/ts-plugin) or a plugin package
prunelle check [--no-typecheck]             # Validate routes, compiler rules, RGAA/RGPD/RGESN/LCEN compliance, plugin checks & types
prunelle inspect [--json]                   # Inspect routes (cacheable/cache), islands, actions & plugins without bundling
prunelle docs <words...> [--json]           # Search llms.txt across prunelle and installed plugins
prunelle render <url> [-X method] [-i]      # Render a URL in-process via testApp() with no port bound
prunelle mcp [--allow-write]                # Stdio MCP server for coding agents (check, inspect, build_analyze, render, docs, dev_errors)
prunelle dev [--port 3000] [--host [addr]]  # Fast rebuild + island hot swap that keeps signals + live reload + Alt-click jump to TSX in $PRUNELLE_EDITOR/$VISUAL
prunelle build [--analyze] [--max-js 40kb]  # Production build; per-route islands, EcoIndex (a static estimate), fonts & first-load report; fails past --max-js or budget in prunelle.config.ts
prunelle build --static                     # Pure static HTML export (or --auto-prerender for cacheable pages)
prunelle eco --declaration                  # RGESN criteria prunelle can judge, and a draft eco-design declaration page
prunelle rgpd --draft                       # Personal data the app processes, and a draft privacy notice and record of processing
prunelle build --compile [out] [--shared-runtime] [--pgo <file>] [--explain] # Standalone AOT executable or shared-runtime .aot program
prunelle start [--port 3000] [--host [addr]] [--workers n] # Serve the built app or static export, reloading each new build
bunx @prunellejs/upgrade [--no-install]     # Move an app on kay v2 or an older prunelle onto this release (`prunelle upgrade` points here)
prunelle a11y [--draft [dest]]              # Scan with axe-core in Chromium, map findings to RGAA criteria, draft /accessibilite (not an audit)
prunelle ui-eject <grammar> [dest]          # Eject a standalone @prunellejs/ui CSS Grammar
prunelle mcp-footprint                      # Inspect @prunellejs/mcp tool byte & token budgets
prunelle pwa-vapid [--json]                 # Generate a VAPID P-256 key pair for @prunellejs/pwa Web Push
prunelle --completions fish                 # Shell completion script (also bash, zsh)
```

Every command answers `--help`. Exit codes: 0 done, 1 a finding or failure (`prunelle check` found an error), 2 a usage error. `prunelle build` refuses the same mistakes as `prunelle check`, at the same `file:line:col`, and only skips the typecheck; `prunelle check` says when it skipped one and why. A build replaces `dist/` only once every step has passed, so a failed one leaves the last build in place. A running `prunelle start` loads the new build when it lands, with no restart. A stack trace names the `src/` file and line that threw, in `prunelle dev`, `testApp()` and `prunelle start`. `testApp()` builds into a folder of its own, once per test run while the app is unchanged.
