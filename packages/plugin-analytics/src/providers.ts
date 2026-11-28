// Built-in analytics providers: Plausible, Umami, Matomo, and custom transport.
// Client IPs are NEVER sent unless `pageview.ip` / `event.ip` is explicitly populated via `sendIp: true`.

import type {
  AnalyticsEvent,
  AnalyticsPageview,
  AnalyticsProvider,
  CustomAnalyticsOptions,
  FetchLike,
  MatomoOptions,
  PlausibleOptions,
  UmamiOptions,
} from './types'

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_USER_AGENT = 'Prunelle-Analytics/1.0'

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function assertNonEmpty(value: string, label: string): string {
  const trimmed = value.trim()
  if (trimmed === '')
    throw new Error(`prunelle: @prunellejs/analytics ${label} must be a non-empty string`)
  return trimmed
}

async function postUpstream(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  providerName: string,
): Promise<void> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body,
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`prunelle: @prunellejs/analytics (${providerName}): HTTP ${res.status}: ${text}`)
  }
}

function isThirdPartyPlausibleHost(host: string): boolean {
  if (!URL.canParse(host))
    return false
  const hostname = new URL(host).hostname.toLowerCase()
  return hostname === 'plausible.io' || hostname.endsWith('.plausible.io')
}

/**
 * Plausible Events API provider (`POST <host>/api/event`).
 * Self-hosted Plausible without `sendIp: true` defaults to `requiresConsent: false`.
 * Third-party `https://plausible.io` defaults to `requiresConsent: true` unless explicitly opted out.
 */
export function plausible(options: PlausibleOptions): AnalyticsProvider {
  const domain = assertNonEmpty(options.domain, 'plausible() domain')
  const host = stripTrailingSlash(options.host ?? 'https://plausible.io')
  const endpoint = `${host}/api/event`
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl: FetchLike = options.fetch ?? globalThis.fetch
  const defaultRequiresConsent = isThirdPartyPlausibleHost(host)

  const send = async (
    name: string,
    item: AnalyticsPageview | AnalyticsEvent,
    props?: AnalyticsEvent['props'],
  ): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': item.userAgent ?? DEFAULT_USER_AGENT,
      'x-visitor-id': item.visitorId,
    }
    if (item.ip !== undefined)
      headers['x-forwarded-for'] = item.ip
    const payload: Record<string, unknown> = {
      name,
      url: item.url,
      domain,
      referrer: item.referrer ?? null,
    }
    if (props !== undefined)
      payload.props = props
    await postUpstream(fetchImpl, endpoint, headers, JSON.stringify(payload), timeoutMs, 'plausible')
  }

  return {
    name: 'plausible',
    requiresConsent: options.requiresConsent ?? defaultRequiresConsent,
    sendPageview: pv => send('pageview', pv),
    sendEvent: ev => send(ev.name, ev, ev.props),
  }
}

/**
 * Umami Collect API provider (`POST <host>/api/send`).
 * Self-hosted Umami without `sendIp: true` uses daily-rotating hashes and zero cookies.
 */
export function umami(options: UmamiOptions): AnalyticsProvider {
  const websiteId = assertNonEmpty(options.websiteId, 'umami() websiteId')
  const host = stripTrailingSlash(assertNonEmpty(options.host, 'umami() host'))
  const endpoint = `${host}/api/send`
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl: FetchLike = options.fetch ?? globalThis.fetch

  const send = async (
    item: AnalyticsPageview | AnalyticsEvent,
    eventName?: string,
    props?: AnalyticsEvent['props'],
  ): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': item.userAgent ?? DEFAULT_USER_AGENT,
    }
    if (item.ip !== undefined)
      headers['x-forwarded-for'] = item.ip
    const payload: Record<string, unknown> = {
      website: websiteId,
      hostname: item.hostname,
      url: item.path,
      referrer: item.referrer ?? '',
      language: item.language ?? '',
      id: item.visitorId,
    }
    if (eventName !== undefined)
      payload.name = eventName
    if (props !== undefined)
      payload.data = props
    await postUpstream(fetchImpl, endpoint, headers, JSON.stringify({ type: 'event', payload }), timeoutMs, 'umami')
  }

  return {
    name: 'umami',
    requiresConsent: options.requiresConsent ?? false,
    sendPageview: pv => send(pv),
    sendEvent: ev => send(ev, ev.name, ev.props),
  }
}

function matomoEndpoint(rawUrl: string): string {
  const trimmed = stripTrailingSlash(assertNonEmpty(rawUrl, 'matomo() url'))
  return trimmed.endsWith('.php') ? trimmed : `${trimmed}/matomo.php`
}

function buildMatomoParams(
  siteId: string,
  item: AnalyticsPageview | AnalyticsEvent,
  tokenAuth: string | undefined,
): URLSearchParams {
  const params = new URLSearchParams({
    idsite: siteId,
    rec: '1',
    apiv: '1',
    send_image: '0',
    url: item.url,
    _id: item.visitorId.slice(0, 16),
  })
  if (item.referrer !== undefined)
    params.set('urlref', item.referrer)
  if (item.userAgent !== undefined)
    params.set('ua', item.userAgent)
  if (item.language !== undefined)
    params.set('lang', item.language)
  if (item.ip !== undefined) {
    params.set('cip', item.ip)
    if (tokenAuth !== undefined && tokenAuth !== '')
      params.set('token_auth', tokenAuth)
  }
  return params
}

/**
 * Matomo Tracking HTTP API provider (`POST <url>/matomo.php`).
 * Uses a 16-hex-char daily-rotating `_id` with zero cookies and never forwards `cip` unless `sendIp: true`.
 */
export function matomo(options: MatomoOptions): AnalyticsProvider {
  const endpoint = matomoEndpoint(options.url)
  const siteId = assertNonEmpty(String(options.siteId), 'matomo() siteId')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl: FetchLike = options.fetch ?? globalThis.fetch

  const post = async (item: AnalyticsPageview | AnalyticsEvent, params: URLSearchParams): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': item.userAgent ?? DEFAULT_USER_AGENT,
    }
    if (item.ip !== undefined)
      headers['x-forwarded-for'] = item.ip
    await postUpstream(fetchImpl, endpoint, headers, params.toString(), timeoutMs, 'matomo')
  }

  return {
    name: 'matomo',
    requiresConsent: options.requiresConsent ?? false,
    sendPageview(pv) {
      const params = buildMatomoParams(siteId, pv, options.tokenAuth)
      params.set('action_name', pv.path)
      return post(pv, params)
    },
    sendEvent(ev) {
      const params = buildMatomoParams(siteId, ev, options.tokenAuth)
      params.set('e_c', typeof ev.props?.category === 'string' ? ev.props.category : 'custom')
      params.set('e_a', ev.name)
      if (ev.props?.label !== undefined)
        params.set('e_n', String(ev.props.label))
      if (typeof ev.props?.value === 'number' && Number.isFinite(ev.props.value))
        params.set('e_v', String(ev.props.value))
      return post(ev, params)
    },
  }
}

/** Custom analytics provider backed by user-supplied callbacks. */
export function custom(options: CustomAnalyticsOptions): AnalyticsProvider {
  return {
    name: options.name ?? 'custom',
    requiresConsent: options.requiresConsent ?? false,
    sendPageview: options.sendPageview,
    ...(options.sendEvent !== undefined ? { sendEvent: options.sendEvent } : {}),
    ...(options.sendVital !== undefined ? { sendVital: options.sendVital } : {}),
  }
}
