// Built-in security basics: CSRF/Origin verification on state-changing requests + safe default headers + strict CSP hashes.


import { PRUNELLE_STREAM_SCRIPT } from '../ssr/context'
import { PRUNELLE_ISLAND_STYLE, PRUNELLE_SUSPENSE_STYLE } from '../ssr/index'
import { cspSha256 } from '../ssr/navigation'

export const PRUNELLE_ISLAND_STYLE_HASH = cspSha256(PRUNELLE_ISLAND_STYLE)
export const PRUNELLE_SUSPENSE_STYLE_HASH = cspSha256(PRUNELLE_SUSPENSE_STYLE)
export const PRUNELLE_STREAM_SCRIPT_HASH = cspSha256(PRUNELLE_STREAM_SCRIPT)

const STYLE_HASH_CACHE_SIZE = 256
const styleHashCache = new Map<string, string>()

// Hashes stay cached by content with LRU eviction so a layout's fixed block costs one SHA-256 per process.
function styleHash(content: string): string {
  let hash = styleHashCache.get(content)
  if (hash !== undefined) {
    styleHashCache.delete(content)
    styleHashCache.set(content, hash)
    return hash
  }
  hash = cspSha256(content)
  if (styleHashCache.size >= STYLE_HASH_CACHE_SIZE)
    styleHashCache.delete(styleHashCache.keys().next().value!)
  styleHashCache.set(content, hash)
  return hash
}

/** Deduplicated CSP SHA-256 hashes of trusted inline `<style>` contents, leaving out prunelle's island and Suspense styles. */
export function styleHashesOf(styles: Iterable<string> | undefined): string[] {
  if (styles === undefined)
    return []
  const hashes: string[] = []
  for (const content of styles) {
    if (content === PRUNELLE_ISLAND_STYLE || content === PRUNELLE_SUSPENSE_STYLE)
      continue
    const hash = styleHash(content)
    if (!hashes.includes(hash))
      hashes.push(hash)
  }
  return hashes
}

// A regex finds the next tag ~10x faster than `indexOf('<style')`, which stalls on every `<span` and `<strong` of a large page.
const STYLE_OPEN_RE = /<style(?=[\s>/])/gi
const STYLE_CLOSE_RE = /<\/style(?=[\s>])/gi

function findStyleTagEnd(html: string, start: number): { end: number, selfClosing: boolean } | undefined {
  let quote = 0
  for (let i = start; i < html.length; i++) {
    const ch = html.charCodeAt(i)
    if (quote !== 0) {
      if (ch === quote)
        quote = 0
    }
    else if (ch === 34 || ch === 39) {
      quote = ch
    }
    else if (ch === 62) {
      let prev = i - 1
      while (prev >= start && html.charCodeAt(prev) <= 32)
        prev--
      return { end: i, selfClosing: prev >= start && html.charCodeAt(prev) === 47 }
    }
  }
  return undefined
}

/** CSP hashes of the app's own `<style>` blocks in `html`, leaving out prunelle's island and Suspense styles (hashed apart). */
export function inlineStyleHashes(html: string): string[] {
  const hashes: string[] = []
  STYLE_OPEN_RE.lastIndex = 0
  let open = STYLE_OPEN_RE.exec(html)
  while (open !== null) {
    const tag = findStyleTagEnd(html, open.index + 6)
    if (tag === undefined)
      break
    if (tag.selfClosing) {
      STYLE_OPEN_RE.lastIndex = tag.end + 1
      open = STYLE_OPEN_RE.exec(html)
      continue
    }
    STYLE_CLOSE_RE.lastIndex = tag.end + 1
    const close = STYLE_CLOSE_RE.exec(html)
    if (close === null)
      break
    const content = html.slice(tag.end + 1, close.index)
    if (content !== PRUNELLE_ISLAND_STYLE && content !== PRUNELLE_SUSPENSE_STYLE) {
      const hash = styleHash(content)
      if (!hashes.includes(hash))
        hashes.push(hash)
    }
    STYLE_OPEN_RE.lastIndex = close.index + 7
    open = STYLE_OPEN_RE.exec(html)
  }
  return hashes
}

