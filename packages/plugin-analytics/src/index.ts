// @prunellejs/analytics — CNIL-compliant server-side audience measurement, first-party custom events, and optional Web Vitals.
// Built strictly on the public PrunellePlugin API. NEVER sets `clientEntry` (0 B of JS for page views).

import type { PrunellePlugin } from 'prunelle/config'
import type { Middleware, RateLimit, RequestContext } from 'prunelle/server'
import type {
  AnalyticsEvent,
  AnalyticsOptions,
  AnalyticsPageview,
  WebVitalsOptions,
} from './types'
import { definePlugin } from 'prunelle/config'
import { deriveKey, escAttr, safeRedirect, startSecret } from 'prunelle/server'
import { isOwnHost, resolveConsentCategory } from './consent'
import { analyticsProcessingList } from './processing-list'
import {
  buildViewBeaconScript,
  scriptCspHash,
  withPrerenderBeacon,
  withVaryPurpose,
  withViewHeader,
} from './prerender'
import {
  etagMatches,
  parseEventPayload,
  parseOptOutAction,
  parseSameOriginCandidate,
  parseViewPayload,
  readBodyText,
  readJsonBody,
  resolveBaseOrigin,
} from './request'
import {
  coarseUserAgent,
  computeVisitorId,
  extractPrimaryLanguage,
  formatUtcDate,
  isBotUserAgent,
  isDefaultSensitivePath,
  isGpcEnabled,
  isHtmlSuccessResponse,
  isPathExcluded,
  isPrefetchRequest,
  resolveCanonicalLocation,
  sanitizeReferrer,
} from './visitor'
import { buildWebVitalsScript, DEFAULT_VITALS_ENDPOINT, parseWebVitalPayloads } from './vitals'

export { custom, matomo, plausible, umami } from './providers'
export { coarseUserAgent, computeVisitorId, formatUtcDate, isBotUserAgent, isGpcEnabled, isPrefetchRequest } from './visitor'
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

function logDrop(dev: boolean, kind: 'event' | 'vital', reason: string): void {
  if (dev)
    console.warn(`@prunellejs/analytics: dropped ${kind}: ${reason}`)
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
    || (cfg.viewEndpoint !== false && pathname === cfg.viewEndpoint)
    || (cfg.optOutEndpoint !== false && pathname === cfg.optOutEndpoint)
    || (cfg.webVitals !== undefined && pathname === cfg.webVitals.endpoint)
}

function createPageviewMiddleware(
  cfg: RuntimeConfig,
  isInternalPath: (pathname: string) => boolean,
  site: string | undefined,
  dispatch: DispatchFn,
): Middleware {
  const beaconScript = cfg.viewEndpoint === false ? undefined : buildViewBeaconScript(cfg.viewEndpoint)
  const beaconHash = beaconScript === undefined ? undefined : scriptCspHash(beaconScript)
  return async (ctx, next) => {
    const res = await next()
    if (ctx.request.method !== 'GET' || isInternalPath(ctx.url.pathname) || !isHtmlSuccessResponse(res, ctx.url.pathname) || !isCountable(cfg, ctx))
      return res
    // A region swap is not a view of its own: the client posts the page to the view endpoint when the swap moves to another path.
    const region = ctx.request.headers.has('x-pru-region')
    if (!region && !isPrefetchRequest(ctx.request)) {
      countPageview(cfg, site, dispatch, ctx, res.status)
      return cfg.viewEndpoint === false ? res : withVaryPurpose(res)
    }
    // A 304 has no body to carry the beacon: the cached copy the browser reuses has it already.
    if (cfg.viewEndpoint === false || res.status === 304)
      return res
    if (region || ctx.request.headers.has('x-pru-spa'))
      return withViewHeader(res, cfg.viewEndpoint)
    return withPrerenderBeacon(res, cfg.viewEndpoint, beaconScript!, beaconHash!)
  }
}

function optOutReason(ctx: RequestContext): string | undefined {
  if (ctx.cookies.get(OPT_OUT_COOKIE) !== undefined)
    return 'visitor opted out'
  if (isGpcEnabled(ctx.request))
    return 'Sec-GPC enabled'
  return undefined
}

function isOptedOut(ctx: RequestContext): boolean {
  return optOutReason(ctx) !== undefined
}

