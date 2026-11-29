// @prunellejs/analytics — CNIL-compliant server-side audience measurement, first-party custom events, and optional Web Vitals.
// Built strictly on the public PrunellePlugin API. NEVER sets `clientEntry` (0 B of JS for page views).

import type { PrunellePlugin } from 'prunelle/config'
import type { Middleware, RateLimit, RequestContext } from 'prunelle/server'
import type {
  AnalyticsEvent,
  AnalyticsEventProps,
  AnalyticsOptions,
  AnalyticsPageview,
  WebVitalsOptions,
} from './types'
import { definePlugin } from 'prunelle/config'
import { resolveConsentCategory } from './consent'
import { escAttr, safeRedirect } from 'prunelle/server'
import {
  coarseUserAgent,
  computeVisitorId,
  extractPrimaryLanguage,
  formatUtcDate,
  generateProcessSecret,
  isBotUserAgent,
  isDefaultSensitivePath,
  isHtmlSuccessResponse,
  isPathExcluded,
  isPrefetchRequest,
  resolveCanonicalLocation,
  sanitizeReferrer,
} from './visitor'
import { buildWebVitalsScript, DEFAULT_VITALS_ENDPOINT, parseWebVitalPayloads } from './vitals'

export { custom, matomo, plausible, umami } from './providers'
export { coarseUserAgent, computeVisitorId, formatUtcDate, isBotUserAgent, isPrefetchRequest } from './visitor'
export { buildWebVitalsScript, DEFAULT_VITALS_ENDPOINT, rateWebVital } from './vitals'
export type {
  AnalyticsEvent,
  AnalyticsEventProps,
  AnalyticsOptions,
  AnalyticsPageview,
  AnalyticsProvider,
  CustomAnalyticsOptions,
  FetchLike,
  MatomoOptions,
  PlausibleOptions,
  UmamiOptions,
  WebVitalMetric,
  WebVitalName,
  WebVitalRating,
  WebVitalsOptions,
} from './types'
export type { VisitorIdInput } from './visitor'

export const DEFAULT_EVENT_ENDPOINT = '/_pru/analytics/event'
export const DEFAULT_VIEW_ENDPOINT = '/_pru/analytics/view'
export const DEFAULT_MAX_PENDING = 64
export const DEFAULT_RATE_LIMIT: RateLimit<RequestContext> = { max: 60, windowMs: 60_000 }

const VIEW_HEADER = 'x-pru-view'
const MAX_EVENT_NAME_LEN = 100
const MAX_PROP_KEYS = 30
const MAX_URL_LEN = 2000
const MAX_BODY_BYTES = 16 * 1024
const MAX_PROP_KEY_LEN = 64
const MAX_PROP_STR_LEN = 100
export const DEFAULT_OPT_OUT_ENDPOINT = '/_pru/analytics/opt-out'
/** The essential cookie that marks a visitor who opted out of being counted. */
export const OPT_OUT_COOKIE = 'pru_no_count'
const OPT_OUT_MAX_AGE_S = 365 * 24 * 60 * 60

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim()
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 && withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

interface WebVitalsConfig {
  endpoint: string
  sampleRate: number
  onVital?: WebVitalsOptions['onVital']
}

function normalizeWebVitals(webVitals: AnalyticsOptions['webVitals']): WebVitalsConfig | undefined {
  if (webVitals === undefined || webVitals === false)
    return undefined
  if (webVitals === true)
    return { endpoint: DEFAULT_VITALS_ENDPOINT, sampleRate: 1 }
  const sampleRate = webVitals.sampleRate ?? 1
  if (!(sampleRate > 0 && sampleRate <= 1))
    throw new Error(`prunelle: @prunellejs/analytics webVitals.sampleRate must be above 0 and at most 1, got ${String(sampleRate)}`)
  return {
    endpoint: normalizeEndpoint(webVitals.endpoint ?? DEFAULT_VITALS_ENDPOINT),
    sampleRate,
    ...(webVitals.onVital !== undefined ? { onVital: webVitals.onVital } : {}),
  }
}

