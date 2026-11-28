// @prunellejs/analytics — CNIL-compliant server-side audience measurement, first-party custom events, and optional Web Vitals.
// Built strictly on the public PrunellePlugin API. NEVER sets `clientEntry` (0 B of JS for page views).

import type { PrunellePlugin } from 'prunelle/config'
import type { Middleware, RequestContext } from 'prunelle/server'
import type {
  AnalyticsEvent,
  AnalyticsEventProps,
  AnalyticsOptions,
  AnalyticsPageview,
  WebVitalsOptions,
} from './types'
import { definePlugin } from 'prunelle/config'
import { escAttr } from 'prunelle/server'
import { buildWebVitalsScript, DEFAULT_VITALS_ENDPOINT, parseWebVitalPayload } from './vitals'
import {
  computeVisitorId,
  extractPrimaryLanguage,
  formatUtcDate,
  generateProcessSecret,
  isBotUserAgent,
  isHtmlSuccessResponse,
  isPathExcluded,
  isPrefetchRequest,
  resolveCanonicalLocation,
} from './visitor'

export { custom, matomo, plausible, umami } from './providers'
export { computeVisitorId, formatUtcDate, isBotUserAgent, isPrefetchRequest } from './visitor'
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

const MAX_EVENT_NAME_LEN = 100
const MAX_PROP_KEYS = 32
const MAX_PROP_KEY_LEN = 64
const MAX_PROP_STR_LEN = 256

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim()
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 && withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

function resolveConsentCategory(options: AnalyticsOptions): string | undefined {
  if (options.consentCategory === false)
    return undefined
  if (typeof options.consentCategory === 'string') {
    if (options.requiresConsent === false)
      return undefined
    const trimmed = options.consentCategory.trim()
    return trimmed !== '' ? trimmed : 'analytics'
  }
  const needsConsent = options.requiresConsent ?? (options.sendIp === true || options.provider.requiresConsent === true)
  return needsConsent ? 'analytics' : undefined
}

function normalizeWebVitals(webVitals: AnalyticsOptions['webVitals']): { endpoint: string, onVital?: WebVitalsOptions['onVital'] } | undefined {
  if (webVitals === undefined || webVitals === false)
    return undefined
  if (webVitals === true)
    return { endpoint: DEFAULT_VITALS_ENDPOINT }
  return {
    endpoint: normalizeEndpoint(webVitals.endpoint ?? DEFAULT_VITALS_ENDPOINT),
    ...(webVitals.onVital !== undefined ? { onVital: webVitals.onVital } : {}),
  }
}

function sanitizeEventProps(raw: unknown): AnalyticsEventProps | undefined | null {
  if (raw === undefined || raw === null)
    return undefined
  if (typeof raw !== 'object' || Array.isArray(raw))
    return null
  const out: AnalyticsEventProps = {}
  let count = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_PROP_KEYS)
      break
    const key = k.trim()
    if (key === '' || key.length > MAX_PROP_KEY_LEN)
      return null
    if (typeof v === 'string')
      out[key] = v.slice(0, MAX_PROP_STR_LEN)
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

function resolveEventLocation(
  rawUrl: unknown,
  rawPath: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
): { url: string, path: string, hostname: string } {
  const baseOrigin = site !== undefined && site !== '' && URL.canParse(site)
    ? new URL(site).origin
    : ctx.url.origin
  const candidate = typeof rawUrl === 'string' && rawUrl.trim() !== ''
    ? rawUrl.trim()
    : (typeof rawPath === 'string' && rawPath.trim() !== '' ? rawPath.trim() : ctx.request.headers.get('referer') ?? '/')
  let targetUrl: URL
  try {
    targetUrl = new URL(candidate, baseOrigin)
  }
  catch {
    targetUrl = new URL('/', baseOrigin)
  }
  return resolveCanonicalLocation(targetUrl, site, overrideHostname)
}

async function readJsonBody(request: Request): Promise<{ ok: true, value: unknown } | { ok: false }> {
  let text: string
  try {
    text = await request.text()
  }
  catch {
    return { ok: false }
  }
  if (text.trim() === '')
    return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  }
  catch {
    return { ok: false }
  }
}