// POST stops counting this visitor; DELETE or POST with `_action=opt-in` / `opt=in` resumes it; a form post (no JS) is sent back to the page it came from.
function createOptOutHandler(site: string | undefined): (ctx: RequestContext) => Promise<Response> {
  return async (ctx) => {
    const action = await parseOptOutAction(ctx)
    if (typeof action !== 'string')
      return ctx.deny(action.status, action.status === 413 ? 'Request body too large' : 'Invalid opt-out body')
    if (action === 'opt-in')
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
function countPageview(
  cfg: RuntimeConfig,
  site: string | undefined,
  dispatch: DispatchFn,
  ctx: RequestContext,
  status: number,
  explicitReferrer?: { value: string | undefined },
): void {
  const userAgent = ctx.request.headers.get('user-agent') ?? undefined
  const timestamp = cfg.now()
  const loc = resolveCanonicalLocation(ctx.url, site, cfg.overrideHostname, cfg.includeQueryParams)
  const rawReferrer = explicitReferrer !== undefined ? explicitReferrer.value : ctx.request.headers.get('referer')
  const referrer = sanitizeReferrer(rawReferrer)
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
    const parsed = parseViewPayload(body, ctx.url.origin)
    if (parsed === undefined)
      return ctx.deny(400, 'Invalid analytics view: the body is the page path')
    const view = Object.create(ctx, { url: { value: parsed.url } }) as RequestContext
    if (!isInternalPath(parsed.url.pathname) && isCountable(cfg, view))
      countPageview(cfg, site, dispatch, view, 200, parsed.hasReferrer ? { value: parsed.referrer } : undefined)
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
    const optedOut = optOutReason(ctx)
    if (optedOut !== undefined) {
      logDrop(dev, 'event', optedOut)
      return new Response(null, { status: 204 })
    }
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok) {
      logDrop(dev, 'event', parsedBody.reason)
      return ctx.deny(parsedBody.status, parsedBody.status === 413 ? 'Request body too large' : 'Invalid JSON body')
    }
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
    if (sendEvent !== undefined)
      dispatch(() => sendEvent(event), 'event')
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
    const optedOut = optOutReason(ctx)
    if (optedOut !== undefined) {
      logDrop(dev, 'vital', optedOut)
      return new Response(null, { status: 204 })
    }
    const parsedBody = await readJsonBody(ctx.request)
    if (!parsedBody.ok) {
      logDrop(dev, 'vital', parsedBody.reason)
      return ctx.deny(parsedBody.status, parsedBody.status === 413 ? 'Request body too large' : 'Invalid JSON body')
    }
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
    const onVital = vitals.onVital
    for (const vital of received) {
      if (onVital !== undefined)
        dispatch(() => onVital(vital, ctx), 'vital')
      if (sendVital !== undefined)
        dispatch(() => sendVital(vital, ctx), 'vital')
    }
    return new Response(null, { status: 202 })
  }
}

// Under consent, prerendered/cached pages load the collector from here: a visitor who granted the category gets it and anyone else an empty script, so cached HTML stays shared and safe.
function createVitalsScriptHandler(script: string, category: string): (ctx: RequestContext) => Response {
  const version = hashScript(script)
  return (ctx) => {
    const granted = ctx.consent.has(category) && !isOptedOut(ctx)
    const etag = `"${granted ? version : 'off'}"`
    const headers = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, no-cache', 'etag': etag }
    if (etagMatches(ctx.request.headers.get('if-none-match'), etag))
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

  // Random per start like the process's own, but the same in every worker of a `prunelle start --workers`, so a visitor counts once.
  const fallbackSecret = deriveKey('analytics-visitor', startSecret()).toString('hex')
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
    processing: app => analyticsProcessingList({ host: options.provider.host, consentCategory: resolveConsentCategory(options, app.site), sendIp: cfg.sendIp, webVitals: webVitals !== undefined, includeQueryParams: options.includeQueryParams ?? [] }),
    cookies: cfg.optOutEndpoint === false ? [] : [{ name: OPT_OUT_COOKIE, purpose: { en: 'Remembers that you asked not to be counted in the audience measurement.', fr: 'Retient que vous avez demandé à ne pas être compté dans la mesure d\'audience.' }, category: 'essential', maxAge: OPT_OUT_MAX_AGE_S }],

    requires(ctx) {
      const category = resolveConsentCategory(options, ctx.site)
      if (category === undefined || ctx.consentCategories.includes(category))
        return []
      return [`counting waits for consent to "${category}", which consent.categories in prunelle.config.ts does not declare, so no visitor can grant it and nothing is counted: declare it, such as consent: { categories: { ${category}: 'Audience measurement' } }`]
    },

    check(ctx) {
      const consentCategory = resolveConsentCategory(options, ctx.site)
      if (cfg.sendIp && consentCategory === undefined)
        ctx.warn("@prunellejs/analytics: sendIp: true forwards each visitor's IP address to the provider without their consent: drop sendIp, or remove requiresConsent: false and consentCategory: false so counting waits for consent.")
      const host = options.provider.host
      if (consentCategory === undefined && host !== undefined && !isOwnHost(host, ctx.site))
        ctx.warn(`@prunellejs/analytics: views are counted without consent and sent to ${host}, which is not provably the site's own host (site: ${ctx.site ?? 'not set'}): the CNIL audience-measurement exemption covers a tool the publisher runs alone, so serve the collector from the site's host or a subdomain of it, set site in prunelle.config.ts, or drop requiresConsent: false so counting waits for consent.`)
    },

    build(ctx) {
      cfg.consentCategory = resolveConsentCategory(options, ctx.site)
      if (webVitals === undefined)
        return
      if (cfg.consentCategory !== undefined) {
        // `vitals.js` is answered by the server according to consent, so an export without a server has nothing to serve and no consent to read: no tag.
        if (ctx.isStatic)
          return
        const tag = `<script defer src="${escAttr(`${webVitals.endpoint}.js`)}"></script>`
        for (const route of ctx.routes) {
          if (route.prerender === true || route.cache !== undefined)
            ctx.addRouteHead(route.path, tag)
        }
        return
      }
      const script = buildWebVitalsScript(webVitals.endpoint, webVitals.sampleRate)
      const assetUrl = ctx.emitAsset(`analytics-vitals-${hashScript(script)}.js`, script)
      ctx.addHead(`<script defer src="${escAttr(assetUrl)}"></script>`)
    },

    head(docHead, ctx) {
      if (webVitals === undefined || cfg.consentCategory === undefined)
        return
      // A cached or prerendered route got the tag at build, its script answering by consent: reading consent here would keep the page out of the cache.
      const tag = `<script defer src="${escAttr(`${webVitals.endpoint}.js`)}"></script>`
      if (docHead.headHtml.includes(tag) || !ctx.consent.has(cfg.consentCategory) || isOptedOut(ctx))
        return
      docHead.add(tag)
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
