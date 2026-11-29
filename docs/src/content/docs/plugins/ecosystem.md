---
title: "@prunellejs/i18n · mail · spa · tailwind · icons"
description: Composable plugins for localization, email delivery, partial Regions and opt-in SPA swaps, Tailwind v4, and inline SVG icon sets.
section: plugins
order: 7
---

Every remaining capability is an opt-in package built strictly on `PrunellePlugin` via `definePlugin(...)`.

## Conventions & ordering

- **Stateless plugins** export a camelCase factory matching the package name: `tailwind()`, `images()`, `i18n()`, `content()`, `cms()`, `search()`, `analytics()`, `seo()`, `spa()`, `regions()`, `mcp()`.
- **Stateful service plugins** return one object that is both the plugin and the app handle: `plugins: [auth, mail, rooms]` registers what `createAuth()`, `createMailer()`, and `createRooms()` return.
- **Client-safe barrels**: `@prunellejs/ui` and `@prunellejs/icons` export only browser-safe components; their build plugins live at `@prunellejs/ui/plugin` (`ui()`) and `@prunellejs/icons/plugin` (`icons()`).
- **Declarative ordering**: Plugins declare `enforce: 'pre' | 'post'`, `after: ['...']`, `providesLocals`, and `readsLocals`. Core sorts plugins deterministically (`pre` → normal → `post`, respecting `after`), rejects duplicate plugin names, catches typo'd `after` names, and fails startup if a reader runs before its `providesLocals` provider.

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

- Every request receives `ctx.locals.locale`, `ctx.locals.t(key)`, `ctx.locals.localize(path, target?)`, and `ctx.locals.alternates()`.
- Add `data-no-localize` to any `<a>` tag to skip automatic locale prefixing.
- Missing translation keys are reported by both `prunelle check` and `prunelle i18n-check`.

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

- **Transports (`MAIL_URL`)**: `smtp://[user:pass@]host[:port]` (STARTTLS + `AUTH PLAIN`/`LOGIN` on Bun sockets, zero npm deps; non-loopback SMTP refuses plaintext `AUTH` if `STARTTLS` is unavailable unless you explicitly opt in with `allowInsecureAuth: true` or `?allowInsecureAuth=true`), `smtps://[user:pass@]host[:port]`, `resend://<apiKey>`, and `postmark://<serverToken>`, or pass `smtp()`, `resend()`, `postmark()`, or `transportFromUrl()` explicitly.
- **Retries**: `resend()` and `postmark()` retry `429`/`5xx` responses twice (`retries: 0` disables). When `@prunellejs/jobs` is also registered in `prunelle.config.ts`, failed sends enqueue a durable retry job keyed by `mail.id`.
- **Dev outbox & previews**: Register `mail` in `prunelle.config.ts`. `/_pru/mail` (and `/_pru/mail.json`) mount only in `prunelle dev` or tests (`NODE_ENV=test`), listing registered component previews (HTML + plain text) and sent messages in `mail.outbox`. Built servers outside tests never mount preview routes and keep no outbox copy in memory.

## `@prunellejs/icons`

Zero-runtime inline SVGs from any `@iconify-json/*` pack or your own SVG folders. Register `icons()` from `@prunellejs/icons/plugin` in `prunelle.config.ts`, then import icons anywhere, including islands:

```tsx
import { Icon } from '@prunellejs/icons'
import arrowRight from '~icons/tabler/arrow-right'

<Icon icon={arrowRight} class="size-4" />
```

- **Local SVGs**: Place `.svg` files in `src/icons/` and import them as `~icons/local/<name>` (each needs a `viewBox`, or `width` and `height`). Configure extra folders with `icons({ dirs: { brand: 'assets/brand' } })`. `prunelle dev` reloads edited SVGs automatically.
- **Accessibility**: `<Icon>` forwards SVG attributes and overrides `width`, `height`, and `viewBox`. Icons with a non-blank `aria-label` or `aria-labelledby` receive `role="img"`; decorative icons receive `aria-hidden="true"`.
- **Compile checks**: Missing icon names or sets fail `prunelle check` and `prunelle build`, suggesting the closest match.
- **Discovery (`prunelle icons-find`)**: Search installed Iconify packs and local folders by related word, typo, or prefix (`prunelle icons-find garbage` finds `~icons/tabler/trash`; use `--set <prefix>` and `--limit <n>`). Apps building their own icon picker can import `findIcons` and `relatedWords` from `@prunellejs/icons/search` (keep it server-side: it reads a ~1.7 MB word table).

## `@prunellejs/tailwind`

Opt-in Tailwind CSS v4 integration. `tailwind()` auto-loads `bun-plugin-tailwind` from your project and defaults to `src/app.css`:

```ts
import { tailwind } from '@prunellejs/tailwind'

tailwind({ css: 'src/app.css' })
```

## `@prunellejs/spa` (`regions()` & `spa()`)

Plain multi-page navigation (`0 KB` JS, with view transitions and Speculation Rules) is the default. When part of a page needs to swap in place — such as a detail pane, filterable results, or "Load more" — add `regions()`. Reach for full-page `spa()` only when a `[data-persist]` island must stay mounted across routes.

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

- **How it works**: Links with `data-pru-target="pane"` send `x-pru-region: pane`. The server skips layouts and other regions (`ctx.region` lets `load()` skip unneeded work), updates `document.title` via `x-pru-title`, pushes history, restores scroll per entry, runs in a view transition (off under reduced motion), updates `aria-current="page"`, moves focus, sets `aria-busy="true"` after 150 ms, and hydrates any islands in the new HTML. Without JS — or on fetch error — the link falls back to a full page load.
- **Append ("Load more")**: Add `data-pru-append` to append new HTML, remove the clicked link, and replace the history entry.
- **GET & POST forms**: `<form method="get" data-pru-target="results">` swaps on submit (dropping empty fields); add `data-pru-live` for debounced live filtering (200 ms, one history entry per typing burst). `<form method="post" data-pru-target="x">` posts in the background, follows redirects, and swaps region `x`.
- **Sync, prefetch & nesting**: `data-pru-sync="q icon"` keeps external links/inputs synced with current query params; links inside `[data-pru-prefetch]` prefetch on hover/focus; regions can nest (each with its own name) so an inner list appends while an outer search swaps cleanly.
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
- **Prefetch & opt-out**: Add `data-pru-prefetch` to prefetch on hover/focus (respects `Save-Data`), or `data-no-spa` for a full page load.
- **Accessibility, styles & scroll**: Updates `<title>`, `<html lang>`, head stylesheets in cascade order, focus, polite `aria-live` announcements, view transitions (respecting reduced motion), and `data-pru-keep-scroll` panels.
