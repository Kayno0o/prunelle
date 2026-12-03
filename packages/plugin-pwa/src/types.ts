// Public types for @prunellejs/pwa.

import type { PrunellePlugin, WebManifestIcon } from 'prunelle/config'

export type PwaSwStrategy = 'network-first' | 'stale-while-revalidate'

export type PushUrgency = 'very-low' | 'low' | 'normal' | 'high'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface VapidKeyPair {
  /** Uncompressed 65-byte P-256 public key encoded as URL-safe base64 without padding. */
  publicKey: string
  /** 32-byte P-256 private scalar encoded as URL-safe base64 without padding. */
  privateKey: string
}

export interface VapidConfig {
  publicKey?: string | undefined
  privateKey?: string | undefined
  /** RFC 8292 subject (`mailto:...` or `https://...`). */
  subject?: string | undefined
}

export interface PwaPushOptions extends VapidConfig {
  /** Public endpoint returning `{ publicKey }` (default: `'/_pru/pwa/vapid'`; `false` disables). */
  publicKeyPath?: string | false | undefined
  /** Default message Time-To-Live in seconds (default: `86400`). */
  ttl?: number | undefined
  /** Default push urgency hint (`very-low` | `low` | `normal` | `high`). */
  urgency?: PushUrgency | undefined
  /** Injectable `fetch` implementation (useful in tests). */
  fetch?: FetchLike | undefined
  /** Milliseconds a push service gets to answer before the send fails (default: `10000`). */
  timeoutMs?: number | undefined
  /** Allow `http://` or loopback/private push endpoints (for local testing only; default `false`). */
  allowInsecureEndpoint?: boolean | undefined
}

export interface WebManifestConfig {
  name?: string | undefined
  shortName?: string | undefined
  description?: string | undefined
  themeColor?: string | undefined
  backgroundColor?: string | undefined
  display?: 'standalone' | 'minimal-ui' | 'fullscreen' | 'browser' | undefined
  startUrl?: string | undefined
  icons?: readonly WebManifestIcon[] | undefined
}

export interface PwaOptions {
  /** Optional Web App Manifest emitted as `/manifest.webmanifest` without needing `@prunellejs/seo`. */
  manifest?: WebManifestConfig | undefined
  /** Public URL path for the emitted Service Worker (default: `'/sw.js'`). */
  swPath?: string | undefined
  /** Optional Service Worker registration scope (defaults to the worker directory). */
  scope?: string | undefined
  /** Extra page URLs to precache during Service Worker installation (e.g. `['/', '/about']`). */
  pages?: readonly string[] | undefined
  /**
   * Offline fallback page path (e.g. `'/offline'` or `'/offline.html'`), or `false` to disable.
   * When omitted or pointing to a route that does not exist in the app, an offline HTML file is emitted into `public/` and cached.
   */
  offlinePage?: string | false | undefined
  /** Custom HTML for the emitted offline fallback page (used when no app route handles `offlinePage`). */
  offlineHtml?: string | undefined
  /** Navigation caching strategy (default: `'network-first'`). */
  strategy?: PwaSwStrategy | undefined
  /** Extra pathname prefixes the Service Worker never caches (`/auth` is always excluded). */
  exclude?: readonly string[] | undefined
  /** Call `self.skipWaiting()` on Service Worker install (default: `true`). */
  skipWaiting?: boolean | undefined
  /** Web Push (VAPID + RFC 8291) configuration; enabled in the generated SW unless `false`. */
  push?: boolean | PwaPushOptions | undefined
}

export interface PushSubscriptionKeys {
  /** Subscriber's P-256 ECDH public key (URL-safe base64, 65 uncompressed bytes). */
  p256dh: string
  /** Subscriber's 16-byte authentication secret (URL-safe base64). */
  auth: string
}

export interface PushSubscriptionData {
  endpoint: string
  keys: PushSubscriptionKeys
  expirationTime?: number | null | undefined
}

export interface PushNotificationAction {
  action: string
  title: string
  icon?: string | undefined
}

export interface PushPayload {
  title: string
  body?: string | undefined
  url?: string | undefined
  icon?: string | undefined
  badge?: string | undefined
  tag?: string | undefined
  actions?: readonly PushNotificationAction[] | undefined
  data?: Record<string, unknown> | undefined
}

export interface PushSendOptions {
  /** Message Time-To-Live in seconds (default: `86400`). */
  ttl?: number | undefined
  /** Push urgency header (`very-low` | `low` | `normal` | `high`). */
  urgency?: PushUrgency | undefined
  /** Optional RFC 8030 `Topic` header (max 32 URL-safe base64 characters) to replace queued notifications. */
  topic?: string | undefined
  /** Injectable `fetch` implementation (overrides plugin default). */
  fetch?: FetchLike | undefined
  /** Milliseconds the push service gets to answer (overrides plugin default). */
  timeoutMs?: number | undefined
  /** Allow `http://` or loopback/private endpoints (for tests only; default `false`). */
  allowInsecureEndpoint?: boolean | undefined
  /** Per-call VAPID credential overrides. */
  vapid?: VapidConfig | undefined
}

export interface PushSendResult {
  /** `true` when the push service accepted the message (HTTP 2xx). */
  ok: boolean
  /** HTTP status code returned by the push service. */
  status: number
  /** `true` when the push service returned `404` or `410` and the subscription should be deleted. */
  gone: boolean
}

export interface Pwa extends PrunellePlugin {
  /** Public URL path where the Service Worker is served (e.g. `'/sw.js'`). */
  readonly swPath: string
  /** Public URL path returning `{ publicKey }`, or `false` when disabled. */
  readonly publicKeyPath: string | false
  /** Encrypts a payload with RFC 8291 `aes128gcm`, signs an RFC 8292 VAPID header, and delivers it to `subscription.endpoint`. */
  push(
    subscription: PushSubscriptionData,
    payload: PushPayload | string,
    options?: PushSendOptions,
  ): Promise<PushSendResult>
}