interface ParsedCsp {
  order: string[]
  directives: Map<string, string[]>
}

function parseCsp(csp: string): ParsedCsp {
  const directives = new Map<string, string[]>()
  const order: string[] = []
  for (const part of csp.split(';')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    const tokens = trimmed.split(/\s+/)
    const name = tokens[0]!.toLowerCase()
    if (!directives.has(name)) {
      order.push(name)
      directives.set(name, tokens.slice(1))
    }
  }
  return { order, directives }
}

function serializeCsp(parsed: ParsedCsp): string {
  return parsed.order.map((name) => {
    const tokens = parsed.directives.get(name)!
    return tokens.length > 0 ? `${name} ${tokens.join(' ')}` : name
  }).join('; ')
}

/** Augments a Content-Security-Policy header with exact SHA-256 hashes (no `'unsafe-inline'` required). */
export function withCspHashes(
  csp: string,
  opts: { styleHashes?: readonly string[], scriptHashes?: readonly string[] },
): string {
  const styleHashes = opts.styleHashes ?? []
  const scriptHashes = opts.scriptHashes ?? []
  if (styleHashes.length === 0 && scriptHashes.length === 0)
    return csp

  const parsed = parseCsp(csp)
  const { order, directives } = parsed
  const defaultSrc = directives.get('default-src') ?? ["'self'"]
  const addHashes = (dirName: string, hashes: readonly string[]) => {
    if (hashes.length === 0)
      return
    let tokens = directives.get(dirName)
    if (tokens === undefined) {
      tokens = [...defaultSrc]
      directives.set(dirName, tokens)
      order.push(dirName)
    }
    if (tokens.includes("'unsafe-inline'"))
      return
    const noneIdx = tokens.indexOf("'none'")
    if (noneIdx !== -1)
      tokens.splice(noneIdx, 1)
    for (const h of hashes) {
      if (!tokens.includes(h))
        tokens.push(h)
    }
  }

  addHashes('style-src', styleHashes)
  if (directives.has('style-src-elem'))
    addHashes('style-src-elem', styleHashes)
  addHashes('script-src', scriptHashes)
  if (directives.has('script-src-elem'))
    addHashes('script-src-elem', scriptHashes)

  return serializeCsp(parsed)
}

export const DEFAULT_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; require-trusted-types-for 'script'; trusted-types prunelle 'allow-duplicates'"
export const DEFAULT_HSTS = 'max-age=31536000; includeSubDomains'
export const DEFAULT_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=(), browsing-topics=()'
export const DEFAULT_COOP = 'same-origin'
export const DEFAULT_CORP = 'same-origin'

export type CspDirectiveValue = string | readonly string[]

export interface KnownCspDirectives {
  'default-src'?: CspDirectiveValue | undefined
  'script-src'?: CspDirectiveValue | undefined
  'script-src-elem'?: CspDirectiveValue | undefined
  'script-src-attr'?: CspDirectiveValue | undefined
  'style-src'?: CspDirectiveValue | undefined
  'style-src-elem'?: CspDirectiveValue | undefined
  'style-src-attr'?: CspDirectiveValue | undefined
  'img-src'?: CspDirectiveValue | undefined
  'font-src'?: CspDirectiveValue | undefined
  'connect-src'?: CspDirectiveValue | undefined
  'media-src'?: CspDirectiveValue | undefined
  'object-src'?: CspDirectiveValue | undefined
  'frame-src'?: CspDirectiveValue | undefined
  'child-src'?: CspDirectiveValue | undefined
  'worker-src'?: CspDirectiveValue | undefined
  'manifest-src'?: CspDirectiveValue | undefined
  'base-uri'?: CspDirectiveValue | undefined
  'form-action'?: CspDirectiveValue | undefined
  'frame-ancestors'?: CspDirectiveValue | undefined
  'sandbox'?: CspDirectiveValue | undefined
  'report-to'?: CspDirectiveValue | undefined
  'report-uri'?: CspDirectiveValue | undefined
  'upgrade-insecure-requests'?: CspDirectiveValue | undefined
  'require-trusted-types-for'?: CspDirectiveValue | undefined
  'trusted-types'?: CspDirectiveValue | undefined
}

