---
title: "@prunellejs/i18n · mail · spa · tailwind · icons"
description: Composable plugins for localization, email delivery, partial Regions and opt-in SPA swaps, Tailwind v4, and inline SVG icon sets.
section: plugins
order: 7
---

Every capability outside the small `prunelle` core is an opt-in package built strictly on `PrunellePlugin` via `definePlugin(...)` — **21 first-party packages** in total (`prunelle` plus 20 `@prunellejs/*` plugins).

## First-party ecosystem (21 packages)

| Package | Role | Guide |
| :--- | :--- | :--- |
| `prunelle` | Core compiler, `.value` signals, DOM runtime, router, SSR, actions, CLI, and `prunelle/test` | [Introduction](/docs/getting-started/introduction) |
| `@prunellejs/ui` | Zero-JS headless primitives, island widgets, and 6 pure CSS `@layer kui` Style Grammars | [UI](/docs/plugins/ui) |
| `@prunellejs/auth` | Argon2id passwords, sessions, OAuth 2.0 + PKCE, TOTP 2FA, passkeys, organizations, RGPD | [Auth](/docs/plugins/auth) |
| `@prunellejs/db` | `db.sql` on Bun.SQL (SQLite or Postgres), `.sql` migrations, personal columns exported, erased and purged | [Database](/docs/plugins/db) |
| `@prunellejs/jobs` | Durable `bun:sqlite` job queues, Standard Schema validation, dedup keys, cron, `drainJobs()` | [Jobs](/docs/plugins/jobs) |
| `@prunellejs/files` | Disk / Bun `S3Client` / memory uploads, magic-byte sniffing, HMAC signed URLs, RGPD erasure | [Files](/docs/plugins/files) |
| `@prunellejs/pwa` | Zero-overhead offline Service Worker, RFC 8291/8292 Web Push, manifest installability checks | [PWA](/docs/plugins/pwa) |
| `@prunellejs/content` | Markdown/YAML file & headless CMS collections, Standard Schema validation, TOC, RSS | [Content](/docs/plugins/content) |
| `@prunellejs/cms` | Dev-only schema-driven CMS at `/_pru/cms` with 0 B production footprint | [CMS](/docs/plugins/cms) |
| `@prunellejs/search` | Build-time per-locale site search, zero-JS `GET /search`, lazy `CommandPalette` source | [Search](/docs/plugins/search) |
| `@prunellejs/openapi` | OpenAPI 3.1 document of the server actions and API routes from the schemas they declare | [OpenAPI](/docs/plugins/openapi) |
| `@prunellejs/otel` | OpenTelemetry traces over OTLP/HTTP: each request and its middleware, load, render and stream phases | [Traces](/docs/production/deploy-and-compile#traces) |
| `@prunellejs/analytics` | CNIL-compliant cookie-free server-side analytics, custom events, optional Web Vitals | [Analytics](/docs/plugins/analytics) |
| `@prunellejs/live` | Typed SSE rooms (`createRooms()`) and reactive `useLive()` browser hooks | [Live](/docs/plugins/live) |
| `@prunellejs/mcp` | MCP server over the JSON-only subset of Streamable HTTP, exposing actions and handlers as AI agent tools | [MCP](/docs/plugins/mcp) |
| `@prunellejs/images` | Build-time AVIF/WebP pipeline, `<Picture>`, and `shareCard()` OpenGraph PNGs | [Images & SEO](/docs/plugins/images-and-seo) |
| `@prunellejs/seo` | Title templates, canonicals, JSON-LD, sitemaps, favicons, self-hosted fonts, web manifest | [Images & SEO](/docs/plugins/images-and-seo) |
| `@prunellejs/i18n` | Prefix-free default locale, `hreflang`, `Intl` helpers, missing-key checks | Below |
| `@prunellejs/mail` | TSX email templates, `MAIL_URL` (SMTP/Resend/Postmark), `@prunellejs/jobs` retries, dev outbox | Below |
| `@prunellejs/icons` | Zero-runtime `~icons/<set>/<name>` inline SVGs and `prunelle icons-find` | Below |
| `@prunellejs/tailwind` | Tailwind CSS v4 integration via `bun-plugin-tailwind` | Below |
| `@prunellejs/spa` | Partial `<Region>` swaps (`regions()`) and opt-in full-page `spa()` with `[data-persist]` | Below |

A plugin of your own is written on the same interface: [Writing a plugin](/docs/production/writing-a-plugin) scaffolds one with `prunelle new --template plugin`, and `prunelle docs` searches its `llms.txt` in any app that installs it.

## Conventions, ordering & shared services

- **Stateless plugins** export a camelCase factory matching the package name: `tailwind()`, `images()`, `i18n()`, `content()`, `cms()`, `search()`, `analytics()`, `seo()`, `pwa()`, `spa()`, `regions()`, `mcp()`.
- **Stateful service plugins** return one object that is both the plugin and the app handle: `plugins: [auth, mail, rooms, jobs, files]` registers what `createAuth()`, `createMailer()`, `createRooms()`, `createJobs()`, and `createFiles()` return.
- **Client-safe barrels**: `@prunellejs/ui` and `@prunellejs/icons` export only browser-safe components; their build plugins live at `@prunellejs/ui/plugin` (`ui()`) and `@prunellejs/icons/plugin` (`icons()`).
- **Declarative ordering**: Plugins declare `enforce: 'pre' | 'post'`, `after: ['...']`, `providesLocals`, and `readsLocals`. Core sorts plugins deterministically (`pre` → normal → `post`, respecting `after`), rejects duplicate plugin names, catches typo'd `after` names, and fails startup if a reader runs before its `providesLocals` provider.
- **Cross-plugin services (`prunelle/config`)**: Plugins interoperate without hard dependencies through typed `serviceKey<T>()` tokens — core exports `I18N_CONFIG_SERVICE`, `CONTENT_IMAGE_RESOLVER_SERVICE`, `CONTENT_COLLECTIONS_SERVICE`, `JOBS_SERVICE`, `CMS_INLINE_ENABLED_SERVICE`, `UI_KUI_LAYER_SERVICE` and `WEB_MANIFEST_SERVICE`. Build plugins can also read `FinalizeBuildContext.assets` in `afterPrerender`, and programmatic hosts/tests can look up server-scoped services via `PrunelleApp.inject(key)` (used by `drainJobs()`). See [Plugin API](/docs/production/plugin-api).

## `@prunellejs/i18n`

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
- Add `data-no-localize` to any `<a>` or `<form>` tag to skip automatic locale prefixing. Only the `href` of an `<a>` and the `action` of a `<form>` are rewritten, with either quote style: `data-href` and external, `//cdn`, hash-only and already-prefixed links stay as written. Text inside `<script>`, `<style>`, comments, `<pre>`, `<code>` and `<textarea>` is never touched.
- Each page has one URL. With the default `prefixDefault: false`, `/en/about` redirects (301) to `/about`; with `prefixDefault: true`, `/about` redirects (302) to `/en/about`. The query is kept, and plugin routes, API routes and missing pages answer where they are.
- With a `site`, every page lists its `hreflang` alternates and an `x-default` one pointing at the default locale.
- `i18n()` throws at startup for an empty `locales`, duplicate or malformed tags, or a `defaultLocale` that is not in `locales`.
- Missing translation keys are reported by both `prunelle check` and `prunelle i18n-check`, and so are plural forms: a form the locale uses but a message lacks (French has `one`, `many` and `other`), a form no language has (an error), and a plain text where the default locale varies by count.

## `@prunellejs/mail`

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
  // Picks smtp://, smtps://, resend://, or postmark:// from MAIL_URL (falls back to RESEND_API_KEY)
  previews: [{ name: 'Welcome', subject: 'Welcome!', render: () => <Welcome name="Ada" url="https://example.com" /> }],
})
```

Send components directly with `await mail.send({ to, subject: 'Welcome!', body: <Welcome name="Ada" url="https://example.com" /> })`. Both `html` and a plain-text fallback are rendered automatically; Outlook MSO wrappers and `@media (prefers-color-scheme: dark)` styling are built into `Email`, `Section`, `Heading`, `Text`, `Button`, `Divider`, `Footer`, and `Link`.

- **Transports (`MAIL_URL`)**: `smtp://[user:pass@]host[:port]` (STARTTLS + `AUTH PLAIN`/`LOGIN` on Bun sockets, zero npm deps; a non-loopback host must offer `STARTTLS`, or the send fails rather than going out in plaintext: opt out with `requireTls: false` or `?tls=opportunistic`, which still never sends the credentials in clear: only `allowInsecureAuth: true` or `?allowInsecureAuth=true` allows plaintext `AUTH`), `smtps://[user:pass@]host[:port]`, `resend://<apiKey>`, and `postmark://<serverToken>`, or pass `smtp()`, `resend()`, `postmark()`, or `transportFromUrl()` explicitly.
- **Sender domain**: with no `from` or `MAIL_FROM`, mail goes out from `noreply@<your site host>`. SMTP announces `ehloHost` in `EHLO` when set, else the domain of the From address, and every `Message-ID` ends with that domain; `localhost` is kept only when neither exists.
- **Retries**: `resend()` retries `429`/`5xx` responses and transient network errors twice, under the mail's id as idempotency key (`retries: 0` disables). `postmark()` documents no idempotency key, so it retries only a `429`, which sent nothing: a `5xx` or a timeout may have sent the mail, and is thrown as a `MailDeliveryUnknownError` rather than risking a second one. That error is never retried: with `@prunellejs/jobs`, `send()` throws it without enqueueing a retry, and a queued mail that raises it is marked `failed` after one attempt, with a log line naming the mail's id, subject and recipients, so check the provider's dashboard before sending it again. A provider's error body is cut to 200 characters in the thrown message, and a malformed `MAIL_URL` is reported without being echoed, since it holds the credentials.
- **Limits**: `smtp()` opens at most `maxConnections` sockets at once (default 4, later sends wait), ends a send after `deadlineMs` (default 60 s) however often the server answers in time, and drops a server whose reply passes 64 KiB. `buildMimeMessage` refuses a line break in an address, the subject or the id; `<Link>` and `<Button>` refuse a `href` with a control character or backslash, a protocol-relative `//host` and any scheme but `http(s)`, `mailto` and `tel`.
- **Providers and transfers (RGPD)**: Resend (Plus Five Five, Inc.) and Postmark (ActiveCampaign) are US processors, so a mail sent through either leaves the EU with the recipient's address and the message. Each offers a Data Processing Addendum with Standard Contractual Clauses and is certified under the EU-U.S. Data Privacy Framework: sign it in the provider's dashboard, list the provider in your privacy notice, and keep personal data out of the mail body where you can. An SMTP server of your own, or one hosted in the EU, avoids the transfer. When `@prunellejs/jobs` is also registered in `prunelle.config.ts`, failed sends enqueue a durable retry job keyed by `mail.id`.
- **Dev outbox & previews**: Register `mail` in `prunelle.config.ts`. `/_pru/mail` (and `/_pru/mail.json`) mount only in `prunelle dev` or tests (`NODE_ENV=test`), listing registered component previews (HTML + plain text) and sent messages in `mail.outbox`. Built servers outside tests never mount preview routes and keep no outbox copy in memory.

