// Bounded in-memory route response cache with stale-while-revalidate (SWR) and per-encoding compression reuse.

import type { int32 } from 'bun'
import type { CompressionCache, CompressionEncoding } from './compress'
import { ACTION_ERROR_COOKIE } from './action-flash'
import { markCompressionHandled, mergeVaryValue, pickEncoding } from './compress'
import { etagMatches } from './http'
import { hasRegionHeader } from './region'

import type { RouteCacheSpec } from './route-cache-spec'
export type { PrivateReadTracker } from './route-cache-private'
export { markUrlDerivedLocals, trackPrivateReads } from './route-cache-private'
export type { RouteCacheSpec } from './route-cache-spec'
export { buildRouteCacheSpec, parseCacheDuration } from './route-cache-spec'

export interface RouteCacheOptions {
  /** Maximum cached responses kept in memory (default: 500). */
  maxEntries?: number | undefined
  /** Maximum total bytes across cached responses and their compressed variants (default: 32 MiB). */
  maxBytes?: number | undefined
  /** Backoff cooldown in milliseconds after a failed SWR revalidation before retrying (default: 5000). */
  failureCooldownMs?: number | undefined
}

export interface RouteCacheSingleflightResult {
  storedKey: string | undefined
  html: string
  headers: Record<string, string>
}

/** Tracks an in-flight render against scoped `invalidate()` and `clear()` calls so unrelated renders still cache cleanly. */
export interface RouteCacheRender {
  readonly valid: boolean
  finish(): void
}

interface ActiveRender {
  readonly pathname: string
  readonly tags: readonly string[]
  valid: boolean
}

const ActiveRouteRender = class implements RouteCacheRender {
  private _active: ActiveRender
  private _renders: Set<ActiveRender>

  constructor(active: ActiveRender, renders: Set<ActiveRender>) {
    this._active = active
    this._renders = renders
  }

  get valid(): boolean {
    return this._active.valid
  }

  finish(): void {
    this._renders.delete(this._active)
  }
}

const EMPTY_TAGS: readonly string[] = []

export interface CachedRouteEntry {
  /** The key it is stored under, so a holder can tell whether it is still the stored entry. */
  key: string
  html: string
  /** Pre-encoded UTF-8 bytes of `html` so uncompressed hits skip string encoding. */
  utf8?: Uint8Array<ArrayBuffer> | undefined
  bytes: number
  headers: Record<string, string>
  createdAt: number
  freshUntil: number
  staleUntil: number
  staleIfErrorUntil: number
  spec: RouteCacheSpec
  /** Weak validator of `html`, so a revisit can get a 304. */
  etag: string
  compressed: Partial<Record<CompressionEncoding, Uint8Array<ArrayBuffer> | null>>
  /** Prebuilt native Headers instances (with etag, Vary, Content-Encoding, and per-second Age) to avoid per-hit object spreading. */
  prebuilt?: {
    identity: Headers
    vary: Headers
    zstd: Headers
    gzip: Headers
  } | undefined
  ageSec?: number | undefined
}

const routeTextEncoder = new TextEncoder()

export type RouteCacheLookup =
  | { status: 'fresh', entry: CachedRouteEntry }
  | { status: 'stale', entry: CachedRouteEntry }

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_FAILURE_COOLDOWN_MS = 5_000
const MIN_COMPRESS_BYTES = 256
// Campaign and click identifiers: they change who is counted, never what the page shows.
const TRACKING_PARAM_RE = /^(?:utm_.+|gclid|gbraid|wbraid|dclid|fbclid|msclkid|mc_cid|mc_eid)$/
/** Whether `name` is a campaign parameter (`utm_*`, `gclid`, ...) that the cache key and a page's `query` schema leave out. */
export const isTrackingParam = (name: string): boolean => TRACKING_PARAM_RE.test(name)
const TRACKING_SEARCH_RE = /[?&](?:utm_|(?:gclid|gbraid|wbraid|dclid|fbclid|msclkid|mc_cid|mc_eid)(?:[=&]|$))/

/** Formats milliseconds into the cleanest short duration token (`1h`, `30s`, `500ms`). */
export function formatCacheDuration(ms: number): string {
  if (ms === 0)
    return '0s'
  if (ms % 86_400_000 === 0)
    return `${ms / 86_400_000}d`
  if (ms % 3_600_000 === 0)
    return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0)
    return `${ms / 60_000}m`
  if (ms % 1000 === 0)
    return `${ms / 1000}s`
  return `${ms}ms`
}

