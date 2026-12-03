// Bearer-token resolution, request authorization (static token and custom `authenticate` hook),
// and batch-aware POST rate limiting for @prunellejs/mcp.

import type { RateLimit, RateLimiter, RequestContext, SharedStore } from 'prunelle/server'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { rateLimitKey } from 'prunelle/internal/server'
import { safeEqual } from 'prunelle/server'

export type McpTokenSource =
  | string
  | { env: string }
  | { file: string }
  | (() => string | undefined | Promise<string | undefined>)

/**
 * Custom bearer-token authenticator: receives the extracted bearer token and request context.
 * Populate `ctx.locals` (for example `ctx.locals.user`) when authenticated, and return `true`
 * (or any truthy value) to allow the request, or `false` / `null` / `undefined` to reject with `401`.
 */
export type McpAuthenticator = (
  token: string,
  ctx: RequestContext,
) => boolean | object | string | number | null | undefined | Promise<boolean | object | string | number | null | undefined>

/** The shortest bearer token the endpoint accepts: 32 bytes, the size of a random key. */
export const MIN_TOKEN_BYTES = 32
/** Wrong or missing bearer tokens one client may send per window before the endpoint answers 429. */
export const FAILED_AUTH_MAX = 10
export const FAILED_AUTH_WINDOW_MS = 60_000

const MCP_POST_SCOPE = '@prunellejs/mcp:post'

interface CachedTokenFile {
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
  token: string | undefined
}

export function createTokenFileReader(): (filePath: string) => Promise<string | undefined> {
  const cache = new Map<string, CachedTokenFile>()

  return async (filePath: string): Promise<string | undefined> => {
    try {
      const info = await stat(filePath, { bigint: true })
      const prev = cache.get(filePath)
      if (
        prev !== undefined
        && prev.mtimeNs === info.mtimeNs
        && prev.ctimeNs === info.ctimeNs
        && prev.size === info.size
        && prev.ino === info.ino
      ) {
        return prev.token
      }
      const raw = (await readFile(filePath, 'utf8')).trim()
      const token = raw.length > 0 ? raw : undefined
      cache.set(filePath, {
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        size: info.size,
        ino: info.ino,
        token,
      })
      return token
    }
    catch {
      cache.delete(filePath)
      return undefined
    }
  }
}

export async function resolveToken(
  src: McpTokenSource | undefined,
  readTokenFile: (filePath: string) => Promise<string | undefined>,
  root: string,
): Promise<string | undefined> {
  if (src === undefined)
    return undefined
  if (typeof src === 'function') {
    const val = (await src())?.trim()
    return val && val.length > 0 ? val : undefined
  }
  if (typeof src === 'string') {
    const val = src.trim()
    return val.length > 0 ? val : undefined
  }
  if ('env' in src) {
    const val = process.env[src.env]?.trim()
    return val && val.length > 0 ? val : undefined
  }
  if ('file' in src)
    return readTokenFile(resolve(root, src.file))
  return undefined
}

function extractBearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization')
  if (header === null)
    return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match)
    return undefined
  const token = match[1]?.trim()
  return token && token.length > 0 ? token : undefined
}

export function mcpTooManyRequests(retryAfter: number): Response {
  return Response.json(
    { ok: false, status: 429, error: 'Too many requests' },
    { status: 429, headers: { 'retry-after': String(retryAfter) } },
  )
}

function unauthorized(): Response {
  return Response.json(
    { error: 'Unauthorized' },
    { status: 401, headers: { 'www-authenticate': 'Bearer' } },
  )
}

