---
title: "@prunellejs/pwa"
description: Zero-overhead offline Service Worker, RFC 8291/8292 Web Push with VAPID keygen, and prunelle check manifest installability diagnostics.
section: plugins
order: 13
---

`@prunellejs/pwa` adds an offline-capable Service Worker, RFC 8291/8292 Web Push notifications, and `prunelle check` manifest installability checks — while shipping **0 B of external JavaScript** on first visit.

## Setup

Create a `pwa()` instance and register it in `prunelle.config.ts`. It orders itself automatically after `@prunellejs/seo` so it can read the generated web manifest:

```ts
// src/pwa.ts
import { pwa } from '@prunellejs/pwa'

export const appPwa = pwa({
  pages: ['/', '/about'],
  offlinePage: '/offline',
  strategy: 'network-first',
})
```

```ts
// prunelle.config.ts
import { seo } from '@prunellejs/seo'
import { defineConfig } from 'prunelle/config'
import { appPwa } from './src/pwa'

export default defineConfig({
  site: 'https://example.com',
  plugins: [
    seo({
      name: 'My App',
      manifest: {
        name: 'My App',
        shortName: 'App',
        display: 'standalone',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
    }),
    appPwa,
  ],
})
```

## Offline Service Worker & zero first-visit JS overhead

During `afterPrerender`, `@prunellejs/pwa` reads `ctx.assets` (hashed client bundles under `/_pru/*`), your `pages` list, and your offline fallback, then emits the Service Worker (`swPath`, default `'/sw.js'`) via `ctx.emitPublic()` served with `Cache-Control: no-cache`:

- **0 B external JS on first visit**: `@prunellejs/pwa` never sets `clientEntry`. Instead, it registers the worker with a tiny constant inline `<script>` declared in `inlineScripts`, which Prunelle automatically hashes into every page's strict CSP on both server builds and `--static` exports.
- **Caching strategies (`strategy`)**:
  - Hashed `/_pru/*` assets use **cache-first** (immutable content hashes).
  - Document navigations default to `'network-first'` (falling back to cached pages, then `offlinePage`), or opt into `'stale-while-revalidate'`.
  - On `activate`, the worker deletes stale `pru-pwa-*` caches and calls `clients.claim()`.
- **Offline fallback (`offlinePage`)**: Defaults to an emitted `/offline.html` page (customize HTML with `offlineHtml`). Pass an existing prerendered route like `'/offline'` to use your own page, or `offlinePage: false` to disable it.
- **Safety exclusions**: The generated worker never caches non-`GET` requests, cross-origin requests, `swPath`, `/auth` and `/auth/*`, `/_pru/pwa/*`, any custom `exclude` prefixes, or responses carrying `Cache-Control: no-store`.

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

`getPushSubscription()` and `unsubscribePush()` inspect or revoke the current browser subscription.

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

`pwa.push()` validates `subscription.endpoint` before sending (`https:` only, blocking loopback, private, link-local, and non-public special-purpose IPv4/IPv6 ranges against SSRF; pass `allowInsecureEndpoint: true` only in tests), refuses payloads over 3,993 plaintext UTF-8 bytes (the RFC 8030/8291 4,096-byte encrypted body limit) before making a request, encrypts the payload with RFC 8291 `aes128gcm`, signs the RFC 8292 VAPID `Authorization` header, and returns `{ ok, status, gone }`.

## `prunelle check` manifest installability checks

When `@prunellejs/pwa` is registered, `prunelle check` inspects the app's Web App Manifest — either via `WEB_MANIFEST_SERVICE` published by [`@prunellejs/seo`](/docs/plugins/images-and-seo) or from `public/manifest.webmanifest` / `public/manifest.json` — and warns with actionable fixes on installability gaps:

- **`[pwa/manifest-missing]`**: No web manifest emitted by `@prunellejs/seo` or present under `public/`.
- **`[pwa/manifest-name]`**: Missing `name` or `short_name`.
- **`[pwa/manifest-start-url]`**: Missing or invalid `start_url`.
- **`[pwa/manifest-display]`**: Missing or non-installable `display` mode (expects `'standalone'`, `'fullscreen'`, or `'minimal-ui'`).
- **`[pwa/manifest-icons]`**: Missing installable icons (192×192 and 512×512 PNG or scalable SVG).
