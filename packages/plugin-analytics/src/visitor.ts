// Daily-rotating SHA-256 visitor hashing and server-side page view filtering.

import type { RequestContext } from 'prunelle/server'

export interface VisitorIdInput {
  /** UTC calendar date in `YYYY-MM-DD` format. */
  date: string
  /** Server-side ephemeral or configured hash salt. */
  secret: string
  /** Client IP address (empty string if unavailable). */
  ip: string
  /** Raw User-Agent header (empty string if unavailable). */
  userAgent: string
  /** Site or request hostname. */
  hostname: string
}

const BOT_UA_RE = /\b(?:bot|crawl(?:er|ing)?|spider|slurp|bingpreview|facebookexternalhit|linkedinbot|twitterbot|whatsapp|telegrambot|discordbot|applebot|duckduckbot|yandex|baiduspider|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|anthropic-ai|googleother|lighthouse|pagespeed|headlesschrome|phantomjs|uptime|pingdom|datadog|statuscake|check_http)\b|^(?:curl|wget|python-requests|go-http-client|axios|node-fetch|undici|libwww-perl|httpie)\//i

/** Formats `date` as a UTC `YYYY-MM-DD` string for daily visitor-hash rotation. */
export function formatUtcDate(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10)
}

/** Generates a random 32-byte hex secret scoped to the current process. */
export function generateProcessSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Computes a daily-rotating SHA-256 visitor hash keyed by UTC date, secret, client IP,
 * User-Agent, and hostname. Uses no cookies and no persistent browser storage.
 */
export function computeVisitorId(input: VisitorIdInput): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(`${input.date}\0${input.secret}\0${input.ip}\0${input.userAgent}\0${input.hostname}`)
  return hasher.digest('hex')
}

/** Returns `true` when `userAgent` matches a known crawler, bot, monitor, or CLI HTTP client. */
export function isBotUserAgent(userAgent: string | null | undefined): boolean {
  if (userAgent === null || userAgent === undefined || userAgent === '')
    return false
  return BOT_UA_RE.test(userAgent)
}

/** Returns `true` when request headers indicate a speculative prefetch or prerender rather than a navigation. */
export function isPrefetchRequest(request: Request): boolean {
  const secPurpose = request.headers.get('sec-purpose')?.toLowerCase() ?? ''
  if (secPurpose.includes('prefetch') || secPurpose.includes('prerender'))
    return true
  const purpose = request.headers.get('purpose')?.toLowerCase() ?? ''
  if (purpose === 'prefetch' || purpose === 'preview')
    return true
  const xMoz = request.headers.get('x-moz')?.toLowerCase() ?? ''
  if (xMoz === 'prefetch')
    return true
  const xPurpose = request.headers.get('x-purpose')?.toLowerCase() ?? ''
  return xPurpose === 'prefetch' || xPurpose === 'preview'
}

/** Extracts the primary language tag from an `Accept-Language` header, if present. */
export function extractPrimaryLanguage(request: Request): string | undefined {
  const raw = request.headers.get('accept-language')?.trim()
  if (raw === undefined || raw === '')
    return undefined
  const first = raw.split(',')[0]?.split(';')[0]?.trim()
  return first !== undefined && first !== '' ? first : undefined
}

/** Resolves the canonical URL and hostname for a request, preferring `site` from `prunelle.config.ts` when set. */
export function resolveCanonicalLocation(
  url: URL,
  site: string | undefined,
  overrideHostname: string | undefined,
): { url: string, path: string, hostname: string } {
  const path = url.pathname
  let canonicalUrl = url.href
  let hostname = url.hostname
  if (site !== undefined && site !== '' && URL.canParse(site)) {
    const parsedSite = new URL(site)
    if (parsedSite.protocol === 'http:' || parsedSite.protocol === 'https:') {
      canonicalUrl = new URL(`${url.pathname}${url.search}`, parsedSite.origin).href
      hostname = parsedSite.hostname
    }
  }
  if (overrideHostname !== undefined && overrideHostname !== '')
    hostname = overrideHostname
  return { url: canonicalUrl, path, hostname }
}

export function isPathExcluded(
  ctx: RequestContext,
  exclude: readonly (string | RegExp)[] | ((ctx: RequestContext) => boolean) | undefined,
): boolean {
  if (exclude === undefined)
    return false
  if (typeof exclude === 'function')
    return exclude(ctx)
  const pathname = ctx.url.pathname
  for (const rule of exclude) {
    if (typeof rule === 'string') {
      if (pathname === rule || pathname.startsWith(rule.endsWith('/') ? rule : `${rule}/`))
        return true
    }
    else if (rule.test(pathname)) {
      return true
    }
  }
  return false
}

export function isHtmlSuccessResponse(res: Response): boolean {
  if (res.status < 200 || res.status >= 300)
    return false
  const ct = res.headers.get('content-type')?.toLowerCase() ?? ''
  return ct.includes('text/html')
}