## `@prunellejs/icons`

Zero-runtime inline SVGs from any `@iconify-json/*` pack or your own SVG folders. Register `icons()` from `@prunellejs/icons/plugin` in `prunelle.config.ts`, then import icons anywhere, including islands:

```tsx
import { Icon } from '@prunellejs/icons'
import arrowRight from '~icons/tabler/arrow-right'

<Icon icon={arrowRight} class="size-4" />
```

- **Local SVGs**: Place `.svg` files in `src/icons/` and import them as `~icons/local/<name>` (each needs a `viewBox`, or `width` and `height`). Configure extra folders with `icons({ dirs: { brand: 'assets/brand' } })`. `prunelle dev` reloads edited SVGs automatically. A file is inlined as is into every page that imports it, so `prunelle check` warns `[icons/svg-script]` when one holds a `<script>`, an `on*` event attribute or a `javascript:` URL.
- **Accessibility**: `<Icon>` forwards SVG attributes and overrides `width`, `height`, and `viewBox`. Icons with a non-blank `aria-label` or `aria-labelledby` receive `role="img"`; decorative icons receive `aria-hidden="true"`.
- **Compile checks**: Missing icon names or sets fail `prunelle check` and `prunelle build`, suggesting the closest match.
- **Licences**: `prunelle check` warns `[icons/licence]` at the first import of an installed set whose licence asks something of the app or is outside the permissive allowlist: a credit (CC BY, as about 50 Iconify sets are), sharing the app under the same licence (GPL, LGPL, AGPL, CC BY-SA), no commercial use (CC BY-NC), an unrecognized/custom licence, or no licence named at all. Only MIT, Apache-2.0, ISC, BSD, OFL, MPL, CC0 and Unlicense sets, your own folders and `icons({ sets })` pass quietly. Once you have credited or cleared a set, list its prefix in `icons({ credited: ['...'] })` to silence `[icons/licence]` for that set.
- **Discovery (`prunelle icons-find`)**: Search installed Iconify packs and local folders by related word, typo, or prefix (`prunelle icons-find garbage` finds `~icons/tabler/trash`; use `--set <prefix>` and `--limit <n>`). Apps building their own icon picker can import `findIcons` and `relatedWords` from `@prunellejs/icons/search` (keep it server-side: it reads a ~1.7 MB word table).