// Keys outside `allowed` are dropped, never refused, so a client that sends more than the app lists still counts its event.
function sanitizeEventProps(raw: unknown, allowed: ReadonlySet<string>): AnalyticsEventProps | undefined | null {
  if (raw === undefined || raw === null)
    return undefined
  if (typeof raw !== 'object' || Array.isArray(raw))
    return null
  const out: AnalyticsEventProps = {}
  let count = 0
  let seen = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (key === '' || key.length > MAX_PROP_KEY_LEN || ++seen > MAX_PROP_KEYS)
      return null
    if (!allowed.has(key))
      continue
    if (typeof v === 'string') {
      if (v.length > MAX_PROP_STR_LEN)
        return null
      out[key] = v
    }
    else if (typeof v === 'number' && Number.isFinite(v))
      out[key] = v
    else if (typeof v === 'boolean')
      out[key] = v
    else
      return null
    count++
  }
  return count > 0 ? out : undefined
}

function parseSameOriginCandidate(
  raw: unknown,
  baseOrigin: string,
  requestOrigin: string,
): URL | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim()
  if (trimmed === '')
    return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed, baseOrigin)
  }
  catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return undefined
  if (parsed.origin !== baseOrigin && parsed.origin !== requestOrigin)
    return undefined
  return parsed
}

function resolveBaseOrigin(site: string | undefined, requestOrigin: string): string {
  if (site !== undefined && site !== '' && URL.canParse(site)) {
    const parsed = new URL(site)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return parsed.origin
  }
  return requestOrigin
}

function resolveEventLocation(
  rawUrl: unknown,
  rawPath: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
  includeQueryParams: readonly string[] | undefined,
): { url: string, path: string, hostname: string } {
  const requestOrigin = ctx.url.origin
  const baseOrigin = resolveBaseOrigin(site, requestOrigin)
  const targetUrl = parseSameOriginCandidate(rawUrl, baseOrigin, requestOrigin)
    ?? parseSameOriginCandidate(rawPath, baseOrigin, requestOrigin)
    ?? parseSameOriginCandidate(ctx.request.headers.get('referer'), baseOrigin, requestOrigin)
    ?? new URL('/', baseOrigin)
  return resolveCanonicalLocation(targetUrl, site, overrideHostname, includeQueryParams)
}

type BodyFailure = { ok: false, status: 400 | 413, reason: string }
type JsonBody = { ok: true, value: unknown } | BodyFailure

const TOO_LARGE: BodyFailure = { ok: false, status: 413, reason: `body over ${MAX_BODY_BYTES} bytes` }

// Reads at most MAX_BODY_BYTES: a larger declared length is refused before reading, and a stream that outgrows it is cancelled.
async function readBodyText(request: Request): Promise<string | BodyFailure> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES)
    return TOO_LARGE
  if (request.body === null)
    return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return TOO_LARGE
      }
      chunks.push(value)
    }
  }
  catch {
    return { ok: false, status: 400, reason: 'unreadable body' }
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

async function readJsonBody(request: Request): Promise<JsonBody> {
  const text = await readBodyText(request)
  if (typeof text !== 'string')
    return text
  if (text.trim() === '')
    return { ok: false, status: 400, reason: 'empty body' }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  }
  catch {
    return { ok: false, status: 400, reason: 'body is not JSON' }
  }
}

function logDrop(dev: boolean, kind: 'event' | 'vital', reason: string): void {
  if (dev)
    console.warn(`@prunellejs/analytics: dropped ${kind}: ${reason}`)
}

function parseEventPayload(
  raw: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
  includeQueryParams: readonly string[] | undefined,
  allowedProps: ReadonlySet<string>,
): { name: string, url: string, path: string, hostname: string, props?: AnalyticsEventProps | undefined } | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return 'payload is not an object'
  const obj = raw as Record<string, unknown>
  if (typeof obj.name !== 'string')
    return 'name is not a string'
  const name = obj.name.trim()
  if (name === '' || name.length > MAX_EVENT_NAME_LEN)
    return `name is empty or over ${MAX_EVENT_NAME_LEN} characters`
  if ([obj.url, obj.path].some(v => typeof v === 'string' && v.length > MAX_URL_LEN))
    return `url or path over ${MAX_URL_LEN} characters`
  const props = sanitizeEventProps(obj.props, allowedProps)
  if (props === null)
    return `props invalid or past the caps (${MAX_PROP_KEYS} keys, ${MAX_PROP_KEY_LEN} character keys, ${MAX_PROP_STR_LEN} character strings)`
  const loc = resolveEventLocation(obj.url, obj.path, ctx, site, overrideHostname, includeQueryParams)
  return {
    name,
    ...loc,
    ...(props !== undefined ? { props } : {}),
  }
}

