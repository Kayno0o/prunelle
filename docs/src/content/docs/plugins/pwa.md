---
title: "@prunellejs/pwa"
description: Zero-overhead offline Service Worker, RFC 8291/8292 Web Push with VAPID keygen, and prunelle check manifest installability diagnostics.
section: plugins
order: 13
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/pwa` adds an offline-capable Service Worker, optional Web App Manifest emission, RFC 8291/8292 Web Push notifications, and `prunelle check` manifest installability checks. A page gains no JS bundle: only a 213-byte inline script that registers the worker.

## Setup

Create a `pwa()` instance and register it in `prunelle.config.ts`. Declare `manifest` in `pwa({ manifest })` (`pwa()` orders itself automatically after `@prunellejs/seo` and `@prunellejs/i18n`); `@prunellejs/seo` no longer serves one:

```ts
// src/pwa.ts
import { pwa } from '@prunellejs/pwa'

export const appPwa = pwa({
  pages: ['/', '/about'],
  offlinePage: '/offline',
  strategy: 'network-first',
  manifest: {
    name: 'My App',
    shortName: 'App',
    themeColor: '#111827',
    display: 'standalone',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  },
})
```

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'
import { appPwa } from './src/pwa'

export default defineConfig({
  site: 'https://example.com',
  plugins: [appPwa],
})
```

When `pwa({ manifest })` is set, `@prunellejs/pwa` emits `/manifest.webmanifest`, injects `<link rel="manifest" href="/manifest.webmanifest">` (plus `<meta name="theme-color">` when `themeColor` is given), and publishes `WEB_MANIFEST_SERVICE`. `@prunellejs/seo` no longer serves a manifest (its `manifest` option was removed in 0.12), so `pwa({ manifest })` is the one place to declare it.

## Offline Service Worker

During `afterPrerender`, `@prunellejs/pwa` reads `ctx.assets` (hashed client bundles under `/_pru/*`), your `pages` list, and your offline fallback, then emits the Service Worker (`swPath`, default `'/sw.js'`) via `ctx.emitPublic()` served with `Cache-Control: no-cache`:

- **No JS bundle**: `@prunellejs/pwa` never sets `clientEntry`. It registers the worker with a 213-byte constant inline `<script>` declared in `inlineScripts`, which Prunelle hashes into every page's strict CSP on both server builds and `--static` exports.
- **Deploy cache rotation**: the worker's `CACHE_NAME` hashes client assets, prerendered HTML pages, server bundles, public files, and SW options so even HTML-only deploys on static or SSR apps rotate the cache on activation.
- **Caching strategies (`strategy`)**:
  - The client assets of the build use **cache-first** (their names carry a content hash). Any other `/_pru/*` URL goes to the network, and to the kept cache of the previous build when the network no longer has it. The files of `public/` (fonts, images, icons) are kept the first time they are fetched, not at install, except pages, sidecars and range requests, and only when the response declares a `Content-Length` of 2 MiB or less, so a file the server streams without a length is not kept for offline use. `/_pru/env.js` (the `publicEnv` values, written when the server starts) goes network-first, with the installed copy for offline.
  - Document navigations default to `'network-first'` (falling back to cached pages, then `offlinePage`), or opt into `'stale-while-revalidate'`.
- **Private pages stay off the device**: a response marked `Cache-Control: private` or `no-store` is never stored. Prunelle marks every page that reads the session, a cookie or a header `private`, so a signed-in page is not served from the cache to the next person on a shared device. `pages` therefore only precaches pages that are the same for everyone.
- **`pages` is checked at build**: an entry that no route, prerendered page or public file serves fails the build. Each URL is precached on its own, so a page that fails at install time leaves the rest of the cache in place. A built asset or the offline page that cannot be fetched fails the install instead, and the previous worker stays in charge until the next deploy installs.
  - In `prunelle dev` the worker is a stub that caches nothing and drops the `pru-pwa-*` caches an earlier build left on the origin.
  - On `activate`, the worker deletes stale `pru-pwa-*` caches and calls `clients.claim()`. With `skipWaiting` (the default) it keeps the newest previous cache, so a tab still running the old build can load an island chunk the new deploy removed. With `skipWaiting: false` the new worker waits for those tabs to close and keeps no old cache.