export type CspDirectives = Readonly<KnownCspDirectives & Record<string, CspDirectiveValue | undefined>>

const isFetchDirective = (name: string): boolean =>
  name.endsWith('-src') || name.endsWith('-src-elem') || name.endsWith('-src-attr')

function splitCspTokens(value: CspDirectiveValue): string[] {
  const parts = typeof value === 'string' ? [value] : value
  const tokens: string[] = []
  for (const part of parts) {
    for (const token of part.split(/\s+/)) {
      if (token.length > 0 && !tokens.includes(token))
        tokens.push(token)
    }
  }
  return tokens
}

function mergeCspDirective(parsed: ParsedCsp, name: string, tokens: readonly string[]): void {
  const { order, directives } = parsed
  const existing = directives.get(name)
  if (existing === undefined) {
    order.push(name)
    if (tokens.length === 0) {
      directives.set(name, [])
    }
    else if (tokens.includes("'none'")) {
      directives.set(name, ["'none'"])
    }
    else if (isFetchDirective(name)) {
      const seeded = (directives.get('default-src') ?? ["'self'"]).filter(t => t !== "'none'")
      for (const token of tokens) {
        if (!seeded.includes(token))
          seeded.push(token)
      }
      directives.set(name, seeded)
    }
    else {
      directives.set(name, [...tokens])
    }
    return
  }
  if (tokens.length === 0)
    return
  if (tokens.includes("'none'")) {
    directives.set(name, ["'none'"])
    return
  }
  const noneIdx = existing.indexOf("'none'")
  if (noneIdx !== -1)
    existing.splice(noneIdx, 1)
  for (const token of tokens) {
    if (!existing.includes(token))
      existing.push(token)
  }
}

/** Extends a Content-Security-Policy (default: `DEFAULT_CSP`) by merging additional sources into one or more directives. */
export function extendCsp(extra: CspDirectives, base = DEFAULT_CSP): string {
  const parsed = parseCsp(base)
  for (const [rawName, rawValue] of Object.entries(extra)) {
    if (rawValue === undefined)
      continue
    const name = rawName.trim().toLowerCase()
    if (name.length === 0)
      continue
    mergeCspDirective(parsed, name, splitCspTokens(rawValue))
  }
  return serializeCsp(parsed)
}

// Directives browsers ignore (and log an error for) when delivered via <meta http-equiv="Content-Security-Policy"> (W3C CSP3 §4.2.1).
const META_CSP_IGNORED = new Set(['frame-ancestors', 'report-uri', 'report-to', 'sandbox'])
const EXISTING_META_CSP_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy\b)/i
const META_CHARSET_RE = /<meta\b[^>]*\bcharset\s*=\s*[^>]*>/i
const HEAD_OPEN_RE = /<head\b[^>]*>/i
const ESC_DOUBLE_ATTR_RE = /[&"<>]/g
const DOUBLE_ATTR_MAP: Record<string, string> = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }

/** Strips directives browsers reject in a `<meta http-equiv="Content-Security-Policy">` element. */
export function toMetaCsp(csp: string): string {
  const parsed = parseCsp(csp)
  parsed.order = parsed.order.filter(name => !META_CSP_IGNORED.has(name))
  return serializeCsp(parsed)
}

