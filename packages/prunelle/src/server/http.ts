// HTTP helpers, MIME table, RequestContext factory, and island tag scanner for Prunelle server.

import type { Server } from 'bun'
import type { BuildManifest } from '../build/index'
import type { PrunelleChild } from '../jsx-runtime'
import type { ServerErrorInfo, ServerRuntimeConfig, ServiceKey } from '../plugins/index'
import type { NormalizedConsentConfig, RequestConsent } from './consent'
import type { Cookies } from './cookies'
import type { PrunelleLocals, PrunelleRoutes } from './public'
import type { TrustProxy } from './security'
import type { InferOutput, StandardSchemaV1 } from './standard-schema'
import type { WebSocketHandlers, WebSocketUpgradeOutcome } from './websocket'
import { createRequestConsent } from './consent'
import { CookieStore } from './cookies'
import { cancelQuietly } from './discard'
import { nodeEnv } from './env'
import { resolveFallbackRequestId } from './health'
import { requestedRegion } from './region'
import { GATED_ROUTE_CACHE_CONTROL } from './route-cache'
import { expectedOrigin, getClientIp, isHttpsRequest } from './security'

declare const PRUNELLE_SERVER_CONSENT: boolean | undefined

const NO_CONSENT: RequestConsent = {
  decided: false,
  decidedAt: undefined,
  categories: [],
  labels: {},
  endpoint: '/_pru/consent',
  lang: 'en',
  has: category => category === 'essential',
  all: () => ({}),
}

export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024

const NOT_FOUND_SYMBOL = Symbol.for('pru.notFound')
declare const NOT_FOUND_BRAND: unique symbol

export interface NotFoundResult {
  readonly [NOT_FOUND_BRAND]: true
}

/** Return (or throw) from `load()` to render `_404.tsx` with HTTP status 404. */
export function notFound(): NotFoundResult {
  return { [NOT_FOUND_SYMBOL]: true } as unknown as NotFoundResult
}

export function isNotFound(value: unknown): value is NotFoundResult {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[NOT_FOUND_SYMBOL] === true
}

/** Maps built-in (and augmented) route param matcher names to their TypeScript param value types. */
export interface ParamMatcherTypes {
  integer: `${number}`
  uuid: `${string}-${string}-${string}-${string}-${string}`
  slug: string
}

type MatcherValue<Name extends string> = Name extends keyof ParamMatcherTypes ? ParamMatcherTypes[Name] : string

type ParseParamSpec<Spec extends string> =
  Spec extends `${infer Name}=${infer Matcher}`
    ? [Name, MatcherValue<Matcher>]
    : [Spec, string]

type SegmentParam<Seg extends string> =
  Seg extends `(${string})`
    ? unknown
    : Seg extends `[[${infer Spec}]]`
      ? { [K in ParseParamSpec<Spec>[0]]?: ParseParamSpec<Spec>[1] | undefined }
      : Seg extends `[...${infer Spec}]`
        ? { [K in ParseParamSpec<Spec>[0]]: string }
        : Seg extends `[${infer Spec}]`
          ? { [K in ParseParamSpec<Spec>[0]]: ParseParamSpec<Spec>[1] }
          : Seg extends `*${infer Spec}`
            ? { [K in ParseParamSpec<Spec>[0] extends '' ? 'rest' : ParseParamSpec<Spec>[0]]: string }
            : Seg extends `:${infer Spec}?`
              ? { [K in ParseParamSpec<Spec>[0]]?: ParseParamSpec<Spec>[1] | undefined }
              : Seg extends `:${infer Spec}`
                ? { [K in ParseParamSpec<Spec>[0]]: ParseParamSpec<Spec>[1] }
                : unknown

type MergeParams<A, B> = unknown extends B
  ? A
  : { [K in keyof (Omit<A, keyof B> & B)]: (Omit<A, keyof B> & B)[K] }

