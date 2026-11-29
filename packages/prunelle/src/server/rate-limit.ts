// How often a client may call a plugin route or an action: a sliding window per key, in one store per server bounded in keys and hits.

import { nodeEnv } from './env'

export interface RateLimit<Ctx extends { ip?: string | undefined } = { ip?: string | undefined }> {
  /** Requests a key may make per window. */
  max: number
  /** Window length in ms. */
  windowMs: number
  /** What a client is counted by (default: its address, `ctx.ip` as `trustProxy` reads it); `undefined` falls back to the address. */
  key?: ((ctx: Ctx) => string | undefined) | undefined
}

export interface RateLimiter {
  /** Counts a request from `key` and returns 0; past the limit, counts nothing and returns the whole seconds until the next request would pass. */
  hit(key: string): number
  /** The seconds `hit(key)` would answer, counting nothing: 0 while `key` is under the limit. */
  peek(key: string): number
}

export interface RateLimitStore {
  /** A limiter counting in this store, apart from every other limiter's keys. */
  limiter(limit: Pick<RateLimit, 'max' | 'windowMs'>): RateLimiter
  /** Drops the hits older than their window, and the keys left with none; returns how many keys went. */
  sweep(now?: number): number
  readonly size: number
  /** Stops the sweep timer. */
  close(): void
}

export interface RateLimitStoreOptions {
  /** Keys kept before the least recently used go (default: 10 000). */
  maxKeys?: number | undefined
  /** Hits kept across all keys before the least recently used keys go (default: 1 000 000, about 8 MB). */
  maxHits?: number | undefined
}

interface Bucket {
  readonly entries: Map<string, number[]>
  readonly windowMs: number
  hitCount: number
}

const SWEEP_MS = 60_000

/** Throws when a `rateLimit` option cannot count anything, naming where it was set. */
export function assertRateLimit(limit: Pick<RateLimit, 'max' | 'windowMs'>, where: string): void {
  if (!Number.isInteger(limit.max) || limit.max < 1)
    throw new Error(`prunelle: rateLimit.max of ${where} is ${String(limit.max)}; give a whole number of requests, 1 or more.`)
  if (!Number.isFinite(limit.windowMs) || limit.windowMs <= 0)
    throw new Error(`prunelle: rateLimit.windowMs of ${where} is ${String(limit.windowMs)}; give the window in milliseconds, above 0.`)
}

export function createRateLimitStore(options: RateLimitStoreOptions = {}): RateLimitStore {
  const maxKeys = Math.max(1, options.maxKeys ?? 10_000)
  const maxHits = Math.max(1, options.maxHits ?? 1_000_000)
  // Each limiter owns a bounded LRU map so flooding one endpoint cannot evict keys from another.
  const buckets: Bucket[] = []
  let totalKeys = 0
  let timer: ReturnType<typeof setInterval> | undefined

  function secondsUntilFree(hits: readonly number[], max: number, windowMs: number, now: number): number {
    return Math.max(1, Math.ceil((hits[hits.length - max]! + windowMs - now) / 1000))
  }

  function trim(bucket: Bucket, hits: number[], now: number): void {
    const cutoff = now - bucket.windowMs
    let stale = 0
    while (stale < hits.length && hits[stale]! <= cutoff)
      stale++
    if (stale > 0) {
      hits.splice(0, stale)
      bucket.hitCount -= stale
    }
  }

  function sweep(now = Date.now()): number {
    let removed = 0
    for (const bucket of buckets) {
      for (const [key, hits] of bucket.entries) {
        trim(bucket, hits, now)
        if (hits.length === 0) {
          bucket.entries.delete(key)
          totalKeys--
          removed++
        }
      }
    }
    return removed
  }

  function evict(bucket: Bucket): void {
    while (bucket.entries.size > maxKeys || bucket.hitCount > maxHits) {
      const [key, hits] = bucket.entries.entries().next().value!
      bucket.entries.delete(key)
      bucket.hitCount -= hits.length
      totalKeys--
    }
  }

  return {
    limiter(limit) {
      const { max, windowMs } = limit
      const bucket: Bucket = { entries: new Map(), windowMs, hitCount: 0 }
      buckets.push(bucket)
      if (timer === undefined) {
        timer = setInterval(sweep, SWEEP_MS)
        timer.unref()
      }
      return {
        hit(key) {
          const now = Date.now()
          const existing = bucket.entries.get(key)
          const hits = existing ?? []
          if (existing !== undefined) {
            trim(bucket, hits, now)
            bucket.entries.delete(key)
          }
          else {
            totalKeys++
          }
          bucket.entries.set(key, hits)
          if (hits.length >= max)
            return secondsUntilFree(hits, max, windowMs, now)
          hits.push(now)
          bucket.hitCount++
          evict(bucket)
          return 0
        },
        peek(key) {
          const hits = bucket.entries.get(key)
          if (hits === undefined)
            return 0
          const now = Date.now()
          trim(bucket, hits, now)
          return hits.length >= max ? secondsUntilFree(hits, max, windowMs, now) : 0
        },
      }
    },
    sweep,
    get size() {
      return totalKeys
    },
    close() {
      clearInterval(timer)
      timer = undefined
    },
  }
}