/** The `Cache-Control` of a cached route under an app `_middleware.ts`: the middleware may gate it, so only the server's own cache, behind the middleware, keeps the render. */
export const GATED_ROUTE_CACHE_CONTROL = 'private, no-cache'

/** Formats a `RouteCacheSpec` concisely for `prunelle inspect`. */
export function formatCacheSpec(spec: RouteCacheSpec): string {
  const tags = spec.tags === undefined ? '' : `,tags=${spec.tags.join('+')}`
  const maxAge = formatCacheDuration(spec.maxAgeMs)
  if (spec.swrMs === spec.maxAgeMs)
    return `${maxAge}${tags}`
  return `${maxAge},swr=${formatCacheDuration(spec.swrMs)}${tags}`
}

/** Returns a copy of `headers` with `cache-control` set to `cacheControl`. */
export function withCacheControl(headers: Record<string, string>, cacheControl: string): Record<string, string> {
  return { ...headers, 'cache-control': cacheControl }
}

function stripTrackingSearch(search: string): string {
  const kept: string[] = []
  for (const part of search.slice(1).split('&')) {
    if (part.length === 0)
      continue
    const eq = part.indexOf('=')
    const name = eq === -1 ? part : part.slice(0, eq)
    if (!TRACKING_PARAM_RE.test(name))
      kept.push(part)
  }
  return kept.length === 0 ? '' : `?${kept.join('&')}`
}

/** Builds a host-scoped cache key so multi-domain deployments never poison one host from another; tracking parameters are left out, so a campaign link reuses the page. */
export function routeCacheKey(url: URL): string {
  if (!TRACKING_SEARCH_RE.test(url.search))
    return `${url.host}${url.pathname}${url.search}`
  return `${url.host}${url.pathname}${stripTrackingSearch(url.search)}`
}

/** Allocation-light cache key directly from `request.url`, avoiding `new URL()` on cache hits. */
export function routeCacheKeyFromUrl(urlStr: string): string {
  const schemeEnd = urlStr.indexOf('://')
  if (schemeEnd === -1)
    return routeCacheKey(new URL(urlStr))
  const hostStart = schemeEnd + 3
  const hashIdx = urlStr.indexOf('#', hostStart)
  const end = hashIdx === -1 ? urlStr.length : hashIdx
  const queryIdx = urlStr.indexOf('?', hostStart)
  const pathEnd = queryIdx !== -1 && queryIdx < end ? queryIdx : end
  // Normalize uppercase host or default ports via URL only when needed; localhost/lowercase hosts skip URL entirely.
  const slashIdx = urlStr.indexOf('/', hostStart)
  if (slashIdx === -1 || slashIdx >= pathEnd)
    return routeCacheKey(new URL(urlStr))
  for (let i = hostStart; i < slashIdx; i++) {
    const c = urlStr.charCodeAt(i)
    if ((c >= 65 && c <= 90) || c === 64)
      return routeCacheKey(new URL(urlStr))
  }
  if ((urlStr.startsWith('http://') && urlStr.slice(slashIdx - 3, slashIdx) === ':80')
    || (urlStr.startsWith('https://') && urlStr.slice(slashIdx - 4, slashIdx) === ':443')) {
    return routeCacheKey(new URL(urlStr))
  }
  // Match URL.search === '' when there is no query string or only a lone trailing '?' before end / '#'.
  if (queryIdx === -1 || queryIdx >= end - 1)
    return urlStr.slice(hostStart, pathEnd)
  const search = urlStr.slice(queryIdx, end)
  if (!TRACKING_SEARCH_RE.test(search))
    return urlStr.slice(hostStart, end)
  return urlStr.slice(hostStart, queryIdx) + stripTrackingSearch(search)
}

// A key is the host, then the path from its first "/", then the query.
function pathnameOfKey(key: string): string {
  const slash = key.indexOf('/')
  if (slash === -1)
    return ''
  const query = key.indexOf('?', slash)
  return key.slice(slash, query === -1 ? undefined : query)
}

function weakEtagOf(html: string): string {
  return `W/"${Bun.hash(html).toString(36)}"`
}

