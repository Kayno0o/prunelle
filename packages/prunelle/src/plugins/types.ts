// The plugin contract: what a `PrunellePlugin` declares and what the build, check and server hosts hand its hooks.

import type { BunPlugin } from 'bun'
import type { RouteManifestEntry } from '../build/index'
import type { ComplianceConfig } from '../compiler/compliance'
import type { ConsentConfig } from '../server/consent'
import type { CorsConfig } from '../server/cors'
import type { HealthCheckConfig, HealthCheckFn, HealthCheckResult, RequestPhaseName } from '../server/health'
import type { Middleware, RequestContext } from '../server/index'
import type { RateLimit, RateLimiter } from '../server/rate-limit'
import type { RouteCacheOptions } from '../server/route-cache'
import type { RouteHandlerContext, RouteResponseSchema, RouteSecurity, RouteSecurityObject } from '../server/route-contract'
import type { SecurityHeadersOptions, TrustProxy } from '../server/security'
import type { InferOutput, StandardSchemaV1 } from '../server/standard-schema'
import type { PluginWebSocketOptions, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeResult } from '../server/websocket'
import type { NavigationConfig } from '../ssr/navigation'
import type { RedirectTarget } from './redirects'
import type { ServiceKey } from './services'
import type { FontEntry } from './site-assets'

export type { CorsConfig, HealthCheckConfig, HealthCheckFn, HealthCheckResult, PluginWebSocketOptions, RouteHandlerContext, RouteResponseSchema, RouteSecurity, RouteSecurityObject, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeResult }

export type BuildPluginTarget = 'client' | 'server' | 'compile'

export interface BuildPluginContext {
  readonly root: string
  /** The app's routes folder, absolute (`src/routes` unless the config moves it). */
  readonly routesDir?: string | undefined
  readonly outDir: string
  readonly assetPrefix: string
  readonly site?: string | undefined
  readonly minify: boolean
  readonly isStatic: boolean
  readonly dev: boolean
  readonly routes: readonly RouteManifestEntry[]
  /** Reachable source files (layouts, page, islands, local imports) for each route path. */
  readonly routeSourceFiles?: ReadonlyMap<string, readonly string[]> | undefined
  /** Reachable source files of the root layout and status/error pages (shared across the site). */
  readonly globalSourceFiles?: readonly string[] | undefined
  /** Emit an immutable build asset into dist/client/<relPath>; returns its public URL (`/_pru/<relPath>`). */
  emitAsset(relPath: string, content: string | Uint8Array): string
  /** Emit a static file into dist/public/<relPath> served at `/<relPath>`. */
  emitPublic(relPath: string, content: string | Uint8Array): string
  /** Add a stylesheet URL to <head> on every page. */
  addStyle(href: string): void
  /** Prepend a global stylesheet URL before app stylesheets (preserving plugin-before-app cascade order). */
  prependStyle?(href: string): void
  /** Add a stylesheet URL to <head> on a specific route path only. */
  addRouteStyle(routePath: string, href: string): void
  /** Prepend a route-specific stylesheet URL before that route's app stylesheets. */
  prependRouteStyle?(routePath: string, href: string): void
  /** Add raw HTML to <head> on every page (e.g. font preloads, default meta/OG, JSON-LD). */
  addHead(html: string): void
  /** Add raw HTML to <head> on a specific route path only. */
  addRouteHead(routePath: string, html: string): void
  /** Register an explicit build-scoped service for other plugins or render-time helpers. */
  provide<T>(key: ServiceKey<T>, value: T): void
  /** Look up a build-scoped service registered by another plugin. */
  inject<T>(key: ServiceKey<T>): T | undefined
  /** Persist JSON-serializable build data into `manifest.pluginData[plugin.name]` for cold-start servers and `--compile`. */
  setData(data: Record<string, unknown>): void
}

