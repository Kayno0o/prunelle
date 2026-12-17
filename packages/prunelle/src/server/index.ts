// Prunelle native Bun.serve server:
// - Static + dynamic ([param], [...catchall]) Router
// - Composable directory-scoped _middleware.ts chains + ctx.cookies + ctx.locals
// - Unified Standard-Schema action() endpoint handling with CSRF verification
// - <Head> collection + cancel-safe streaming <Suspense> (0-overhead fast path when unused)
// - Hybrid prerendered HTML serving + embedded single-executable mode

import type { ActionRegistry, RegisteredAction } from './action-registry'
import type { ServedFile } from './assets'
import type { NormalizedConsentConfig } from './consent'
import type { CookieStore } from './cookies'
import type { NotifyError } from './errors'
import type { PhaseTiming } from './health'

import type { DeniedInfo, EmbeddedServerConfig, PrunelleApp, PrunelleServer, Middleware, RequestContext, ServeOptions } from './http'
import type { WebSocketHandlers } from './websocket'
import type { RateLimiter, RateLimitStore } from './rate-limit'
import { memoryLimiters } from './rate-limit'
export { rateLimitKey } from './rate-limit'
export { sanitizeMarkdownHtml } from './sanitize-html'
import type { LoadedMiddlewareModule } from './page'
import type { ServerPluginHost } from './plugin-host'
import type { RouteCache } from './route-cache'
import type { RequestPath } from './request-path'
import type { FastHandler } from './routing'
import type { OriginRefusal, TrustProxy } from './security'
import type { PerProcessInput } from './workers'
import { join } from 'node:path'
import { getAppContext, resolvePlugins, runWithAppContext } from '../plugins/index'
import { createNavigation } from '../ssr/navigation'
import { executeAction, finishActionRedirect, isServerAction } from './action'
import { createActionRegistry } from './action-registry'
import { createAssets } from './assets'
import { CompressionCache } from './compress'
import { normalizeConsentConfig } from './consent'
import { createCors } from './cors'
import { createServerAppContext } from './cookie-inventory'
import { devFromEnv, nodeEnv } from './env'
import { createDocumentHooks, createHtmlHeaders } from './document'
import { createErrorNotifier, createFallbackPages } from './errors'
import { collectHealthChecks, createHealthHandler, createRequestIdResolver, createTiming, formatServerTiming, noteRoute, runTimedChain, withRequestId } from './health'
import { createRequestObserver } from './request-log'
import { createRequestGuards, createRequestHandler, maybeRenderDenied } from './request-handler'
import { applyHstsHeader, DEFAULT_MAX_REQUEST_BODY_SIZE, finalizeResponse, makeRequestContext, runChain } from './http'
import { hasPublicFavicon } from './page'
import { resolveParamMatchers } from './param-matchers'
import { createServerPluginHost } from './plugin-host'

import { hasRegionHeader, withRegionVary } from './region'
import { literalPath } from './request-path'
import { nativePrerenderedCheck } from './prerendered'
import { receiveCacheInvalidation, serveCacheInvalidation } from './cache-invalidation'
import { createRouteCache } from './route-cache'
import { SHARED_STORE } from './shared-store'
import { perProcessState } from './workers'
import { buildFastCachedPages, compileRouteTable, createCompiledRouteRenderer } from './route-table'
import { actionRoutePrefix, createAncestorMiddlewareLookup, fastPathname, inferRoutesServerPrefix, methodNotAllowed } from './routing'
import { hasActionErrorCookie, isRead, serveHandlers } from './serve-handlers'
import { buildSecurityHeaderEntries, isLoopbackHost, resolveHstsValue, resolveTrustProxy, verifyOrigin } from './security'
import { warnMissingPublicEnv } from './public-env'
import { createStreamTracker } from './stream'
import { createBunWebSocketHandler, createUpgradeHandler } from './websocket'

export type { PrunelleLocals } from './public'

export { CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, createAppContext, defineConfig, definePlugin, getAppContext, I18N_CONFIG_SERVICE, JOBS_SERVICE, loadConfig, registerUserDataService, USER_DATA_SERVICE, pickRuntimeConfig, resolvePlugins, resolveServerConfig, runWithAppContext } from '../plugins/index'
export type { ActiveI18nConfig, AppRuntimeContext, BuildPluginContext, BuildPluginTarget, CheckPluginContext, ComplianceConfig, ComplianceRule, ConsentConfig, ContentCollectionDescriptor, ContentCollectionEntrySummary, ContentCollectionsService, ContentImageResolver, ContentImageResult, CreateAppContextOptions, DocumentHeadContext, FinalizeBuildContext, JobsEnqueueOptions, JobsQueueOptions, JobsService, PrunelleConfig, PrunellePlugin, MiddlewareOptions, PluginRouteOptions, LogConfig, RequestPhase, RequestRecord, ServerErrorInfo, ServerPluginAPI, ServerRuntimeConfig, UserDataService } from '../plugins/index'
export { currentRequest, perRequest } from './request-scope'
export type { PerRequestFn } from './request-scope'
export { serveFile } from './serve-file'
export type { ServeFileOptions } from './serve-file'
export { action, getActionError } from './action'
export type { ActionContext, ActionErrorFlash, ActionOptions, ActionResult, ServerAction } from './action'
export type { CorsConfig } from './cors'
export { route } from './route-contract'
export type { RouteHandler, RouteHandlerContext, RouteOptions, RouteResponseSchema, RouteSecurity, RouteSecurityObject } from './route-contract'
export { CompressionCache, isCompressibleType, pickEncoding, pickPrecompressedEncoding, toWeakEtag } from './compress'
export type { CompressionEncoding, PrecompressedEncoding } from './compress'
export type { RequestConsent } from './consent'
export type { CookieOptions, Cookies } from './cookies'
export { defineEnv, devFromEnv, nodeEnv } from './env'
export type { HealthCheckConfig, HealthCheckFn, HealthCheckResult } from './health'
export { DEFAULT_MAX_REQUEST_BODY_SIZE, notFound } from './http'
export type { EmbeddedServerConfig, ExtractRouteParams, PrunelleApp, LayoutProps, LoaderData, LoaderFn, Middleware, NotFoundResult, PageProps, ParamMatcherTypes, RequestContext, RouteContext, RoutePattern, ServerOptions, StatusPageProps } from './http'
export { createServer } from './loader'
export { buildRouteCacheSpec, createRouteCache, formatCacheSpec, parseCacheDuration, RouteCache } from './route-cache'
export type { CachedRouteEntry, RouteCacheOptions, RouteCacheSpec } from './route-cache'
export { DEFAULT_COOP, DEFAULT_CORP, DEFAULT_CSP, DEFAULT_HSTS, DEFAULT_PERMISSIONS_POLICY, getClientIp, isHttpsRequest, isLoopbackHost, isTrustedOrigin, PRUNELLE_ISLAND_STYLE_HASH, PRUNELLE_STREAM_SCRIPT_HASH, PRUNELLE_SUSPENSE_STYLE_HASH, verifyOrigin, withCspHashes } from './security'
export type { SecurityHeadersOptions, TrustProxy } from './security'
export { formatIssuePath, formatSchemaIssues, validateSchema, validateSchemaSync } from './standard-schema'
export type { InferInput, InferOutput, StandardJSONSchemaConverter, StandardJSONSchemaOptions, StandardJSONSchemaTarget, StandardSchemaIssue, StandardSchemaV1, ValidationFailure, ValidationResult, ValidationSuccess } from './standard-schema'
export type { PluginWebSocketOptions, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeOutcome, WebSocketUpgradeResult } from './websocket'

// Matches Bun.serve's 30 s idle timeout, which a streamed page turns off.
const DEFAULT_STREAM_TIMEOUT = 30_000


const makeServerError = (securityRecord: Record<string, string>) => (): Response => new Response('Internal Server Error', { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8', ...securityRecord } })
// A file body Bun could not open: a build swapped in since this app loaded, or a file deleted by hand. Never cached.
const makeFileGone = (securityRecord: Record<string, string>) => (): Response => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...securityRecord } })