function parseEventPayload(
  raw: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
): { name: string, url: string, path: string, hostname: string, props?: AnalyticsEventProps | undefined } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.name !== 'string')
    return undefined
  const name = obj.name.trim()
  if (name === '' || name.length > MAX_EVENT_NAME_LEN)
    return undefined
  const props = sanitizeEventProps(obj.props)
  if (props === null)
    return undefined
  const loc = resolveEventLocation(obj.url, obj.path, ctx, site, overrideHostname)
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

interface RuntimeConfig {
  provider: AnalyticsOptions['provider']
  sendIp: boolean
  ignoreBots: boolean
  exclude: AnalyticsOptions['exclude']
  overrideHostname: string | undefined
  consentCategory: string | undefined
  eventEndpoint: string | false
  webVitals: { endpoint: string, onVital?: WebVitalsOptions['onVital'] } | undefined
  now: () => Date
  onError: AnalyticsOptions['onError']
  visitorIdFor: (ctx: RequestContext, hostname: string, timestamp: Date) => string
}

function createPageviewMiddleware(
  cfg: RuntimeConfig,
  assetPrefix: string,
  site: string | undefined,
  dev: boolean,
  trackPromise: (result: void | Promise<void>, kind: 'pageview' | 'event' | 'vital') => void,
): Middleware {
  const isInternalPath = (pathname: string): boolean =>
    pathname === assetPrefix
    || pathname.startsWith(`${assetPrefix}/`)
    || (cfg.eventEndpoint !== false && pathname === cfg.eventEndpoint)
    || (cfg.webVitals !== undefined && pathname === cfg.webVitals.endpoint)

  return async (ctx, next) => {
    const res = await next()
    if (ctx.request.method !== 'GET' || isInternalPath(ctx.url.pathname) || !isHtmlSuccessResponse(res))
      return res
    if (isPrefetchRequest(ctx.request))
      return res
    const userAgent = ctx.request.headers.get('user-agent') ?? undefined
    if (cfg.ignoreBots && isBotUserAgent(userAgent))
      return res
    if (isPathExcluded(ctx, cfg.exclude))
      return res
    if (cfg.consentCategory !== undefined && !ctx.consent.has(cfg.consentCategory))
      return res

    const timestamp = cfg.now()
    const loc = resolveCanonicalLocation(ctx.url, site, cfg.overrideHostname)
    const referrer = ctx.request.headers.get('referer') ?? undefined
    const language = extractPrimaryLanguage(ctx.request)
    const pageview: AnalyticsPageview = {
      ...loc,
      visitorId: cfg.visitorIdFor(ctx, loc.hostname, timestamp),
      ...(referrer !== undefined && referrer !== '' ? { referrer } : {}),
      ...(userAgent !== undefined && userAgent !== '' ? { userAgent } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(cfg.sendIp && ctx.ip !== undefined ? { ip: ctx.ip } : {}),
      status: res.status,
      timestamp,
    }
    try {
      trackPromise(cfg.provider.sendPageview(pageview), 'pageview')
    }
    catch (err) {
      reportError(cfg.onError, err, 'pageview', dev)
    }
    return res
  }
}

function createEventHandler(
  cfg: RuntimeConfig,
  site: string | undefined,
  dev: boolean,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok)
      return ctx.deny(400, 'Invalid JSON body')
    const parsed = parseEventPayload(parsedBody.value, ctx, site, cfg.overrideHostname)
    if (parsed === undefined)
      return ctx.deny(400, 'Invalid analytics event payload')
    if (cfg.consentCategory !== undefined && !ctx.consent.has(cfg.consentCategory))
      return new Response(null, { status: 204 })

    const timestamp = cfg.now()
    const userAgent = ctx.request.headers.get('user-agent') ?? undefined
    const referrer = ctx.request.headers.get('referer') ?? undefined
    const language = extractPrimaryLanguage(ctx.request)
    const event: AnalyticsEvent = {
      ...parsed,
      visitorId: cfg.visitorIdFor(ctx, parsed.hostname, timestamp),
      ...(referrer !== undefined && referrer !== '' ? { referrer } : {}),
      ...(userAgent !== undefined && userAgent !== '' ? { userAgent } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(cfg.sendIp && ctx.ip !== undefined ? { ip: ctx.ip } : {}),
      timestamp,
    }
    if (cfg.provider.sendEvent !== undefined) {
      try {
        await cfg.provider.sendEvent(event)
      }
      catch (err) {
        reportError(cfg.onError, err, 'event', dev)
      }
    }
    return new Response(null, { status: 202 })
  }
}