/** Injects `<meta http-equiv="Content-Security-Policy">` at the top of `<head>` for static HTML exports. */
export function injectMetaCsp(html: string, csp: string | null | undefined): string {
  if (!csp)
    return html
  const metaCsp = toMetaCsp(csp)
  if (metaCsp.length === 0)
    return html
  const headMatch = HEAD_OPEN_RE.exec(html)
  if (headMatch === null)
    return html
  const headEnd = headMatch.index + headMatch[0].length
  const headCloseIdx = html.toLowerCase().indexOf('</head>', headEnd)
  const headSlice = headCloseIdx === -1 ? html.slice(headEnd) : html.slice(headEnd, headCloseIdx)
  if (EXISTING_META_CSP_RE.test(headSlice))
    return html
  const charsetMatch = META_CHARSET_RE.exec(headSlice)
  const insertAt = charsetMatch !== null ? headEnd + charsetMatch.index + charsetMatch[0].length : headEnd
  const escaped = metaCsp.replace(ESC_DOUBLE_ATTR_RE, ch => DOUBLE_ATTR_MAP[ch]!)
  return `${html.slice(0, insertAt)}<meta http-equiv="Content-Security-Policy" content="${escaped}">${html.slice(insertAt)}`
}

export interface SecurityHeadersOptions {
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false | undefined
  referrerPolicy?: string | false | undefined
  contentTypeOptions?: boolean | undefined
  permissionsPolicy?: string | false | undefined
  csp?: string | CspDirectives | false | undefined
  /** `false` drops Trusted Types from the default CSP, so the browser lets any script write an HTML string into the page (`el.innerHTML = html`), an injected one included. Prunelle's own writes go through its `prunelle` policy either way; add an app's policy with `csp: { 'trusted-types': ['my-policy'] }`. */
  trustedTypes?: boolean | undefined
  /** `true` adds `report-uri` and `report-to` to the CSP and answers the browser's reports at `/_pru/csp-report`, handing each to `onError` with `source: 'csp'` (the error log without one). A static export has no endpoint, so it leaves them out. */
  cspReports?: boolean | undefined
  hsts?: string | boolean | undefined
  /** `Cross-Origin-Opener-Policy` (default `same-origin`): another site's window cannot keep a handle on this one. `'same-origin-allow-popups'` keeps a payment or sign-in popup working. */
  crossOriginOpenerPolicy?: string | false | undefined
  /** `Cross-Origin-Resource-Policy` (default `same-origin`): another site cannot embed this one's images, scripts or fonts. Use `'cross-origin'` for assets meant to be hotlinked. */
  crossOriginResourcePolicy?: string | false | undefined
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** How many reverse proxies sit in front of the app: `true` is one, a number is that many, `false` trusts no forwarded header. The server hands plugins a `ProxyTrust` once `site` is known. */
export type TrustProxy = boolean | number | ProxyTrust

/** `trustProxy` as the server resolves it with `site`: the trusted hops, and the only hosts an `X-Forwarded-Host` may name, since a proxy that sets `Host` alone passes the client's one through. */
export interface ProxyTrust {
  readonly hops: number
  readonly hosts: ReadonlySet<string>
}

/** `trustProxy` bound to the hosts of `site` and `trustedOrigins`; unchanged with no proxy or no `site`, as then any forwarded host is the proxy's word. */
export function resolveTrustProxy(trustProxy: TrustProxy, site: string | undefined, trustedOrigins: Iterable<string> = []): TrustProxy {
  const hops = proxyHops(trustProxy)
  const siteHost = site === undefined ? undefined : URL.parse(site)?.host
  if (hops === 0 || !siteHost)
    return trustProxy
  const hosts = new Set([siteHost])
  for (const origin of trustedOrigins) {
    const host = URL.parse(origin)?.host
    if (host)
      hosts.add(host)
  }
  return { hops, hosts }
}

export function proxyHops(trustProxy: TrustProxy): number {
  if (typeof trustProxy === 'object')
    return trustProxy.hops
  if (trustProxy === true)
    return 1
  if (trustProxy === false || !Number.isFinite(trustProxy))
    return 0
  return Math.max(0, Math.floor(trustProxy))
}

// Proxies append to X-Forwarded-*, so only the entries the trusted hops wrote count: the one `hops` from the right.
// When fewer than `hops` entries exist, return undefined rather than trusting a client-supplied leftmost entry.
function forwardedValue(request: Request, header: string, trustProxy: TrustProxy): string | undefined {
  const hops = proxyHops(trustProxy)
  if (hops === 0)
    return undefined
  const raw = request.headers.get(header)
  if (raw === null || raw.length === 0)
    return undefined
  let end = raw.length
  let seen = 0
  while (end > 0) {
    const comma = raw.lastIndexOf(',', end - 1)
    let start = comma + 1
    let stop = end
    while (start < stop && raw.charCodeAt(start) <= 32)
      start++
    while (stop > start && raw.charCodeAt(stop - 1) <= 32)
      stop--
    if (start < stop) {
      seen++
      if (seen === hops)
        return start === 0 && stop === raw.length ? raw : raw.slice(start, stop)
    }
    if (comma === -1)
      break
    end = comma
  }
  return undefined
}

function forwardedOrigin(request: Request, trustProxy: TrustProxy, requestUrl?: URL): string | undefined {
  const proto = forwardedValue(request, 'x-forwarded-proto', trustProxy)?.toLowerCase()
  if (proto !== 'http' && proto !== 'https')
    return undefined
  const forwarded = originOf(proto, forwardedValue(request, 'x-forwarded-host', trustProxy))
  if (forwarded !== undefined && (typeof trustProxy !== 'object' || trustProxy.hosts.has(new URL(forwarded).host)))
    return forwarded
  return originOf(proto, request.headers.get('host')?.trim() || (requestUrl ?? new URL(request.url)).host)
}

function originOf(proto: string, host: string | undefined): string | undefined {
  if (!host)
    return undefined
  const origin = URL.parse(`${proto}://${host}`)?.origin
  return origin === undefined || origin === 'null' ? undefined : origin
}

/** Returns true when the request arrived over HTTPS (directly, or via X-Forwarded-Proto when `trustProxy` is true). */
export function isHttpsRequest(request: Request, trustProxy: TrustProxy = false): boolean {
  if (request.url.startsWith('https:'))
    return true
  const proto = forwardedValue(request, 'x-forwarded-proto', trustProxy)
  if (proto === undefined || proto.length !== 5)
    return false
  return proto === 'https' || proto.toLowerCase() === 'https'
}

/** Extracts the client IP from the trusted proxies' X-Forwarded-For header, or falls back to the direct socket IP. */
export function getClientIp(request: Request, trustProxy: TrustProxy = false, remoteIp?: string): string | undefined {
  if (proxyHops(trustProxy) > 0) {
    const forwarded = forwardedValue(request, 'x-forwarded-for', trustProxy)
    if (forwarded)
      return forwarded
  }
  return remoteIp || undefined
}

/** `target` trimmed when it is a path on this site, else `fallback`: an absolute or protocol-relative URL, a backslash or a control character is refused, and non-ASCII characters are percent-encoded. */
export function safeRedirect(target: string | null | undefined, fallback = '/'): string {
  const path = target?.trim()
  if (path === undefined || !path.startsWith('/') || path.startsWith('//') || path.includes('\\'))
    return fallback
  // CR, LF and NUL split the Location header, and a browser drops a tab or newline from a URL, which turns `/\t/host` into `//host`.
  let hasNonAscii = false
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code < 0x20 || code === 0x7F)
      return fallback
    if (code > 0x7E)
      hasNonAscii = true
  }
  if (!hasNonAscii)
    return path
  try {
    return path.replace(/[^\x00-\x7F]+/g, chunk => encodeURI(chunk))
  }
  catch {
    return fallback
  }
}

