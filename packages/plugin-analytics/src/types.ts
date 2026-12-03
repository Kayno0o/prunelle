// Public types for @prunellejs/analytics.

import type { RateLimit, RequestContext } from 'prunelle/server'

export type AnalyticsEventProps = Record<string, string | number | boolean>

export type WebVitalName = 'LCP' | 'CLS' | 'INP' | 'FCP' | 'TTFB'

export type WebVitalRating = 'good' | 'needs-improvement' | 'poor'

export interface WebVitalMetric {
  name: WebVitalName
  value: number
  rating: WebVitalRating
  path: string
  id?: string | undefined
}

export interface AnalyticsPageview {
  /** Canonical full URL of the viewed page. */
  url: string
  /** Request pathname (e.g. `'/blog/hello'`). */
  path: string
  /** Resolved hostname (e.g. `'example.com'`). */
  hostname: string
  /** Daily-rotating SHA-256 visitor hash (never stored in cookies or browser storage). */
  visitorId: string
  /** Referer header, when present. */
  referrer?: string | undefined
  /** User-Agent header, when present. */
  userAgent?: string | undefined
  /** Accept-Language primary value, when present. */
  language?: string | undefined
  /** Client IP address — ONLY populated when `sendIp: true` is explicitly opted in. */
  ip?: string | undefined
  /** HTTP response status code (always 2xx for counted page views). */
  status: number
  /** Timestamp when the page view was recorded. */
  timestamp: Date
}

export interface AnalyticsEvent {
  /** Event name (e.g. `'signup'`, `'download'`). */
  name: string
  /** Full page URL where the event occurred. */
  url: string
  /** Page pathname where the event occurred. */
  path: string
  /** Resolved hostname. */
  hostname: string
  /** Daily-rotating SHA-256 visitor hash. */
  visitorId: string
  /** Optional flat primitive event properties. */
  props?: AnalyticsEventProps | undefined
  /** Referer header, when present. */
  referrer?: string | undefined
  /** User-Agent header, when present. */
  userAgent?: string | undefined
  /** Accept-Language primary value, when present. */
  language?: string | undefined
  /** Client IP address — ONLY populated when `sendIp: true` is explicitly opted in. */
  ip?: string | undefined
  /** Timestamp when the event was recorded. */
  timestamp: Date
}

