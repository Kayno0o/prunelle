---
title: Configuration & Security
description: prunelle.config.ts options, strict SHA-256 hashed CSP, HSTS, proxy trust, route caching, cookies, health checks, and typed env vars.
section: core
order: 6
---

Configure your app once in `prunelle.config.ts` with `defineConfig()` from `prunelle/config`:

```ts
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  lang: 'en',
  port: 3000,
  trustProxy: true,
  maxRequestBodySize: 2 * 1024 * 1024,
  streamTimeout: 15_000,
  onError({ error, request, source, requestId }) {
    console.error(`[${source}] [${requestId ?? '-'}] ${request.method} ${request.url}`, error)
  },
  plugins: [],
})
```

## `prunelle.config.ts` options

Any unknown key fails `prunelle check`, `prunelle dev`, and `prunelle build`, naming the closest valid option (`outDirr` suggests `outDir`).

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `site` | `undefined` | Public origin (e.g. `'https://example.com'`), inherited by `@prunellejs/seo`, `@prunellejs/i18n`, `@prunellejs/content`, `@prunellejs/images`, and `@prunellejs/auth`. |
| `lang` | `'en'` | Default `<html lang="...">` attribute (a route written in another language exports its own `lang`), and the language of `@prunellejs/ui`'s built-in labels (French for `'fr'` or `'fr-*'`, English otherwise). With no `lang` and no `@prunellejs/i18n`, `prunelle check` warns `rgaa/document-lang`. |
| `port` | `3000` | Default port for `prunelle start` (overridden by `PORT` or `--port`). |
| `routesDir` | `'src/routes'` | Directory scanned for file-based routes. |
| `outDir` | `'dist'` | Build output directory. |
| `publicDir` | `'public'` | Static files served at `/` with ETag and `304`. |
| `assetPrefix` | `'/_pru'` | URL prefix for immutable hashed build assets. |
| `security` | Enabled | Security headers config, or `false` to disable all of them. |
| `trustedOrigins` | `undefined` | Extra origins allowed by CSRF checks (e.g. `['https://app.example.com']`). |
| `cors` | `undefined` | Origins whose scripts may call the app, answered with CORS headers and their preflight: see [Cross-origin requests](#cross-origin-requests-cors). |
| `trustProxy` | `false` | Reverse proxies in front of Prunelle: `true` for 1 hop, or `N` hops (e.g. `2` for CDN + nginx). |
| `maxRequestBodySize` | `1048576` (1 MiB) | Maximum request body size before returning `413 Payload Too Large`; an action can set its own with `maxBodySize` (see [Server Actions](/docs/core/server-actions)). |
| `publicEnv` | none | `PUBLIC_*` variables islands read with their value at server start instead of at build (see [Automatic Islands](/docs/core/automatic-islands)). || `navigation` | `{ viewTransitions: true, prefetch: 'conservative', prerender: false }` | Zero-JS cross-document view transitions and Speculation Rules: see [Page changes](/docs/core/routing-and-layouts#page-changes). |
| `routeCache` | `{ maxEntries: 500, maxBytes: 33554432 }` | Bounded in-memory LRU cache for routes exporting `cache` (`false` to disable). |
| `store` | `undefined` | The store every process of the app shares: a SQLite file (`'data/app.db'`, relative to the app root) or a `postgres://` URL. Rate limits then count across processes and `@prunellejs/live` messages reach every one. See [Several processes, one store](/docs/production/deploy-and-compile#several-processes-one-store). |
| `redirects` | `undefined` | HTTP redirects by source path: `{ '/old': '/new', '/promo': { to: '/sale', status: 302 } }` (default `301`; `GET` and `HEAD`; the request's query is kept). A source without a leading `/`, an empty target, a status other than 301, 302, 307 or 308, a redirect to itself and two redirects to each other fail the config load. Needs no `site`; a `--static` export writes the exact paths to `dist/_redirects`, expanded across the `@prunellejs/i18n` locales, followed by the rules of your own `public/_redirects`. |
| `favicon` | `undefined` | A favicon file, or a list of them (an app file or a package file): emitted at the site root with a `<link rel="icon">` each. |
| `fonts` | `undefined` | Self-hosted fonts: `[{ family, src, weight?, style?, display?, unicodeRange?, preload? }]`, hashed and served immutable with an `@font-face` stylesheet and a preload for each `.woff2` (`prunelle check` warns past 2). |
| `autoPrerender` | `false` | Automatically prerender static pages that read nothing from the request or clock. |
| `budget` | `undefined` | Page weight caps that fail `prunelle build` on a route over them: `{ js?: '40kb', firstLoad?: '500kb' }`, in bytes or KB. `js` caps gzipped eager JS (`--max-js` overrides it for one run), `firstLoad` the brotli bytes of a first visit. See [Eco-design & RGESN](/docs/production/eco-design). |
| `consent` | `undefined` | CNIL/RGPD consent categories, cookie name (`'pru_consent'`), retention (`180` days), `POST` endpoint (`'/_pru/consent'`), and policy `version` (changing it asks every visitor again). |
| `compliance` | `undefined` | French web law check overrides (`{ ignore?, publicBody?, legalNotice?, privacyNotice? }`). See [Compliance & Consent](/docs/core/compliance-and-consent). |
| `streamTimeout` | `30000` | Milliseconds a `<Suspense>` boundary may wait before failing. |
| `compress` | `true` (prod) / `false` (dev) | Serves precompressed `.br`/`.gz` sidecars and compresses dynamic or streamed responses on the fly (zstd, gzip). |
| `healthCheck` | `undefined` | Check function or named map evaluated on `GET /_pru/health` (`503` on failure). The answer is cached for 5 s, each check times out after 5 s, and a failing check shows `check failed` (the error goes to stderr; `prunelle dev` shows the message). |
| `onError` | `undefined` | Hook called on unhandled errors (`{ error, request, source, requestId }`, `source` being `route`, `action`, `plugin`, or `csp` for a [violation report](#security-headers--strict-csp)). Without one, Prunelle logs unhandled errors with stack and request ID to stderr. |
| `log` | `undefined` | `{ format?: 'text' \| 'json', access?: boolean }`: `'json'` prints each unhandled error as one JSON line, `access` adds one line per request. See [Logs](/docs/production/deploy-and-compile#logs). |
| `plugins` | `[]` | Array of `PrunellePlugin` instances. |

## Security headers & strict CSP

Prunelle attaches hardened security headers to every response out of the box:

- `Content-Security-Policy`: Defaults to `DEFAULT_CSP` (`default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; require-trusted-types-for 'script'; trusted-types prunelle 'allow-duplicates'`).
- **Trusted Types**: the browser refuses an HTML string written into the page by script (`el.innerHTML = html`, `insertAdjacentHTML`, `DOMParser`, `document.write`), so a value an attacker slips into one does not run. Prunelle's runtime, `@prunellejs/spa` and `@prunellejs/pwa` write through their `prunelle` policy, so `innerHTML={html}` on an element, region swaps and SPA navigations work as before. Browsers without Trusted Types ignore the two directives.
- **Automatic SHA-256 hashes**: Each page's CSP receives exact SHA-256 hashes for its island/Suspense styles, inline `<style>` blocks, navigation rules, and registered plugin inline scripts — no `'unsafe-inline'` for scripts or stylesheets. A plugin's own HTML page gets the app's CSP with the `<style>` blocks of its `<head>` hashed; a `<style>` in its body, which may be content the page echoes, stays blocked.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy` set to `DEFAULT_PERMISSIONS_POLICY` (`camera=(), microphone=(), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=(), browsing-topics=()`).
- `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`, so another site's popup or `<img>` cannot reach the app's window or files. Set `crossOriginOpenerPolicy` or `crossOriginResourcePolicy` to another value (or `false`) when a login popup or a public asset needs it.
- **Violation reports**, off by default: `security: { cspReports: true }` adds `report-uri /_pru/csp-report` to the CSP, plus `report-to` and a `Reporting-Endpoints` header under `prunelle start` when `site` is https (over plain http, Chromium drops every report once `report-to` is set). Each violation the browser reports reaches `onError` with `source: 'csp'`, an `error.message` such as `CSP violation: img-src blocked https://cdn.example.com/a.png on https://example.com/notes`, and `error.cause` holding `{ directive, blockedUrl, page, sourceFile?, line? }`; without an `onError` hook it goes to stderr. The endpoint takes 30 reports a minute from one client, 16 KB each, and drops what a browser extension trips. A `--static` export has no server to receive them, so it leaves them out.
- The same headers go on the `503` a request gets while `prunelle start` swaps in a new build.
- `Strict-Transport-Security`: Sent on HTTPS requests (`max-age=31536000; includeSubDomains` by default).

Extend individual directives of `DEFAULT_CSP`, override headers, or disable one with `false`:

```ts
export default defineConfig({
  security: {
    // Merges onto DEFAULT_CSP; automatic SHA-256 hashes still land in extended directives.
    csp: {
      'style-src': ['https://fonts.googleapis.com'],
      'font-src': ['https://fonts.gstatic.com'],
    },
    frameOptions: 'DENY',
    hsts: false,
  },
})
```

App code that writes HTML itself renders it with `innerHTML={html}` on an element instead, sets text with `textContent`, or passes it through a policy of its own, listed with `security: { csp: { 'trusted-types': ['my-policy'] } }`. A library that writes HTML strings needs one of these too, or `security: { trustedTypes: false }`, which leaves Trusted Types out of the CSP. `prunelle check` warns `[security/html-sink]` at each line of the app's `src/` that an island ships to the browser and that writes an HTML string, leaving out server-only code such as a `DOMParser` reading a feed in `load`; `// prunelle-ignore security/html-sink` above it silences one that goes through a policy.

`prunelle check` warns when `security` turns a default off: `[security/headers-off]` for `security: false`, `[security/csp-off]` for `csp: false`, `[security/unsafe-inline]` for `'unsafe-inline'` in a script or style directive, `[security/trusted-types-off]` for `trustedTypes: false`, and `[security/csrf-off]` for a route that exports `csrf = false`, which `// prunelle-ignore security/csrf-off` above the export silences for a route that checks its own token. It warns `[security/proxy-no-site]` when `trustProxy` is on and `site` is not.

Passing a directive object merges onto `DEFAULT_CSP` (new `*-src` directives inherit `'self'` from `default-src` automatically, while `"'none'"` tightens a directive). Pass a full string to replace `DEFAULT_CSP` completely, or use `DEFAULT_CSP` and `extendCsp` from `prunelle/server`.

## Reverse proxies (`trustProxy`) & CSRF

Forwarded headers (`X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Forwarded-For`, and incoming `x-request-id`) are ignored unless `trustProxy` is set. Prunelle reads the right-most entries written by trusted hops so clients cannot spoof their IP or protocol. This governs `ctx.ip`, HTTPS cookie `Secure` flags, HSTS headers, and CSRF `Origin` checks. A proxy that sets `Host` but not `X-Forwarded-Host` passes on the one a client sent, so once `site` is set, a forwarded host that is neither the site's host nor the host of a `trustedOrigins` entry is ignored, and the origin check and `ctx.redirect` use `Host` instead. An https `site` settles the first two on its own: every cookie gets `Secure` and HSTS is sent even when the request looks like plain http, and that holds for `prunelle start --static` too, so a static export behind a TLS proxy gets HSTS without `trustProxy`. In `prunelle dev`, and when `nodeEnv` is `development` or `test`, the https `site` is ignored: cookies get `Secure` only on a request that is https, so they still work over plain http on a `--host` LAN address. A production server that receives `X-Forwarded-Proto` with `trustProxy` off warns once, since `ctx.ip` and rate limits then see the proxy's address.

- **Safe-method CSRF allowlist**: `verifyOrigin()` skips CSRF verification only for `GET`, `HEAD`, and `OPTIONS`; every other HTTP method checks `Origin` / `Sec-Fetch-Site` before any middleware runs, whether the path matches a route, a plugin route, a server action or nothing (so a `_middleware.ts` that answers a `POST` never sees a cross-site one); only a route exporting `csrf = false` skips it. A request with neither header passes when it carries no cookie (a script or a webhook), but one carrying a cookie, as from a browser too old to send them, needs a `Referer` on a trusted origin and gets `403` without one. When `trustProxy` resolves a forwarded origin, only that forwarded origin (or `trustedOrigins`) is trusted.
- **Opt-in stateless CSRF tokens (`Bun.CSRF`)**: for defense-in-depth or custom forms bound to a session ID alongside `verifyOrigin()`, `prunelle/server` exports `createCsrfToken({ sessionId?, secret?, expiresIn?, encoding? })`, `verifyCsrfToken(token, { sessionId?, secret?, maxAge?, encoding? })`, `await readCsrfToken(request, formData?)`, `CSRF_FIELD` (`'_pru_csrf'`), and `CSRF_HEADER` (`'x-csrf-token'`). Tokens are signed with an HKDF-derived `'csrf'` key from `PRUNELLE_FORM_SECRET` / `AUTH_SECRET` / `startSecret()` (or an explicit `secret`).
- **Standard API method exports**: File-based API routes only dispatch standard `HTTP_METHOD_EXPORTS` (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`).
- **Cached-route private-read guard**: `prunelle check` and `prunelle build` walk cached routes, their ancestor layouts (including layout `load()`), and imported local modules to fail on reads of `ctx.cookies`, `ctx.locals`, `ctx.consent`, `ctx.ip`, `Cookie`/`Authorization` headers, `getActionError()`, or `<ConsentGate>`.

## Cross-origin requests (`cors`)

A front end on another domain calls the app once `prunelle.config.ts` lists its origin:

```ts
export default defineConfig({
  cors: { origins: ['https://front.example'], credentials: true, exposeHeaders: ['x-request-id'] },
})
```

- A request from a listed origin gets `Access-Control-Allow-Origin` with that origin, on pages, API routes, plugin routes, server actions, assets and pre-rendered pages alike, and under `prunelle start --static`. Every response sends `Vary: Origin`, so a browser or CDN cache never hands one origin's answer to another.
- Its preflight (an `OPTIONS` with `Access-Control-Request-Method`) is answered `204` before any middleware runs, allowing `GET`, `HEAD`, `POST`, `PUT`, `PATCH` and `DELETE` and the headers it asks for, cached by the browser for 10 minutes. A route's own `OPTIONS` export still answers every other `OPTIONS` request.
- A listed origin also passes the CSRF check, so it is not repeated in `trustedOrigins`. Plugins see it in `api.trustedOrigins`, so their own origin checks (such as `@prunellejs/mcp`'s) accept it too.
- `credentials: true` lets the browser send cookies and read the answer; it is off by default. `exposeHeaders` names the response headers the calling script may read. `methods` and `allowHeaders` optionally override `Access-Control-Allow-Methods` and `Access-Control-Allow-Headers` on preflights.
- `origins: '*'` lets any origin read, for a public API: every response gets `Access-Control-Allow-Origin: *`, and the preflight allows `GET` and `HEAD` only (unless `methods` overrides it). It does not lift the CSRF check, so a `POST` from another origin is still refused, and it throws at startup with `credentials: true`, a pair browsers refuse.
- An origin written with a path, a trailing slash or no scheme throws at startup.
- **Per-route CORS**: pass the same `cors` object to `route({ cors, handle })` on a file API route or to `api.route(method, path, handler, { cors })` in a plugin to enable preflight handling and CORS headers for that endpoint alone without affecting sibling routes.

Without `cors`, prunelle sends no CORS header, and a browser keeps other sites' scripts from reading the app's answers.

## Cookies

Read and write cookies through `ctx.cookies` inside `load()`, middleware, API routes, and actions:

```ts
const theme = ctx.cookies.get('theme')
ctx.cookies.set('theme', 'dark', { httpOnly: true, sameSite: 'lax', path: '/' })
ctx.cookies.delete('theme')
```

Pass `category` for any non-essential cookie (`{ category: 'analytics' }`). Prunelle refuses to set it until the visitor grants consent for that category. Essential cookies (no `category` or `category: 'essential'`) always work. See [Compliance & Consent](/docs/core/compliance-and-consent).

## Typed environment variables (`defineEnv` & `nodeEnv`)

Validate required server environment variables once at startup with any Standard Schema validator:

```ts
import { defineEnv, nodeEnv } from 'prunelle/server'
import { z } from 'zod'

export const env = defineEnv(z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(3000),
}))

const isProd = nodeEnv() === 'production'
```

Read `nodeEnv()` instead of `process.env.NODE_ENV` in server code. `prunelle build` does not set `NODE_ENV` when prerendering, and `Bun.build` can inline `process.env.NODE_ENV` in `--compile` binaries. `prunelle check` and `prunelle build` warn on server-side `process.env.NODE_ENV` reads (islands may read it because their bundle inlines the value).

## Server utilities (`prunelle/server`)

In addition to `action()` and `defineEnv()`, `prunelle/server` exports small zero-dependency helpers shared with first-party plugins:

- **Rate limiting**: `createRateLimitStore({ maxKeys?, maxHits? })` creates a standalone sliding-window store whose caps (`maxKeys` 10 000, `maxHits` 1 000 000 by default) apply to each limiter, not to the store as a whole (`.limiter({ max, windowMs }).hit(key)` returns `0` when allowed or the seconds to wait). Inside plugins, prefer `api.rateLimiter()`. A limit without its own `key` counts the client's network rather than its exact address: an IPv4 address without its port or `::ffff:` mapping, and for IPv6 the /64, since one host can use any of its 2^64 addresses. `rateLimitAddress(ip)` returns that key for a custom limiter.
- **Standard Schema validation**: `validateSchema(schema, input)`, `validateSchemaSync(schema, input)`, `formatSchemaIssues(issues)`, and `formatIssuePath(issue)`.
- **HTML & JSON escaping**: `raw(html)` marks trusted HTML for `innerHTML`, `esc(text)` and `escAttr(value)` escape HTML text/attributes, `escJson(json)` makes JSON safe inside `<script>` tags, and `escXml(text)` escapes text for an XML file (a feed, a sitemap) and drops the control characters that would make it invalid.
- **HTTP security & exports**: `getClientIp`, `isHttpsRequest`, `isTrustedOrigin`, `verifyOrigin`, `createCsrfToken`, `verifyCsrfToken`, `readCsrfToken`, `CSRF_FIELD`, `CSRF_HEADER`, `exportUserDataZip`, `userDataZipResponse`, `safeRedirect`, `safeEqual`, `deriveKey`, `signPayload`, `verifyPayload`, `wantsJson`, and `readStringFields`.