type ExtractRouteParamsRec<Path extends string, Acc = {}> =
  Path extends `${infer Seg}/${infer Rest}`
    ? ExtractRouteParamsRec<Rest, Seg extends '' ? Acc : MergeParams<Acc, SegmentParam<Seg>>>
    : Path extends ''
      ? Acc
      : MergeParams<Acc, SegmentParam<Path>>

/** Extracts typed route params from a Prunelle route path (`'/notices/[id=integer]'` -> `{ id: `${number}` }`, `'/[[lang]]/about'` -> `{ lang?: string | undefined }`, `'/docs/[...rest]'` -> `{ rest: string }`). */
export type ExtractRouteParams<Path extends string> =
  string extends Path
    ? Record<string, string>
    : ExtractRouteParamsRec<Path>

/** A route pattern of the app (`'/posts/[slug]'`), or any string until prunelle has written the app's `prunelle-routes.d.ts`. */
export type RoutePattern = [keyof PrunelleRoutes] extends [never] ? string : Extract<keyof PrunelleRoutes, string>

export type LoaderFn = (...args: never[]) => unknown

/** Infers the resolved page `data` type returned by a route's `load()` function, excluding `Response` and `notFound()`. */
export type LoaderData<T extends LoaderFn> = Exclude<Awaited<ReturnType<T>>, Response | NotFoundResult>

type InferLoaderParams<T extends LoaderFn> =
  Parameters<T> extends [ctx: { params: infer P }, ...unknown[]]
    ? P
    : Record<string, string>

/** Props passed to a Prunelle route page component. Pass `typeof load` to infer `data` (and `params` when `load` uses `RouteContext<Path>`), or a route path string when there is no `load`. */
export type PageProps<
  TLoadOrPath extends LoaderFn | RoutePattern | undefined = undefined,
  TPath extends string = string,
> = {
  params: TLoadOrPath extends string
    ? ExtractRouteParams<TLoadOrPath>
    : string extends TPath
      ? (TLoadOrPath extends LoaderFn ? InferLoaderParams<TLoadOrPath> : Record<string, string>)
      : ExtractRouteParams<TPath>
  locals: PrunelleLocals
  url: URL
} & (TLoadOrPath extends LoaderFn ? { data: LoaderData<TLoadOrPath> } : { data?: undefined })

/** Props passed to a Prunelle `_layout.tsx` component. */
export interface LayoutProps<Path extends string = string> {
  children: PrunelleChild
  params: ExtractRouteParams<Path>
  locals: PrunelleLocals
  url: URL
  cookies: Cookies
}

/** Props passed to a Prunelle status page (`_401.tsx`, `_403.tsx`, `_404.tsx`, `_429.tsx`, `_503.tsx`). */
export interface StatusPageProps<Path extends string = string> {
  status: number
  message: string
  params: ExtractRouteParams<Path>
  locals: PrunelleLocals
  url: URL
}

export interface ServerOptions extends ServerRuntimeConfig {
  root: string
  outDir?: string | undefined
  port?: number | undefined
  dev?: boolean | undefined
  /** @internal The address `prunelle dev` binds, from which plugins get `api.devExposed`. */
  devHost?: string | undefined
  nodeEnv?: string | undefined
  /** @internal Imports a built server module by absolute path; `prunelle dev` passes one that keeps unchanged modules loaded. */
  importModule?: ((path: string) => Promise<Record<string, unknown>>) | undefined
  /** @internal Picks the store from the one `prunelle.config.ts` names, once its build is loaded and when `store` is not set here; `testApp()` swaps a SQLite file for a temp one. */
  storeFor?: ((configured: string | undefined) => string | undefined) | undefined
  /** @internal Hears every unhandled route, action and plugin error; `testApp().errors` fills from it. */
  errorSink?: ((info: ServerErrorInfo) => void) | undefined
  /** @internal The build's prerender server, which runs before the production environment exists, so plugin `requires` are not checked. */
  prerender?: boolean | undefined
  /** @internal True during a `--static` export, which ships static HTML directly and must enforce plugin `requires` in production. */
  static?: boolean | undefined
}

