// Bearer-token resolution, request authorization (static token and custom `authenticate` hook),
// and batch-aware POST rate limiting for @prunellejs/mcp.

import type { RateLimit, RateLimiter, RequestContext } from 'prunelle/server'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { rateLimitKey, safeEqual } from 'prunelle/server'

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

/** Per-request visibility predicate for `tools/list`, evaluated after `authenticate`. */
export type McpCanListTool = (toolName: string, ctx: RequestContext) => boolean | Promise<boolean>

/** Per-call authorizer evaluated after `authenticate` before a tool runs; return `false` or a denial string to reject without running the handler. */
export type McpAuthorizeTool = (
  toolName: string,
  input: unknown,
  ctx: RequestContext,
) => boolean | string | Promise<boolean | string>

/** The shortest bearer token the endpoint accepts: 32 bytes, the size of a random key. */
export const MIN_TOKEN_BYTES = 32
/** Wrong or missing bearer tokens one client may send per window before the endpoint answers 429. */
export const FAILED_AUTH_MAX = 10
export const FAILED_AUTH_WINDOW_MS = 60_000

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

/** Counts a request of `cost` calls (a JSON-RPC batch) against the endpoint's limit together, so a refused batch burns nothing. */
export function createPostTokenConsumer(
  serverRateLimit: RateLimit<RequestContext> | undefined,
  postLimiter: RateLimiter | undefined,
): ((ctx: RequestContext, cost: number) => Promise<Response | undefined>) | undefined {
  if (postLimiter === undefined || serverRateLimit === undefined)
    return undefined
  return async (ctx, cost) => {
    const retryAfter = await postLimiter.hit(rateLimitKey(serverRateLimit, ctx), cost)
    return retryAfter > 0 ? mcpTooManyRequests(retryAfter) : undefined
  }
}