/** Returns true when `origin` matches the request's trusted forwarded origin (or direct origin when none is forwarded) or `trustedOrigins`. */
export function isTrustedOrigin(
  origin: string,
  request: Request,
  trustedOrigins?: ReadonlySet<string>,
  trustProxy: TrustProxy = false,
  requestUrl?: URL,
): boolean {
  if (!origin || origin === 'null')
    return false
  return origin === expectedOrigin(request, trustProxy, requestUrl) || trustedOrigins?.has(origin) === true
}

/** The origin this server takes the request to be on: the trusted forwarded one, else the one it was reached at. */
export function expectedOrigin(request: Request, trustProxy: TrustProxy, requestUrl?: URL): string {
  return forwardedOrigin(request, trustProxy, requestUrl) ?? requestUrl?.origin ?? new URL(request.url).origin
}

/** Whether `origin` is the https twin of the http `expected` origin: the same host, so only the scheme can differ. */
function isSchemeMismatch(origin: string, expected: string): boolean {
  const seen = URL.parse(origin)
  const computed = URL.parse(expected)
  return seen !== null && computed !== null && seen.protocol === 'https:' && computed.protocol === 'http:' && seen.host === computed.host
}

/** What to log when a POST is refused: the two origins compared, and the config keys that settle it. */
function untrustedOriginHint(origin: string, expected: string, trustProxy: TrustProxy): string {
  const head = `prunelle: a POST was refused as cross-site: its Origin is ${origin} but the origin this server computes is ${expected}.`
  if (isSchemeMismatch(origin, expected))
    return `${head} The page is served over https and the server sees http, as behind a TLS proxy: set trustProxy in prunelle.config.ts (true for one proxy, or the number of proxies) and have the proxy send x-forwarded-proto. To accept another site, add its origin to trustedOrigins.`
  if (proxyHops(trustProxy) > 0)
    return `${head} trustProxy is on: check the proxy sends x-forwarded-proto and x-forwarded-host, or list the origin in trustedOrigins in prunelle.config.ts.`
  return `${head} Behind a proxy, set trustProxy in prunelle.config.ts; to accept another site, add its origin to trustedOrigins.`
}