export interface RequestContext<Params = Record<string, string>> {
  request: Request
  url: URL
  params: Params
  cookies: Cookies
  consent: RequestConsent
  locals: PrunelleLocals
  /** The parsed value of the route's `export const schema` (its JSON body, or its query for `GET` and `HEAD`): set before the handler runs, `undefined` when the route exports none. */
  input?: unknown
  ip?: string | undefined
  /** Unique identifier for this request, echoed in the `x-request-id` response header and passed to `onError`. */
  readonly requestId: string
  /** The region a `data-pru-target` link or form asked for alone (`x-pru-region`): `load()` can skip the data the others show. */
  readonly region?: string | undefined
  json: (data: unknown, init?: ResponseInit) => Response
  text: (body: string, init?: ResponseInit) => Response
  /** A redirect to a path or a URL of this site; one to another site throws unless `{ external: true }` says the app chose that target (never one read from the request). */
  redirect: (location: string, status?: 301 | 302 | 303 | 307 | 308, options?: RedirectOptions) => Response
  deny: (status: number, message: string, fieldErrors?: Record<string, string>) => Response
  /** Sets the status a page answers with, from its `load()`: the page still renders its own markup (`ctx.status(404)` for a not-found message of its own). An integer from 200 to 599, other than 204, 205 and the 3xx, which `ctx.redirect()` answers; a page's response only, an API handler returns its own `Response`. */
  status: (code: number) => void
}

/** `RequestContext` with `params` inferred from a Prunelle route pattern (e.g. `RouteContext<'/notices/[id]'>`), and `query` typed by the page's `export const query` when `typeof query` is the second argument. */
export type RouteContext<Path extends RoutePattern = RoutePattern, Query extends StandardSchemaV1 | undefined = undefined> =
  RequestContext<RoutePattern extends Path ? Record<string, string> : ExtractRouteParams<Path>>
  & (Query extends StandardSchemaV1 ? { query: InferOutput<Query> } : unknown)

export type Middleware = (ctx: RequestContext, next: () => Promise<Response>) => Response | Promise<Response>

export type PrunelleServer = Server<WebSocketHandlers>

export interface ServeOptions {
  /** Lets other processes listen on the same port (`SO_REUSEPORT`, Linux), the kernel spreading connections across them: `prunelle start --workers` sets it. */
  reusePort?: boolean | undefined
  /** Serve HTTP/2 alongside HTTP/1.1 (overrides `http2` in `prunelle.config.ts`; Bun 1.5+). */
  http2?: boolean | undefined
  /** Serve HTTP/3 over QUIC alongside TCP (requires `tls`; overrides `http3` in `prunelle.config.ts`; Bun 1.5+). */
  http3?: boolean | undefined
  /** TLS certificate/key options passed to `Bun.serve({ tls })` (overrides `tls` in `prunelle.config.ts`). */
  tls?: Bun.TLSOptions | Bun.TLSOptions[] | undefined
}