function reportError(
  onError: AnalyticsOptions['onError'],
  error: unknown,
  kind: 'pageview' | 'event' | 'vital',
  dev: boolean,
): void {
  if (onError !== undefined) {
    onError(error, kind)
    return
  }
  if (dev)
    console.warn(`@prunellejs/analytics: failed to send ${kind}:`, error)
}

function hashScript(script: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(script)
  return hasher.digest('hex').slice(0, 8)
}

type DispatchFn = (
  fn: () => void | Promise<void>,
  kind: 'pageview' | 'event' | 'vital',
) => Promise<void> | undefined

interface RuntimeConfig {
  provider: AnalyticsOptions['provider']
  sendIp: boolean
  ignoreBots: boolean
  exclude: AnalyticsOptions['exclude']
  includeQueryParams: readonly string[] | undefined
  overrideHostname: string | undefined
  consentCategory: string | undefined
  allowedProps: ReadonlySet<string>
  optOutEndpoint: string | false
  eventEndpoint: string | false
  viewEndpoint: string | false
  webVitals: WebVitalsConfig | undefined
  now: () => Date
  onError: AnalyticsOptions['onError']
  visitorIdFor: (ctx: RequestContext, hostname: string, timestamp: Date) => string
}

// The paths no page view counts: the assets, the auth pages and the plugin's own endpoints.
function internalPathTest(cfg: RuntimeConfig, assetPrefix: string): (pathname: string) => boolean {
  return pathname =>
    pathname === assetPrefix
    || pathname.startsWith(`${assetPrefix}/`)
    || isDefaultSensitivePath(pathname)
    || (cfg.eventEndpoint !== false && pathname === cfg.eventEndpoint)
    || (cfg.optOutEndpoint !== false && pathname === cfg.optOutEndpoint)
    || (cfg.webVitals !== undefined && pathname === cfg.webVitals.endpoint)
}

function createPageviewMiddleware(
  cfg: RuntimeConfig,
  isInternalPath: (pathname: string) => boolean,
  site: string | undefined,
  dispatch: DispatchFn,
): Middleware {
  return async (ctx, next) => {
    const res = await next()
    if (ctx.request.method !== 'GET' || isInternalPath(ctx.url.pathname) || !isHtmlSuccessResponse(res) || !isCountable(cfg, ctx))
      return res
    if (!isPrefetchRequest(ctx.request)) {
      countPageview(cfg, site, dispatch, ctx, res.status)
      return res
    }
    return cfg.viewEndpoint === false ? res : withView(res, cfg.viewEndpoint)
  }
}