let hintLogged = false

/** Logs a refused origin's fix, the first time only: later refusals of a misconfigured proxy would repeat it on every POST. */
export function logOriginHint(hint: string | undefined): void {
  if (hint === undefined || hintLogged)
    return
  hintLogged = true
  console.warn(hint)
}

/** Lets the next `logOriginHint` log again; for tests. */
export function resetOriginHint(): void {
  hintLogged = false
}

/** Why a request was refused as cross-site, and the fix to log for it when the cause is a wrong origin. */
export interface OriginRefusal {
  reason: string
  hint?: string | undefined
}

/** Whether `host` (a hostname or a bind address, IPv6 with or without brackets) names this machine alone. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^\[|\]$/g, '')
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

/** Rejects cross-site state-changing requests (and WebSocket upgrades when `alwaysCheck` is true) based on Origin / Sec-Fetch-Site headers. */
export function verifyOrigin(
  request: Request,
  trustedOrigins?: ReadonlySet<string>,
  trustProxy: TrustProxy = false,
  requestUrl?: URL,
  alwaysCheck = false,
): { ok: true } | ({ ok: false } & OriginRefusal) {
  if (!alwaysCheck && SAFE_METHODS.has(request.method.toUpperCase()))
    return { ok: true }

  const origin = request.headers.get('origin')
  if (origin !== null) {
    if (isTrustedOrigin(origin, request, trustedOrigins, trustProxy, requestUrl))
      return { ok: true }
    return { ok: false, reason: `Cross-site request blocked: untrusted origin ${origin}`, hint: untrustedOriginHint(origin, expectedOrigin(request, trustProxy, requestUrl), trustProxy) }
  }

  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return { ok: false, reason: `Cross-site request blocked: sec-fetch-site=${fetchSite}` }
  if (fetchSite !== null || !request.headers.has('cookie'))
    return { ok: true }

  // A browser too old to send Origin or Sec-Fetch-Site still sends the session cookie: only a same-site Referer vouches for it.
  const referer = request.headers.get('referer')
  const refererOrigin = referer === null ? undefined : URL.parse(referer)?.origin
  if (refererOrigin !== undefined && isTrustedOrigin(refererOrigin, request, trustedOrigins, trustProxy, requestUrl))
    return { ok: true }
  return { ok: false, reason: referer === null ? 'Cross-site request blocked: a cookie came with no Origin, Sec-Fetch-Site or Referer' : `Cross-site request blocked: untrusted referer ${refererOrigin ?? referer}` }
}