export interface PrunelleApp {
  handle: (request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void) => Promise<Response>
  /** Runs the full WebSocket upgrade pipeline (origin check, rewrites, middlewares, plugin upgrade handler) without needing a listening socket. */
  upgrade?: (request: Request, remoteIp?: string) => Promise<WebSocketUpgradeOutcome>
  serve: (port?: number, hostname?: string, options?: ServeOptions) => PrunelleServer
  /** @internal What each process of this app keeps alone, one clause each, when several serve it with no `store`: `prunelle start --workers` warns with them. */
  perProcessState?: () => string[]
  /** @internal Swaps this app's handlers into a server another app started, with no dropped connection: `prunelle start` reloads a new build with it. */
  reloadInto?: (server: PrunelleServer) => void
  /** @internal Refreshes `public/` file entries and ETags in place so `prunelle dev` skips restarting plugins on `public/` edits. */
  refreshPublic?: (files: Readonly<Record<string, EmbeddedBody>>, etags: Readonly<Record<string, string>>) => void
  /** Looks up a server-scoped plugin service registered during `server(api)` (e.g. `JOBS_SERVICE`). */
  inject?: <T>(key: ServiceKey<T>) => T | undefined
  /** Closes active long-lived streams (such as SSE) before `server.stop()` drains normal in-flight HTTP requests. */
  closeStreams?: () => Promise<void>
  /** @internal The security headers each response of this app carries, which the 503 of a build swap in `prunelle start` repeats. */
  securityHeaders?: Readonly<Record<string, string>> | undefined
  /** @internal Highest request body cap accepted across global config, actions, file routes, and plugin routes. */
  serveBodyCap?: number | undefined
  /** Runs plugin shutdown hooks and releases timers/resources (safe to call multiple times). */
  dispose?: () => Promise<void>
}

export type EmbeddedBody = Uint8Array<ArrayBuffer> | string

export interface EmbeddedServerConfig extends ServerRuntimeConfig {
  manifest: BuildManifest
  modules: Record<string, unknown>
  assets: Record<string, EmbeddedBody>
  publicAssets?: Record<string, EmbeddedBody> | undefined
  publicEtags?: Record<string, string> | undefined
  prerendered?: Record<string, string> | undefined
  prerenderedFiles?: Record<string, string> | undefined
  /** ETags of the prerendered HTML files, by the same key; a missing one comes from the file's size and mtime. */
  prerenderedEtags?: Record<string, string> | undefined
  root?: string | undefined
  outDir?: string | undefined
  publicDir?: string | undefined
  dev?: boolean | undefined
  devHost?: string | undefined
  nodeEnv?: string | undefined
  errorSink?: ((info: ServerErrorInfo) => void) | undefined
  prerender?: boolean | undefined
  static?: boolean | undefined
}

export const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.map': 'application/json',
}

const ISLAND_TAG_RE = /<pru-island c="([^"]+)"([^>]*)>/g

export function extractRenderedIslands(html: string): { hasIslands: boolean, eagerChunks: string[], hasDeferred: boolean } {
  let hasIslands = false
  let hasDeferred = false
  const eager = new Set<string>()
  ISLAND_TAG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ISLAND_TAG_RE.exec(html)) !== null) {
    hasIslands = true
    const attrs = m[2] ?? ''
    if (attrs.includes(' h="'))
      hasDeferred = true
    else
      eager.add(m[1]!)
  }
  return { hasIslands, eagerChunks: [...eager], hasDeferred }
}

export interface RequestContextOptions {
  trustProxy?: TrustProxy | undefined
  remoteIp?: string | undefined
  /** The parsed `request.url`, when the caller already has it. */
  url?: URL | undefined
  consent?: NormalizedConsentConfig | undefined
  requestId?: string | undefined
  /** The app's `site` is https: cookies get `Secure` even when a proxy the server does not trust hides the scheme. */
  httpsSite?: boolean | undefined
}

// None of these read the request, so every context shares them.
const json: RequestContext['json'] = (data, init) => {
  const payload = JSON.stringify(data)
  const headers = new Headers(init?.headers)
  if (!headers.has('content-type'))
    headers.set('content-type', 'application/json; charset=utf-8')
  if (!headers.has('content-length'))
    headers.set('content-length', String(Buffer.byteLength(payload, 'utf8')))
  return new Response(payload, { ...init, headers })
}
const text: RequestContext['text'] = (body, init) => {
  const headers = new Headers(init?.headers)
  if (!headers.has('content-type'))
    headers.set('content-type', 'text/plain; charset=utf-8')
  if (!headers.has('content-length'))
    headers.set('content-length', String(Buffer.byteLength(body, 'utf8')))
  return new Response(body, { ...init, headers })
}
export interface DeniedInfo {
  status: number
  message: string
  fieldErrors?: Record<string, string> | undefined
}