// A page the visitor opens from the spa prefetch cache makes no request: the header tells spa where to post it.
function withView(res: Response, endpoint: string): Response {
  try {
    res.headers.set(VIEW_HEADER, endpoint)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    headers.set(VIEW_HEADER, endpoint)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

function isOptedOut(ctx: RequestContext): boolean {
  return ctx.cookies.get(OPT_OUT_COOKIE) !== undefined
}

// POST stops counting this visitor, DELETE resumes it; a form post (no JS) is sent back to the page it came from.
function createOptOutHandler(site: string | undefined): (ctx: RequestContext) => Response {
  return (ctx) => {
    if (ctx.request.method === 'DELETE')
      ctx.cookies.delete(OPT_OUT_COOKIE, { path: '/' })
    else
      ctx.cookies.set(OPT_OUT_COOKIE, '1', { path: '/', maxAge: OPT_OUT_MAX_AGE_S, httpOnly: true, sameSite: 'lax', category: 'essential' })
    if (!(ctx.request.headers.get('accept') ?? '').includes('text/html'))
      return new Response(null, { status: 204 })
    const back = parseSameOriginCandidate(ctx.request.headers.get('referer'), resolveBaseOrigin(site, ctx.url.origin), ctx.url.origin)
    return new Response(null, { status: 303, headers: { location: back !== undefined ? safeRedirect(`${back.pathname}${back.search}`) : '/' } })
  }
}

function isCountable(cfg: RuntimeConfig, ctx: RequestContext): boolean {
  if (cfg.ignoreBots && isBotUserAgent(ctx.request.headers.get('user-agent') ?? undefined))
    return false
  if (isPathExcluded(ctx, cfg.exclude) || isOptedOut(ctx))
    return false
  return cfg.consentCategory === undefined || ctx.consent.has(cfg.consentCategory)
}

// `ctx.url` is the page counted: the request's own URL for the middleware, the path in the body for the view beacon.
function countPageview(cfg: RuntimeConfig, site: string | undefined, dispatch: DispatchFn, ctx: RequestContext, status: number): void {
  const userAgent = ctx.request.headers.get('user-agent') ?? undefined
  const timestamp = cfg.now()
  const loc = resolveCanonicalLocation(ctx.url, site, cfg.overrideHostname, cfg.includeQueryParams)
  const referrer = sanitizeReferrer(ctx.request.headers.get('referer'))
  const language = extractPrimaryLanguage(ctx.request)
  const pageview: AnalyticsPageview = {
    ...loc,
    visitorId: cfg.visitorIdFor(ctx, loc.hostname, timestamp),
    ...(referrer !== undefined ? { referrer } : {}),
    ...(userAgent !== undefined && userAgent !== '' ? { userAgent: coarseUserAgent(userAgent) } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(cfg.sendIp && ctx.ip !== undefined ? { ip: ctx.ip } : {}),
    status,
    timestamp,
  }
  dispatch(() => cfg.provider.sendPageview(pageview), 'pageview')
}

// The body is the page path and query, as `navigator.sendBeacon` sends it: anything that does not resolve to a path of this origin is refused.
function parseViewPath(raw: string, origin: string): URL | undefined {
  if (raw.length > MAX_URL_LEN || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\') || !URL.canParse(raw, origin))
    return undefined
  const url = new URL(raw, origin)
  return url.origin === origin ? url : undefined
}

function createViewHandler(
  cfg: RuntimeConfig,
  isInternalPath: (pathname: string) => boolean,
  site: string | undefined,
  dispatch: DispatchFn,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    const body = await readBodyText(ctx.request)
    if (typeof body !== 'string')
      return ctx.deny(body.status, body.status === 413 ? 'Request body too large' : 'Invalid view body')
    const page = parseViewPath(body.trim(), ctx.url.origin)
    if (page === undefined)
      return ctx.deny(400, 'Invalid analytics view: the body is the page path')
    const view = Object.create(ctx, { url: { value: page } }) as RequestContext
    if (!isInternalPath(page.pathname) && isCountable(cfg, view))
      countPageview(cfg, site, dispatch, view, 200)
    return new Response(null, { status: 204 })
  }
}

function createEventHandler(
  cfg: RuntimeConfig,
  site: string | undefined,
  dev: boolean,
  dispatch: DispatchFn,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    if (cfg.ignoreBots && isBotUserAgent(ctx.request.headers.get('user-agent') ?? undefined)) {
      logDrop(dev, 'event', 'bot user agent')
      return new Response(null, { status: 204 })
    }
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok) {
      logDrop(dev, 'event', parsedBody.reason)
      return ctx.deny(parsedBody.status, parsedBody.status === 413 ? 'Request body too large' : 'Invalid JSON body')
    }
    if (isOptedOut(ctx))
      return new Response(null, { status: 204 })
    const parsed = parseEventPayload(parsedBody.value, ctx, site, cfg.overrideHostname, cfg.includeQueryParams, cfg.allowedProps)
    if (typeof parsed === 'string') {
      logDrop(dev, 'event', parsed)
      return ctx.deny(400, 'Invalid analytics event payload')
    }
    if (cfg.consentCategory !== undefined && !ctx.consent.has(cfg.consentCategory)) {
      logDrop(dev, 'event', `no consent to "${cfg.consentCategory}"`)
      return new Response(null, { status: 204 })
    }

    const timestamp = cfg.now()
    const userAgent = ctx.request.headers.get('user-agent') ?? undefined
    const referrer = sanitizeReferrer(ctx.request.headers.get('referer'))
    const language = extractPrimaryLanguage(ctx.request)
    const event: AnalyticsEvent = {
      ...parsed,
      visitorId: cfg.visitorIdFor(ctx, parsed.hostname, timestamp),
      ...(referrer !== undefined ? { referrer } : {}),
      ...(userAgent !== undefined && userAgent !== '' ? { userAgent: coarseUserAgent(userAgent) } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(cfg.sendIp && ctx.ip !== undefined ? { ip: ctx.ip } : {}),
      timestamp,
    }
    const sendEvent = cfg.provider.sendEvent
    if (sendEvent !== undefined) {
      const pending = dispatch(() => sendEvent(event), 'event')
      if (pending !== undefined)
        await pending
    }
    return new Response(null, { status: 202 })
  }
}

function createVitalsHandler(
  cfg: RuntimeConfig,
  vitals: WebVitalsConfig,
  dev: boolean,
  dispatch: DispatchFn,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    if (cfg.ignoreBots && isBotUserAgent(ctx.request.headers.get('user-agent') ?? undefined)) {
      logDrop(dev, 'vital', 'bot user agent')
      return new Response(null, { status: 204 })
    }
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok) {
      logDrop(dev, 'vital', parsedBody.reason)
      return ctx.deny(parsedBody.status, parsedBody.status === 413 ? 'Request body too large' : 'Invalid JSON body')
    }
    if (isOptedOut(ctx))
      return new Response(null, { status: 204 })
    const received = parseWebVitalPayloads(parsedBody.value, ctx.request)
    if (received === undefined) {
      logDrop(dev, 'vital', 'invalid Web Vital payload')
      return ctx.deny(400, 'Invalid Web Vital payload')
    }
    if (cfg.consentCategory !== undefined && !ctx.consent.has(cfg.consentCategory)) {
      logDrop(dev, 'vital', `no consent to "${cfg.consentCategory}"`)
      return new Response(null, { status: 204 })
    }

    const sendVital = cfg.provider.sendVital
    for (const vital of received) {
      if (vitals.onVital !== undefined) {
        try {
          await vitals.onVital(vital, ctx)
        }
        catch (err) {
          reportError(cfg.onError, err, 'vital', dev)
        }
      }
      if (sendVital !== undefined) {
        const pending = dispatch(() => sendVital(vital, ctx), 'vital')
        if (pending !== undefined)
          await pending
      }
    }
    return new Response(null, { status: 202 })
  }
}