- **Offline fallback (`offlinePage`)**: Defaults to an emitted CSP-safe `/offline.html` page using inline style attributes (no unhashed `<style>` block) and matching the app language (French when `lang` or `@prunellejs/i18n`'s `defaultLocale` starts with `'fr'`, English otherwise; customize HTML with `offlineHtml`). Pass an existing prerendered route like `'/offline'` to use your own page, or `offlinePage: false` to disable it.
- **Safety exclusions**: The generated worker never caches non-`GET` requests, cross-origin requests, `swPath`, `/auth` and `/auth/*`, `/_pru/pwa/*`, any custom `exclude` prefixes, or responses carrying `Cache-Control: private` or `no-store`. A notification click opens its `url` only when it is on the site's own origin, and the home page otherwise.

## Web Push (RFC 8291 & RFC 8292)

`@prunellejs/pwa` implements Web Push encryption (`aes128gcm`, RFC 8291) and ES256 VAPID signing (RFC 8292) directly on Web Crypto with zero external dependencies.

### 1. Generate VAPID keys

Run the bundled CLI subcommand to generate a VAPID key pair (supports `--json` and `--subject mailto:...`):

```bash
prunelle pwa-vapid --subject mailto:ops@example.com
```

Or generate keys programmatically with `generateVapidKeys()` from `@prunellejs/pwa`. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` in the environment (or pass them via `pwa({ push: { publicKey, privateKey, subject } })`).

When VAPID is configured, `@prunellejs/pwa` automatically exposes `GET /_pru/pwa/vapid` (customizable via `push.publicKeyPath`, or `false` to disable) returning `{ publicKey }`. Pass `push: false` to omit Service Worker `push` / `notificationclick` listeners and the VAPID endpoint entirely.

### 2. Subscribe in an island (`@prunellejs/pwa/client`)

`@prunellejs/pwa/client` is a browser-safe subpath with zero server imports. Pages that do not import it ship **0 B** of push client code:

```tsx
import { isPushSupported, subscribePush, unsubscribePush } from '@prunellejs/pwa/client'
import { saveSubscription } from '../actions/push'

export function NotificationToggle() {
  async function enable() {
    if (!isPushSupported()) return
    const subscription = await subscribePush() // Reads public key from /_pru/pwa/vapid automatically
    await saveSubscription(subscription)
  }

  return <button type="button" onClick={enable}>Enable notifications</button>
}
```

When the browser holds a subscription made under another VAPID public key than the server's current one (after a key rotation), `subscribePush()` unsubscribes it and subscribes again, so save the subscription it returns each time. `getPushSubscription()` and `unsubscribePush()` inspect or revoke the current browser subscription.

### 3. Send notifications from the server (`pwa.push()`)

Call `appPwa.push(subscription, payload, opts?)` from any server action, route, or [`@prunellejs/jobs`](/docs/plugins/jobs) worker:

```ts
const result = await appPwa.push(subscription, {
  title: 'Order shipped',
  body: 'Order #42 is on its way.',
  url: '/orders/42',
})

if (result.gone) {
  // Push service returned 404 or 410 — drop the expired subscription
  await deleteSubscription(subscription.endpoint)
}
```

`pwa.push()` validates `subscription.endpoint` before sending (`https:` only, blocking loopback, private, link-local, and non-public special-purpose IPv4/IPv6 ranges against SSRF; pass `allowInsecureEndpoint: true` only in tests), refuses an endpoint whose host name resolves to such an address (and connects to an address it checked, trying the next one when an address does not connect or stays silent past its share of `timeoutMs`, with the certificate verified against the endpoint's name, so a second DNS answer cannot redirect the request), refuses payloads over 3,993 plaintext UTF-8 bytes (the RFC 8030/8291 4,096-byte encrypted body limit) before making a request, never follows a redirect (a `3xx` comes back as `{ ok: false, status }`), gives up after `timeoutMs` (default 10 000 ms), encrypts the payload with RFC 8291 `aes128gcm`, signs the RFC 8292 VAPID `Authorization` header, and returns `{ ok, status, gone }`.

## `prunelle check` manifest installability checks

When `@prunellejs/pwa` is registered, `prunelle check` inspects the app's Web App Manifest — via `WEB_MANIFEST_SERVICE` published by `pwa({ manifest })`, or from `public/manifest.webmanifest` / `public/manifest.json` — and reports installability gaps with actionable fixes:

- **`[pwa/manifest-conflict]`** *(error)*: Both `pwa({ manifest })` and another plugin configured a web manifest.
- **`[pwa/manifest-missing]`**: No web manifest configured in `pwa({ manifest })` or present under `public/`.
- **`[pwa/manifest-name]`**: Missing `name` or `short_name`.
- **`[pwa/manifest-start-url]`**: Missing `start_url`, or one that is not a path of the site (`//host`, `https://other.example`, `javascript:`).
- **`[pwa/manifest-display]`**: Missing or non-installable `display` mode (expects `'standalone'`, `'fullscreen'`, or `'minimal-ui'`).
- **`[pwa/manifest-icons]`**: Missing installable icons (both a 192×192–511×511 and a ≥512×512 raster icon, or a scalable `any` SVG).
- **`[pwa/private-precache]`**: A `pages` or `offlinePage` entry points at a dynamic route that exports neither `prerender = true` nor `cache` (so Prunelle answers `Cache-Control: private` and the service worker will not store it).