/** Whether a request is eligible to read from or populate the shared route cache. */
export function isCacheableRequest(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return false
  if (hasRegionHeader(request))
    return false
  const cookie = request.headers.get('cookie')
  if (cookie !== null && cookie.includes(`${ACTION_ERROR_COOKIE}=`))
    return false
  return true
}

function compressCachedHtml(html: string, encoding: CompressionEncoding): Uint8Array<ArrayBuffer> | null {
  const rawSize = Buffer.byteLength(html, 'utf8')
  if (rawSize < MIN_COMPRESS_BYTES)
    return null
  const buf = (encoding === 'zstd' ? Bun.zstdCompressSync(html, { level: 3 }) : Bun.gzipSync(html, { level: 6 })) as Uint8Array<ArrayBuffer>
  return buf.byteLength < rawSize ? buf : null
}

/** Bounded LRU cache for rendered HTML routes with stale-while-revalidate deduplication. */
export class RouteCache {
  readonly #map = new Map<string, CachedRouteEntry>()
  readonly #revalidating = new Set<string>()
  readonly #inflight = new Map<string, { promise: Promise<RouteCacheSingleflightResult | undefined>, tags: readonly string[] }>()
  readonly #failedUntil = new Map<string, { until: number, tags: readonly string[] }>()
  readonly #activeRenders = new Set<ActiveRender>()
  readonly #maxEntries: int32
  readonly #maxBytes: int32
  readonly #failureCooldownMs: int32
  #totalBytes: int32 = 0
  #generation: int32 = 0

  constructor(options?: RouteCacheOptions) {
    const entries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES
    const bytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
    const cooldown = options?.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS
    this.#maxEntries = (Number.isFinite(entries) && entries > 0 ? Math.min(Math.floor(entries), 0x7FFF_FFFF) : 0) | 0
    this.#maxBytes = (Number.isFinite(bytes) && bytes > 0 ? Math.min(Math.floor(bytes), 0x7FFF_FFFF) : 0) | 0
    this.#failureCooldownMs = (Number.isFinite(cooldown) && cooldown >= 0 ? Math.min(Math.floor(cooldown), 0x7FFF_FFFF) : DEFAULT_FAILURE_COOLDOWN_MS) | 0
  }

  get size(): number {
    return this.#map.size
  }

  get bytes(): number {
    return this.#totalBytes
  }

  /** Moves on each `invalidate` or `clear`: a coarse epoch counter for callers not tracking scoped renders via `beginRender()`. */
  get generation(): number {
    return this.#generation
  }