function createVitalsHandler(
  cfg: RuntimeConfig,
  vitals: { endpoint: string, onVital?: WebVitalsOptions['onVital'] },
  dev: boolean,
): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok)
      return ctx.deny(400, 'Invalid JSON body')
    const vital = parseWebVitalPayload(parsedBody.value, ctx.request)
    if (vital === undefined)
      return ctx.deny(400, 'Invalid Web Vital payload')

    if (vitals.onVital !== undefined) {
      try {
        await vitals.onVital(vital, ctx)
      }
      catch (err) {
        reportError(cfg.onError, err, 'vital', dev)
      }
    }
    if (cfg.provider.sendVital !== undefined && (cfg.consentCategory === undefined || ctx.consent.has(cfg.consentCategory))) {
      try {
        await cfg.provider.sendVital(vital, ctx)
      }
      catch (err) {
        reportError(cfg.onError, err, 'vital', dev)
      }
    }
    return new Response(null, { status: 202 })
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
  const fallbackSecret = generateProcessSecret()
  const getSecret = (): string => options.secret ?? process.env.ANALYTICS_SECRET ?? fallbackSecret
  const webVitals = normalizeWebVitals(options.webVitals)
  const eventEndpoint = options.eventEndpoint === false
    ? false
    : normalizeEndpoint(options.eventEndpoint ?? DEFAULT_EVENT_ENDPOINT)

  const cfg: RuntimeConfig = {
    provider: options.provider,
    sendIp: options.sendIp ?? false,
    ignoreBots: options.ignoreBots ?? true,
    exclude: options.exclude,
    overrideHostname: options.hostname,
    consentCategory: resolveConsentCategory(options),
    eventEndpoint,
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

    build(ctx) {
      if (webVitals === undefined)
        return
      const script = buildWebVitalsScript(webVitals.endpoint)
      const assetUrl = ctx.emitAsset(`analytics-vitals-${hashScript(script)}.js`, script)
      ctx.addHead(`<script defer src="${escAttr(assetUrl)}"></script>`)
    },

    server(api) {
      // Never count build-time prerender requests or mount live endpoints on the prerender server.
      if (api.config?.prerender === true)
        return

      const assetPrefix = api.assetPrefix.replace(/\/+$/, '')
      const pending = new Set<Promise<void>>()
      const trackPromise = (result: void | Promise<void>, kind: 'pageview' | 'event' | 'vital'): void => {
        if (result === undefined)
          return
        const wrapped = Promise.resolve(result).catch((err) => {
          reportError(cfg.onError, err, kind, api.dev)
        }).finally(() => {
          pending.delete(wrapped)
        })
        pending.add(wrapped)
      }

      // `scope: 'all'` counts both dynamic and prerendered pages without shipping any client JS.
      api.use(createPageviewMiddleware(cfg, assetPrefix, api.site, api.dev, trackPromise), { scope: 'all' })

      const routeOpts = { csrf: true, ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit } : {}) }
      if (eventEndpoint !== false)
        api.route('POST', eventEndpoint, createEventHandler(cfg, api.site, api.dev), routeOpts)
      if (webVitals !== undefined)
        api.route('POST', webVitals.endpoint, createVitalsHandler(cfg, webVitals, api.dev), routeOpts)

      api.onShutdown(async () => {
        if (pending.size > 0)
          await Promise.allSettled([...pending])
      })
    },
  })
}