interface ActionDispatcherDeps {
  actions: ActionRegistry
  rewrites: readonly ((pathname: string, ctx: RequestContext) => string | undefined)[]
  trustedOrigins: Set<string> | undefined
  trustProxy: TrustProxy
  httpsSite: boolean
  consent: NormalizedConsentConfig | undefined
  rateLimits: RateLimitStore
  isDev: boolean
  refuseCrossSite: (request: Request, check: OriginRefusal, cookieStore?: CookieStore, requestId?: string) => Response
  checkBodyLimit: (request: Request, bodyLimited: boolean, cookieStore?: CookieStore, requestId?: string, limit?: number) => Promise<Request | Response>
  holdToGlobalCap: (request: Request, bodyLimited: boolean, cookieStore?: CookieStore, requestId?: string) => Request | Response
  finish: (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
  notifyError: NotifyError
  renderError: (error: unknown, cookieStore: CookieStore | undefined, url: URL, request: Request, ctx?: RequestContext) => Promise<Response>
}

function createActionDispatcher(deps: ActionDispatcherDeps) {
  const { actions, rewrites, trustedOrigins, trustProxy, httpsSite, consent, rateLimits, isDev, refuseCrossSite, checkBodyLimit, holdToGlobalCap, finish, notifyError, renderError } = deps
  const limiters = new WeakMap<RegisteredAction['act'], RateLimiter>()
  const limiterFor = (act: RegisteredAction['act']): RateLimiter | undefined => {
    if (act.rateLimit === undefined)
      return undefined
    let limiter = limiters.get(act)
    if (limiter === undefined) {
      limiter = rateLimits.limiter(act.rateLimit, `action:${act.url}`)
      limiters.set(act, limiter)
    }
    return limiter
  }
  return async (
    registeredAction: RegisteredAction,
    request: Request,
    url: URL,
    rawPathname: string,
    remoteIp: string | undefined,
    bodyLimited: boolean,
    requestId: string,
    existing?: { ctx: RequestContext, cookieStore: CookieStore },
  ): Promise<Response> => {
    const actionHandler = request.method === 'POST' ? registeredAction : undefined
    let req = request
    // Any unsafe method, so a cross-site PUT reaches no middleware either.
    const originCheck = verifyOrigin(request, trustedOrigins, trustProxy, url)
    if (!originCheck.ok)
      return refuseCrossSite(request, originCheck, existing?.cookieStore, requestId)
    // Only the action's own POST takes its cap: any other method is held to the global one as a middleware reads it.
    const checked = actionHandler !== undefined
      ? await checkBodyLimit(request, bodyLimited, existing?.cookieStore, requestId, actionHandler.act.maxBodySize)
      : holdToGlobalCap(request, bodyLimited, existing?.cookieStore, requestId)
    if (checked instanceof Response)
      return checked
    req = checked
    const { act, middlewares } = registeredAction
    const { ctx, cookieStore } = existing ?? makeRequestContext(req, {}, { trustProxy, httpsSite, remoteIp, url, consent, requestId })
    ctx.request = req
    if (existing === undefined && rewrites.length > 0) {
      for (const rewrite of rewrites)
        rewrite(rawPathname, ctx)
    }
    const timing = createTiming(isDev, request)
    try {
      const res = await actions.run(ctx, () => runTimedChain(ctx, middlewares, () =>
        actionHandler !== undefined
          ? executeAction(act, req, ctx, trustedOrigins, trustProxy, limiterFor(act))
          : methodNotAllowed('POST'),
      timing, runChain))
      return finish(actionHandler !== undefined ? finishActionRedirect(res, req) : res, req, cookieStore, ctx.requestId, formatServerTiming(timing))
    }
    catch (error) {
      notifyError(error, req, 'action', ctx.requestId)
      return renderError(error, cookieStore, ctx.url, req, ctx)
    }
  }
}

interface ManifestActions {
  manifest: EmbeddedServerConfig['manifest']
  modules: EmbeddedServerConfig['modules']
  actions: ReturnType<typeof createActionRegistry>
  routesPrefix: ReturnType<typeof inferRoutesServerPrefix>
  routePathByFile: Map<string, string>
  middlewaresFor: (path: string) => readonly Middleware[]
  middlewaresForPaths: (paths: string[]) => readonly Middleware[]
}

// Server actions and their live URLs.
function registerManifestActions({ manifest, modules, actions, routesPrefix, routePathByFile, middlewaresFor, middlewaresForPaths }: ManifestActions): void {
  for (const entry of manifest.actions) {
    const mod = modules[entry.file] as Record<string, unknown> | undefined
    const act = mod?.[entry.exportName]
    if (isServerAction(act)) {
      const routePrefix = actionRoutePrefix(entry, routesPrefix, routePathByFile)
      const pluginMws = routePrefix !== undefined ? middlewaresForPaths([entry.url, routePrefix]) : middlewaresFor(entry.url)
      actions.register(act, entry.exportName, entry.url, entry.middlewares.map(m => (modules[m] as LoadedMiddlewareModule).default), pluginMws)
    }
  }
}

interface NotFoundRendererDeps {
  actions: ActionRegistry
  pluginMiddlewaresFor: (effectiveScopedPath: string, rawScopedPath: string) => readonly Middleware[]
  ancestorMiddlewaresFor: ReturnType<typeof createAncestorMiddlewareLookup>
  buildNotFoundResponse: (url?: URL, req?: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  renderDenied: (denied: DeniedInfo, url: URL, req: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  renderError: (error: unknown, cookieStore: CookieStore | undefined, url: URL, request: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  notifyError: NotifyError
  finish: (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
}

function createNotFoundRenderer(deps: NotFoundRendererDeps) {
  const { actions, pluginMiddlewaresFor, ancestorMiddlewaresFor, buildNotFoundResponse, renderDenied, renderError, notifyError, finish } = deps
  return async (
    cookieStore: CookieStore,
    url: URL,
    request: Request,
    ctx: RequestContext,
    effective: RequestPath,
    rawScopedPath: string,
    timing?: PhaseTiming,
  ): Promise<Response> => {
    const pluginMws = pluginMiddlewaresFor(effective.scopedPath, rawScopedPath)
    const ancestor = ancestorMiddlewaresFor(effective)
    if (ancestor !== undefined)
      ctx.params = ancestor.params
    const chain = ancestor === undefined ? pluginMws : [...pluginMws, ...ancestor.middlewares]
    try {
      const rawRes = await actions.run(ctx, () => runTimedChain(ctx, chain, () => buildNotFoundResponse(url, request, ctx), timing, runChain))
      return finish(await maybeRenderDenied(rawRes, request, url, ctx, renderDenied), request, cookieStore, ctx.requestId, formatServerTiming(timing))
    }
    catch (error) {
      notifyError(error, request, 'route', ctx.requestId)
      return renderError(error, cookieStore, url, request, ctx)
    }
  }
}

/** The security headers every response carries, and the helpers that put them on a response built without them. */
function createSecurityResponders(
  security: EmbeddedServerConfig['security'],
  trustProxy: TrustProxy,
  isDev: boolean,
  site: string | undefined,
  explicitNodeEnv: string | undefined,
) {
  const resolvedNodeEnv = explicitNodeEnv ?? nodeEnv()
  // An https `site` says the app is served over https, whatever a proxy the server does not trust leaves in the request.
  const httpsSite = !isDev && resolvedNodeEnv !== 'development' && resolvedNodeEnv !== 'test' && site?.startsWith('https://') === true
  const securityEntries = buildSecurityHeaderEntries(security, httpsSite)
  const securityRecord: Record<string, string> = Object.fromEntries(securityEntries)
  const nosniffHeader: Record<string, string> = security !== false && (security?.contentTypeOptions ?? true) ? { 'x-content-type-options': 'nosniff' } : {}
  const hstsValue = resolveHstsValue(security)
  // Every response passes here, so it is where a production server first sees it runs behind a proxy it does not trust.
  // Bounded to the first 16 non-proxied requests so direct HTTP traffic stops paying a Headers.has() call per request.
  let proxyChecksLeft = trustProxy !== false || isDev || resolvedNodeEnv !== 'production' ? 0 : 16
  const hstsAlwaysOff = hstsValue === undefined || isDev
  const noProxyHsts = !httpsSite && trustProxy === false
  const withHsts = proxyChecksLeft === 0 && hstsAlwaysOff
    ? (res: Response): Response => res
    : (res: Response, request: Request): Response => {
        if (proxyChecksLeft > 0) {
          if (request.headers.has('x-forwarded-proto')) {
            proxyChecksLeft = 0
            console.warn('prunelle: a request came through a proxy (it carries x-forwarded-proto) but trustProxy is off, so ctx.ip and rate limits see the proxy\'s address and https is known from site alone: set trustProxy in prunelle.config.ts to the proxy the server runs behind.')
          }
          else {
            proxyChecksLeft--
          }
        }
        if (hstsAlwaysOff || (noProxyHsts && request.url.charCodeAt(4) !== 115))
          return res
        return applyHstsHeader(res, request, hstsValue, trustProxy, isDev, explicitNodeEnv, httpsSite)
      }
  // The one way out of every response not built with the security headers already in place.
  const finish = (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string): Response =>
    withHsts(finalizeResponse(res, cookieStore, securityEntries, requestId, serverTiming), request)
  return { httpsSite, securityRecord, nosniffHeader, withHsts, finish, serverError: makeServerError(securityRecord), fileGone: makeFileGone(securityRecord) }
}

// `invalidateCache()` works from the plugins' own server hooks on, and hears the other processes only when at least one route exports `cache`.
async function startPlugins(options: Parameters<typeof createServerPluginHost>[0], routeCache: RouteCache | undefined): Promise<ServerPluginHost> {
  serveCacheInvalidation(options.appCtx, routeCache)
  const host = await createServerPluginHost(options)
  if (routeCache !== undefined && options.manifest.routes.some(route => route.cache !== undefined))
    receiveCacheInvalidation(options.appCtx.inject(SHARED_STORE), routeCache)
  return host
}

export async function createServerFromEmbedded(config: EmbeddedServerConfig): Promise<PrunelleApp> {
  const { manifest, modules, assets, publicAssets = {}, publicEtags = {}, prerendered = {}, prerenderedFiles = {}, prerenderedEtags = {}, lang = 'en', security } = config
  const plugins = resolvePlugins(config.plugins)
  const assetPrefix = (config.assetPrefix ?? '/_pru').replace(/\/$/, '')
  const site = config.site?.replace(/\/$/, '') || undefined
  const trustedOriginsList = config.trustedOrigins ?? []
  const cors = createCors(config.cors)
  const csrfOrigins = [...trustedOriginsList, ...cors?.trusted ?? []]
  const trustedOrigins = csrfOrigins.length > 0 ? new Set(csrfOrigins) : undefined
  const trustProxy = resolveTrustProxy(config.trustProxy ?? false, site, trustedOriginsList)
  const consent = normalizeConsentConfig(config.consent, lang)
  const maxRequestBodySize = config.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE
  const streamTimeout = config.streamTimeout ?? DEFAULT_STREAM_TIMEOUT
  const isDev = config.dev ?? devFromEnv()
  const serverRoot = config.root ?? process.cwd()
  const serverOutDir = config.outDir ?? join(serverRoot, 'dist')
  const serverPublicDir = config.publicDir ?? join(serverOutDir, 'public')
  const parentAppCtx = getAppContext()

  const alwaysLoadRuntime = plugins.some(p => Boolean(p.clientEntry))
  const hasSpa = plugins.some(p => p.name === 'spa' || p.name === '@prunellejs/spa')
  const notifyError = createErrorNotifier(config.onError, plugins, { dev: isDev, sink: config.errorSink, format: config.log?.format })
  const document = createDocumentHooks({ plugins, lang, trustProxy, notifyError })
  const { hasHeadHooks, hasHtmlTransformers, resolveDocumentHead, applyHtmlTransforms } = document

  const { httpsSite, securityRecord, nosniffHeader, withHsts, finish, serverError, fileGone } = createSecurityResponders(security, trustProxy, isDev, site, config.nodeEnv ?? parentAppCtx?.nodeEnv)
  const resolveRequestId = createRequestIdResolver(trustProxy)
  const navigation = createNavigation(config.navigation, assetPrefix)
  const htmlHeaders = createHtmlHeaders(security, securityRecord, navigation, plugins, httpsSite)
  const streams = createStreamTracker()

  const compressEnabled = config.compress ?? !isDev
  const compressCache = compressEnabled ? new CompressionCache() : undefined
  const hasCachedRoutes = manifest.routes.some(route => route.cache !== undefined)
  const routeCache = createRouteCache(config.routeCache, isDev || config.prerender === true || !hasCachedRoutes)

  warnMissingPublicEnv(config.publicEnv ?? [])
  const files = createAssets({ assets, assetPrefix, isDev, compressEnabled, compressCache, nosniffHeader, securityRecord, withHsts, publicEnv: config.publicEnv })
  const { assetMap, publicMap, serveFile } = files
  files.registerPublicFiles(publicAssets, publicEtags)

  const serverAppCtx = createServerAppContext({
    root: serverRoot, outDir: serverOutDir, publicDir: serverPublicDir, assetPrefix, site, dev: isDev, nodeEnv: config.nodeEnv ?? parentAppCtx?.nodeEnv,
    parent: parentAppCtx, registerPublicFromDisk: files.registerPublicFromDisk, consent, manifest, plugins, lang,
  })

  const actions = createActionRegistry()
  const pluginHost = await startPlugins({
    plugins, config, manifest, appCtx: serverAppCtx, root: serverRoot, outDir: serverOutDir, assetPrefix, site, dev: isDev,
    devExposed: config.devHost !== undefined && !isLoopbackHost(config.devHost), trustProxy, trustedOriginsList: csrfOrigins, trustedOrigins, notifyError,
  }, routeCache)
  const { router: pluginRouter, middlewaresFor, middlewaresForPaths } = pluginHost
  const healthPath = `${assetPrefix}/health`
  const hasPluginRewrites = pluginHost.rewrites.length > 0
  const pluginMiddlewaresFor = (effectiveScopedPath: string, rawScopedPath: string): readonly Middleware[] =>
    effectiveScopedPath === rawScopedPath ? middlewaresFor(effectiveScopedPath) : middlewaresForPaths([effectiveScopedPath, rawScopedPath])

  let healthHandler: ReturnType<typeof createHealthHandler>
  let renderError: ReturnType<typeof createFallbackPages>['renderError']
  let renderDenied: ReturnType<typeof createFallbackPages>['renderDenied']
  let renderNotFound: ReturnType<typeof createNotFoundRenderer>
  let refuseCrossSite: ReturnType<typeof createRequestGuards>['refuseCrossSite']
  let checkBodyLimit: ReturnType<typeof createRequestGuards>['checkBodyLimit']
  let holdToGlobalCap: ReturnType<typeof createRequestGuards>['holdToGlobalCap']
  let router: ReturnType<typeof compileRouteTable>['router']
  let fastStaticPages: ReturnType<typeof compileRouteTable>['fastStaticPages']
  let fastCachedPages: ReturnType<typeof buildFastCachedPages>
  let fastPrerenderedMap: ReadonlyMap<string, ServedFile>
  let renderCompiledRoute: ReturnType<typeof createCompiledRouteRenderer>
  let dispatchAction: ReturnType<typeof createActionDispatcher>
  let serveBodyCap = maxRequestBodySize
  try {
    healthHandler = createHealthHandler({ checks: collectHealthChecks(config.healthCheck, pluginHost.healthChecks), securityRecord, withHsts, resolveRequestId, exposeErrors: isDev })
    const routesPrefix = inferRoutesServerPrefix(manifest)
    const paramMatchers = resolveParamMatchers(manifest.paramMatchers, modules)
    const routePathByFile = new Map(manifest.routes.map(r => [r.file, r.path]))
    const ancestorMiddlewaresFor = createAncestorMiddlewareLookup(manifest, modules, routesPrefix, paramMatchers)
    registerManifestActions({ manifest, modules, actions, routesPrefix, routePathByFile, middlewaresFor, middlewaresForPaths })
    const hasFavicon = hasPublicFavicon(manifest, publicMap, serverPublicDir)
    const fallbacks = createFallbackPages({ manifest, modules, routesPrefix, paramMatchers, lang, alwaysLoadRuntime, navigation: navigation.html, hasFavicon, dev: isDev, document, htmlHeaders, notifyError, finish })
    ;({ renderError, renderDenied } = fallbacks)
    renderNotFound = createNotFoundRenderer({ actions, pluginMiddlewaresFor, ancestorMiddlewaresFor, buildNotFoundResponse: fallbacks.buildNotFoundResponse, renderDenied, renderError, notifyError, finish })
    const compiledTable = compileRouteTable({
      manifest, modules, paramMatchers, lang, alwaysLoadRuntime, hasSpa, navigation: navigation.html, hasFavicon, middlewaresFor, isGatedByPlugin: pluginHost.isGatedByPlugin,
      pluginIntercepts: path => hasPluginRewrites || hasHeadHooks || hasHtmlTransformers || pluginRouter.match(literalPath(path)) !== undefined,
      fast: { trustProxy, httpsSite, consent, htmlHeaders, compressCache, actions, buildNotFoundResponse: fallbacks.buildNotFoundResponse, renderError, renderDenied, notifyError, finish, withHsts, dev: isDev, resolveRequestId, hasSpa },
    })
    ;({ router, fastStaticPages } = compiledTable)
    // Bun refuses a body past the largest cap any action, file route or plugin route takes; every other route is held to its own or the global cap here.
    serveBodyCap = Math.max(actions.maxBodySize(maxRequestBodySize), pluginHost.maxBodySize(maxRequestBodySize), compiledTable.maxBodySize)
    ;({ refuseCrossSite, checkBodyLimit, holdToGlobalCap } = createRequestGuards(maxRequestBodySize, serveBodyCap, finish))
    const collected = files.collectPrerendered(manifest.routes, {
      prerendered, prerenderedFiles, prerenderedEtags,
      // The route's region script is what sends `x-pru-region`, so a page without one never varies on it.
      // no-cache, not public: an app middleware may gate the page, and its ETag still spares a revisit the download.
      htmlHeaders: (route, urlPath) => ({ 'cache-control': 'no-cache', ...withRegionVary(htmlHeaders(route.islandChunks.length > 0 || (route.usesRegion === true && manifest.runtimeScript !== undefined), false, false, route.prerenderedStyleHashes?.[urlPath]), route.usesRegion === true) }),
      isFast: nativePrerenderedCheck({ site, rewrites: pluginHost.rewrites, pluginRouter, router, actions, middlewaresForPaths, trustProxy, consent }),
    })
    fastPrerenderedMap = collected.fast
    const compiledRouteDeps = {
      manifest, prerenderedMap: collected.all, serveFile, buildNotFoundResponse: fallbacks.buildNotFoundResponse, htmlHeaders, resolveDocumentHead, applyHtmlTransforms, hasHtmlTransformers, streamTimeout, streams, compressCache, routeCache, notifyError, actions, rewrites: pluginHost.rewrites, trustProxy, httpsSite, consent, resolveRequestId, serverAppCtx, hasSpa,
    }
    renderCompiledRoute = createCompiledRouteRenderer(compiledRouteDeps)
    fastCachedPages = buildFastCachedPages(compiledTable.cacheableStaticRoutes, compiledRouteDeps, withHsts)
    dispatchAction = createActionDispatcher({
      actions, rewrites: pluginHost.rewrites, trustedOrigins, trustProxy, httpsSite, consent, rateLimits: pluginHost.rateLimits, isDev, refuseCrossSite, checkBodyLimit, holdToGlobalCap, finish, notifyError, renderError,
    })
  }
  catch (error) {
    await pluginHost.dispose()
    throw error
  }

  const hasActions = manifest.actions.length > 0
  const regionPaths = new Set<string>()
  for (const r of manifest.routes) {
    if (r.usesRegion === true)
      regionPaths.add(r.path)
  }

  const handleInternal = createRequestHandler({
    isDev, healthPath, healthHandler, resolveRequestId, finish, withHsts, serverError, assetMap, publicMap, serveFile, pluginHost, pluginMiddlewaresFor,
    actions, dispatchAction, fastPrerenderedMap, fastStaticPages, hasActions, regionPaths, router, trustProxy, httpsSite, consent, trustedOrigins, refuseCrossSite, checkBodyLimit, holdToGlobalCap,
    streams, htmlHeaders, compressCache, notifyError, renderError, renderDenied, renderNotFound, renderCompiledRoute,
  })

  const observe = createRequestObserver(config.log, pluginHost.requestHooks, isDev)
  const hasFastRoutes = fastCachedPages.size > 0 || fastPrerenderedMap.size > 0 || fastStaticPages.size > 0
  const runFast = createFastAppRunner(serverAppCtx)
  const handleInternalRequest = createFastHandleDispatcher({
    hasFastRoutes, hasActions, regionPaths, fastCachedPages, fastPrerenderedMap, fastStaticPages,
    assetMap, publicMap, serveFile, resolveRequestId, serverAppCtx, runFast, hasObserver: observe !== undefined, handleInternal,
  })
  const corsWrap = cors?.wrapWith(finish)
  const withCors = corsWrap?.(handleInternalRequest)
  const handleRequest = withCors === undefined ? handleInternalRequest : async (request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void): Promise<Response> => withCors(request, remoteIp, setIdleTimeout)
  const handle = observe?.(handleRequest) ?? handleRequest

  const runRequest = (req: Request, remoteIp: string | undefined, setIdleTimeout: (seconds: number) => void): Promise<Response> => runWithAppContext(serverAppCtx, () => handleInternal(req, remoteIp, setIdleTimeout, true))
  const upgrade = createUpgradeHandler({
    appCtx: serverAppCtx, pluginHost, pluginMiddlewaresFor, actions, resolveRequestId, trustProxy, httpsSite, consent, refuseCrossSite, finish, notifyError, serverError,
  })
  const websocket = pluginHost.hasWebSockets
    ? createBunWebSocketHandler({ appCtx: serverAppCtx, streams, maxPayloadLength: pluginHost.wsMaxPayloadLength, idleTimeout: pluginHost.wsIdleTimeout })
    : undefined
  const handlers = (server: () => PrunelleServer | undefined) => serveHandlers(server, {
    files, fastPrerenderedMap, fastStaticPages, fastCachedPages, hasActions, regionPaths, pluginRouter,
    wsRouter: pluginHost.hasWebSockets ? pluginHost.wsRouter : undefined,
    runUpgrade: pluginHost.hasWebSockets ? upgrade : undefined,
    websocket,
    healthPath, healthHandler, resolveRequestId, runRequest, runFast, notifyError, serverError, fileGone, observe, cors: corsWrap,
  })

  return appFacade({ config, plugins, handle, upgrade, handlers, maxRequestBodySize: serveBodyCap, pluginHost, actions, inject: serverAppCtx.inject, streams, securityRecord })
}

interface FastDispatchDeps {
  hasFastRoutes: boolean
  hasActions: boolean
  regionPaths: ReadonlySet<string>
  fastCachedPages: ReturnType<typeof buildFastCachedPages>
  fastPrerenderedMap: ReadonlyMap<string, ServedFile>
  fastStaticPages: ReturnType<typeof compileRouteTable>['fastStaticPages']
  assetMap: ReadonlyMap<string, ServedFile>
  publicMap: ReadonlyMap<string, ServedFile>
  serveFile: ReturnType<typeof createAssets>['serveFile']
  resolveRequestId: ReturnType<typeof createRequestIdResolver>
  serverAppCtx: ReturnType<typeof createServerAppContext>
  runFast: (handler: FastHandler, req: Request, remoteIp: string | undefined) => Response | Promise<Response>
  hasObserver: boolean
  handleInternal: (request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void, bodyLimited?: boolean) => Promise<Response>
}

// Re-entrant closure-free wrapper around `runWithAppContext` for fast static route invocations.
function createFastAppRunner(serverAppCtx: ReturnType<typeof createServerAppContext>) {
  let activeHandler: FastHandler | undefined
  let activeReq: Request | undefined
  let activeIp: string | undefined
  const invoke = (): Response | Promise<Response> => activeHandler!(activeReq!, activeIp)
  return (handler: FastHandler, req: Request, remoteIp: string | undefined): Response | Promise<Response> => {
    const prevHandler = activeHandler
    const prevReq = activeReq
    const prevIp = activeIp
    activeHandler = handler
    activeReq = req
    activeIp = remoteIp
    try {
      return runWithAppContext(serverAppCtx, invoke)
    }
    finally {
      activeHandler = prevHandler
      activeReq = prevReq
      activeIp = prevIp
    }
  }
}

// Flat fast-hit dispatch for `app.handle()`: answers cached, prerendered, and fast-static pages without entering `async handleInternal`.
function createFastHandleDispatcher(deps: FastDispatchDeps) {
  const { hasFastRoutes, hasActions, regionPaths, fastCachedPages, fastPrerenderedMap, fastStaticPages, assetMap, publicMap, serveFile, resolveRequestId, serverAppCtx, runFast, hasObserver, handleInternal } = deps
  const hasCached = fastCachedPages.size > 0
  const hasPrerendered = fastPrerenderedMap.size > 0
  const hasStatic = fastStaticPages.size > 0
  const hasPublic = publicMap.size > 0
  const fallback = (request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void): Promise<Response> =>
    runWithAppContext(serverAppCtx, () => handleInternal(request, remoteIp, setIdleTimeout))

  return (request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void): Promise<Response> => {
    if (hasFastRoutes && isRead(request)) {
      const path = fastPathname(request.url)
      if (!path.includes('%')) {
        if (hasCached) {
          const hitFn = fastCachedPages.get(path)
          if (hitFn !== undefined && !hasActionErrorCookie(request) && (!regionPaths.has(path) || !hasRegionHeader(request))) {
            const hit = hitFn(request)
            if (hit !== undefined) {
              if (hasObserver)
                noteRoute(request, path)
              return Promise.resolve(hit)
            }
          }
        }
        if ((hasPrerendered || hasStatic) && !assetMap.has(path) && (!hasPublic || !publicMap.has(path))) {
          if (hasPrerendered) {
            const pre = fastPrerenderedMap.get(path)
            if (pre !== undefined && (!hasActions || !hasActionErrorCookie(request)) && (!regionPaths.has(path) || !hasRegionHeader(request))) {
              const reqId = resolveRequestId(request)
              try {
                const out = serveFile(request, pre)
                return out instanceof Promise
                  ? out.then(res => withRequestId(res, reqId), () => fallback(request, remoteIp, setIdleTimeout))
                  : Promise.resolve(withRequestId(out, reqId))
              }
              catch {
                return fallback(request, remoteIp, setIdleTimeout)
              }
            }
          }
          if (hasStatic) {
            const fast = fastStaticPages.get(path)
            if (fast !== undefined && (!hasActions || !hasActionErrorCookie(request))) {
              if (hasObserver)
                noteRoute(request, path)
              const out = runFast(fast, request, remoteIp)
              return out instanceof Promise ? out : Promise.resolve(out)
            }
          }
        }
      }
    }
    return fallback(request, remoteIp, setIdleTimeout)
  }
}

interface AppFacadeDeps {
  config: EmbeddedServerConfig
  plugins: PerProcessInput['plugins']
  handle: PrunelleApp['handle']
  upgrade: NonNullable<PrunelleApp['upgrade']>
  inject: NonNullable<PrunelleApp['inject']>
  handlers: (server: () => PrunelleServer | undefined) => ReturnType<typeof serveHandlers>
  maxRequestBodySize: number
  pluginHost: ServerPluginHost
  actions: ActionRegistry
  streams: ReturnType<typeof createStreamTracker>
  securityRecord: Readonly<Record<string, string>>
}

// What `createServerFromEmbedded` hands its caller: the request handler, and the ways to listen, reload, shut down and report.
function appFacade(deps: AppFacadeDeps): PrunelleApp {
  const { config, plugins, handlers, pluginHost, streams } = deps
  function serve(port = 3000, hostname = '127.0.0.1', serveOptions: ServeOptions = {}): PrunelleServer {
    let server: PrunelleServer | undefined
    const h = handlers(() => server)
    const base = { port, hostname, reusePort: serveOptions.reusePort === true, idleTimeout: 30, maxRequestBodySize: deps.maxRequestBodySize, development: false as const, routes: h.routes, error: h.error }
    server = h.websocket !== undefined
      ? Bun.serve<WebSocketHandlers>({ ...base, fetch: h.fetch, websocket: h.websocket })
      : (Bun.serve({ ...base, fetch: h.fetch as (req: Request) => Response | Promise<Response> }) as unknown as PrunelleServer)
    return server
  }
  return {
    handle: deps.handle,
    upgrade: deps.upgrade,
    serve,
    reloadInto: server => server.reload(handlers(() => server) as Parameters<PrunelleServer['reload']>[0]),
    perProcessState: () => perProcessState({
      store: config.store,
      limiters: memoryLimiters() + pluginHost.rateLimits.limiters,
      actionsRateLimited: deps.actions.rateLimited(),
      cachedRoutes: config.manifest.routes.some(route => route.cache !== undefined),
      plugins,
    }),
    inject: deps.inject,
    closeStreams: streams.closeAll,
    securityHeaders: deps.securityRecord,
    serveBodyCap: deps.maxRequestBodySize,
    dispose: async () => {
      await streams.closeAll()
      await pluginHost.dispose()
    },
  }
}