/** The notice a production server prints when it listens on loopback only, which a container's published port or another machine cannot reach; undefined otherwise. */
export function loopbackBindNotice(hostname: string, fromHost: boolean): string | undefined {
  if (!isLoopbackHost(hostname))
    return undefined
  const source = fromHost ? 'HOST or --host' : 'the default, as neither HOST nor --host is set'
  return `prunelle: the server listens on ${hostname} (${source}), which only this machine reaches: in a container or behind another host, set HOST=0.0.0.0 or pass --host so the published port answers.`
}

/** `overHttps`: the app is known to be served over https, where `security.cspReports` can add `report-to`. */
export function resolveCspPolicy(options: SecurityHeadersOptions | false | undefined, overHttps = false): string | undefined {
  if (options === false || options?.csp === false)
    return undefined
  const csp = typeof options?.csp === 'string' ? options.csp : withoutTrustedTypes(typeof options?.csp === 'object' ? extendCsp(options.csp) : DEFAULT_CSP, options)
  if (options?.cspReports !== true)
    return csp
  // Over plain http Chromium sends nothing to a `report-to` endpoint and then ignores `report-uri` as well.
  return `${csp}; report-uri ${CSP_REPORT_PATH}${overHttps ? `; report-to ${CSP_REPORT_GROUP}` : ''}`
}

const TRUSTED_TYPES_DIRECTIVES = new Set(['require-trusted-types-for', 'trusted-types'])

function withoutTrustedTypes(csp: string, options: SecurityHeadersOptions | undefined): string {
  if (options?.trustedTypes !== false)
    return csp
  const parsed = parseCsp(csp)
  parsed.order = parsed.order.filter(name => !TRUSTED_TYPES_DIRECTIVES.has(name))
  return serializeCsp(parsed)
}

/** Where `security.cspReports` has the browser send its CSP violation reports. */
export const CSP_REPORT_PATH = '/_pru/csp-report'
const CSP_REPORT_GROUP = 'prunelle-csp'

/** The options a static export serves under: no server answers `/_pru/csp-report` there. */
export function withoutCspReports(options: SecurityHeadersOptions | false | undefined): SecurityHeadersOptions | false | undefined {
  return options === false || options?.cspReports !== true ? options : { ...options, cspReports: false }
}

export function resolveHstsValue(options: SecurityHeadersOptions | false | undefined): string | undefined {
  if (options === false)
    return undefined
  if (options?.hsts === false)
    return undefined
  return typeof options?.hsts === 'string' ? options.hsts : DEFAULT_HSTS
}

export function buildSecurityHeaderEntries(options: SecurityHeadersOptions | false | undefined, overHttps = false): readonly [string, string][] {
  if (options === false)
    return []
  const opts = options ?? {}
  const entries: [string, string][] = []
  if (opts.contentTypeOptions ?? true)
    entries.push(['x-content-type-options', 'nosniff'])
  if (opts.frameOptions !== false)
    entries.push(['x-frame-options', opts.frameOptions ?? 'SAMEORIGIN'])
  if (opts.referrerPolicy !== false)
    entries.push(['referrer-policy', opts.referrerPolicy ?? 'strict-origin-when-cross-origin'])
  if (opts.permissionsPolicy !== false)
    entries.push(['permissions-policy', opts.permissionsPolicy ?? DEFAULT_PERMISSIONS_POLICY])
  if (opts.crossOriginOpenerPolicy !== false)
    entries.push(['cross-origin-opener-policy', opts.crossOriginOpenerPolicy ?? DEFAULT_COOP])
  if (opts.crossOriginResourcePolicy !== false)
    entries.push(['cross-origin-resource-policy', opts.crossOriginResourcePolicy ?? DEFAULT_CORP])
  const csp = resolveCspPolicy(opts, overHttps)
  if (csp !== undefined)
    entries.push(['content-security-policy', csp])
  if (csp !== undefined && opts.cspReports === true && overHttps)
    entries.push(['reporting-endpoints', `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`])
  return entries
}