export interface AnalyticsProvider {
  readonly name: string
  /** Hostname that receives the measurements, when the provider has one: `analytics()` waives consent for it only when it is the app's own. */
  readonly host?: string | undefined
  /** `true` requires prior consent, `false` waives it; left out, `analytics()` requires it unless `host` is the app's own (the site's host, a subdomain of it, or loopback). */
  readonly requiresConsent?: boolean | undefined
  sendPageview(pageview: AnalyticsPageview): void | Promise<void>
  sendEvent?(event: AnalyticsEvent): void | Promise<void>
  sendVital?(vital: WebVitalMetric, ctx: RequestContext): void | Promise<void>
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PlausibleOptions {
  /** Site domain configured in Plausible (e.g. `'example.com'`). */
  domain: string
  /** Plausible server origin (default: `'https://plausible.io'`). */
  host?: string | undefined
  /** HTTP request timeout in milliseconds (default: `5000`). */
  timeoutMs?: number | undefined
  /** Whether consent is required before sending to this Plausible instance (default: `true` for third-party `plausible.io`; for any other `host`, `true` unless `host` is the app's own: the site's host, a subdomain of it, or loopback). */
  requiresConsent?: boolean | undefined
  /** Custom `fetch` implementation (useful for tests or proxying). */
  fetch?: FetchLike | undefined
}

export interface UmamiOptions {
  /** Umami website UUID. */
  websiteId: string
  /** Umami server origin (e.g. `'https://analytics.example.com'`). */
  host: string
  /** HTTP request timeout in milliseconds (default: `5000`). */
  timeoutMs?: number | undefined
  /** Whether consent is required before sending to this Umami instance (default: `true`, unless `host` is the app's own: the site's host, a subdomain of it, or loopback). */
  requiresConsent?: boolean | undefined
  /** Custom `fetch` implementation (useful for tests or proxying). */
  fetch?: FetchLike | undefined
}

export interface MatomoOptions {
  /** Matomo base URL or tracking script URL (e.g. `'https://matomo.example.com'`). */
  url: string
  /** Matomo site ID (`idsite`). */
  siteId: number | string
  /** Optional Matomo `token_auth` (required by Matomo when forwarding `cip` via `sendIp: true`). */
  tokenAuth?: string | undefined
  /** HTTP request timeout in milliseconds (default: `5000`). */
  timeoutMs?: number | undefined
  /** Whether consent is required before sending to this Matomo instance (default: `true`, unless `url` is the app's own: the site's host, a subdomain of it, or loopback). */
  requiresConsent?: boolean | undefined
  /** Custom `fetch` implementation (useful for tests or proxying). */
  fetch?: FetchLike | undefined
}

export interface CustomAnalyticsOptions {
  /** Provider label for diagnostics (default: `'custom'`). */
  name?: string | undefined
  /** Whether consent is required before sending to this provider (default: `true`: a callback can send anywhere, so `false` is the app's word that it measures for the publisher alone). */
  requiresConsent?: boolean | undefined
  sendPageview: (pageview: AnalyticsPageview) => void | Promise<void>
  sendEvent?: ((event: AnalyticsEvent) => void | Promise<void>) | undefined
  sendVital?: ((vital: WebVitalMetric, ctx: RequestContext) => void | Promise<void>) | undefined
}

export interface WebVitalsOptions {
  /** First-party POST endpoint for Web Vitals beacons (default: `'/_pru/analytics/vitals'`). */
  endpoint?: string | undefined
  /** Share of page views measured, above 0 and at most 1 (default: `1`); `0.1` sends a beacon for one view in ten. */
  sampleRate?: number | undefined
  /** Callback invoked on every validated Web Vital of a beacon. */
  onVital?: ((vital: WebVitalMetric, ctx: RequestContext) => void | Promise<void>) | undefined
}

export interface AnalyticsOptions {
  /** Analytics backend (`plausible(...)`, `umami(...)`, `matomo(...)`, or `custom(...)`). */
  provider: AnalyticsProvider
  /** Ephemeral salt for the daily-rotating SHA-256 visitor hash (defaults to `process.env.ANALYTICS_SECRET` or a random per-process 32-byte key). */
  secret?: string | undefined
  /** Forward raw client IP to the provider (default: `false`). Opting in automatically enables consent gating unless `consentCategory: false`. */
  sendIp?: boolean | undefined
  /** Explicitly require or waive `ctx.consent` checks (defaults to `true` when `sendIp: true` or `provider.requiresConsent === true`). */
  requiresConsent?: boolean | undefined
  /** Consent category checked via `ctx.consent.has(...)` (default: `'analytics'` when consent is required; pass `false` to disable consent gating). */
  consentCategory?: string | false | undefined
  /** First-party POST endpoint for custom events (default: `'/_pru/analytics/event'`; set `false` to disable). */
  eventEndpoint?: string | false | undefined
  /** First-party POST endpoint that counts a page a spa visitor opens from its prefetch cache (default: `'/_pru/analytics/view'`; set `false` to count no prefetched page). A prefetch is never counted: its response names this path in `x-pru-view`, and `@prunellejs/spa` posts the page to it when the visitor opens the page. */
  viewEndpoint?: string | false | undefined
  /** Enable first-party Web Vitals collection (default: `false`, emitting 0 B of JS). */
  webVitals?: boolean | WebVitalsOptions | undefined
  /** Skip common crawler/bot User-Agents for page views (default: `true`). */
  ignoreBots?: boolean | undefined
  /** Paths, regexes, or predicate excluded from server-side page view counting (in addition to `/_pru/*`, `/auth/*`, and analytics endpoints). */
  exclude?: readonly (string | RegExp)[] | ((ctx: RequestContext) => boolean) | undefined
  /** Names of the event props a custom event may carry (default: none, so props are dropped): a free-text prop is how personal data reaches a provider. Values are strings up to 100 characters, finite numbers or booleans. */
  eventProps?: readonly string[] | undefined
  /** First-party endpoint a visitor posts to so their views stop being counted, and deletes (or posts with `_action=opt-in` / `opt=in`) to resume (default: `'/_pru/analytics/opt-out'`; set `false` to remove it). It sets an essential cookie. */
  optOutEndpoint?: string | false | undefined
  /** Allowlist of query parameter names to keep in reported `url` values (default: none — all query strings are stripped to prevent leaking tokens or PII). */
  includeQueryParams?: readonly string[] | undefined
  /** Override hostname used for visitor hashing and provider payloads. */
  hostname?: string | undefined
  /** Rate limit applied to the first-party event and Web Vitals POST endpoints (default: 60 requests/minute per IP; set `false` to disable). */
  rateLimit?: RateLimit<RequestContext> | false | undefined
  /** Maximum concurrent in-flight outbound provider requests before new analytics pings are dropped (default: `64`). */
  maxPending?: number | undefined
  /** Optional clock provider (defaults to `() => new Date()`). */
  now?: (() => Date) | undefined
  /** Error handler invoked when a provider transport call fails (never fails user responses). */
  onError?: ((error: unknown, kind: 'pageview' | 'event' | 'vital') => void) | undefined
}
