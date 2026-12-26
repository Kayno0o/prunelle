// Server observability helpers: `/_pru/health` probes, fast request IDs (`x-request-id`), and the phases a request goes through (dev `Server-Timing`, the access log and `onRequestEnd` hooks).

import type { Middleware, RequestContext } from './http'
import type { TrustProxy } from './security'
import { proxyHops } from './security'

export type HealthCheckResult = boolean | void | { ok: boolean, message?: string | undefined }
export type HealthCheckFn = () => HealthCheckResult | Promise<HealthCheckResult>
export type HealthCheckConfig = HealthCheckFn | Record<string, HealthCheckFn>

export interface HealthCheckEntry {
  name: string
  fn: HealthCheckFn
}

export interface HealthCheckOutcome {
  ok: boolean
  message?: string | undefined
  error?: string | undefined
}

export type RequestPhaseName = 'middleware' | 'load' | 'render' | 'stream'

export interface PhaseTiming {
  middleware?: number | undefined
  load?: number | undefined
  render?: number | undefined
  stream?: number | undefined
  /** When each phase began (`performance.now()`), kept for a request the access log or an `onRequestEnd` hook hears. */
  starts?: Partial<Record<RequestPhaseName, number>> | undefined
  /** Measured for those hooks in production, never sent as `Server-Timing`. */
  headerless?: true | undefined
  /** The route template that answered (`/blog/:slug`), told to those hooks. */
  route?: string | undefined
}

export type RequestIdResolver = (request: Request) => string

const MAX_REQUEST_ID_LEN = 128

function randomBootPrefix(): string {
  const bytes = new Uint8Array(4)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < 4; i++)
    hex += bytes[i]!.toString(16).padStart(2, '0')
  return hex
}

/** Validates an incoming proxy `x-request-id`: non-empty, <= 128 chars, restricted to `[A-Za-z0-9._:/-]`. */
export function isSafeRequestId(id: string): boolean {
  const len = id.length
  if (len === 0 || len > MAX_REQUEST_ID_LEN)
    return false
  for (let i = 0; i < len; i++) {
    const c = id.charCodeAt(i)
    const ok = (c >= 48 && c <= 57)
      || (c >= 65 && c <= 90)
      || (c >= 97 && c <= 122)
      || c === 45 || c === 46 || c === 47 || c === 58 || c === 95
    if (!ok)
      return false
  }
  return true
}

const trustsProxyHeader = (trustProxy: TrustProxy): boolean => proxyHops(trustProxy) > 0

/** Fast per-server request ID resolver: 8-char random boot prefix + base36 counter (zero `randomUUID` / regex per request). */
export function createRequestIdResolver(trustProxy: TrustProxy): RequestIdResolver {
  const bootId = randomBootPrefix()
  let seq = 0
  if (!trustsProxyHeader(trustProxy))
    return () => `${bootId}-${(++seq).toString(36)}`
  return (request: Request): string => {
    const incoming = request.headers.get('x-request-id')
    if (incoming !== null && isSafeRequestId(incoming))
      return incoming
    return `${bootId}-${(++seq).toString(36)}`
  }
}

const fallbackBootId = randomBootPrefix()
let fallbackSeq = 0

/** Fallback request ID for direct `makeRequestContext()` calls outside a running server. */
export function resolveFallbackRequestId(request: Request, trustProxy: TrustProxy): string {
  if (trustsProxyHeader(trustProxy)) {
    const incoming = request.headers.get('x-request-id')
    if (incoming !== null && isSafeRequestId(incoming))
      return incoming
  }
  return `${fallbackBootId}-${(++fallbackSeq).toString(36)}`
}

