// How often a client may call a plugin route or an action: a sliding window per key, in one store per server bounded in keys and hits, or in the app's shared store.

import type { SharedStore } from './shared-store'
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
  /** Counts a request from `key` and returns 0; past the limit, counts nothing and returns the whole seconds until the next request would pass. `cost` requests (a batch, default 1) count together or not at all: a `cost` above the limit's `max` never passes. A promise when the app shares a `store`. */
  hit(key: string, cost?: number): number | Promise<number>
  /** The seconds `hit(key)` would answer, counting nothing: 0 while `key` is under the limit. */
  peek(key: string): number | Promise<number>
}

export interface RateLimitStore {
  /** A limiter counting in this store, apart from every other limiter's keys; a `name` counts in the shared store, when there is one, with every process giving that name. */
  limiter(limit: Pick<RateLimit, 'max' | 'windowMs'>, name?: string): RateLimiter
  /** Drops the hits older than their window, and the keys left with none; returns how many keys went. */
  sweep(now?: number): number
  readonly size: number
  /** How many limiters count in this process's memory rather than in the shared store. */
  readonly limiters: number
  /** Stops the sweep timer. */
  close(): void
}

export interface RateLimitStoreOptions {
  /** Keys each limiter keeps before its least recently used go (default: 10 000). */
  maxKeys?: number | undefined
  /** Hits each limiter keeps across its keys before its least recently used keys go (default: 1 000 000, about 8 MB per limiter). */
  maxHits?: number | undefined
  /** Where named limiters count, so every process of the app shares their windows. */
  shared?: SharedStore | undefined
}

interface Bucket {
  readonly entries: Map<string, number[]>
  readonly windowMs: number
  hitCount: number
}

const SWEEP_MS = 60_000

// Every store the app made itself and has not closed yet, so `--workers` can tell whether a limiter counts in this process's memory wherever the app made it. A server's own store is not listed: that server asks it directly, and another server's `--workers` warning must not count it.
const openStores = new Set<{ readonly limiters: number }>()

/** How many limiters of every open app-made store count in this process's memory. */
export function memoryLimiters(): number {
  let total = 0
  for (const store of openStores)
    total += store.limiters
  return total
}

/** Throws when a `rateLimit` option cannot count anything, naming where it was set. */
export function assertRateLimit(limit: Pick<RateLimit, 'max' | 'windowMs'>, where: string): void {
  if (!Number.isInteger(limit.max) || limit.max < 1)
    throw new Error(`prunelle: rateLimit.max of ${where} is ${String(limit.max)}; give a whole number of requests, 1 or more.`)
  if (!Number.isFinite(limit.windowMs) || limit.windowMs <= 0)
    throw new Error(`prunelle: rateLimit.windowMs of ${where} is ${String(limit.windowMs)}; give the window in milliseconds, above 0.`)
}

/** Throws unless `cost` is a whole number of 1 or more; returns it. */
export function assertCost(cost: number): number {
  if (!Number.isInteger(cost) || cost < 1)
    throw new Error(`prunelle: rate limit cost is ${String(cost)}; give a whole number of requests, 1 or more.`)
  return cost
}

export function createRateLimitStore(options: RateLimitStoreOptions = {}): RateLimitStore {
  return makeRateLimitStore(options, false)
}

/** A server's own store, which that server counts itself and `memoryLimiters()` leaves out. */
export function createServerRateLimitStore(options: RateLimitStoreOptions): RateLimitStore {
  return makeRateLimitStore(options, true)
}

function makeRateLimitStore(options: RateLimitStoreOptions, own: boolean): RateLimitStore {
  const maxKeys = Math.max(1, options.maxKeys ?? 10_000)
  const maxHits = Math.max(1, options.maxHits ?? 1_000_000)
  // Each limiter owns a bounded LRU map so flooding one endpoint cannot evict keys from another.
  const buckets: Bucket[] = []
  let totalKeys = 0
  let timer: ReturnType<typeof setInterval> | undefined
  const self = {
    get limiters() {
      return buckets.length
    },
  }

  // `slots` is how many hits may stay in the window for the request to fit: `max` for one, `max - cost + 1` for a batch.
  function secondsUntilFree(hits: readonly number[], slots: number, windowMs: number, now: number): number {
    return Math.max(1, Math.ceil((hits[hits.length - slots]! + windowMs - now) / 1000))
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
    limiter(limit, name) {
      const { max, windowMs } = limit
      const shared = options.shared
      if (shared !== undefined && name !== undefined)
        return { hit: async (key, cost = 1) => shared.hit(name, key, max, windowMs, assertCost(cost)), peek: async key => shared.peek(name, key, max, windowMs) }
      const bucket: Bucket = { entries: new Map(), windowMs, hitCount: 0 }
      buckets.push(bucket)
      if (!own)
        openStores.add(self)
      if (timer === undefined) {
        timer = setInterval(sweep, SWEEP_MS)
        timer.unref()
      }
      return {
        hit(key, cost = 1) {
          assertCost(cost)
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
          if (cost > max)
            return Math.ceil(windowMs / 1000)
          if (hits.length + cost > max)
            return secondsUntilFree(hits, max - cost + 1, windowMs, now)
          for (let i = 0; i < cost; i++)
            hits.push(now)
          bucket.hitCount += cost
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
    get limiters() {
      return buckets.length
    },
    close() {
      clearInterval(timer)
      openStores.delete(self)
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
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const HEXTET_RE = /^[\da-f]{1,4}$/i

function parseIpv6Groups(parts: readonly string[], allowDottedLast: boolean): number[] | undefined {
  const out: number[] = []
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (allowDottedLast && i === parts.length - 1 && part.includes('.')) {
      const m = IPV4_RE.exec(part)
      if (m === null)
        return undefined
      const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
      if (octets.some(o => o > 255))
        return undefined
      out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!)
      continue
    }
    if (!HEXTET_RE.test(part))
      return undefined
    out.push(Number.parseInt(part, 16))
  }
  return out
}

/** The address a rate limit counts: an IPv4 address without its port or its `::ffff:` mapping, or the /64 network of an IPv6 address, any of whose 2^64 addresses one host may use. */
export function rateLimitAddress(ip: string): string {
  const bare = BRACKETED_RE.exec(ip)?.[1] ?? IPV4_PORT_RE.exec(ip)?.[1] ?? ip
  const pct = bare.indexOf('%')
  const addr = pct === -1 ? bare : bare.slice(0, pct)
  const halves = addr.split('::')
  if (!addr.includes(':') || halves.length > 2)
    return bare
  const head = parseIpv6Groups(halves[0] === '' ? [] : halves[0]!.split(':'), halves.length === 1)
  const tail = parseIpv6Groups(halves[1] ? halves[1].split(':') : [], halves.length === 2)
  if (head === undefined || tail === undefined)
    return bare
  const zeros = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (zeros < 0 || head.length + zeros + tail.length !== 8)
    return bare
  const full = [...head, ...Array.from({ length: zeros }, () => 0), ...tail]
  if (full[0] === 0 && full[1] === 0 && full[2] === 0 && full[3] === 0 && full[4] === 0 && full[5] === 0xFFFF)
    return `${full[6]! >> 8}.${full[6]! & 0xFF}.${full[7]! >> 8}.${full[7]! & 0xFF}`
  return `${full.slice(0, 4).map(g => g.toString(16)).join(':')}::/64`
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
export async function hitFor<Ctx extends { ip?: string | undefined }>(limiter: RateLimiter, limit: RateLimit<Ctx>, ctx: Ctx): Promise<number> {
  return limiter.hit(rateLimitKey(limit, ctx))
}