const DENIED_RESPONSES = new WeakMap<Response, DeniedInfo>()

/** Metadata attached to a `Response` produced by `ctx.deny()`. */
export function getDeniedInfo(res: Response): DeniedInfo | undefined {
  return DENIED_RESPONSES.get(res)
}

export interface RedirectOptions {
  /** Allows a target on another site: a payment page, an identity provider, a redirect rule the app wrote itself. */
  external?: boolean | undefined
}

const EXTERNAL_REDIRECTS = new WeakSet<Response>()

/** Whether `res` came from `ctx.redirect(url, status, { external: true })`: the one kind of cross-site redirect an island's action call follows. */
export function isExternalRedirect(res: Response): boolean {
  return EXTERNAL_REDIRECTS.has(res)
}

const REDIRECT_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const NON_HIERARCHICAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\/\/)/i

function sameOrigin(location: string, baseOrigin: string): boolean {
  if (baseOrigin === 'null' || REDIRECT_CONTROL_CHAR_RE.test(location) || NON_HIERARCHICAL_SCHEME_RE.test(location.trimStart()))
    return false
  try {
    return new URL(location, baseOrigin).origin === baseOrigin
  }
  catch {
    return false
  }
}

const makeRedirect = (request: Request, trustProxy: TrustProxy, url: URL): RequestContext['redirect'] => (location, status = 302, options) => {
  const external = options?.external === true
  if (!external) {
    const baseOrigin = expectedOrigin(request, trustProxy, url)
    if (!sameOrigin(location, baseOrigin))
      throw new Error(`prunelle: ctx.redirect("${location}") leaves ${baseOrigin}: redirect to a path of this site, or pass { external: true } as the third argument when the app chose that address itself (never one read from the request, which makes an open redirect).`)
  }
  // A header holds Latin-1 at most, so a Unicode slug is sent percent-encoded.
  const res = new Response(null, { status, headers: { location: location.toWellFormed().replace(/[^\x00-\x7F]+/g, chunk => encodeURI(chunk)) } })
  if (external)
    EXTERNAL_REDIRECTS.add(res)
  return res
}
const deny: RequestContext['deny'] = (status, message, fieldErrors) => {
  const res = Response.json({ ok: false, status, error: message, fieldErrors }, { status })
  DENIED_RESPONSES.set(res, { status, message, fieldErrors })
  return res
}

const RESPONSE_STATUS = new WeakMap<object, number>()

/** The status a page's `load()` set with `ctx.status()`, or `undefined` when it set none. */
export function responseStatusOf(ctx: RequestContext): number | undefined {
  return RESPONSE_STATUS.get(ctx)
}

function checkedStatus(code: number): number {
  if (!Number.isInteger(code) || code < 200 || code > 599 || code === 204 || code === 205 || (code >= 300 && code < 400))
    throw new Error(`prunelle: ctx.status(${code}) takes an integer HTTP status from 200 to 599 other than 204, 205 and the 3xx redirects: return ctx.redirect() for a redirect.`)
  return code
}

/** RFC 9110 weak ETag comparison supporting `*`, comma-separated lists, and `W/` prefixes. */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch)
    return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === '*')
    return true
  const stripWeak = (v: string) => (v.startsWith('W/') || v.startsWith('w/') ? v.slice(2) : v)
  const target = stripWeak(etag)
  for (const part of trimmed.split(',')) {
    if (stripWeak(part.trim()) === target)
      return true
  }
  return false
}

const NEVER_DECLARED = (): boolean => false

