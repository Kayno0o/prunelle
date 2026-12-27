// Pure route cache duration parsing and spec construction, kept dependency-free so build/compiler never pull in server HTTP/zlib modules.

export interface RouteCacheSpec {
  /** Fresh lifetime in milliseconds. */
  maxAgeMs: number
  /** Stale-while-revalidate window in milliseconds (defaults to `maxAgeMs`). */
  swrMs: number
  /** Stale-if-error window in milliseconds: serves the stale entry when a miss or revalidation throws. */
  staleIfErrorMs?: number | undefined
  /** Normalized `Cache-Control` header value (`public, s-maxage=..., stale-while-revalidate=...`). */
  cacheControl: string
  /** Names `invalidateCache({ tag })` drops the route's renders by. */
  tags?: readonly string[] | undefined
}

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i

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

/** Builds a normalized `RouteCacheSpec` with its `Cache-Control` header value. */
export function buildRouteCacheSpec(maxAgeMs: number, swrMs: number = maxAgeMs, tags: readonly string[] = [], staleIfErrorMs = 0): RouteCacheSpec {
  const maxAgeSec = Math.max(1, Math.round(maxAgeMs / 1000))
  const swrSec = swrMs === 0 ? 0 : Math.max(1, Math.round(swrMs / 1000))
  const sieSec = staleIfErrorMs === 0 ? 0 : Math.max(1, Math.round(staleIfErrorMs / 1000))
  return {
    maxAgeMs,
    swrMs,
    ...(staleIfErrorMs > 0 ? { staleIfErrorMs } : {}),
    cacheControl: `public, s-maxage=${maxAgeSec}, stale-while-revalidate=${swrSec}${sieSec > 0 ? `, stale-if-error=${sieSec}` : ''}`,
    ...(tags.length > 0 ? { tags } : {}),
  }
}