## `@prunellejs/tailwind`

Opt-in Tailwind CSS v4 integration. `tailwind()` auto-loads `bun-plugin-tailwind` from your project and defaults to `src/app.css`:

```ts
import { tailwind } from '@prunellejs/tailwind'

tailwind({ css: 'src/app.css' })
```

Without `bun-plugin-tailwind`, the build warns and `prunelle check` fails. An installed one that throws while loading, or misses a dependency of its own, fails the build with its error.

## `@prunellejs/spa` (`regions()` & `spa()`)

Plain multi-page navigation (`0 KB` JS, with view transitions and Speculation Rules) is the default. When part of a page needs to swap in place — such as a detail pane, filterable results, or "Load more" — add `regions()` (4.6 KB gzip, on the pages rendering a `<Region>`). Reach for full-page `spa()` (4.1 KB gzip on every page) only when a `[data-persist]` island must stay mounted across routes.

### Partial swaps with `regions()`

`regions()` swaps one `<Region>` of a page and asks the server for that fragment alone (no layouts, no full document). Its client ships **only on routes that render a `<Region>`** and works with or without `spa()`:

```ts
import { regions } from '@prunellejs/spa'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  plugins: [regions()],
})
```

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

- **How it works**: Links with `data-pru-target="pane"` send `x-pru-region: pane`. The server skips layouts and other regions (`ctx.region` lets `load()` skip unneeded work), updates `document.title` via `x-pru-title`, pushes history, restores scroll per entry, runs in a view transition (off under reduced motion and with `navigation: { viewTransitions: false }`), updates `aria-current="page"`, moves focus, sets `aria-busy="true"` after 150 ms, and hydrates any islands in the new HTML. Without JS — or on fetch error — the link falls back to a full page load. So does a swap answered by a newer build than the one the tab loaded, after a deploy: its markup could need stylesheets the tab does not have.
- **Append ("Load more")**: Add `data-pru-append` to append new HTML, remove the clicked link, and replace the history entry.
- **GET & POST forms**: `<form method="get" data-pru-target="results">` swaps on submit (dropping empty fields; a submit button with an empty value clears its name); add `data-pru-live` for debounced live filtering (200 ms, one history entry per typing burst, fields tied by `form="<id>"` included; a form a swap replaced mid-burst sends the one now on the page). `<form method="post" data-pru-target="x">` posts in the background, follows redirects, and swaps region `x`.
- **Sync, prefetch & nesting**: `data-pru-sync="q icon"` keeps external links/inputs synced with current query params; links inside `[data-pru-prefetch]` prefetch on hover/focus; regions can nest (each with its own name) so an inner list appends while an outer search swaps cleanly.
- **Keep what the user is in**: An element with `data-persist="<key>"` inside a swapped region survives the swap, taking the place of the new element of the same key. A search field keeps its focus, caret and whatever was typed while the request ran, so one region can hold a whole filtered view, its search field included. An `<iframe>` keeps its document where the browser has `Element.moveBefore`; key it by the page it shows (`data-persist={'frame-' + id}`) and it reloads only when that page changes. An element whose key the new HTML lacks goes, and a key on two elements of one answer loads the whole page with an error naming it.
- **Clicks during a transition**: While a view transition runs, Chrome sends every click to `<html>`. A click that lands there during a swap skips the rest of the transition and goes to the element under the pointer, so a link clicked right after a swap still works.
- **Refresh from script**: Call `await refreshRegion('side')` from `@prunellejs/spa/regions` after a background mutation to redraw a region at the current URL without touching history or focus.
- **Compile & check safety**: `prunelle check` catches `data-pru-target` pointing to a missing `<Region>`; nested same-name regions and invalid attributes fail compile.

### Full-page `spa()`

Add `spa()` only when an island must stay alive across route changes:

```ts
import { spa } from '@prunellejs/spa'

export default defineConfig({
  plugins: [spa()],
})
```

- **Persistent islands**: Add `data-persist="id"` to keep live DOM and state across navigations.
- **Prefetch & opt-out**: Add `data-pru-prefetch` to prefetch on hover/focus (respects `Save-Data`), or `data-no-spa` for a full page load. A link to a file (a last path segment with an extension other than `.html`) always loads normally, and navigation and prefetch requests send `Accept: text/html`, and prefetch requests also send `Purpose: prefetch`. A prefetch response with an `x-pru-view` header (what `@prunellejs/analytics` sends) makes a navigation from the cached page post its path to that address, so the page is counted though no request was made. `spa()` sets `data-pru-navigating` on `<html>` while a navigation runs past 150 ms, and hover prefetch waits 80 ms of rest with at most 3 in flight.
- **Accessibility, styles & scroll**: Updates `<title>`, `<html lang>`, head stylesheets in cascade order, focus (on the `#hash` target, else `<main>`), a polite `aria-live` announcement of each new title, view transitions (respecting reduced motion), and `data-pru-keep-scroll` panels.