class ServerRequestContext implements RequestContext {
  request: Request
  params: Record<string, string>
  cookies: CookieStore
  locals: PrunelleLocals
  input?: unknown
  query?: unknown
  readonly requestId: string
  json = json
  text = text
  deny = deny
  private readonly _trustProxy: TrustProxy
  private readonly _remoteIp: string | undefined
  private readonly _consentConfig: NormalizedConsentConfig | undefined
  private _url: URL | undefined
  private _cachedConsent: RequestConsent | undefined
  private _cachedConsentRaw: string | undefined
  private _cachedIp: string | undefined
  private _ipComputed = false
  private _cachedRedirect: RequestContext['redirect'] | undefined

  constructor(request: Request, params: Record<string, string>, opts: RequestContextOptions | undefined) {
    this._trustProxy = opts?.trustProxy ?? false
    this._remoteIp = opts?.remoteIp
    this._consentConfig = opts?.consent
    this.request = request
    this._url = opts?.url
    this.params = params
    this.locals = {}
    this.requestId = opts?.requestId ?? resolveFallbackRequestId(request, this._trustProxy)
    this.cookies = CookieStore.fromRequest(
      request,
      this._trustProxy,
      opts?.httpsSite === true,
      this._consentConfig !== undefined ? category => this.consent.has(category) : undefined,
      this._consentConfig !== undefined ? category => this._consentConfig!.categorySet.has(category) : NEVER_DECLARED,
    )
  }

  get url(): URL {
    return (this._url ??= new URL(this.request.url))
  }

  set url(value: URL) {
    this._url = value
  }

  get consent(): RequestConsent {
    if (typeof PRUNELLE_SERVER_CONSENT !== 'undefined' && !PRUNELLE_SERVER_CONSENT)
      return NO_CONSENT
    const cfg = this._consentConfig
    const raw = cfg !== undefined ? this.cookies.get(cfg.cookieName) : undefined
    if (this._cachedConsent === undefined || raw !== this._cachedConsentRaw) {
      this._cachedConsentRaw = raw
      this._cachedConsent = createRequestConsent(raw, cfg, () => {
        const locale = (this.locals as { locale?: unknown }).locale
        return typeof locale === 'string' && locale !== '' ? locale : undefined
      })
    }
    return this._cachedConsent
  }

  get ip(): string | undefined {
    if (!this._ipComputed) {
      this._ipComputed = true
      this._cachedIp = getClientIp(this.request, this._trustProxy, this._remoteIp)
    }
    return this._cachedIp
  }

  set ip(val: string | undefined) {
    this._ipComputed = true
    this._cachedIp = val
  }

  get region(): string | undefined {
    return requestedRegion(this.request)
  }

  get redirect(): RequestContext['redirect'] {
    return this._cachedRedirect ??= makeRedirect(this.request, this._trustProxy, this.url)
  }

  status = (code: number): void => {
    RESPONSE_STATUS.set(this, checkedStatus(code))
  }
}

export function makeRequestContext(
  request: Request,
  params: Record<string, string>,
  opts?: RequestContextOptions,
): { ctx: RequestContext, cookieStore: CookieStore } {
  const ctx = new ServerRequestContext(request, params, opts)
  return { ctx, cookieStore: ctx.cookies }
}

