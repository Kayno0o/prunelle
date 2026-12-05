// Bounded in-memory route response cache with stale-while-revalidate (SWR) and per-encoding compression reuse.

import type { CompressionCache, CompressionEncoding } from './compress'
import type { RequestContext } from './http'
import { ACTION_ERROR_COOKIE } from './action'
import { markCompressionHandled, mergeVaryValue, pickEncoding } from './compress'
import { etagMatches } from './http'
import { hasRegionHeader } from './region'

export interface RouteCacheSpec {
  /** Fresh lifetime in milliseconds. */
  maxAgeMs: number
  /** Stale-while-revalidate window in milliseconds (defaults to `maxAgeMs`). */
  swrMs: number
  /** Normalized `Cache-Control` header value (`public, s-maxage=..., stale-while-revalidate=...`). */
  cacheControl: string
  /** Names `invalidateCache({ tag })` drops the route's renders by. */
  tags?: readonly string[] | undefined
}

export interface RouteCacheOptions {
  /** Maximum cached responses kept in memory (default: 500). */
  maxEntries?: number | undefined
  /** Maximum total bytes across cached responses and their compressed variants (default: 32 MiB). */
  maxBytes?: number | undefined
  /** Backoff cooldown in milliseconds after a failed SWR revalidation before retrying (default: 5000). */
  failureCooldownMs?: number | undefined
}

export interface RouteCacheSingleflightResult {
  entry: CachedRouteEntry | undefined
  html: string
  headers: Record<string, string>
}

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
const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i
// Campaign and click identifiers: they change who is counted, never what the page shows.
const TRACKING_PARAM_RE = /^(?:utm_.+|gclid|gbraid|wbraid|dclid|fbclid|msclkid|mc_cid|mc_eid)$/
const TRACKING_SEARCH_RE = /[?&](?:utm_|(?:gclid|gbraid|wbraid|dclid|fbclid|msclkid|mc_cid|mc_eid)(?:[=&]|$))/

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

/** Parses a duration string (`'500ms'`, `'30s'`, `'5m'`, `'1h'`, `'1d'`) or number of seconds into milliseconds. */
export function parseCacheDuration(value: unknown, allowZero = false): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0))
      return undefined
    return Math.round(value * 1000)
  }
  if (typeof value !== 'string')
    return undefined
  const match = DURATION_RE.exec(value.trim())
  if (match === null)
    return undefined
  const amount = Number(match[1])
  const unit = UNIT_MS[match[2]!.toLowerCase()]
  if (!Number.isFinite(amount) || unit === undefined)
    return undefined
  const ms = Math.round(amount * unit)
  if (!Number.isFinite(ms) || (allowZero ? ms < 0 : ms <= 0))
    return undefined
  return ms
}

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

/** Builds a normalized `RouteCacheSpec` with its `Cache-Control` header value. */
export function buildRouteCacheSpec(maxAgeMs: number, swrMs: number = maxAgeMs, tags: readonly string[] = []): RouteCacheSpec {
  const maxAgeSec = Math.max(1, Math.round(maxAgeMs / 1000))
  const swrSec = swrMs === 0 ? 0 : Math.max(1, Math.round(swrMs / 1000))
  return {
    maxAgeMs,
    swrMs,
    cacheControl: `public, s-maxage=${maxAgeSec}, stale-while-revalidate=${swrSec}`,
    ...(tags.length > 0 ? { tags } : {}),
  }
}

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
  if (queryIdx === -1 || queryIdx >= end)
    return urlStr.slice(hostStart, end)
  const search = urlStr.slice(queryIdx, end)
  if (!TRACKING_SEARCH_RE.test(search))
    return urlStr.slice(hostStart, end)
  return urlStr.slice(hostStart, queryIdx) + stripTrackingSearch(search)
}