/** Attaches `x-request-id` in place when mutable, rebuilding only for immutable responses. */
export function withRequestId(res: Response, requestId: string): Response {
  if (res.headers.has('x-request-id'))
    return res
  try {
    res.headers.set('x-request-id', requestId)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    headers.set('x-request-id', requestId)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

// The timings of the requests something listens to, set where the request enters the server and read wherever a phase runs.
const observedTimings = new WeakMap<Request, PhaseTiming>()
let activeObserved = 0

/** Starts measuring the phases of `request`, for the access log or an `onRequestEnd` hook. */
export function observeTiming(request: Request, isDev: boolean): PhaseTiming {
  const timing: PhaseTiming = isDev ? { starts: {} } : { starts: {}, headerless: true }
  observedTimings.set(request, timing)
  activeObserved++
  return timing
}

/** Releases per-request timing tracking once an observed request finishes. */
export function unobserveTiming(request: Request): void {
  if (observedTimings.delete(request) && activeObserved > 0)
    activeObserved--
}

/** Tells the access log and `onRequestEnd` hooks which route template answered `request`, when one listens. */
export function noteRoute(request: Request, route: string): void {
  if (activeObserved === 0)
    return
  const timing = observedTimings.get(request)
  if (timing !== undefined)
    timing.route = route
}

export const createTiming = (isDev: boolean, request: Request): PhaseTiming | undefined =>
  activeObserved === 0 ? (isDev ? {} : undefined) : (observedTimings.get(request) ?? (isDev ? {} : undefined))

export const startTimer = (timing: PhaseTiming | undefined): number => (timing !== undefined ? performance.now() : 0)

export function endTimer(timing: PhaseTiming | undefined, phase: RequestPhaseName, start: number): void {
  if (timing === undefined)
    return
  timing[phase] = performance.now() - start
  if (timing.starts !== undefined)
    timing.starts[phase] = start
}

/** Completes an in-progress `timing.render` start timestamp and formats the `Server-Timing` header value. */
export function finishRenderTiming(timing: PhaseTiming): string | undefined {
  if (timing.render !== undefined)
    endTimer(timing, 'render', timing.render)
  return formatServerTiming(timing)
}

/** Formats dev-only `Server-Timing` phases (returns `undefined` in production or when no phases ran). */
export function formatServerTiming(timing: PhaseTiming | undefined): string | undefined {
  if (timing === undefined || timing.headerless === true)
    return undefined
  const parts: string[] = []
  if (timing.middleware !== undefined)
    parts.push(`middleware;dur=${timing.middleware.toFixed(2)}`)
  if (timing.load !== undefined)
    parts.push(`load;dur=${timing.load.toFixed(2)}`)
  if (timing.render !== undefined)
    parts.push(`render;dur=${timing.render.toFixed(2)}`)
  if (timing.stream !== undefined)
    parts.push(`stream;dur=${timing.stream.toFixed(2)}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

/** Runs a middleware chain, measuring only middleware time (excluding `last()`) when dev timing is active. */
export function runTimedChain(
  ctx: RequestContext,
  middlewares: readonly Middleware[],
  last: () => Response | Promise<Response>,
  timing: PhaseTiming | undefined,
  runChain: (ctx: RequestContext, middlewares: readonly Middleware[], last: () => Response | Promise<Response>) => Response | Promise<Response>,
): Response | Promise<Response> {
  if (timing === undefined || middlewares.length === 0)
    return runChain(ctx, middlewares, last)
  return runTimedChainAsync(ctx, middlewares, last, timing, runChain)
}

async function runTimedChainAsync(
  ctx: RequestContext,
  middlewares: readonly Middleware[],
  last: () => Response | Promise<Response>,
  timing: PhaseTiming,
  runChain: (ctx: RequestContext, middlewares: readonly Middleware[], last: () => Response | Promise<Response>) => Response | Promise<Response>,
): Promise<Response> {
  let innerMs = 0
  const chainStart = performance.now()
  const res = await runChain(ctx, middlewares, async () => {
    const innerStart = performance.now()
    try {
      return await last()
    }
    finally {
      innerMs += performance.now() - innerStart
    }
  })
  timing.middleware = Math.max(0, performance.now() - chainStart - innerMs)
  if (timing.starts !== undefined)
    timing.starts.middleware = chainStart
  return res
}

/** Merges app-configured and plugin-registered health checks into a flat ordered list. */
export function collectHealthChecks(
  appCheck: HealthCheckConfig | undefined,
  pluginChecks: readonly HealthCheckEntry[],
): HealthCheckEntry[] {
  const entries: HealthCheckEntry[] = []
  if (typeof appCheck === 'function') {
    entries.push({ name: 'app', fn: appCheck })
  }
  else if (typeof appCheck === 'object' && appCheck !== null) {
    for (const [name, fn] of Object.entries(appCheck)) {
      if (typeof fn === 'function')
        entries.push({ name, fn })
    }
  }
  for (const entry of pluginChecks)
    entries.push(entry)
  return entries
}

async function runSingleHealthCheck(entry: HealthCheckEntry, timeoutMs: number, exposeErrors: boolean): Promise<[string, HealthCheckOutcome]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      entry.fn(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs) }),
    ])
    if (result === true || result === undefined)
      return [entry.name, { ok: true }]
    if (result === false)
      return [entry.name, { ok: false }]
    if (result.ok)
      return [entry.name, result.message !== undefined ? { ok: true, message: result.message } : { ok: true }]
    return [entry.name, result.message !== undefined ? { ok: false, error: result.message } : { ok: false }]
  }
  catch (err) {
    // What a check threw can name a host, a table or a credential: the log keeps it, the answer says only that the check failed (outside dev).
    console.error(`prunelle: health check "${entry.name}" failed: ${err instanceof Error ? err.message : String(err)}`)
    return [entry.name, { ok: false, error: exposeErrors ? (err instanceof Error ? err.message : String(err)) : 'check failed' }]
  }
  finally {
    clearTimeout(timer)
  }
}

interface HealthSnapshot {
  at: number
  status: number
  payload: string
  length: string
}

export interface HealthHandlerOptions {
  checks: readonly HealthCheckEntry[]
  securityRecord: Record<string, string>
  withHsts: (res: Response, request: Request) => Response
  resolveRequestId: RequestIdResolver
  /** Send what a check threw back to the caller (`prunelle dev`); by default the answer only says `check failed`. */
  exposeErrors?: boolean | undefined
  /** How long one answer is reused (default 5000 ms), so a probe loop or a flood runs the checks once per window. */
  cacheMs?: number | undefined
  /** How long one check may take (default 5000 ms) before it counts as failed. */
  timeoutMs?: number | undefined
}

/** Handles `GET`/`HEAD` requests to `${assetPrefix}/health`, returning 200 when healthy and 503 if any check fails. */
export function createHealthHandler(options: HealthHandlerOptions): (request: Request, requestId?: string) => Response | Promise<Response> {
  const { checks, securityRecord, withHsts, resolveRequestId, exposeErrors = false, cacheMs = 5000, timeoutMs = 5000 } = options
  const baseHeadersObj = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...securityRecord,
  })
  const okPayload = '{"ok":true}'
  const okHeadersObj = new Headers(baseHeadersObj)
  okHeadersObj.set('content-length', String(okPayload.length))
  const methodNotAllowedHeadersObj = new Headers({
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'allow': 'GET, HEAD',
    ...securityRecord,
  })

  const jsonReply = (request: Request, status: number, payload: string, length: string | undefined, reqId: string): Response => {
    const body = request.method === 'HEAD' ? null : payload
    const res = new Response(body, { status, headers: length === undefined ? okHeadersObj : baseHeadersObj })
    if (length !== undefined)
      res.headers.set('content-length', length)
    res.headers.set('x-request-id', reqId)
    return withHsts(res, request)
  }

  let cached: HealthSnapshot | undefined
  let inflight: Promise<HealthSnapshot> | undefined
  const evaluate = async (): Promise<HealthSnapshot> => {
    const results = await Promise.all(checks.map(entry => runSingleHealthCheck(entry, timeoutMs, exposeErrors)))
    const checkMap: Record<string, HealthCheckOutcome> = {}
    let allOk = true
    for (const [name, outcome] of results) {
      checkMap[name] = outcome
      if (!outcome.ok)
        allOk = false
    }
    const payload = JSON.stringify({ ok: allOk, checks: checkMap })
    cached = { at: Date.now(), status: allOk ? 200 : 503, payload, length: String(Buffer.byteLength(payload, 'utf8')) }
    return cached
  }

  return (request: Request, requestId?: string): Response | Promise<Response> => {
    const reqId = requestId ?? resolveRequestId(request)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const res = new Response('Method Not Allowed', { status: 405, headers: methodNotAllowedHeadersObj })
      res.headers.set('x-request-id', reqId)
      return withHsts(res, request)
    }
    if (checks.length === 0)
      return jsonReply(request, 200, okPayload, undefined, reqId)

    if (cached !== undefined && Date.now() - cached.at < cacheMs)
      return jsonReply(request, cached.status, cached.payload, cached.length, reqId)
    inflight ??= evaluate().finally(() => { inflight = undefined })
    return inflight.then(snap => jsonReply(request, snap.status, snap.payload, snap.length, reqId))
  }
}