/** True when the client sent or asked for JSON: such requests get JSON errors, not pages. */
export function wantsJson(request: Request): boolean {
  return (request.headers.get('accept') ?? '').toLowerCase().includes('application/json')
    || (request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
}

/** True when the client explicitly accepts HTML and does not ask for JSON (e.g. browser navigation). */
export function acceptsHtml(request: Request): boolean {
  if (wantsJson(request))
    return false
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/html')
}

const PUBLIC_CACHE_RE = /\bpublic\b/i

/** Enforces `maxBytes` on incoming request bodies (both Content-Length and streaming body reads). */
export async function enforceRequestBodyLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true, request: Request } | { ok: false, aborted?: true }> {
  if (request.method === 'GET' || request.method === 'HEAD' || !Number.isFinite(maxBytes) || maxBytes <= 0)
    return { ok: true, request }

  const clHeader = request.headers.get('content-length')
  if (clHeader !== null) {
    const cl = Number(clHeader)
    if (Number.isFinite(cl) && cl > maxBytes)
      return { ok: false }
  }

  // Capture headers BEFORE accessing request.body so Bun preserves FormData multipart boundaries.
  const headers = new Headers(request.headers)
  const body = request.body
  if (body === null)
    return { ok: true, request }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      let read: Awaited<ReturnType<typeof reader.read>>
      try {
        read = await reader.read()
      }
      catch {
        return { ok: false, aborted: true }
      }
      if (read.done)
        break
      const { value } = read
      total += value.byteLength
      if (total > maxBytes) {
        await cancelQuietly(reader)
        return { ok: false }
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  let combined: Uint8Array<ArrayBuffer>
  if (chunks.length === 1) {
    const only = chunks[0]!
    combined = only.buffer instanceof ArrayBuffer && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength
      ? only as Uint8Array<ArrayBuffer>
      : new Uint8Array(only)
  }
  else {
    combined = new Uint8Array(total)
    let offset = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
  }

  headers.delete('transfer-encoding')
  return {
    ok: true,
    request: new Request(request.url, {
      method: request.method,
      headers,
      body: combined,
      signal: request.signal,
    }),
  }
}

export function applyHstsHeader(
  res: Response,
  request: Request,
  hstsValue: string | undefined,
  trustProxy: TrustProxy,
  isDev = false,
  resolvedEnv?: string,
  httpsSite = false,
): Response {
  if (hstsValue === undefined || isDev || !(httpsSite || isHttpsRequest(request, trustProxy)))
    return res
  const env = resolvedEnv ?? nodeEnv()
  if (env === 'development' || env === 'test')
    return res
  if (res.headers.has('strict-transport-security'))
    return res
  try {
    res.headers.set('strict-transport-security', hstsValue)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    headers.set('strict-transport-security', hstsValue)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

/** Adds the pending cookies (when any), security headers, `x-request-id`, and dev `Server-Timing`. */
export function finalizeResponse(
  res: Response,
  cookieStore: CookieStore | undefined,
  entries: readonly [string, string][],
  requestId?: string,
  serverTiming?: string,
): Response {
  const hasCookies = cookieStore?.hasChanges === true
  const hasRequestId = requestId !== undefined
  const hasTiming = serverTiming !== undefined && serverTiming !== ''
  if (!hasCookies && entries.length === 0 && !hasRequestId && !hasTiming)
    return res

  const apply = (h: Headers): void => {
    if (hasCookies) {
      cookieStore!.applyTo(h)
      const cc = h.get('cache-control')
      if (cc !== null && (PUBLIC_CACHE_RE.test(cc) || cc === GATED_ROUTE_CACHE_CONTROL))
        h.set('cache-control', 'private, no-store')
    }
    for (const [k, v] of entries) {
      if (!h.has(k))
        h.set(k, v)
    }
    if (hasRequestId && !h.has('x-request-id'))
      h.set('x-request-id', requestId)
    if (hasTiming)
      h.set('server-timing', serverTiming)
  }
  // Mutate in place (no copy in Bun); a response with immutable headers (e.g. a proxied upstream fetch) is rebuilt.
  try {
    apply(res.headers)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    apply(headers)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

/** Runs `middlewares` in order around `last`; each calls `next` at most once. Preserves sync return when `middlewares` is empty. */
export function runChain(ctx: RequestContext, middlewares: readonly Middleware[], last: () => Response | Promise<Response>): Response | Promise<Response> {
  if (middlewares.length === 0)
    return last()
  let index = -1
  const dispatch = async (i: number): Promise<Response> => {
    if (i <= index)
      throw new Error('prunelle: middleware called next() multiple times')
    index = i
    return i < middlewares.length ? middlewares[i]!(ctx, () => dispatch(i + 1)) : last()
  }
  return dispatch(0)
}