/** The 429 a limited route or action answers a client calling from script. */
export function tooManyRequests(retryAfter: number): Response {
  return Response.json({ ok: false, status: 429, error: 'Too many requests' }, { status: 429, headers: { 'retry-after': String(retryAfter) } })
}

// One warning per limit declaration, so a test or a second server does not inherit another's silence.
const warnedMissingIp = new WeakSet<object>()

const BRACKETED_RE = /^\[([^\]]+)\](?::\d+)?$/
const IPV4_PORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/
const MAPPED_IPV4_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i
const HEXTET_RE = /^[\da-f]{1,4}$/i

/** The address a rate limit counts: an IPv4 address without its port or its `::ffff:` mapping, or the /64 network of an IPv6 address, any of whose 2^64 addresses one host may use. */
export function rateLimitAddress(ip: string): string {
  const bare = BRACKETED_RE.exec(ip)?.[1] ?? IPV4_PORT_RE.exec(ip)?.[1] ?? ip
  const addr = MAPPED_IPV4_RE.exec(bare)?.[1] ?? bare
  const halves = addr.split('::')
  if (!addr.includes(':') || halves.length > 2)
    return addr
  const head = halves[0] === '' ? [] : halves[0]!.split(':')
  const tail = halves[1] ? halves[1].split(':') : []
  // A dotted IPv4 ending holds the last two groups.
  const tailGroups = tail.length + (tail.at(-1)?.includes('.') === true ? 1 : 0)
  const zeros = halves.length === 2 ? 8 - head.length - tailGroups : 0
  const groups = [...head, ...Array.from({ length: Math.max(0, zeros) }, () => '0'), ...tail].slice(0, 4)
  if (groups.length < 4 || !groups.every(g => HEXTET_RE.test(g)))
    return addr
  return `${groups.map(g => Number.parseInt(g, 16).toString(16)).join(':')}::/64`
}

/** The key `limit` counts `ctx` under: the limit's own `key`, else the client's network (`rateLimitAddress`), else one shared fallback that warns in production. */
export function rateLimitKey<Ctx extends { ip?: string | undefined }>(limit: RateLimit<Ctx>, ctx: Ctx): string {
  const custom = limit.key?.(ctx)
  if (custom !== undefined)
    return `k:${custom}`
  if (ctx.ip !== undefined && ctx.ip !== '')
    return `ip:${rateLimitAddress(ctx.ip)}`
  if (!warnedMissingIp.has(limit) && nodeEnv() === 'production') {
    warnedMissingIp.add(limit)
    console.warn('prunelle: rateLimit ran with no client IP (ctx.ip is undefined); configure trustProxy in prunelle.config.ts or pass remoteIp to app.handle() so callers do not share one fallback bucket.')
  }
  return 'ip:unknown'
}

/** Counts `ctx` against `limiter` under `rateLimitKey`; returns 0 or the seconds to wait. */
export function hitFor<Ctx extends { ip?: string | undefined }>(limiter: RateLimiter, limit: RateLimit<Ctx>, ctx: Ctx): number {
  return limiter.hit(rateLimitKey(limit, ctx))
}