export function createAuthorizer(
  tokenSource: McpTokenSource | undefined,
  authenticate: McpAuthenticator | undefined,
  readTokenFile: (filePath: string) => Promise<string | undefined>,
  root: string,
  failedAuthLimit: RateLimit<RequestContext>,
  failures: RateLimiter,
): (ctx: RequestContext) => Promise<Response | undefined> {
  return async (ctx) => {
    let configured: string | undefined
    if (tokenSource !== undefined) {
      configured = await resolveToken(tokenSource, readTokenFile, root)
      if (configured === undefined || Buffer.byteLength(configured) < MIN_TOKEN_BYTES)
        return new Response('Not Found', { status: 404 })
    }
    else if (authenticate === undefined) {
      return new Response('Not Found', { status: 404 })
    }

    const key = rateLimitKey(failedAuthLimit, ctx)
    const retryAfter = await failures.peek(key)
    if (retryAfter > 0)
      return mcpTooManyRequests(retryAfter)

    const provided = extractBearerToken(ctx.request)
    if (provided === undefined) {
      await failures.hit(key)
      return unauthorized()
    }

    if (configured !== undefined && !safeEqual(provided, configured)) {
      await failures.hit(key)
      return unauthorized()
    }

    if (authenticate !== undefined) {
      let allowed: unknown
      try {
        allowed = await authenticate(provided, ctx)
      }
      catch {
        await failures.hit(key)
        return unauthorized()
      }
      if (!allowed) {
        await failures.hit(key)
        return unauthorized()
      }
    }

    return undefined
  }
}

// Consumes `count` hits in one SQL statement (SQLite) or one locked transaction (Postgres), avoiding N sequential round-trips per JSON-RPC batch.
async function hitSharedBatch(
  shared: SharedStore,
  scope: string,
  key: string,
  count: number,
  max: number,
  windowMs: number,
): Promise<number> {
  if (count > max)
    return Math.max(1, Math.ceil(windowMs / 1000))
  const now = Date.now()
  const expires = now + windowMs
  const cutoff = now - windowMs
  const insertBatch = async (tx: SharedStore['sql']): Promise<number> => {
    const inserted = await tx`with recursive seq(n) as (select 1 union all select n + 1 from seq where n < ${count}) insert into prunelle_rate_hits (scope, key, at, expires) select ${scope}, ${key}, ${now}, ${expires} from seq where (select count(*) from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${cutoff}) + ${count} <= ${max}`
    return inserted.count
  }
  const insertedCount = shared.kind === 'sqlite'
    ? await insertBatch(shared.sql)
    : await shared.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`${scope}\n${key}`}))`
      return insertBatch(tx)
    })
  if (insertedCount > 0)
    return 0
  const keep = max - count
  const rows: { at: number | string }[] = await shared.sql`select at from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${cutoff} order by at desc limit ${keep + 1}`
  if (rows.length <= keep)
    return 1
  return Math.max(1, Math.ceil((Number(rows[keep]!.at) + windowMs - now) / 1000))
}

export function createPostTokenConsumer(
  serverRateLimit: RateLimit<RequestContext> | undefined,
  postLimiter: RateLimiter | undefined,
  sharedStore: SharedStore | undefined,
): ((ctx: RequestContext, count: number) => Promise<Response | undefined>) | undefined {
  if (postLimiter === undefined || serverRateLimit === undefined)
    return undefined
  return async (ctx: RequestContext, count: number): Promise<Response | undefined> => {
    if (count <= 0)
      return undefined
    const key = rateLimitKey(serverRateLimit, ctx)
    if (count === 1) {
      const retryAfter = await postLimiter.hit(key)
      return retryAfter > 0 ? mcpTooManyRequests(retryAfter) : undefined
    }
    if (sharedStore !== undefined) {
      const retryAfter = await hitSharedBatch(sharedStore, MCP_POST_SCOPE, key, count, serverRateLimit.max, serverRateLimit.windowMs)
      return retryAfter > 0 ? mcpTooManyRequests(retryAfter) : undefined
    }
    if (count > serverRateLimit.max)
      return mcpTooManyRequests(Math.max(1, Math.ceil(serverRateLimit.windowMs / 1000)))
    for (let i = 0; i < count; i++) {
      const retryAfter = await postLimiter.hit(key)
      if (retryAfter > 0)
        return mcpTooManyRequests(retryAfter)
    }
    return undefined
  }
}