// Under consent, the page loads the collector from here: a visitor who granted the category gets it and anyone else an empty script, so the HTML stays the same for every visitor and a prerendered or cached page stays safe.
function createVitalsScriptHandler(script: string, category: string): (ctx: RequestContext) => Response {
  const version = hashScript(script)
  return (ctx) => {
    const granted = ctx.consent.has(category)
    const etag = `"${granted ? version : 'off'}"`
    const headers = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, no-cache', 'etag': etag }
    if (ctx.request.headers.get('if-none-match') === etag)
      return new Response(null, { status: 304, headers })
    return new Response(granted ? script : '', { headers })
  }
}

/**
 * CNIL-compliant first-party analytics plugin for Prunelle.
 *
 * - Counts both dynamic and prerendered HTML page views server-side with **0 B of client JS**.
 * - Uses a daily-rotating SHA-256 visitor hash with no cookies and no persistent storage.
 * - Never forwards client IP addresses unless `sendIp: true` is explicitly configured.
 * - Exposes a first-party CSRF-protected custom event endpoint respecting `ctx.consent`.
 * - Optionally emits a `<1.5 KB` standalone Web Vitals collector when `webVitals` is enabled.
 */
export function analytics(options: AnalyticsOptions): PrunellePlugin {
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING
  if (!Number.isInteger(maxPending) || maxPending < 1)
    throw new Error(`prunelle: @prunellejs/analytics maxPending must be an integer >= 1, got ${String(maxPending)}`)

  const fallbackSecret = generateProcessSecret()
  const getSecret = (): string => options.secret ?? process.env.ANALYTICS_SECRET ?? fallbackSecret
  const webVitals = normalizeWebVitals(options.webVitals)
  const eventEndpoint = options.eventEndpoint === false
    ? false
    : normalizeEndpoint(options.eventEndpoint ?? DEFAULT_EVENT_ENDPOINT)
  const viewEndpoint = options.viewEndpoint === false
    ? false
    : normalizeEndpoint(options.viewEndpoint ?? DEFAULT_VIEW_ENDPOINT)
  const rateLimit = options.rateLimit === false ? undefined : options.rateLimit ?? DEFAULT_RATE_LIMIT

  const cfg: RuntimeConfig = {
    provider: options.provider,
    sendIp: options.sendIp ?? false,
    ignoreBots: options.ignoreBots ?? true,
    exclude: options.exclude,
    includeQueryParams: options.includeQueryParams,
    overrideHostname: options.hostname,
    consentCategory: resolveConsentCategory(options, undefined),
    allowedProps: new Set(options.eventProps),
    optOutEndpoint: options.optOutEndpoint === false ? false : normalizeEndpoint(options.optOutEndpoint ?? DEFAULT_OPT_OUT_ENDPOINT),
    eventEndpoint,
    viewEndpoint,
    webVitals,
    now: options.now ?? (() => new Date()),
    onError: options.onError,
    visitorIdFor: (ctx, hostname, timestamp) =>
      computeVisitorId({
        date: formatUtcDate(timestamp),
        secret: getSecret(),
        ip: ctx.ip ?? '',
        userAgent: ctx.request.headers.get('user-agent') ?? '',
        hostname,
      }),
  }

  return definePlugin({
    name: '@prunellejs/analytics',

    requires(ctx) {
      cfg.consentCategory = resolveConsentCategory(options, ctx.site)
      const category = cfg.consentCategory
      if (category === undefined || ctx.consentCategories.includes(category))
        return []
      return [`counting waits for consent to "${category}", which consent.categories in prunelle.config.ts does not declare, so no visitor can grant it and nothing is counted: declare it, such as consent: { categories: { ${category}: 'Audience measurement' } }`]
    },

    check(ctx) {
      if (cfg.sendIp && cfg.consentCategory === undefined)
        ctx.warn("@prunellejs/analytics: sendIp: true forwards each visitor's IP address to the provider without their consent: drop sendIp, or remove requiresConsent: false and consentCategory: false so counting waits for consent.")
    },

    build(ctx) {
      cfg.consentCategory = resolveConsentCategory(options, ctx.site)
      if (webVitals === undefined)
        return
      if (cfg.consentCategory !== undefined) {
        ctx.addHead(`<script defer src="${escAttr(`${webVitals.endpoint}.js`)}"></script>`)
        return
      }
      const script = buildWebVitalsScript(webVitals.endpoint, webVitals.sampleRate)
      const assetUrl = ctx.emitAsset(`analytics-vitals-${hashScript(script)}.js`, script)
      ctx.addHead(`<script defer src="${escAttr(assetUrl)}"></script>`)
    },

    server(api) {
      // Never count build-time prerender requests or mount live endpoints on the prerender server.
      if (api.config?.prerender === true)
        return

      cfg.consentCategory = resolveConsentCategory(options, api.site)
      const assetPrefix = api.assetPrefix.replace(/\/+$/, '')
      const isInternalPath = internalPathTest(cfg, assetPrefix)
      const pending = new Set<Promise<void>>()
      const dispatch: DispatchFn = (fn, kind) => {
        if (pending.size >= maxPending)
          return undefined
        let result: void | Promise<void>
        try {
          result = fn()
        }
        catch (err) {
          reportError(cfg.onError, err, kind, api.dev)
          return undefined
        }
        if (result === undefined)
          return undefined
        const wrapped: Promise<void> = Promise.resolve(result).catch((err) => {
          reportError(cfg.onError, err, kind, api.dev)
        }).finally(() => {
          pending.delete(wrapped)
        })
        pending.add(wrapped)
        return wrapped
      }

      // `scope: 'all'` counts both dynamic and prerendered pages without shipping any client JS.
      api.use(createPageviewMiddleware(cfg, isInternalPath, api.site, dispatch), { scope: 'all' })

      const routeOpts = { csrf: true, ...(rateLimit !== undefined ? { rateLimit } : {}) }
      if (eventEndpoint !== false)
        api.route('POST', eventEndpoint, createEventHandler(cfg, api.site, api.dev, dispatch), routeOpts)
      if (cfg.optOutEndpoint !== false) {
        const optOutHandler = createOptOutHandler(api.site)
        api.route('POST', cfg.optOutEndpoint, optOutHandler, { csrf: true })
        api.route('DELETE', cfg.optOutEndpoint, optOutHandler, { csrf: true })
      }
      if (viewEndpoint !== false)
        api.route('POST', viewEndpoint, createViewHandler(cfg, isInternalPath, api.site, dispatch), routeOpts)
      if (webVitals !== undefined)
        api.route('POST', webVitals.endpoint, createVitalsHandler(cfg, webVitals, api.dev, dispatch), routeOpts)
      if (webVitals !== undefined && cfg.consentCategory !== undefined)
        api.route('GET', `${webVitals.endpoint}.js`, createVitalsScriptHandler(buildWebVitalsScript(webVitals.endpoint, webVitals.sampleRate), cfg.consentCategory))

      api.onShutdown(async () => {
        if (pending.size > 0)
          await Promise.allSettled([...pending])
      })
    },
  })
}