// A key is the host, then the path from its first "/", then the query.
function pathnameOfKey(key: string): string {
  const slash = key.indexOf('/')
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
  readonly #inflight = new Map<string, Promise<RouteCacheSingleflightResult | undefined>>()
  readonly #failedUntil = new Map<string, number>()
  readonly #maxEntries: number
  readonly #maxBytes: number
  readonly #failureCooldownMs: number
  #totalBytes = 0
  #generation = 0

  constructor(options?: RouteCacheOptions) {
    const entries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES
    const bytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
    const cooldown = options?.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS
    this.#maxEntries = Number.isFinite(entries) && entries > 0 ? Math.floor(entries) : 0
    this.#maxBytes = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0
    this.#failureCooldownMs = Number.isFinite(cooldown) && cooldown >= 0 ? Math.floor(cooldown) : DEFAULT_FAILURE_COOLDOWN_MS
  }

  get size(): number {
    return this.#map.size
  }

  get bytes(): number {
    return this.#totalBytes
  }

  /** Moves on each `invalidate`: a render begun under an older generation may have read what it dropped, so it is not stored. */
  get generation(): number {
    return this.#generation
  }

  /** Drops the entries whose path and route tags `matches`, and lets no request wait on a render begun before; returns how many entries it dropped. */
  invalidate(matches: (pathname: string, tags: readonly string[]) => boolean): number {
    this.#generation++
    let dropped = 0
    for (const [key, entry] of this.#map) {
      if (matches(pathnameOfKey(key), entry.spec.tags ?? [])) {
        this.delete(key)
        dropped++
      }
    }
    this.#inflight.clear()
    this.#failedUntil.clear()
    return dropped
  }

  hasInflight(key: string): boolean {
    return this.#revalidating.has(key) || this.#inflight.has(key)
  }

  getInflight(key: string): Promise<RouteCacheSingleflightResult | undefined> | undefined {
    return this.#inflight.get(key)
  }

  trackInflight(key: string, promise: Promise<RouteCacheSingleflightResult | undefined>): void {
    this.#inflight.set(key, promise)
    const cleanup = (): void => {
      if (this.#inflight.get(key) === promise)
        this.#inflight.delete(key)
    }
    void promise.then(cleanup, cleanup)
  }

  clear(): void {
    this.#map.clear()
    this.#failedUntil.clear()
    this.#totalBytes = 0
  }

  delete(key: string): void {
    const prev = this.#map.get(key)
    if (prev === undefined)
      return
    this.#map.delete(key)
    this.#totalBytes -= prev.bytes
  }

  /** Looks up `key`, returning the entry directly without wrapper allocation (or `undefined` when absent/expired). */
  lookupEntry(key: string, now = Date.now()): CachedRouteEntry | undefined {
    const entry = this.#map.get(key)
    if (entry === undefined)
      return undefined
    if (now >= entry.staleUntil) {
      this.#map.delete(key)
      this.#totalBytes -= entry.bytes
      return undefined
    }
    if (this.#map.size > 1) {
      this.#map.delete(key)
      this.#map.set(key, entry)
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

  /** Stores rendered HTML and headers under `key`, evicting LRU entries to enforce both caps. */
  set(key: string, html: string, headers: Record<string, string>, spec: RouteCacheSpec, now = Date.now()): CachedRouteEntry | undefined {
    const utf8 = routeTextEncoder.encode(html)
    const rawBytes = utf8.byteLength
    if (this.#maxEntries <= 0 || this.#maxBytes <= 0 || rawBytes > this.#maxBytes)
      return undefined
    this.#failedUntil.delete(key)
    const prev = this.#map.get(key)
    if (prev !== undefined) {
      this.#totalBytes -= prev.bytes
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
    this.#totalBytes += rawBytes
    this.#evict(key)
    return entry
  }

  /** Schedules a deduplicated background revalidation for `key`, backing off briefly on failure and reporting via `onError`. */
  revalidate(key: string, task: () => Promise<void>, onError: (error: unknown) => void, now = Date.now()): boolean {
    if (this.#revalidating.has(key))
      return false
    const cooldownUntil = this.#failedUntil.get(key)
    if (cooldownUntil !== undefined) {
      if (now < cooldownUntil)
        return false
      this.#failedUntil.delete(key)
    }
    this.#revalidating.add(key)
    void Promise.resolve()
      .then(task)
      .then(() => {
        this.#failedUntil.delete(key)
      })
      .catch((error: unknown) => {
        if (this.#failureCooldownMs > 0) {
          this.#failedUntil.set(key, Date.now() + this.#failureCooldownMs)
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
    for (const [k, until] of this.#failedUntil) {
      if (now >= until)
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
        this.#totalBytes += buf.byteLength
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
      this.#totalBytes -= evicted.bytes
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
      this.#totalBytes -= evicted.bytes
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
    routeCache.revalidate(key, revalidate, onError)
  }
  return routeCache.respondHit(hit.entry, request, requestId, compressCache)
}

/** Creates a `RouteCache` unless disabled (`dev`, build prerendering, or `routeCache: false`). */
export function createRouteCache(option: RouteCacheOptions | false | undefined, disabled = false): RouteCache | undefined {
  if (disabled || option === false)
    return undefined
  return new RouteCache(option)
}

const PRIVATE_HEADER_NAMES = new Set(['cookie', 'authorization'])
const BULK_HEADER_KEYS = new Set<PropertyKey>(['entries', 'values', 'keys', 'forEach', 'toJSON', 'getSetCookie', Symbol.iterator])

export interface PrivateReadTracker {
  readonly ctx: RequestContext
  readonly locals: RequestContext['locals']
  readonly consent: RequestContext['consent']
  readonly didReadPrivate: () => boolean
}

function wrapTrackedHeaders(headers: Headers, mark: () => void): Headers {
  return new Proxy(headers, {
    get(target, prop) {
      if (prop === 'get' || prop === 'has') {
        const fn = target[prop].bind(target) as (name: string) => unknown
        return (name: string) => {
          if (PRIVATE_HEADER_NAMES.has(String(name).toLowerCase()))
            mark()
          return fn(name)
        }
      }
      if (BULK_HEADER_KEYS.has(prop) || (typeof prop === 'string' && PRIVATE_HEADER_NAMES.has(prop.toLowerCase())))
        mark()
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
    ownKeys(target) {
      mark()
      return Reflect.ownKeys(target)
    },
  })
}

const urlDerivedLocals = new WeakMap<object, ReadonlySet<PropertyKey>>()

/** Records the `ctx.locals` keys plugin rewrites set (`locale` from `/fr/...`): a rewrite reads the URL, which keys the cache, so reading them later is not private. */
export function markUrlDerivedLocals(locals: object): void {
  urlDerivedLocals.set(locals, new Set(Reflect.ownKeys(locals)))
}

/** Tracks runtime reads of per-visitor request data on a cached route so private HTML is never stored or shared. */
export function trackPrivateReads(ctx: RequestContext): PrivateReadTracker {
  let readPrivate = false
  const mark = (): void => { readPrivate = true }
  const fromUrl = urlDerivedLocals.get(ctx.locals)
  const markUnlessFromUrl = (prop: PropertyKey): void => {
    if (fromUrl?.has(prop) !== true)
      mark()
  }
  const locals = new Proxy(ctx.locals, {
    get(target, prop, receiver) {
      markUnlessFromUrl(prop)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      markUnlessFromUrl(prop)
      return Reflect.has(target, prop)
    },
    ownKeys(target) {
      mark()
      return Reflect.ownKeys(target)
    },
  })
  const consent: RequestContext['consent'] = ctx.consent !== undefined
    ? new Proxy(ctx.consent, {
        get(target, prop) {
          mark()
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
        },
      })
    : ctx.consent
  let headersProxy: Headers | undefined
  const request = new Proxy(ctx.request, {
    get(target, prop) {
      if (prop === 'headers')
        return headersProxy ??= wrapTrackedHeaders(target.headers, mark)
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  const trackedCtx: RequestContext = {
    url: ctx.url,
    params: ctx.params,
    requestId: ctx.requestId,
    region: ctx.region,
    json: ctx.json,
    text: ctx.text,
    redirect: ctx.redirect,
    deny: ctx.deny,
    get request() { return request },
    get cookies() { mark(); return ctx.cookies },
    get locals() { return locals },
    get consent() { mark(); return consent },
    get ip() { mark(); return ctx.ip },
  }
  return { ctx: trackedCtx, locals, consent, didReadPrivate: () => readPrivate }
}
