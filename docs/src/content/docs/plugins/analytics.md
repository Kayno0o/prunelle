---
title: "@prunellejs/analytics"
description: Server-side audience measurement designed for the CNIL exemption, with 0 B client JS for page views, daily-rotating hashes, first-party custom events, and optional Web Vitals.
section: plugins
order: 8
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/analytics` provides first-party audience measurement built for French privacy law (RGPD and CNIL audience-measurement guidelines) and Prunelle's zero-JS budget:

- **0 B of client JS** for page views, as long as nothing is prefetched or prerendered: counting happens server-side on both dynamic and prerendered HTML responses. A page the browser prefetches or prerenders through speculation rules carries a tiny inline beacon (hashed in the CSP) that counts the view once the visitor opens it, and Web Vitals, off by default, add a script under 1.5 KB.
- **No cookies, no persistent storage** — visitor uniqueness uses a daily-rotating SHA-256 hash (`UTC date + ephemeral secret + client IP + User-Agent + hostname`).
- **Raw IP never forwarded by default** — opting in (`sendIp: true`) automatically turns on `ctx.consent` gating.
- **Zero third-party browser requests** — `rgpd/third-party-url` in `prunelle check` stays completely silent because no external script is ever injected into your pages.

## Quick start

Register `analytics()` in `prunelle.config.ts` with one of the built-in providers (`plausible`, `umami`, `matomo`) or `custom`:

```ts
// prunelle.config.ts
import { analytics, plausible } from '@prunellejs/analytics'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  plugins: [
    analytics({
      provider: plausible({
        domain: 'example.com',
        host: 'https://stats.example.com', // Self-hosted Plausible
      }),
    }),
  ],
})
```

### Built-in providers

```ts
import { analytics, custom, matomo, plausible, umami } from '@prunellejs/analytics'

// Plausible (Events API: POST <host>/api/event; third-party hosts wait for consent unless host is the site's own)
plausible({ domain: 'example.com', host: 'https://stats.example.com' })

// Umami (Collect API: POST <host>/api/send)
umami({ websiteId: 'your-website-uuid', host: 'https://umami.example.com' })

// Matomo (Tracking HTTP API: POST <url>/matomo.php)
matomo({ url: 'https://matomo.example.com', siteId: 1 })