export interface FinalizeBuildContext {
  readonly root: string
  readonly outDir: string
  /** Base directory that `route.prerendered` relative paths resolve against (equals `stageDir` in `--static`, `outDir` otherwise). */
  readonly prerenderDir?: string | undefined
  /** The app's own static folder (`publicDir`, `public/` by default), absolute. */
  readonly publicDir: string
  readonly assetPrefix: string
  readonly site?: string | undefined
  readonly minify: boolean
  readonly isStatic: boolean
  readonly dev: boolean
  /** Route manifest entries with `prerendered` maps populated after Step 3 prerendering. */
  readonly routes: readonly RouteManifestEntry[]
  /** Relative paths of all public files known so far (including files registered during prerender). */
  readonly publicFiles: readonly string[]
  /** Relative paths of all client build assets under `dist/client/` (served at `${assetPrefix}/<rel>`). */
  readonly assets?: readonly string[] | undefined
  /** Emit an immutable build asset into dist/client/<relPath>; returns its public URL (`/_pru/<relPath>`). */
  emitAsset(relPath: string, content: string | Uint8Array): string
  /** Emit a static file into dist/public/<relPath> served at `/<relPath>` (included in `--static` and `--compile`). */
  emitPublic(relPath: string, content: string | Uint8Array): string
  /** Register a build-scoped service. */
  provide<T>(key: ServiceKey<T>, value: T): void
  /** Look up a build-scoped service. */
  inject<T>(key: ServiceKey<T>): T | undefined
  /** Merge/persist JSON-serializable build data into `manifest.pluginData[plugin.name]`. */
  setData(data: Record<string, unknown>): void
}

export interface CheckRoute {
  /** The URL pattern, such as `/posts/:slug`, `/:lang?/about` or `/files/*rest`. */
  readonly path: string
  /** The route file, absolute. */
  readonly file: string
  /** The `_layout.tsx` files wrapping it, absolute, outermost first. */
  readonly layouts: readonly string[]
}

export interface CheckPluginContext {
  readonly root: string
  readonly routesDir: string
  /** The app's own static folder (`publicDir`, `public/` by default), as `prunelle check` resolved it. */
  readonly publicDir?: string | undefined
  /** The app's `site` from `prunelle.config.ts`, left out when it sets none. */
  readonly site?: string | undefined
  /** The app's pages and API routes as `prunelle build` reads them (`(group)` folders left out of the path), in file order. */
  readonly routes?: readonly CheckRoute[] | undefined
  /** Report a validation error from `prunelle check`. */
  error(message: string): void
  /** Report what may be intended but usually is not; `prunelle check --strict` fails on it. */
  warn(message: string): void
  /** Register a check-scoped service for downstream plugins. */
  provide?<T>(key: ServiceKey<T>, value: T): void
  /** Look up a check-scoped service registered by an earlier plugin. */
  inject?<T>(key: ServiceKey<T>): T | undefined
  /** Loads the app's server actions and file API routes as an `AppSurface` on demand, for check plugins such as `@prunellejs/openapi`. */
  surface?: (() => Promise<AppSurface>) | undefined
}

export interface RequiresPluginContext {
  readonly root: string
  /** `PrunelleConfig.site`, when the app sets it. */
  readonly site: string | undefined
  /** The categories `consent.categories` declares, `essential` left out; empty when the app declares none. */
  readonly consentCategories: readonly string[]
  /** `PrunelleConfig.store`, when the app sets it: a plugin that keeps data can use the same database. */
  readonly store?: string | undefined
}

export interface PluginRouteOptions<S extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined> {
  /** Enable CSRF Origin/Sec-Fetch-Site verification on unsafe methods (default: true). Set `false` to opt out (e.g. webhooks, bearer-token APIs). */
  csrf?: boolean | undefined
  /** Additional trusted origins merged with `PrunelleConfig.trustedOrigins` for this route's CSRF check. */
  trustedOrigins?: readonly string[] | undefined
  /** Override `PrunelleConfig.trustProxy` for this route's CSRF check. */
  trustProxy?: TrustProxy | undefined
  /** How often one client may call the route: past `max` per `windowMs`, it answers 429 with `Retry-After` before the handler runs. */
  rateLimit?: RateLimit<RequestContext> | undefined
  /**
   * Let the route's catch-all take a segment with an encoded `/`, `\` or NUL (`%2F`, `%5C`, `%00`), which every route refuses by default.
   * Such a segment reaches the param still encoded, never as a separator: for a route that reads it as text (a QR code of a URL), never one that joins it into a file path.
   */
  encodedSlashes?: boolean | undefined
  /** Standard Schema validating the request body (JSON or form) or query (`GET`/`HEAD`) before the handler runs; parsed output lands in `ctx.input`. */
  schema?: S | undefined
  /** Standard Schema (for `200`) or status-to-schema map describing the route's response for `api.surface()` and `@prunellejs/openapi`. */
  response?: RouteResponseSchema | undefined
  /** Auth/security requirement metadata for `api.surface()` and `@prunellejs/openapi`. */
  security?: RouteSecurity | readonly RouteSecurity[] | undefined
  /** Maximum request body size in bytes for this route, above or below `maxRequestBodySize`. */
  maxBodySize?: number | undefined
  /** Per-route CORS policy: answers matching `OPTIONS` preflights with `204` and decorates responses for this route only. */
  cors?: CorsConfig | undefined
}

