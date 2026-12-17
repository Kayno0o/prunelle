---
title: "@prunellejs/i18n · mail · spa · tailwind · icons"
description: Composable plugins for localization, email delivery, partial Regions and opt-in SPA swaps, Tailwind v4, and inline SVG icon sets.
section: plugins
order: 7
---

Every capability outside the small `prunelle` core is an opt-in package built strictly on `PrunellePlugin` via `definePlugin(...)` — **21 first-party packages** in total (`prunelle` plus 20 `@prunellejs/*` plugins).

## Tiers

A stable package breaks only in a minor release, and prunelle ships at most one minor every two weeks, each breaking change with its line in the release notes. An experimental package may break in any minor until it has been hardened: `prunelle check` names the experimental plugins an app's config uses, once per run, and a package moving to stable is a line in the release notes.

- Stable: `prunelle`, `@prunellejs/ui`, `content`, `seo`, `images`, `i18n`, `tailwind` and `icons`.
- Experimental: `@prunellejs/auth`, `db`, `jobs`, `mail`, `files`, `live`, `otel`, `openapi`, `pwa`, `analytics`, `search`, `spa` and `mcp`.

## First-party ecosystem (21 packages)

| Package | Tier | Role | Guide |
| :--- | :--- | :--- | :--- |
| `prunelle` | stable | Core compiler, `.value` signals, DOM runtime, router, SSR, actions, CLI, and `prunelle/test` | [Introduction](/docs/getting-started/introduction) |
| `@prunellejs/ui` | stable | Zero-JS headless primitives, island widgets, and 6 pure CSS `@layer pru-ui` Style Grammars | [UI](/docs/plugins/ui) |
| `@prunellejs/auth` | experimental | Argon2id passwords, sessions, OAuth 2.0 + PKCE, TOTP 2FA, passkeys, organizations, RGPD | [Auth](/docs/plugins/auth) |
| `@prunellejs/db` | experimental | `db.sql` on Bun.SQL (SQLite or Postgres), `.sql` migrations, personal columns exported, erased and purged | [Database](/docs/plugins/db) |
| `@prunellejs/jobs` | experimental | Durable `bun:sqlite` job queues, Standard Schema validation, dedup keys, cron, `drainJobs()` | [Jobs](/docs/plugins/jobs) |
| `@prunellejs/files` | experimental | Disk / Bun `S3Client` / memory uploads, magic-byte sniffing, HMAC signed URLs, RGPD erasure | [Files](/docs/plugins/files) |
| `@prunellejs/pwa` | experimental | Zero-overhead offline Service Worker, RFC 8291/8292 Web Push, manifest installability checks | [PWA](/docs/plugins/pwa) |
| `@prunellejs/content` | stable | Markdown/YAML file & headless CMS collections, Standard Schema validation, TOC, RSS | [Content](/docs/plugins/content) |
| `@prunellejs/search` | experimental | Build-time per-locale site search, zero-JS `GET /search`, lazy `CommandPalette` source | [Search](/docs/plugins/search) |
| `@prunellejs/openapi` | experimental | OpenAPI 3.1 document of the server actions and API routes from the schemas they declare | [OpenAPI](/docs/plugins/openapi) |
| `@prunellejs/otel` | experimental | OpenTelemetry traces over OTLP/HTTP: each request and its middleware, load, render and stream phases | [Traces](/docs/production/deploy-and-compile#traces) |
| `@prunellejs/analytics` | experimental | CNIL-compliant cookie-free server-side analytics, custom events, optional Web Vitals | [Analytics](/docs/plugins/analytics) |
| `@prunellejs/live` | experimental | Typed SSE rooms (`createRooms()`) and reactive `useLive()` browser hooks | [Live](/docs/plugins/live) |
| `@prunellejs/mcp` | experimental | MCP server over the JSON-only subset of Streamable HTTP, exposing actions and handlers as AI agent tools | [MCP](/docs/plugins/mcp) |
| `@prunellejs/images` | stable | Build-time AVIF/WebP pipeline, `<Picture>`, and `shareCard()` OpenGraph PNGs | [Images & SEO](/docs/plugins/images-and-seo) |
| `@prunellejs/seo` | stable | Title templates, canonicals, JSON-LD, sitemaps | [Images & SEO](/docs/plugins/images-and-seo) |
| `@prunellejs/i18n` | stable | Prefix-free default locale, `hreflang`, `Intl` helpers, missing-key checks | Below |
| `@prunellejs/mail` | experimental | TSX email templates, `MAIL_URL` (SMTP/Resend/Postmark), `@prunellejs/jobs` retries, dev outbox | Below |
| `@prunellejs/icons` | stable | Zero-runtime `~icons/<set>/<name>` inline SVGs and `prunelle icons-find` | Below |
| `@prunellejs/tailwind` | stable | Tailwind CSS v4 integration via `bun-plugin-tailwind` | Below |
| `@prunellejs/spa` | experimental | Opt-in `spa()` navigation with automatic `_layout.tsx` persistence, lifecycle hooks, `invalidate()`, and SPA POST forms | Below |
| `@prunellejs/upgrade` | experimental | One-shot `bunx @prunellejs/upgrade` moving an app written for kay v2 onto Prunelle | [Upgrading from kay](/docs/production/upgrading-from-kay) |

A plugin of your own is written on the same interface: [Writing a plugin](/docs/production/writing-a-plugin) scaffolds one with `prunelle new --template plugin`, and `prunelle docs` searches its `llms.txt` in any app that installs it.

## Conventions, ordering & shared services

- **Stateless plugins** export a camelCase factory matching the package name: `tailwind()`, `images()`, `i18n()`, `content()`, `search()`, `analytics()`, `seo()`, `pwa()`, `spa()`, `mcp()`.
- **Stateful service plugins** return one object that is both the plugin and the app handle: `plugins: [auth, mail, rooms, jobs, files]` registers what `createAuth()`, `createMailer()`, `createRooms()`, `createJobs()`, and `createFiles()` return.
- **Client-safe barrels**: `@prunellejs/ui` and `@prunellejs/icons` export only browser-safe components; their build plugins live at `@prunellejs/ui/plugin` (`ui()`) and `@prunellejs/icons/plugin` (`icons()`).
- **Declarative ordering**: Plugins declare `enforce: 'pre' | 'post'`, `after: ['...']`, `providesLocals`, and `readsLocals`. Core sorts plugins deterministically (`pre` → normal → `post`, respecting `after`), rejects duplicate plugin names, catches typo'd `after` names, and fails startup if a reader runs before its `providesLocals` provider.
- **Cross-plugin services (`prunelle/config`)**: Plugins interoperate without hard dependencies through typed `serviceKey<T>()` tokens — core exports `I18N_CONFIG_SERVICE`, `CONTENT_IMAGE_RESOLVER_SERVICE`, `CONTENT_COLLECTIONS_SERVICE`, `JOBS_SERVICE`, `UI_LAYER_SERVICE` and `WEB_MANIFEST_SERVICE`. Build plugins can also read `FinalizeBuildContext.assets` in `afterPrerender`, and programmatic hosts/tests can look up server-scoped services via `PrunelleApp.inject(key)` (used by `drainJobs()`). See [Plugin API](/docs/production/plugin-api).

## `@prunellejs/i18n`

**Tier: stable.** A breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

Prefix-free default locale with prefixed secondary locales (`/fr/...`), automatic `<html lang>` and internal `<a href="/...">` rewriting, `prerenderPaths` expansion, `hreflang` alternate links, and `Intl` helpers (`localizePath`, `alternateLinks`, `formatDate`, `formatNumber`):

```ts
import { i18n } from '@prunellejs/i18n'

i18n({
  locales: ['en', 'fr'],
  defaultLocale: 'en',
  messages: { en, fr },
})
```

- Every request receives `ctx.locals.locale`, `ctx.locals.t(key, vars?)`, `ctx.locals.localize(path, target?)`, `ctx.locals.switchLocale(locale)` and `ctx.locals.alternates()`.
- A message varies by count when it gives one text per plural form, which `Intl.PluralRules` picks for the locale: `{ one: '{count} note', other: '{count} notes' }` with `t('notes', { count })`. A `zero` form, when given, wins for 0 in any language. `{name}` placeholders take the matching variable, numbers in the locale's format.
- `t()` only accepts a key of the default locale's messages: `prunelle dev`, `build` and `check` write them to `src/prunelle-i18n.d.ts`, which the templates gitignore.
- A visitor landing on `/` is sent (302) to the locale their browser asks for in `Accept-Language`, or to the one they picked on the site, which wins. A language menu links to `ctx.locals.switchLocale('fr')`: it keeps the choice in the essential `pru-locale` cookie, listed by `<CookieTable>`, and shows the same page in that locale. Only `/` is redirected, so a shared link to another page opens as written. `detectLocale: false` turns this off, and a static export (`--static`) has no server to do it.
- Arabic, Hebrew, Persian, Urdu and the other right-to-left locales get `<html dir="rtl">`.
- Add `data-no-localize` to any `<a>`, `<form>`, `<button>`, or `<input>` tag to skip automatic locale prefixing. Only `href` on `<a>`, `action` on `<form>`, and `formaction` on `<button>`/`<input>` are rewritten (double-quoted, single-quoted, or unquoted): `data-href` and external, `//cdn`, hash-only and already-prefixed links stay as written. Text inside `<script>`, `<style>`, comments, `<pre>`, `<code>` and `<textarea>` is never touched. A link or form an island renders in the browser is prefixed as it appears, by a small inline script that only pages with an island that can render a link or a form carry, and, with `@prunellejs/spa` or a `<Region>`, every page once some route has one.
- Each page has one URL. With the default `prefixDefault: false`, `/en/about` redirects (301) to `/about`; with `prefixDefault: true`, `/about` redirects (302) to `/en/about`. The query is kept, and plugin routes (including HTML routes such as `/search`), API routes and missing pages answer where they are in both dev and production. A single-language page exporting `lang` has only its unprefixed URL: `/fr/about` of a page with `lang = 'fr'` redirects (308) to `/about`, the query kept.
- With a `site`, every multilingual page lists its `hreflang` alternates and an `x-default` one pointing at the default locale. A single-language page exporting `export const lang` is not duplicated across locales during prerendering and emits no multi-locale `hreflang` alternates.
- On server action requests (`/_pru/action/...`), the active locale is resolved from a prefixed URL (`/fr/_pru/action/...`), the `x-pru-locale` header, an explicit `_pru_locale` form field, a trusted `Referer`, or the `pru-locale` cookie when `Referer` is stripped (e.g. `Referrer-Policy: no-referrer`).
- `i18n()` throws at startup for an empty `locales`, duplicate or malformed tags, or a `defaultLocale` that is not in `locales`.
- Missing translation keys, orphan keys in non-default locales, and plural issues are reported by both `prunelle check` and `prunelle i18n-check` (which exits non-zero on missing keys or invalid plural forms, and on warnings with `--strict`): a form the locale uses but a message lacks (French has `one`, `many` and `other`), a form no language has (an error), and a plain text where the default locale varies by count.

## `@prunellejs/mail`

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

Write emails as standard Prunelle TSX components (auto-rendering HTML and plain text), send over SMTP/SMTPS/Resend/Postmark from a single `MAIL_URL`, retry durably through `@prunellejs/jobs` when registered, and inspect sent mail plus live template previews in dev at `/_pru/mail` (and `/_pru/mail.json`):

```tsx
// src/mail.ts
import { Button, createMailer, Email, Heading, Section, Text } from '@prunellejs/mail'

export function Welcome({ name, url }: { name: string, url: string }) {
  return (
    <Email preview={`Welcome, ${name}`}>
      <Section>
        <Heading>Welcome, {name}</Heading>
        <Text>Your account is ready.</Text>
        <Button href={url}>Get started</Button>
      </Section>
    </Email>
  )
}

export const mail = createMailer({
  from: 'hello@example.com',
  // Picks smtp://, smtps://, resend://, or postmark:// from MAIL_URL (falls back to RESEND_API_KEY, then POSTMARK_SERVER_TOKEN)
  previews: [{ name: 'Welcome', subject: 'Welcome!', render: () => <Welcome name="Ada" url="https://example.com" /> }],
})
```

Send components directly with `await mail.send({ to, cc?, bcc?, subject: 'Welcome!', body: <Welcome name="Ada" url="https://example.com" />, headers?, attachments? })`. Both `html` and a plain-text fallback are rendered automatically; Outlook MSO wrappers and `@media (prefers-color-scheme: dark)` styling are built into `Email`, `Section`, `Heading`, `Text`, `Button`, `Divider`, `Footer`, and `Link`. `attachments` accepts `{ filename, contentType, content: Uint8Array | string }` across SMTP (`multipart/mixed`), Resend, and Postmark, and `bcc` recipients are added to SMTP `RCPT TO` envelopes without emitting a `Bcc:` MIME header.

- **Transports (`MAIL_URL`)**: `smtp://[user:pass@]host[:port]` (STARTTLS + `AUTH PLAIN`/`LOGIN` on Bun sockets, zero npm deps; a non-loopback host must offer `STARTTLS`, or the send fails rather than going out in plaintext: opt out with `requireTls: false` or `?tls=opportunistic`, which still never sends the credentials in clear: only `allowInsecureAuth: true` or `?allowInsecureAuth=true` allows plaintext `AUTH`), `smtps://[user:pass@]host[:port]`, `resend://<apiKey>`, and `postmark://<serverToken>`, or pass `smtp()`, `resend()`, `postmark()`, or `transportFromUrl()` explicitly. Without `MAIL_URL`, `createMailer()` falls back to `RESEND_API_KEY` and then `POSTMARK_SERVER_TOKEN`.
- **Sender domain**: with no `from` or `MAIL_FROM`, mail goes out from `noreply@<your site host>`. SMTP announces `ehloHost` in `EHLO` when set, else the domain of the From address, and every `Message-ID` ends with that domain; `localhost` is kept only when neither exists.
- **Retries**: with `@prunellejs/jobs` registered, the job queue holds every retry: `send()` tries once inline, and a failure enqueues the mail, whose `retries.attempts` attempts (default 3) try once each, with the job's backoff doing the waiting, so a failing mail is tried at most 1 + `attempts` times and no worker sleeps inside a transport. Without jobs, `resend()` keeps a small inline retry: it retries `429`/`5xx` responses and transient network errors twice, under the mail's id as idempotency key (`retries: 0` disables). A transport of your own receives `{ retry: false }` as the second argument of `send()` when the queue retries, and should try once. `postmark()` documents no idempotency key, so it retries only a `429`, which sent nothing: a `5xx` or a timeout may have sent the mail, and is thrown as a `MailDeliveryUnknownError` rather than risking a second one. `smtp()` likewise throws `MailDeliveryUnknownError` if the connection drops or times out after writing the `DATA` terminator while waiting for `250`. Permanent rejections — HTTP `4xx` responses other than `408`/`429` and SMTP `5xx` replies — throw `MailDeliveryError` with `retryable: false`. Neither `MailDeliveryUnknownError` nor any `retryable: false` error is retried: with `@prunellejs/jobs`, `send()` throws it without enqueueing a retry, and a queued mail that raises it is marked `failed` after one attempt. A provider's error body is cut to 200 characters in the thrown message, and a malformed `MAIL_URL` is reported without being echoed, since it holds the credentials.
- **Limits & connection reuse**: `smtp()` reuses open TCP/TLS connections across mails via `RSET` for up to `idleTimeoutMs` (default 30 s; `0` or `?idleTimeoutMs=0` closes after every mail), reconnecting once if the server closed an idle socket before `MAIL FROM`, and sending `QUIT` on idle expiry, `transport.close()`, or server shutdown. It keeps at most `maxConnections` sockets open at once (default 4, later sends wait), ends a send after `deadlineMs` (default 60 s) however often the server answers in time, and drops a server whose reply passes 64 KiB. `buildMimeMessage` refuses a line break in an address, the subject or the id; `<Link>` and `<Button>` refuse a `href` with a control character or backslash, a protocol-relative `//host` and any scheme but `http(s)`, `mailto` and `tel`.
- **Providers and transfers (RGPD)**: Resend (Plus Five Five, Inc.) and Postmark (ActiveCampaign) are US processors, so a mail sent through either leaves the EU with the recipient's address and the message. Each offers a Data Processing Addendum with Standard Contractual Clauses and is certified under the EU-U.S. Data Privacy Framework: sign it in the provider's dashboard, list the provider in your privacy notice, and keep personal data out of the mail body where you can. An SMTP server of your own, or one hosted in the EU, avoids the transfer. When `@prunellejs/jobs` is also registered in `prunelle.config.ts`, failed sends enqueue a durable retry job keyed by `mail.id`.
- **Dev outbox & previews**: Register `mail` in `prunelle.config.ts`. `/_pru/mail` (and `/_pru/mail.json`) mount only in `prunelle dev` or tests (`NODE_ENV=test`), listing registered component previews (HTML + plain text) and sent messages in `mail.outbox`. Built servers outside tests never mount preview routes and keep no outbox copy in memory.

## `@prunellejs/icons`

**Tier: stable.** A breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

Zero-runtime inline SVGs from any `@iconify-json/*` pack or your own SVG folders. Register `icons()` from `@prunellejs/icons/plugin` in `prunelle.config.ts`, then import icons anywhere, including islands:

```tsx
import { Icon } from '@prunellejs/icons'
import arrowRight from '~icons/tabler/arrow-right'

<Icon icon={arrowRight} class="size-4" />
```

- **Local SVGs**: Place `.svg` files in `src/icons/` and import them as `~icons/local/<name>` (each needs a `viewBox`, or `width` and `height`). Configure extra folders with `icons({ dirs: { brand: 'assets/brand' } })`. `prunelle dev` reloads edited SVGs automatically. Internal `id` and `url(#...)` / `href="#..."` / `xlink:href="#..."` references are deterministically scoped per icon so two inlined SVGs never collide; `<script>`, `<foreignObject>`, `<style>` (which breaks strict CSP), `on*` event attributes, and `javascript:`/`vbscript:`/`data:text/html` URLs are rejected by `prunelle check` and `prunelle build`.
- **Accessibility**: `<Icon>` forwards SVG attributes and overrides `width`, `height`, and `viewBox` (reactively in islands too). Icons with a non-blank `aria-label` or `aria-labelledby` receive `role="img"`; decorative icons receive `aria-hidden="true"`.
- **Compile checks**: Missing icon names or sets fail `prunelle check` and `prunelle build`, suggesting the closest match.
- **Licences**: `prunelle check` warns `[icons/licence]` at the first import of an installed set whose licence asks something of the app or is outside the permissive allowlist: a credit (CC BY, as about 50 Iconify sets are), sharing the app under the same licence (GPL, LGPL, AGPL, CC BY-SA), no commercial use (CC BY-NC), an unrecognized/custom licence, or no licence named at all. Only MIT, Apache-2.0, ISC, BSD, OFL, MPL, CC0 and Unlicense sets, your own folders and `icons({ sets })` pass quietly. Once you have credited or cleared a set, list its prefix in `icons({ credited: ['...'] })` to silence `[icons/licence]` for that set.
- **Discovery (`prunelle icons-find`)**: Search installed Iconify packs and local folders by name, word, typo, or prefix (`prunelle icons-find trahs` finds `~icons/tabler/trash`; use `--set <prefix>` and `--limit <n>`). It matches the words of icon names, not synonyms: `garbage` does not find `trash`. Apps building their own icon picker can import `findIcons` from `@prunellejs/icons/search`.

## `@prunellejs/tailwind`

**Tier: stable.** A breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

Opt-in Tailwind CSS v4 integration. `tailwind()` auto-loads `bun-plugin-tailwind` from your project, defaults to `src/app.css`, and sets `affectsClientCss: true` so `prunelle dev` rebuilds CSS whenever static `.tsx`/`.ts` files change:

```ts
import { tailwind } from '@prunellejs/tailwind'

tailwind({ css: 'src/app.css' })
```

Without `bun-plugin-tailwind` or when the `css` entry file does not exist, both the build and `prunelle check` fail with the same message. An installed `bun-plugin-tailwind` that throws while loading, or misses a dependency of its own, fails the build with its error.

## Core `<Region>` & `@prunellejs/spa`

Plain multi-page navigation (`0 KB` JS, with view transitions and Speculation Rules) is the default. When part of a page needs to swap in place — such as a detail pane, filterable results, or "Load more" — use core `<Region>` from `prunelle` (built in, no plugin required; its client ships only on routes rendering a `<Region>`). Add opt-in `spa()` from `@prunellejs/spa` when nested `_layout.tsx` shells, interactive app chrome, or `[data-persist]` elements should stay mounted across route changes.

### Partial swaps with `<Region>` (built-in)

`<Region>` swaps one fragment of a page and asks the server for that fragment alone (no layouts, no full document). Its client ships **only on routes that render a `<Region>`** and works with or without `spa()` — no plugin registration needed:

```tsx
import { Region } from 'prunelle'

export default function Icons({ data }) {
  return (
    <main>
      <Region name="results">
        {data.items.map(i => <a key={i} href={`?icon=${i}`} data-pru-target="pane">{i}</a>)}
      </Region>
      <Region name="pane" aria-label="Icon detail">
        <h2>{data.icon}</h2>
      </Region>
    </main>
  )
}
```

- **How it works**: Links with `data-pru-target="pane"` send `x-pru-region: pane`. The server skips layouts and other regions (`ctx.region` lets `load()` skip unneeded work), updates `document.title` via `x-pru-title` and the tab icon via `x-pru-icon`, gives the region element the new page's own attributes (`class`, `data-*`, `aria-*`) via `x-pru-attrs`, pushes history, restores scroll per entry, runs in a view transition (off under reduced motion and with `navigation: { viewTransitions: false }`), updates `aria-current="page"`, moves focus, sets `aria-busy="true"` after 150 ms, and hydrates any islands in the new HTML (lazily loading the island runtime if the initial page had no islands). Without JS — or on fetch error — the link falls back to a full page load. So does a swap answered by a newer build than the one the tab loaded, after a deploy: its markup could need stylesheets the tab does not have.
- **Append ("Load more")**: Add `data-pru-append` to append new HTML, remove the clicked link, and replace the history entry.
- **GET & POST forms**: `<form method="get" data-pru-target="results">` swaps on submit (dropping empty fields; a submit button with an empty value clears its name); add `data-pru-live` for debounced live filtering (200 ms, one history entry per typing burst, fields tied by `form="<id>"` included; a form a swap replaced mid-burst sends the one now on the page). `<form method="post" data-pru-target="x">` posts in the background, follows redirects, and swaps 4xx (e.g. `400`/`422`) validation HTML in place without losing form errors.
- **Sync, prefetch & nesting**: `data-pru-sync="q icon"` keeps external links/inputs synced with current query params; links inside `[data-pru-prefetch]` prefetch on hover/focus; regions can nest (each with its own name) so an inner list appends while an outer search swaps cleanly.
- **Keep what the user is in**: An element with `data-persist="<key>"` inside a swapped region survives the swap, taking the place of the new element of the same key. A search field keeps its focus, caret and whatever was typed while the request ran, so one region can hold a whole filtered view, its search field included. An `<iframe>` keeps its document where the browser has `Element.moveBefore`; key it by the page it shows (`data-persist={'frame-' + id}`) and it reloads only when that page changes. An element whose key the new HTML lacks goes, and a key on two elements of one answer loads the whole page with an error naming it.
- **Clicks during a transition**: While a view transition runs, Chrome sends every click to `<html>`. A click that lands there during a swap skips the rest of the transition and goes to the element under the pointer, so a link clicked right after a swap still works.
- **Refresh from script**: Call `await refreshRegion('side')` from `prunelle` after a background mutation to redraw a region at the current URL without touching history or focus.
- **Compile & check safety**: `prunelle check` catches `data-pru-target` pointing to a missing `<Region>` using the parsed JSX AST; nested same-name regions and invalid attributes fail compile.

### Full-page `spa()`

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

Add `spa()` when nested `_layout.tsx` shells or islands should stay mounted across route changes:

```ts
import { spa } from '@prunellejs/spa'

export default defineConfig({
  plugins: [spa()],
})
```

- **Automatic nested `_layout.tsx` persistence**: Shared outer layouts stay mounted automatically across GET navigations and `invalidate()` without needing `data-persist` — only the deepest shared layout outlet swaps in place, keeping shell islands, DOM state, and focused search inputs alive while syncing `aria-current="page"` on preserved `<nav>` links. Layouts under dynamic segments (`routes/orgs/[org]/_layout.tsx`) stay mounted while `org` matches and re-render cleanly when `org` changes. On non-cached routes, pure `children`-only outer layouts are skipped on the server once matched (`x-pru-spa-layouts` / `Vary: x-pru-spa-layouts`). Add `data-persist="id"` when a specific island, iframe, or input must also survive full-body swaps via `Element.moveBefore`.
- **Reactive navigation, lifecycle hooks & refresh**: Import `useNavigation()`, `navigate(url, options?)`, `invalidate(options?)`, `beforeNavigate(fn)`, `afterNavigate(fn)`, and `prefetch(url)` from `@prunellejs/spa/client`. `useNavigation()` returns `{ url, pathname, search, hash, params, navigating, to }` as `ReadonlySignal`s (tree-shaken to 0 B on pages that do not import it), keeping persistent islands in sync with route changes, route params, and pending destinations without wiring `pru:navigate` listeners by hand. `beforeNavigate()` can cancel links, forms, or `popstate` (sync `false`, `nav.cancel()`, or async `Promise<boolean>`), `afterNavigate()` runs after each commit, and both auto-dispose when registered inside an island. `invalidate()` re-fetches fresh server `load()` data in place without pushing history or resetting scroll (`invalidate({ all: true })` re-renders outer layouts too). Server-seeded shared module state re-applies automatically after each swap.
- **Forms, prefetch & opt-out**: Add `data-pru-prefetch` to prefetch on hover/focus (respects `Save-Data`), or `data-no-spa` for a full page load. Same-origin `<form method="get">` navigates via SPA keeping shared layouts alive (GET forms with a file input stay native), and same-origin `<form method="post">` submits via `fetch`, follows `303` redirects or swaps `4xx` validation HTML in place, and refreshes the whole body so outer-layout auth/session changes appear immediately while keeping `[data-persist]` elements alive. Forms with `data-pru-target`, `data-no-spa`, a non-`_self` `target`, or a handled `onSubmit` are left alone. `@prunellejs/auth` hands its OAuth and one-time link endpoints to spa, which leaves them to the browser; `spa({ skipPaths })` adds the prefixes of your own. A link to a file (a last path segment with an extension other than `.html`) always loads normally, and navigation and prefetch requests send `Accept: text/html`, and prefetch requests also send `Purpose: prefetch`. A prefetch response with an `x-pru-view` header (what `@prunellejs/analytics` sends) makes a navigation from the cached page post its path to that address, so the page is counted though no request was made. `spa()` sets `data-pru-navigating` on `<html>` while a navigation runs past 150 ms, and hover prefetch waits 80 ms of rest with at most 3 in flight.
- **Accessibility, styles & scroll**: Updates `<title>`, the tab icons (`icon`, `apple-touch-icon`, `mask-icon`), `<html lang>`, head stylesheets in cascade order, focus (on the `#hash` target, else `<main>`, unless focus is inside a preserved field), a polite `aria-live` announcement of each new title, view transitions (respecting reduced motion), and `data-pru-keep-scroll` panels.