  /** Registers an in-flight render for `key` and `tags`; invalidated only if a matching `invalidate()` or `clear()` runs before it finishes. */
  beginRender(key: string, tags: readonly string[] = EMPTY_TAGS): RouteCacheRender {
    const active: ActiveRender = { pathname: pathnameOfKey(key), tags, valid: true }
    this.#activeRenders.add(active)
    return new ActiveRouteRender(active, this.#activeRenders)
  }

  /** Drops the entries whose path and route tags `matches`, and scopes inflight/cooldown/render invalidation to matching keys; returns how many entries it dropped. */
  invalidate(matches: (pathname: string, tags: readonly string[]) => boolean): number {
    this.#generation = (this.#generation + 1) | 0
    let dropped = 0
    for (const [key, entry] of this.#map) {
      if (matches(pathnameOfKey(key), entry.spec.tags ?? EMPTY_TAGS)) {
        this.delete(key)
        dropped++
      }
    }
    for (const [key, inflight] of this.#inflight) {
      if (matches(pathnameOfKey(key), inflight.tags))
        this.#inflight.delete(key)
    }
    for (const [key, failed] of this.#failedUntil) {
      if (matches(pathnameOfKey(key), failed.tags))
        this.#failedUntil.delete(key)
    }
    for (const active of this.#activeRenders) {
      if (matches(active.pathname, active.tags)) {
        active.valid = false
        this.#activeRenders.delete(active)
      }
    }
    return dropped
  }

  hasInflight(key: string): boolean {
    return this.#revalidating.has(key) || this.#inflight.has(key)
  }

  getInflight(key: string): Promise<RouteCacheSingleflightResult | undefined> | undefined {
    return this.#inflight.get(key)?.promise
  }

  trackInflight(key: string, promise: Promise<RouteCacheSingleflightResult | undefined>, tags: readonly string[] = EMPTY_TAGS): void {
    const record = { promise, tags }
    this.#inflight.set(key, record)
    const cleanup = (): void => {
      if (this.#inflight.get(key) === record)
        this.#inflight.delete(key)
    }
    void promise.then(cleanup, cleanup)
  }

  clear(): void {
    this.#generation = (this.#generation + 1) | 0
    this.#map.clear()
    this.#inflight.clear()
    this.#failedUntil.clear()
    this.#totalBytes = 0
    for (const active of this.#activeRenders)
      active.valid = false
    this.#activeRenders.clear()
  }

  delete(key: string): void {
    const prev = this.#map.get(key)
    if (prev === undefined)
      return
    this.#map.delete(key)
    this.#totalBytes = (this.#totalBytes - prev.bytes) | 0
  }

  /** Looks up `key`, returning the entry directly without wrapper allocation (or `undefined` when absent/expired). */
  lookupEntry(key: string, now = Date.now()): CachedRouteEntry | undefined {
    const entry = this.#map.get(key)
    if (entry === undefined)
      return undefined
    if (now >= entry.staleUntil) {
      if (now >= entry.staleIfErrorUntil) {
        this.#map.delete(key)
        this.#totalBytes = (this.#totalBytes - entry.bytes) | 0
      }
      return undefined
    }
    if (this.#map.size > 1) {
      this.#map.delete(key)
      this.#map.set(key, entry)
    }
    return entry
  }

  /** Returns a stale entry still inside its `staleIfError` window after a synchronous miss/revalidation throws. */
  lookupErrorFallback(key: string, now = Date.now()): CachedRouteEntry | undefined {
    const entry = this.#map.get(key)
    if (entry === undefined || (entry.spec.staleIfErrorMs ?? 0) <= 0)
      return undefined
    if (now >= entry.staleIfErrorUntil) {
      this.#map.delete(key)
      this.#totalBytes = (this.#totalBytes - entry.bytes) | 0
      return undefined
    }
    return entry
  }

  /** Looks up `key`, refreshing LRU recency on fresh/stale hits and deleting expired entries. */
  lookup(key: string, now = Date.now()): RouteCacheLookup | undefined {
    const entry = this.lookupEntry(key, now)
    if (entry === undefined)
      return undefined
    return now < entry.freshUntil
      ? { status: 'fresh', entry }
      : { status: 'stale', entry }
  }

  /** Stores rendered HTML and headers under `key`, evicting LRU entries to enforce both caps; skips storing if `render` was invalidated since it started. */
  set(key: string, html: string, headers: Record<string, string>, spec: RouteCacheSpec, now = Date.now(), render?: RouteCacheRender): CachedRouteEntry | undefined {
    if (render !== undefined && !render.valid)
      return undefined
    const utf8 = routeTextEncoder.encode(html)
    const rawBytes = Number(utf8.byteLength)
    if (this.#maxEntries <= 0 || this.#maxBytes <= 0 || rawBytes > this.#maxBytes)
      return undefined
    this.#failedUntil.delete(key)
    const prev = this.#map.get(key)
    if (prev !== undefined) {
      this.#totalBytes = (this.#totalBytes - prev.bytes) | 0
      this.#map.delete(key)
    }
    const etag = weakEtagOf(html)
    const identityRec: Record<string, string> = { ...headers, etag, age: '0' }
    const varyRec: Record<string, string> = { ...identityRec, vary: mergeVaryValue(headers.vary, 'Accept-Encoding') }
    const entry: CachedRouteEntry = {
      key,
      html,
      utf8,
      bytes: rawBytes,
      headers,
      createdAt: now,
      freshUntil: now + spec.maxAgeMs,
      staleUntil: now + spec.maxAgeMs + spec.swrMs,
      staleIfErrorUntil: now + spec.maxAgeMs + Math.max(spec.swrMs, spec.staleIfErrorMs ?? 0),
      spec,
      etag,
      compressed: {},
      prebuilt: {
        identity: new Headers(identityRec),
        vary: new Headers(varyRec),
        zstd: new Headers({ ...varyRec, 'content-encoding': 'zstd' }),
        gzip: new Headers({ ...varyRec, 'content-encoding': 'gzip' }),
      },
      ageSec: 0,
    }
    this.#map.set(key, entry)
    this.#totalBytes = (this.#totalBytes + rawBytes) | 0
    this.#evict(key)
    return entry
  }

  /** Schedules a deduplicated background revalidation for `key`, backing off briefly on failure and reporting via `onError`. */
  revalidate(key: string, task: () => Promise<void>, onError: (error: unknown) => void, now = Date.now(), tags?: readonly string[]): boolean {
    if (this.#revalidating.has(key))
      return false
    const failed = this.#failedUntil.get(key)
    if (failed !== undefined) {
      if (now < failed.until)
        return false
      this.#failedUntil.delete(key)
    }
    const entryTags = tags ?? this.#map.get(key)?.spec.tags ?? EMPTY_TAGS
    this.#revalidating.add(key)
    void Promise.resolve()
      .then(task)
      .then(() => {
        this.#failedUntil.delete(key)
      })
      .catch((error: unknown) => {
        if (this.#failureCooldownMs > 0) {
          this.#failedUntil.set(key, { until: Date.now() + this.#failureCooldownMs, tags: entryTags })
          this.#pruneCooldowns()
        }
        onError(error)
      })
      .finally(() => {
        this.#revalidating.delete(key)
      })
    return true
  }

  #pruneCooldowns(): void {
    const cap = Math.max(this.#maxEntries * 2, 1000)
    if (this.#failedUntil.size <= cap)
      return
    const now = Date.now()
    for (const [k, failed] of this.#failedUntil) {
      if (now >= failed.until)
        this.#failedUntil.delete(k)
    }
  }

  /** Builds a 200 HTML response for a cache hit (`age` included, precompressed variant reused). */
  respondHit(
    entry: CachedRouteEntry,
    request: Request,
    requestId: string,
    compressCache: CompressionCache | undefined,
    now = Date.now(),
    skipMarkHandled = false,
  ): Response {
    const sec = Math.max(0, Math.floor((now - entry.createdAt) / 1000))
    const pre = entry.prebuilt
    if (pre !== undefined) {
      if (entry.ageSec !== sec) {
        entry.ageSec = sec
        const age = String(sec)
        pre.identity.set('age', age)
        pre.vary.set('age', age)
        pre.zstd.set('age', age)
        pre.gzip.set('age', age)
      }
      const send = (body: BodyInit | null, status: number, h: Headers): Response => {
        const res = new Response(body, { status, headers: h })
        res.headers.set('x-request-id', requestId)
        return skipMarkHandled ? res : markCompressionHandled(res)
      }
      const inm = request.headers.get('if-none-match')
      if (inm !== null && etagMatches(inm, entry.etag))
        return send(null, 304, compressCache !== undefined ? pre.vary : pre.identity)
      if (compressCache !== undefined && request.method !== 'HEAD') {
        const enc = pickEncoding(request.headers.get('accept-encoding'))
        if (enc !== undefined) {
          const compressed = this.#getOrCompress(entry, entry.html, enc)
          if (compressed !== null)
            return send(compressed, 200, enc === 'zstd' ? pre.zstd : pre.gzip)
        }
      }
      return send(request.method === 'HEAD' ? null : (entry.utf8 ?? entry.html), 200, compressCache !== undefined ? pre.vary : pre.identity)
    }
    return this.#buildResponse(entry, entry.html, entry.headers, request, requestId, compressCache, String(sec))
  }

  /** Builds a 200 HTML response for a singleflight waiter, looking up the stored entry internally so `CachedRouteEntry` never escapes through `Promise`. */
  respondSharedMiss(
    shared: RouteCacheSingleflightResult,
    request: Request,
    requestId: string,
    compressCache: CompressionCache | undefined,
    serverTiming?: string,
  ): Response {
    const entry = shared.storedKey !== undefined ? this.#map.get(shared.storedKey) : undefined
    return this.#buildResponse(entry, shared.html, shared.headers, request, requestId, compressCache, undefined, serverTiming)
  }

  /** Builds a 200 HTML response for a freshly rendered miss (stored in cache when it fits). */
  respondMiss(
    entry: CachedRouteEntry | undefined,
    html: string,
    headers: Record<string, string>,
    request: Request,
    requestId: string,
    compressCache: CompressionCache | undefined,
    serverTiming?: string,
  ): Response {
    return this.#buildResponse(entry, html, headers, request, requestId, compressCache, undefined, serverTiming)
  }

  #buildResponse(
    entry: CachedRouteEntry | undefined,
    html: string,
    baseHeaders: Record<string, string>,
    request: Request,
    requestId: string,
    compressCache: CompressionCache | undefined,
    age?: string,
    serverTiming?: string,
  ): Response {
    const headers: Record<string, string> = { ...baseHeaders, 'x-request-id': requestId, 'etag': entry?.etag ?? weakEtagOf(html) }
    if (age !== undefined)
      headers.age = age
    if (serverTiming !== undefined)
      headers['server-timing'] = serverTiming
    if (compressCache !== undefined)
      headers.vary = mergeVaryValue(headers.vary, 'Accept-Encoding')
    if (etagMatches(request.headers.get('if-none-match'), headers.etag!))
      return markCompressionHandled(new Response(null, { status: 304, headers }))

    if (compressCache !== undefined && request.method !== 'HEAD') {
      const enc = pickEncoding(request.headers.get('accept-encoding'))
      if (enc !== undefined) {
        const compressed = this.#getOrCompress(entry, html, enc)
        if (compressed !== null) {
          headers['content-encoding'] = enc
          return markCompressionHandled(new Response(compressed, { status: 200, headers }))
        }
      }
    }
    return markCompressionHandled(new Response(request.method === 'HEAD' ? null : html, { status: 200, headers }))
  }

  #getOrCompress(entry: CachedRouteEntry | undefined, html: string, enc: CompressionEncoding): Uint8Array<ArrayBuffer> | null {
    if (entry !== undefined) {
      const existing = entry.compressed[enc]
      if (existing !== undefined)
        return existing
    }
    const buf = compressCachedHtml(html, enc)
    if (entry !== undefined) {
      if (buf === null) {
        entry.compressed[enc] = null
      }
      else if (this.#map.get(entry.key) === entry && entry.bytes + buf.byteLength <= this.#maxBytes) {
        entry.compressed[enc] = buf
        entry.bytes += buf.byteLength
        this.#totalBytes = (this.#totalBytes + buf.byteLength) | 0
        this.#evictEntry(entry)
      }
    }
    return buf
  }

  #evict(keepKey?: string): void {
    while (this.#map.size > this.#maxEntries || this.#totalBytes > this.#maxBytes) {
      const oldest = this.#map.keys().next()
      if (oldest.done)
        break
      const key = oldest.value
      if (key === keepKey && this.#map.size === 1)
        break
      const evicted = this.#map.get(key)!
      this.#map.delete(key)
      this.#totalBytes = (this.#totalBytes - evicted.bytes) | 0
    }
  }

  #evictEntry(keep: CachedRouteEntry): void {
    while (this.#totalBytes > this.#maxBytes) {
      let victimKey: string | undefined
      for (const [k, v] of this.#map) {
        if (v !== keep) {
          victimKey = k
          break
        }
      }
      if (victimKey === undefined)
        break
      const evicted = this.#map.get(victimKey)!
      this.#map.delete(victimKey)
      this.#totalBytes = (this.#totalBytes - evicted.bytes) | 0
    }
  }
}

/** Looks up a cached hit and schedules background revalidation when stale (or returns undefined on stale when `revalidate` is omitted, forcing synchronous revalidation). */
export function serveCachedHit(
  routeCache: RouteCache,
  key: string,
  request: Request,
  requestId: string,
  compressCache: CompressionCache | undefined,
  revalidate: (() => Promise<void>) | undefined,
  onError: (error: unknown) => void,
): Response | undefined {
  const hit = routeCache.lookup(key)
  if (hit === undefined)
    return undefined
  if (hit.status === 'stale') {
    if (revalidate === undefined)
      return undefined
    routeCache.revalidate(key, revalidate, onError, undefined, hit.entry.spec.tags)
  }
  return routeCache.respondHit(hit.entry, request, requestId, compressCache)
}

/** Creates a `RouteCache` unless disabled (`dev`, build prerendering, or `routeCache: false`). */
export function createRouteCache(option: RouteCacheOptions | false | undefined, disabled = false): RouteCache | undefined {
  if (disabled || option === false)
    return undefined
  return new RouteCache(option)
}