// Custom transport (database, ClickHouse, log sink, etc.).
// Defaults to requiresConsent: true: declare consent: { categories: ['analytics'] } in prunelle.config.ts,
// or pass requiresConsent: false when your sink meets the CNIL exemption conditions below.
custom({
  sendPageview: async (pv) => {
    await db.insertPageview(pv.path, pv.visitorId, pv.timestamp)
  },
  sendEvent: async (ev) => {
    await db.insertEvent(ev.name, ev.props, ev.visitorId)
  },
})
```

## How server-side counting works

`analytics()` registers a server middleware with `scope: 'all'`, so both dynamic routes and prerendered pages are counted without adding any client bundle or hydration runtime. It automatically skips:

- non-`GET` requests (`POST`, `HEAD`, etc.)
- non-2xx responses and non-HTML responses (`application/json`, feeds, files); a `304` answer to a page's `If-None-Match` is a view, since a reload or a repeat visit of a cached page is one
- static assets under `/_pru/` and the analytics endpoints themselves
- `/auth` and `/auth/*` routes so verification, magic-link, or OAuth tokens are never sent to providers
- speculative browser prefetches and `@prunellejs/spa` prefetches (`Sec-Purpose: prefetch`, `Purpose: prefetch`, `X-Moz: prefetch`), which are counted when the visitor opens the page, see below
- common crawlers, monitors, and HTTP clients (configurable via `ignoreBots: false`)
- requests carrying Global Privacy Control (`Sec-GPC: 1`) or the opt-out cookie
- any paths matched by `exclude` (path prefixes, `RegExp`s, or a `(ctx) => boolean` predicate)

Query strings and fragments are stripped from canonical URLs and `Referer` headers by default; pass `includeQueryParams: ['utm_source', ...]` to opt in per query parameter. Every counted page view receives a `visitorId` hashed with `SHA-256(YYYY-MM-DD, secret, ip, userAgent, hostname)`. The hash rotates automatically at UTC midnight. By default `secret` is generated randomly at each start, the same in every process of `prunelle start --workers`; replicas started on their own read it from `process.env.ANALYTICS_SECRET` or `options.secret`. No `Set-Cookie` header is ever emitted. Plausible tells visitors apart by hashing their IP, user agent and domain, so without `sendIp` every visitor would reach it from your server's IP with the same shortened user agent and count as one. `plausible()` therefore appends `pru-visitor/<first 16 hex characters of the visitorId>` to the user agent it sends (never when `sendIp` is on): the daily-rotating hash above, with no IP in it, so Plausible counts visitors per day without ever receiving an address (and with no country, which comes from the IP). Outbound provider dispatches are capped at `maxPending: 64` concurrent requests so a slow upstream never backs up the server. Each provider takes a `timeoutMs` (5000 by default) that must be a positive finite number, or `plausible()`, `umami()` and `matomo()` throw when the plugin is set up. A failing provider's error keeps the first 300 characters of its response.

### Pages opened from a prefetch cache or browser prerender

`@prunellejs/spa` prefetches a link inside `[data-pru-prefetch]` with `Purpose: prefetch`, and browsers prefetch or prerender links from speculation rules with `Sec-Purpose: prefetch` or `Sec-Purpose: prefetch;prerender`. A hovered or speculative link is not a visit, so that request is not counted. The page the visitor then opens from the cache or prerender makes no request, so the server could not count it either. Instead, when `viewEndpoint` is on, counted HTML answers carry `Vary: Purpose, Sec-Purpose` so shared caches do not mix plain and speculative answers, and a prefetch or prerender response that would have been counted carries `x-pru-view: /_pru/analytics/view`:

- When `@prunellejs/spa` renders the page from its prefetch cache, it posts the page path and query to `x-pru-view` with `navigator.sendBeacon`.
- A browser speculation-rules prefetch or prerender answer also gets a tiny inline beacon script (`<260 B`, with its SHA-256 hash added to `Content-Security-Policy`) that posts `{ path, referrer: document.referrer }` to `viewEndpoint` once the page activates (`prerenderingchange` when `document.prerendering` is true, else immediately when the prefetched page opens). Plain navigations stay at **0 B of JS** from analytics.
- A `<Region>` swap is never counted by the middleware. When it lands on another path (a link that moves the region to another page), the region client posts that page to `x-pru-view` the same way; a swap that keeps the path (a filter, a tab, a form result) is not a view. A `@prunellejs/spa` navigation is one request and counts once, as a view of the new path. With `viewEndpoint: false` a region swap is not counted at all.

The endpoint counts one page view through the same checks as the middleware (visitor hash, consent, bots, `Sec-GPC: 1`, `exclude`, query stripping, and the referring page from the payload or `Referer` header), refuses a body that is not a same-origin path with `400` and answers `204`. It is CSRF-protected and rate-limited like the event endpoint. A prefetch or prerender that would not be counted (a bot, an excluded path, no consent) gets no header or script, so nothing is posted. Change the path with `viewEndpoint`, or set `viewEndpoint: false` to count no prefetched or prerendered page at all.

## Custom events & consent gating

For interactions beyond page views (downloads, sign-ups, button clicks), `@prunellejs/analytics` mounts a first-party, CSRF-protected endpoint at `POST /_pru/analytics/event` (configurable via `eventEndpoint`, or disabled with `eventEndpoint: false`), protected by a default `60/min` per-IP rate limit (`rateLimit: false` to disable).

The event and Web Vitals endpoints cap what they accept. A body over 16 KiB gets `413`. An event is refused with `400` when its name is over 100 characters, its `url` or `path` over 2000, it has more than 30 props or a prop key is over 64 characters. Props are dropped unless their key is listed in `eventProps: ['plan', ...]` (none by default, since a free-text prop is how personal data reaches a provider), and a listed prop with a string value over 100 characters refuses the event. Bots (`ignoreBots`, on by default) get `204` on both endpoints and nothing is forwarded. In dev, every dropped event or vital logs one `@prunellejs/analytics: dropped event: <reason>` line, so a missing count can be traced.

List any custom prop keys you send in `analytics({ eventProps: ['format'], ... })` (unlisted props are dropped), then call `trackEvent()` from an island using the browser-safe `@prunellejs/analytics/client` entrypoint:

```tsx
// Requires `eventProps: ['format']` in `analytics(...)`
import { trackEvent } from '@prunellejs/analytics/client'

export function DownloadButton() {
  return (
    <button type="button" onClick={() => trackEvent('guide_download', { format: 'pdf' })}>
      Download PDF
    </button>
  )
}
```

When consent is required (automatically enabled when `sendIp: true`, or when the provider requires it: `plausible()`, `umami()`, and `matomo()` do unless their host is the app's own — the `site` host, a subdomain of it or loopback — and `custom()` always does; or explicitly enabled via `consentCategory: 'analytics'` / `requiresConsent: true`), page views, `POST /_pru/analytics/event`, and Web Vitals (`webVitals.onVital` and `provider.sendVital`) all check `ctx.consent.has(category)`. If the visitor has not granted consent, the event is silently dropped with HTTP `204` and never forwarded to the provider or callback.

The category must be one `consent.categories` declares in `prunelle.config.ts`, or no visitor could grant it and nothing would be counted: a production start refuses such a setup, and `prunelle dev` and `prunelle check` warn about it. `prunelle check` also warns when `sendIp: true` forwards IP addresses with consent turned off (`requiresConsent: false` or `consentCategory: false`), and when counting without consent sends views to a host that is not provably the site's own (not the `site` host, a subdomain of it or loopback, or no `site` set): the CNIL exemption covers a tool the publisher runs alone, so that warning asks you to serve the collector from your own domain or let counting wait for consent.

## Optional Web Vitals (`<1.5 KB`)

Web Vitals collection is **off by default** (`0 B` of client JS). Opt in with `webVitals`:

```ts
// prunelle.config.ts
import { analytics, plausible } from '@prunellejs/analytics'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  plugins: [
    analytics({
      provider: plausible({ domain: 'example.com', host: 'https://stats.example.com' }),
      webVitals: {
        sampleRate: 0.1,
        onVital(vital) {
          console.log(vital.name, vital.value, vital.rating, vital.path)
        },
      },
    }),
  ],
})
```

When `webVitals` is enabled, the build emits a standalone `<1.5 KB` script asset (`/_pru/analytics-vitals-<hash>.js`) and adds a single `<script defer src="...">` tag to `<head>`. It observes `LCP` (stopping on first `keydown`/`pointerdown` or hide), session-window `CLS`, p98 `INP` (including `<40ms` interactions), `FCP`, and `TTFB` using `PerformanceObserver` and sends them in one beacon, when the page hides, to your first-party CSRF-protected `POST /_pru/analytics/vitals` endpoint (rate-limited to `60/min` per IP by default) via `navigator.sendBeacon` (falling back to `fetch(..., { keepalive: true })`). `onVital` and `provider.sendVital` are dispatched asynchronously (bounded by `maxPending`) so the endpoint returns `202` immediately. `sampleRate` (default `1`) measures that share of page views: `0.1` sends a beacon for one view in ten. When consent is required, dynamic pages omit the script tag until the visitor grants the category (and has not opted out or sent `Sec-GPC: 1`), while prerendered and cached pages point at `GET /_pru/analytics/vitals.js`, which answers the script only to a visitor who granted the category and an empty script to anyone else: cached HTML stays shared and safe, and nothing is measured before consent. Because the script is same-origin, Prunelle's strict default CSP (`script-src 'self'`) needs no changes and `rgpd/third-party-url` stays silent.

## CNIL audience-measurement exemption vs. consent required

Under the [CNIL audience-measurement exemption guidelines](https://www.cnil.fr/fr/cookies-et-autres-traceurs/regles/cookies-solutions-pour-les-outils-de-mesure-daudience), audience measurement is exempt from prior consent **only when strict technical and organizational conditions hold**. Prunelle's defaults are designed to satisfy the technical conditions, while automatically switching to consent gating whenever you configure a non-exempt behavior.

### Exempt from prior consent

A setup can qualify for the CNIL exemption when **all** of the following hold:

- **No cookies and no persistent browser storage** — default `@prunellejs/analytics` emits zero cookies and touches neither `localStorage` nor `IndexedDB`.
- **Daily-rotating hash, no cross-site tracking** — the default SHA-256 `visitorId` rotates at UTC midnight and is scoped to one hostname.
- **No raw IP address forwarded** — `sendIp` is omitted or `false`.
- **Self-hosted or CNIL-configured tool under the publisher's control** — e.g. Matomo or Umami on the site's own domain or a subdomain of it (the default waiver), self-hosted Plausible, or a first-party `custom()` sink where data is never reused by a third party or combined across sites. A collector on another domain counts as a third party until you say otherwise with `requiresConsent: false`, which is your statement that the CNIL conditions hold for it.
- **Strictly aggregate audience measurement** — measuring page views, referrers, and technical performance (Web Vitals) only, with the user informed in your privacy notice. The plugin hands providers a User-Agent cut to major versions and 160 characters, and sends event props only when `eventProps` lists them.
- **A way to object** - `POST /_pru/analytics/opt-out` sets an essential cookie (`pru_no_count`, one year) after which the visitor's page views, events and vitals are no longer counted, and `DELETE` on it — or `POST` with `_action=opt-in` / `opt=in` — counts them again. Both directions work with plain HTML forms and no JS: `<form method="post" action="/_pru/analytics/opt-out"><button>Stop counting my visits</button></form>` and `<form method="post" action="/_pru/analytics/opt-out"><input type="hidden" name="_action" value="opt-in"><button>Count my visits again</button></form>` return to the page they came from. Requests carrying `Sec-GPC: 1` (Global Privacy Control) are also skipped automatically. This is the right to object of RGPD article 21, which the CNIL's page does not list among its conditions; `optOutEndpoint: false` removes the route.

The conditions are those of the CNIL's page [Cookies : solutions pour les outils de mesure d'audience](https://www.cnil.fr/cookies-solutions-pour-les-outils-de-mesure-daudience) (article 82 of the loi Informatique et Libertés): a purpose limited to measuring the audience of the site or app for the publisher alone, anonymous statistics only, no cross-referencing with other processing, no tracking across sites or apps, and, for a processor serving several publishers, data collected, processed and stored separately for each. It recommends a 13-month lifetime for any identifier and at most 25 months of retention, which the daily-rotating hash and your provider's retention setting have to meet.

### NOT exempt — requires `consent: { categories: ['analytics'] }`

You **must** declare `consent: { categories: ['analytics'] }` in `prunelle.config.ts` and gate measurement on `ctx.consent` whenever any of the following apply:

- **Forwarding raw client IP addresses (`sendIp: true`)** — `@prunellejs/analytics` automatically sets `requiresConsent: true` (category `'analytics'`) when `sendIp: true`.
- **Third-party SaaS endpoints without CNIL exemption guarantees** — `plausible()` targeting `*.plausible.io` automatically defaults `requiresConsent: true`, and any other `plausible()`, `umami()`, or `matomo()` host that is not the app's own (and every `custom()` provider) also waits for consent; set `requiresConsent: false` only when the tool meets the CNIL conditions above.
- **Custom behavioral, conversion, or cross-session tracking** — tracking user journeys, funnels, or user-linked custom events goes beyond aggregate audience measurement; set `consentCategory: 'analytics'` so events are only forwarded after consent is granted.

```ts
// Example: non-exempt setup gated automatically on ctx.consent
import { analytics, plausible } from '@prunellejs/analytics'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  consent: {
    categories: { analytics: 'Audience & conversion tracking' },
  },
  plugins: [
    analytics({
      provider: plausible({ domain: 'example.com', requiresConsent: true }),
      sendIp: true, // Also enables consent gating on the 'analytics' category
    }),
  ],
})
```