export interface MiddlewareOptions {
  /**
   * `'all'` (default) runs on every request, prerendered pages included.
   * `'rendered'` skips prerendered pages, which were rendered at build time and never read `ctx.locals`: for middleware that only feeds rendering, such as a session.
   * `'dynamic'` also skips pages with no `load`, which render the same for everyone.
   * A path prefix runs on the pathnames under it.
   */
  scope?: 'all' | 'rendered' | 'dynamic' | string | undefined
  /** When `scope` is a path, match only that exact path rather than its subpaths (e.g. `{ scope: '/', exact: true }`). */
  exact?: boolean | undefined
}

/** What an action or an API route takes: no schema, a schema with its JSON Schema, or a schema whose library gives none (`vendor` names it). */
export type SurfaceInput =
  | { readonly kind: 'none' }
  | { readonly kind: 'json', readonly schema: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unsupported', readonly vendor: string, /** What the library threw converting the schema, when it has a converter that failed. */ readonly reason?: string | undefined }

/** Per-method input, response schemas, and security metadata on an API or plugin route. */
export interface SurfaceMethod {
  readonly input: SurfaceInput
  /** Status code (`200`, `201`, ...) to response schema, when declared. */
  readonly responses?: Readonly<Record<number, SurfaceInput>> | undefined
  /** Auth/security requirements declared on this method. */
  readonly security?: readonly RouteSecurity[] | undefined
  /** Whether this method enforces a rate limit. */
  readonly rateLimited?: boolean | undefined
  /** Whether this method accepts form bodies (`application/x-www-form-urlencoded` / `multipart/form-data`) in addition to JSON. */
  readonly acceptsForm?: boolean | undefined
}

/** A server action as an outside client calls it: `POST url`. */
export interface SurfaceAction {
  /** The export's name. */
  readonly name: string
  readonly url: string
  readonly input: SurfaceInput
  /** The calls one client may make, when the action limits them. */
  readonly rateLimited: boolean
  /** The declared return value (`data`) schema of the action, when declared. */
  readonly response?: SurfaceInput | undefined
  /** Auth/security requirements declared on the action. */
  readonly security?: readonly RouteSecurity[] | undefined
}

/** An API route (a route with method exports and no page) or plugin route (`api.route()`): `input` holds the shared `export const schema` when present, and `byMethod` holds per-method input, response and security metadata. */
export interface SurfaceRoute {
  /** Such as `/api/users/:id`. */
  readonly path: string
  readonly methods: readonly string[]
  readonly input: SurfaceInput
  /** Per-method input, response schemas, and security metadata (`GET`, `POST`, ...). */
  readonly byMethod?: Readonly<Record<string, SurfaceMethod>> | undefined
  /** Built-in or custom param matchers declared on path segments (e.g. `{ id: 'integer' }`). */
  readonly paramTypes?: Readonly<Record<string, string>> | undefined
  /** Where the route came from: `'file'` for `src/routes/` or `'plugin'` for `api.route()`. */
  readonly source?: 'file' | 'plugin' | undefined
  /** Plugin name when `source === 'plugin'`. */
  readonly plugin?: string | undefined
}

export interface AppSurface {
  readonly actions: readonly SurfaceAction[]
  readonly routes: readonly SurfaceRoute[]
}

export interface ServerPluginAPI {
  readonly root: string
  readonly outDir: string
  readonly assetPrefix: string
  readonly site?: string | undefined
  readonly dev: boolean
  /** True when `prunelle dev --host` binds an address other machines reach (`0.0.0.0`, a LAN address): a dev-only route that writes or reveals data then needs a guard. */
  readonly devExposed: boolean
  /** Readonly server security configuration so plugins inherit `trustProxy` / `trustedOrigins` without overriding them; `trustedOrigins` also holds the origins `cors` lists. */
  readonly trustProxy: TrustProxy
  readonly trustedOrigins: readonly string[]
  /** Readonly runtime config forwarded from `prunelle.config.ts` (minus build-only keys). */
  readonly config?: Readonly<Record<string, unknown>> | undefined
  /** Register global (or scoped) middleware that runs before route handlers. */
  use(middleware: Middleware, options?: MiddlewareOptions): void
  /** Register a custom HTTP route (e.g. GET /sitemap.xml, POST /auth/callback). Passing `options.schema` validates the input and narrows `ctx.input`. */
  route<S extends StandardSchemaV1 | undefined = undefined>(
    method: string,
    path: string,
    handler: (ctx: [NoInfer<S>] extends [StandardSchemaV1] ? RouteHandlerContext<InferOutput<NoInfer<S>>> : RequestContext) => Response | Promise<Response>,
    options?: PluginRouteOptions<S>,
  ): void
  /** Register a WebSocket upgrade endpoint at `path`: returns a `Response` to refuse or `{ open, message, close, drain }` to accept. */
  ws(path: string, handler: WebSocketUpgradeHandler, options?: PluginWebSocketOptions): void
  /** A limiter counting in this server's store, for limits a route option cannot express (per account, per email): `await hit(key)` returns 0, or the seconds to wait (`hit(key, cost)` counts a batch of `cost` calls together or none), and `peek(key)` answers the same without counting. With a shared `store`, every process counts one window per `name` (default: the plugin's name and the call's order). */
  rateLimiter(limit: Pick<RateLimit, 'max' | 'windowMs'>, name?: string): RateLimiter
  /** Rewrite an incoming pathname before route matching (e.g. strip /fr locale prefix). */
  rewrite(fn: (pathname: string, ctx: RequestContext) => string | undefined): void
  /** Register a server-scoped service for other plugins or render-time helpers (isolated per server instance). */
  provide<T>(key: ServiceKey<T>, value: T): void
  /** Look up a server-scoped service registered by another plugin. */
  inject<T>(key: ServiceKey<T>): T | undefined
  /** Read persisted build data from `manifest.pluginData` (defaults to the current plugin's name). */
  getBuildData<T = Record<string, unknown>>(pluginName?: string): T | undefined
  /** Register a named health check evaluated on `GET ${assetPrefix}/health`. */
  healthCheck(name: string, fn: HealthCheckFn): void
  /** Register a shutdown cleanup callback run when `app.dispose()` is called (dev reloads, tests, graceful exit). */
  onShutdown(fn: () => void | Promise<void>): void
  /** The app's server actions and API routes with the JSON Schema of their input, for a plugin that describes them to outside clients. Read it when a request needs it: a dev server reloads the modules. */
  surface(): AppSurface
  /** Hear each request once its response is ready, with its status, duration and phases (traces, metrics). A server with no such hook and no access log measures nothing. */
  onRequestEnd(fn: (record: RequestRecord) => void): void
}

/** One phase of a request: `middleware` is the time spent in middlewares before and after the page, drawn from where the chain began. */
export interface RequestPhase {
  name: RequestPhaseName
  /** Milliseconds since the epoch. */
  start: number
  duration: number
}

/** A request the server answered, as the access log and `onRequestEnd` hooks hear it. */
export interface RequestRecord {
  request: Request
  requestId: string | undefined
  status: number
  /** When the request arrived, in milliseconds since the epoch. */
  start: number
  /** Milliseconds until the response was ready to send; a streamed body goes on after. */
  duration: number
  /** The phases the request went through, in the order they began: none for a file or a prerendered page. */
  phases: readonly RequestPhase[]
  /** The route template that answered (`/reset/:token`), a page's or a plugin's: none for a file, a prerendered page or no match. */
  route?: string | undefined
}

export interface LogConfig {
  /** `'json'` prints each unhandled error as one JSON line with its request id, source, method and path (default `'text'`). */
  format?: 'text' | 'json' | undefined
  /** Prints one line per request to stdout: method, path (never the query), status, duration and request id. */
  access?: boolean | undefined
}

export interface ServerErrorInfo {
  error: unknown
  request: Request
  /** `'csp'` is a violation report the browser sent under `security.cspReports`: `error.cause` holds its `directive`, `blockedUrl`, `page`, and `sourceFile` and `line` when the browser gave them. */
  source: 'route' | 'action' | 'plugin' | 'csp'
  requestId?: string | undefined
}

export interface DocumentHeadContext {
  /** The HTTP status of the document: 200 for a page, the status of the page (404, 500...) for a status page. */
  readonly status: number
  /** Current document `lang` attribute (mutating sets `<html lang="...">`). */
  lang: string
  /** The language the route exports as `lang`, set by `@prunellejs/i18n` for a single-language page and left out for a translated one. */
  routeLang?: string | undefined
  /** Extra attributes emitted on `<html>`. */
  readonly htmlAttrs: Record<string, string>
  /** Inner HTML of the page's `<title>` tag (if rendered via `<Head><title>...</title></Head>`), or `undefined`. */
  title: string | undefined
  /** Read-only view of head HTML already collected from `<Head>`, build `addHead`, and earlier plugins. */
  readonly headHtml: string
  /** Append raw HTML to `<head>` (emitted once by core when assembling the document). */
  add(html: string): void
}

/** A cookie a plugin sets, listed by `<CookieTable>`. */
export interface CookieDeclaration {
  name: string
  /** What the cookie is for: one text, or one per language such as `{ en: 'Keeps you signed in.', fr: 'Vous garde connecté.' }`. */
  purpose: string | Readonly<Record<string, string>>
  /** `'essential'`, or the consent category the cookie waits for. */
  category: string
  /** Lifetime in seconds; left out for a cookie that ends with the browser session. */
  maxAge?: number | undefined
}

/** Personal data a plugin processes, which `prunelle rgpd --draft` writes into the privacy notice and the record of processing; in French, as both are. */
export interface ProcessingDeclaration {
  /** Such as `'Comptes et connexion'`. */
  name: string
  /** What the data is used for (finalité). */
  purpose: string
  /** Whose data it is, such as `'les personnes inscrites'`; left out, the publisher writes it. */
  people?: string | undefined
  /** One item per kind of data, such as `['adresse e-mail', 'empreinte du mot de passe']`. */
  data: readonly string[]
  /** The RGPD art. 6 basis, when the plugin can tell; left out, the publisher writes it. */
  legalBasis?: string | undefined
  /** How long the data is kept. */
  retention?: string | undefined
  /** Who else receives it, such as the mail provider. */
  recipients?: readonly string[] | undefined
  /** What protects it, for the record of processing. */
  security?: readonly string[] | undefined
  /** Paths whose forms feed this processing, such as `'/auth/'`: a form posting under one is not listed again as the app's own. */
  formActions?: readonly string[] | undefined
}

export interface PrunellePlugin {
  name: string
  /** Execution phase: `'pre'` runs before normal plugins, `'post'` runs after them. */
  enforce?: 'pre' | 'post' | undefined
  /** Names of plugins that must run before this plugin when present. */
  after?: readonly string[] | undefined
  /** `ctx.locals` keys this plugin populates (used for startup order validation). */
  providesLocals?: readonly string[] | undefined
  /** `ctx.locals` keys this plugin reads (startup fails if a provider is ordered after it). */
  readsLocals?: readonly string[] | undefined
  /** Register server routes, global middleware, URL rewrites, or runtime services. */
  server?: (api: ServerPluginAPI) => void | Promise<void>
  /** Error hook called whenever a route, action, or plugin handler throws an unhandled error. */
  onError?: (info: ServerErrorInfo) => void
  /** Build hook run after route compilation, before prerender / --static / --compile. */
  build?: (ctx: BuildPluginContext) => void | Promise<void>
  /** Post-prerender build hook run after `route.prerendered` is populated, before `--static` / `--compile` / final manifest write. */
  afterPrerender?: (ctx: FinalizeBuildContext) => void | Promise<void>
  /** Code transform run during client & server compilation (`.ts` and `.tsx`). */
  transform?: (code: string, id: string, target: 'server' | 'client') => string | undefined | void
  /** Native Bun.build plugins (e.g. bun-plugin-tailwind, images, icons). Factory is invoked per build target. */
  bunPlugins?: BunPlugin[] | ((info: { root: string, assetPrefix: string, minify: boolean, target: BuildPluginTarget, lang?: string | undefined, multiLocale?: boolean | undefined }) => BunPlugin[]) | undefined
  /** Global CSS files to bundle and inject as <link rel="stylesheet"> in <head>. */
  css?: string[] | undefined
  /** Set `true` when this plugin scans app source files (e.g. Tailwind utility classes) to produce client CSS, so `prunelle dev` rebuilds client CSS on static `.tsx`/`.ts` edits. */
  affectsClientCss?: boolean | undefined
  /** Mutate `<html lang>`, `htmlAttrs`, `<title>`, or append tags to `<head>` before core renders the document once. */
  head?: (head: DocumentHeadContext, ctx: RequestContext) => void | Promise<void>
  /** Post-process rendered HTML before sending (applies to pages, `<Suspense>` shells, `_error.tsx`, and `_404.tsx`). */
  transformHtml?: (html: string, ctx: RequestContext) => string | Promise<string>
  /** Expand or filter prerender URLs for a route (e.g. @prunellejs/i18n expanding `/posts/a` -> `['/posts/a', '/fr/posts/a']`). */
  prerenderPaths?: (paths: string[], route: RouteManifestEntry) => string[] | Promise<string[]>
  /** Client bootstrap module path — bundled ONLY when this plugin is active. */
  clientEntry?: string | undefined
  /** Inline scripts the plugin writes into pages (from `head`, `transformHtml` or `addHead`), each as it stands between its tags: the CSP of every page allows them by hash. */
  inlineScripts?: readonly string[] | undefined
  /** The cookies the plugin sets, for `<CookieTable>`; a function gets the app's `site`, for a name that depends on https. */
  cookies?: readonly CookieDeclaration[] | ((app: { site: string | undefined }) => readonly CookieDeclaration[]) | undefined
  /** The personal data the plugin processes, for the privacy notice and the record of processing `prunelle rgpd --draft` writes. */
  processing?: readonly ProcessingDeclaration[] | ((app: { site: string | undefined }) => readonly ProcessingDeclaration[]) | undefined
  /** What goes wrong when several processes serve the app, as a clause (`"publish() reaches the streams of its own process only"`): `prunelle start --workers` warns with it, reading it once the server started, so a plugin that a `store` relieves returns what still holds under one (or leaves it out). */
  perProcess?: string | undefined
  /**
   * What the plugin needs to run in production, read from its options, the app's config and the environment: one message per unmet setting, naming it and its fix.
   * A production start refuses while any is unmet, listing them all; `prunelle dev`, tests and `prunelle check` warn.
   */
  requires?: (ctx: RequiresPluginContext) => readonly string[] | Promise<readonly string[]>
  /** Validate plugin-specific invariants during `prunelle check` (e.g. missing i18n keys, content frontmatter). */
  check?: (ctx: CheckPluginContext) => void | Promise<void>
  /** Extra directories or files (relative to app root or absolute) for `prunelle dev` to watch. */
  watchPaths?: string[] | ((root: string) => string[]) | undefined
  /** Register custom CLI subcommands (e.g. `prunelle i18n check`); `app.store` is `PrunelleConfig.store`, for a command that opens the app's database. */
  commands?: Record<string, (args: string[], root: string, app: { store: string | undefined }) => void | Promise<void>> | undefined
}

/** Shared runtime server options inherited from `prunelle.config.ts` and overridable by `createServer`, `testApp`, `devServer`, and `--compile`. */
export interface ServerRuntimeConfig {
  /** Public origin of the site (e.g. 'https://example.com'), inherited by @prunellejs/seo, @prunellejs/i18n, @prunellejs/content, @prunellejs/images, and @prunellejs/auth. */
  site?: string | undefined
  lang?: string | undefined
  assetPrefix?: string | undefined
  security?: SecurityHeadersOptions | false | undefined
  trustedOrigins?: string[] | undefined
  /** The origins whose scripts may call this app, answered with CORS headers and their preflight; unset, no other origin may. */
  cors?: CorsConfig | undefined
  trustProxy?: boolean | number | undefined
  maxRequestBodySize?: number | undefined
  /** `PUBLIC_*` variables an island reads as `process.env.PUBLIC_X` with their value at server start, not at build, so one build serves several deployments; `--static` has no server start and fixes them at export. */
  publicEnv?: readonly string[] | undefined
  /** How plain page changes feel without client JS: view transitions between pages, Speculation Rules prefetch on hover, opt-in prerender. */
  navigation?: NavigationConfig | undefined
  /** Milliseconds a streamed `<Suspense>` boundary may take before it renders its error and the response ends (default 30000). */
  streamTimeout?: number | undefined
  /** CNIL/RGPD consent categories, cookie name, retention, and POST endpoint. */
  consent?: ConsentConfig | undefined
  compress?: boolean | undefined
  /** Bounded in-memory cache for routes exporting `export const cache = ...` (default: 500 entries / 32 MiB; set `false` to disable). */
  routeCache?: RouteCacheOptions | false | undefined
  /** The store every process of the app shares, for rate limits, live messages and cache invalidation: a SQLite file (`'data/app.db'`, resolved against the app root) or a `postgres://` URL. Unset, each process keeps them in its own memory. */
  store?: string | undefined
  /** Health check function or named check map evaluated on `GET ${assetPrefix}/health`. */
  healthCheck?: HealthCheckConfig | undefined
  onError?: ((info: ServerErrorInfo) => void) | undefined
  /** How the server logs: unhandled errors as JSON lines, and an access log. */
  log?: LogConfig | undefined
  /** Serve HTTP/2 alongside HTTP/1.1 on `Bun.serve` (h2c prior knowledge without TLS, ALPN h2 with TLS; Bun 1.5+). */
  http2?: boolean | undefined
  /** Serve HTTP/3 over QUIC alongside TCP on `Bun.serve` (requires `tls`; Bun 1.5+). */
  http3?: boolean | undefined
  /** TLS certificate/key options passed directly to `Bun.serve({ tls })` (required when `http3: true`). */
  tls?: Bun.TLSOptions | Bun.TLSOptions[] | undefined
  plugins?: PrunellePlugin[] | undefined
}

export interface PrunelleConfig extends ServerRuntimeConfig {
  port?: number | undefined
  routesDir?: string | undefined
  outDir?: string | undefined
  publicDir?: string | undefined
  /** French web law compliance checks (RGAA, RGPD, LCEN) configuration and rule silencing. */
  compliance?: ComplianceConfig | undefined
  /** Automatically prerender static pages that read nothing from the request or clock (and have no middleware or `cache` export). */
  autoPrerender?: boolean | undefined
  /** Page weight caps `prunelle build` fails on: bytes, or a size like `'40kb'`. */
  budget?: BudgetConfig | undefined
  /** HTTP redirects by source path (`'/old': '/new'`, or `{ to, status }`, default 301): served as `GET` and `HEAD` routes, and written to `dist/_redirects` by a `--static` export. Needs no `site`. */
  redirects?: Record<string, RedirectTarget> | undefined
  /** Favicon files (an app file or a package file, `.svg`, `.png` or `.ico`) copied to the site root, each with its `<link rel="icon">`. */
  favicon?: string | string[] | undefined
  /** Self-hosted fonts: each file is hashed, served immutable, declared in an `@font-face` stylesheet and, when `woff2`, preloaded. */
  fonts?: FontEntry[] | undefined
}

export interface BudgetConfig {
  /** Eager JS per route, gzipped (`--max-js` overrides it for one run). */
  js?: number | string | undefined
  /** What a first visit downloads, brotli: the stylesheets, scripts and fonts, and on a prerendered page its HTML and every image. */
  firstLoad?: number | string | undefined
}
