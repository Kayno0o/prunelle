// The request path of the native server: static files, actions, prerendered pages, then plugin routes and compiled routes behind their middleware chains.

import type { ActionRegistry, RegisteredAction } from './action-registry'
import type { createAssets, ServedFile } from './assets'
import type { CompressionCache } from './compress'
import type { NormalizedConsentConfig } from './consent'
import type { CookieStore } from './cookies'
import type { createHtmlHeaders } from './document'
import type { createFallbackPages, NotifyError } from './errors'
import type { createHealthHandler, createRequestIdResolver, PhaseTiming } from './health'
import type { DeniedInfo, Middleware, RequestContext } from './http'
import type { ServerPluginHost } from './plugin-host'
import type { RequestPath } from './request-path'
import type { CompiledRoute, compileRouteTable, createCompiledRouteRenderer } from './route-table'
import type { OriginRefusal, TrustProxy } from './security'
import type { createStreamTracker } from './stream'
import { isCompressionHandled, maybeCompressResponse } from './compress'
import { withPluginHtmlCsp } from './document'
import { devErrorResponse } from './errors'

declare const PRUNELLE_STANDALONE: boolean | undefined
import { bodyRefusal, capRequestBody } from './body-cap'
import { acceptsHtml, enforceRequestBodyLimit, getDeniedInfo, makeRequestContext, runChain } from './http'
import { createTiming, formatServerTiming, noteRoute, runTimedChain, withRequestId } from './health'
import { stripHeadBody } from './page'
import { allowedPluginMethodsHeader, takesEncoded } from './plugin-host'
import { hasRegionHeader } from './region'
import { decodeRequestPath, literalPath } from './request-path'
import { markUrlDerivedLocals } from './route-cache'
import { fileRoutePreflightCors, resolveFileMethodContract } from './route-contract'
import { routeMethodHandler } from './route-table'
import { fastPathname, methodNotAllowed } from './routing'
import { hasActionErrorCookie, isRead } from './serve-handlers'
import { logOriginHint, verifyOrigin } from './security'

type Finish = (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
type SetIdleTimeout = ((seconds: number) => void) | undefined
type RenderDenied = ReturnType<typeof createFallbackPages>['renderDenied']
type RenderError = ReturnType<typeof createFallbackPages>['renderError']
type PluginMatch = NonNullable<ReturnType<typeof matchPluginRoute>>
type PluginRouteDef = NonNullable<ReturnType<PluginMatch['data']['get']>>
type Timing = ReturnType<typeof createTiming>

const isEventStream = (res: Response): boolean => (res.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')
const isApiHandler = (mod: CompiledRoute['mod'], method: string): boolean => routeMethodHandler(mod, method) !== undefined || (method === 'HEAD' && typeof mod.GET === 'function')
const badRequest = (): Response => new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } })

export function maybeRenderDenied(
  res: Response,
  request: Request,
  url: URL | undefined,
  ctx: RequestContext,
  renderDenied: (denied: DeniedInfo, url: URL, req: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>,
  routeFile?: string,
  isApi = false,
): Response | Promise<Response> {
  if (isApi)
    return res
  const denied = getDeniedInfo(res)
  if (denied === undefined || !acceptsHtml(request))
    return res
  return renderDenied(denied, url ?? ctx.url, request, ctx, routeFile)
}

function matchPluginRoute(pluginRouter: ServerPluginHost['router'], requestPath: RequestPath, effective: RequestPath) {
  const rawMatch = effective !== requestPath ? takesEncoded(pluginRouter.match(requestPath), requestPath) : undefined
  return rawMatch ?? takesEncoded(pluginRouter.match(effective), effective)
}

function matchStaticOrPublic(
  request: Request,
  staticPath: string | undefined,
  getRequestPath: () => RequestPath,
  assetMap: ReadonlyMap<string, ServedFile>,
  publicMap: ReadonlyMap<string, ServedFile>,
  pluginRouter: ServerPluginHost['router'],
): ServedFile | undefined {
  if (staticPath === undefined)
    return undefined
  const asset = assetMap.get(staticPath)
  if (asset !== undefined)
    return asset
  if (publicMap.size === 0)
    return undefined
  const pub = publicMap.get(staticPath)
  if (pub === undefined)
    return undefined
  const matchedPlugin = pluginRouter.match(getRequestPath())
  const reqMethod = request.method.toUpperCase()
  const shadowedByPlugin = matchedPlugin !== undefined
    && (matchedPlugin.data.has(reqMethod) || (reqMethod === 'HEAD' && matchedPlugin.data.has('GET')) || matchedPlugin.data.has('ALL'))
  return shadowedByPlugin ? undefined : pub
}

function matchPluginPreflight(pluginMatch: PluginMatch | undefined, request: Request): Response | undefined {
  if (pluginMatch === undefined || request.method !== 'OPTIONS')
    return undefined
  const reqMethod = request.headers.get('access-control-request-method')
  if (reqMethod === null)
    return undefined
  const upper = reqMethod.toUpperCase()
  const target = pluginMatch.data.get(upper) ?? pluginMatch.data.get('ALL') ?? (upper === 'HEAD' ? pluginMatch.data.get('GET') : undefined)
  return target?.cors?.preflight(request)
}

function mergeTrustedOrigins(
  base: Set<string> | undefined,
  extra?: readonly string[] | undefined,
  corsTrusted?: readonly string[] | undefined,
): Set<string> | undefined {
  const hasExtra = extra !== undefined && extra.length > 0
  const hasCors = corsTrusted !== undefined && corsTrusted.length > 0
  if (!hasExtra && !hasCors)
    return base
  return new Set([...(base ?? []), ...(extra ?? []), ...(corsTrusted ?? [])])
}

export function createRequestGuards(maxRequestBodySize: number, serveBodyCap: number, finish: Finish) {
  const refuseCrossSite = (request: Request, check: OriginRefusal, cookieStore?: CookieStore, requestId?: string): Response => {
    logOriginHint(check.hint)
    return finish(Response.json({ ok: false, status: 403, error: check.reason }, { status: 403 }), request, cookieStore, requestId)
  }

  // `bodyLimited`: Bun already refuses a body past `serveBodyCap`, so only a cap lower than `serveBodyCap` needs checking here.
  const checkBodyLimit = async (request: Request, bodyLimited: boolean, cookieStore?: CookieStore, requestId?: string, limit = maxRequestBodySize): Promise<Request | Response> => {
    if (bodyLimited && limit >= serveBodyCap)
      return request
    const bounded = await enforceRequestBodyLimit(request, limit)
    return bounded.ok ? bounded.request : finish(bodyRefusal(request, bounded.aborted), request, cookieStore, requestId)
  }
  // A request no handler checks: held to the global cap as it is read, so one answered without reading its body never pulls it.
  const holdToGlobalCap = (request: Request, bodyLimited: boolean, cookieStore?: CookieStore, requestId?: string): Request | Response => {
    if (bodyLimited && maxRequestBodySize >= serveBodyCap)
      return request
    return capRequestBody(request, maxRequestBodySize) ?? finish(bodyRefusal(request), request, cookieStore, requestId)
  }
  return { refuseCrossSite, checkBodyLimit, holdToGlobalCap }
}

export interface RequestHandlerDeps {
  isDev: boolean
  healthPath: string
  healthHandler: ReturnType<typeof createHealthHandler>
  resolveRequestId: ReturnType<typeof createRequestIdResolver>
  finish: Finish
  withHsts: (res: Response, request: Request) => Response
  serverError: () => Response
  assetMap: ReadonlyMap<string, ServedFile>
  publicMap: ReadonlyMap<string, ServedFile>
  serveFile: ReturnType<typeof createAssets>['serveFile']
  pluginHost: ServerPluginHost
  pluginMiddlewaresFor: (effectiveScopedPath: string, rawScopedPath: string) => readonly Middleware[]
  actions: ActionRegistry
  dispatchAction: (
    registeredAction: RegisteredAction,
    request: Request,
    url: URL,
    rawPathname: string,
    remoteIp: string | undefined,
    bodyLimited: boolean,
    requestId: string,
    existing?: { ctx: RequestContext, cookieStore: CookieStore },
  ) => Promise<Response>
  fastPrerenderedMap: ReadonlyMap<string, ServedFile>
  fastStaticPages: ReturnType<typeof compileRouteTable>['fastStaticPages']
  hasActions: boolean
  regionPaths: ReadonlySet<string>
  router: ReturnType<typeof compileRouteTable>['router']
  trustProxy: TrustProxy
  httpsSite: boolean
  consent: NormalizedConsentConfig | undefined
  trustedOrigins: Set<string> | undefined
  refuseCrossSite: ReturnType<typeof createRequestGuards>['refuseCrossSite']
  checkBodyLimit: ReturnType<typeof createRequestGuards>['checkBodyLimit']
  holdToGlobalCap: ReturnType<typeof createRequestGuards>['holdToGlobalCap']
  streams: ReturnType<typeof createStreamTracker>
  htmlHeaders: ReturnType<typeof createHtmlHeaders>
  compressCache: CompressionCache | undefined
  notifyError: NotifyError
  renderError: RenderError
  renderDenied: RenderDenied
  renderNotFound: (cookieStore: CookieStore, url: URL, request: Request, ctx: RequestContext, effective: RequestPath, rawScopedPath: string, timing?: PhaseTiming) => Promise<Response>
  renderCompiledRoute: ReturnType<typeof createCompiledRouteRenderer>
}

function finishCompiledResponse(
  deps: RequestHandlerDeps,
  rawRes: Response,
  ctx: RequestContext,
  cookieStore: CookieStore,
  route: CompiledRoute,
  method: string,
  setIdleTimeout: SetIdleTimeout,
  requestId: string,
  timing: Timing,
): Response | Promise<Response> {
  const { finish, streams, compressCache, renderDenied } = deps
  const afterHandled = (handledRes: Response): Response | Promise<Response> => {
    const res = isEventStream(handledRes) ? streams.track(handledRes, setIdleTimeout) : handledRes
    // Compress uncompressed API/middleware responses after the middleware chain unwinds.
    if (isCompressionHandled(res) || res.headers.has('content-encoding') || compressCache === undefined)
      return finish(res, ctx.request, cookieStore, requestId, formatServerTiming(timing))
    return maybeCompressResponse(res, ctx.request, compressCache)
      .then(finalRes => finish(finalRes, ctx.request, cookieStore, requestId, formatServerTiming(timing)))
  }
  const handled = maybeRenderDenied(rawRes, ctx.request, undefined, ctx, renderDenied, route.entry.file, isApiHandler(route.mod, method))
  return handled instanceof Promise ? handled.then(afterHandled) : afterHandled(handled)
}

// The three ways a request that is neither a file nor an action ends: a plugin route, a plugin route's 405, and a compiled route.
function createRouteServers(deps: RequestHandlerDeps) {
  const {
    finish, pluginHost, pluginMiddlewaresFor, actions, refuseCrossSite, checkBodyLimit, streams, htmlHeaders, compressCache, notifyError, renderError,
    renderCompiledRoute,
  } = deps

  // Custom plugin routes run behind path-matched plugin middlewares so ctx.locals is available without cross-scope leaks.
  async function servePluginRoute(
    request: Request,
    ctx: RequestContext,
    cookieStore: CookieStore,
    pluginMatch: PluginMatch,
    routeDef: PluginRouteDef,
    isHeadFallback: boolean,
    effectiveScopedPath: string,
    scopedPath: string,
    bodyLimited: boolean,
    setIdleTimeout: SetIdleTimeout,
    requestId: string,
    timing: Timing,
  ): Promise<Response> {
    const withCors = (res: Response): Response => routeDef.cors === undefined ? res : routeDef.cors.apply(res, ctx.request)
    if (routeDef.csrf) {
      const originCheck = verifyOrigin(request, routeDef.trustedOrigins, routeDef.trustProxy, isRead(request) ? undefined : ctx.url)
      if (!originCheck.ok)
        return withCors(refuseCrossSite(request, originCheck, cookieStore, requestId))
    }
    const checked = await checkBodyLimit(request, bodyLimited, cookieStore, requestId, routeDef.maxBodySize)
    if (checked instanceof Response)
      return withCors(checked)
    ctx.request = checked
    ctx.params = pluginMatch.params
    const pluginMws = pluginMiddlewaresFor(effectiveScopedPath, scopedPath)
    try {
      let res = await actions.run(ctx, () => runTimedChain(ctx, pluginMws, () => routeDef.handler(ctx), timing, runChain))
      if (isHeadFallback)
        res = stripHeadBody(res)
      else if (isEventStream(res))
        res = streams.track(res, setIdleTimeout)
      return withCors(finish(await maybeCompressResponse(await withPluginHtmlCsp(res, htmlHeaders), ctx.request, compressCache), ctx.request, cookieStore, requestId, formatServerTiming(timing)))
    }
    catch (error) {
      notifyError(error, ctx.request, 'plugin', requestId)
      return withCors(await renderError(error, cookieStore, ctx.url, ctx.request, ctx))
    }
  }

  // A plugin route matched the path but none of its methods the request's: the 405 still runs the plugin middlewares.
  async function pluginMethodNotAllowed(
    request: Request,
    ctx: RequestContext,
    cookieStore: CookieStore,
    pluginMatch: PluginMatch,
    effectiveScopedPath: string,
    scopedPath: string,
    requestId: string,
    timing: Timing,
  ): Promise<Response> {
    ctx.params = pluginMatch.params
    const allow = allowedPluginMethodsHeader(pluginMatch.data)
    const pluginMws = pluginMiddlewaresFor(effectiveScopedPath, scopedPath)
    try {
      const res = await actions.run(ctx, () => runTimedChain(ctx, pluginMws, () => methodNotAllowed(allow), timing, runChain))
      return finish(res, request, cookieStore, requestId, formatServerTiming(timing))
    }
    catch (error) {
      notifyError(error, request, 'plugin', requestId)
      return renderError(error, cookieStore, ctx.url, request, ctx)
    }
  }

  function serveCompiledRoute(
    ctx: RequestContext,
    cookieStore: CookieStore,
    route: CompiledRoute,
    method: string,
    effectiveScopedPath: string,
    scopedPath: string,
    staticPath: string | undefined,
    setIdleTimeout: SetIdleTimeout,
    requestId: string,
    timing: Timing,
  ): Response | Promise<Response> {
    const routeMiddlewares = pluginHost.hasPathScopedMiddlewares && (route.dynamic || effectiveScopedPath !== scopedPath)
      ? [...pluginMiddlewaresFor(effectiveScopedPath, scopedPath), ...route.dirMiddlewares]
      : route.middlewares

    const onError = (error: unknown): Promise<Response> => {
      notifyError(error, ctx.request, 'route', requestId)
      return renderError(error, cookieStore, ctx.url, ctx.request, ctx, route.entry.file)
    }
    try {
      const rawOut = actions.run(ctx, () => runTimedChain(ctx, routeMiddlewares, () => renderCompiledRoute(route, ctx, cookieStore, setIdleTimeout, staticPath, timing, routeMiddlewares), timing, runChain))
      if (rawOut instanceof Promise)
        return rawOut.then(rawRes => finishCompiledResponse(deps, rawRes, ctx, cookieStore, route, method, setIdleTimeout, requestId, timing)).catch(onError)
      const finished = finishCompiledResponse(deps, rawOut, ctx, cookieStore, route, method, setIdleTimeout, requestId, timing)
      return finished instanceof Promise ? finished.catch(onError) : finished
    }
    catch (error) {
      return onError(error)
    }
  }

  function serveMatchedFileRoute(
    request: Request,
    ctx: RequestContext,
    cookieStore: CookieStore,
    route: CompiledRoute,
    method: string,
    effectiveScopedPath: string,
    scopedPath: string,
    staticPath: string | undefined,
    bodyLimited: boolean,
    setIdleTimeout: SetIdleTimeout,
    requestId: string,
    timing: Timing,
  ): Response | Promise<Response> {
    if (method === 'OPTIONS' && routeMethodHandler(route.mod, 'OPTIONS') === undefined) {
      const reqMethod = request.headers.get('access-control-request-method')
      const pre = reqMethod === null ? undefined : fileRoutePreflightCors(route.mod, reqMethod, route.cors)?.preflight(request)
      if (pre !== undefined)
        return finish(pre, request, cookieStore, requestId)
    }
    const contract = resolveFileMethodContract(route.mod, method, route.cors, route.maxBodySize)
    const applyCors = (res: Response): Response => contract.cors === undefined ? res : contract.cors.apply(res, ctx.request)
    const wrapCors = (out: Response | Promise<Response>): Response | Promise<Response> => {
      if (contract.cors === undefined)
        return out
      return out instanceof Promise ? out.then(applyCors) : applyCors(out)
    }
    if (contract.csrf) {
      const origins = mergeTrustedOrigins(deps.trustedOrigins, contract.trustedOrigins, contract.cors?.trusted)
      const originCheck = verifyOrigin(request, origins, contract.trustProxy ?? deps.trustProxy, isRead(request) ? undefined : ctx.url)
      if (!originCheck.ok)
        return applyCors(refuseCrossSite(request, originCheck, cookieStore, requestId))
    }
    if (contract.handler !== undefined) {
      return checkBodyLimit(request, bodyLimited, cookieStore, requestId, contract.maxBodySize).then((checked) => {
        if (checked instanceof Response)
          return applyCors(checked)
        ctx.request = checked
        noteRoute(request, route.entry.path)
        return wrapCors(serveCompiledRoute(ctx, cookieStore, route, method, effectiveScopedPath, scopedPath, staticPath, setIdleTimeout, requestId, timing))
      })
    }
    const held = deps.holdToGlobalCap(request, bodyLimited, cookieStore, requestId)
    if (held instanceof Response)
      return applyCors(held)
    ctx.request = held
    noteRoute(request, route.entry.path)
    return wrapCors(serveCompiledRoute(ctx, cookieStore, route, method, effectiveScopedPath, scopedPath, staticPath, setIdleTimeout, requestId, timing))
  }

  return { servePluginRoute, pluginMethodNotAllowed, serveMatchedFileRoute }
}

/** The function every request goes through. Everything it needs is read once from `deps`: a request allocates only what its own work needs. */
export function createRequestHandler(deps: RequestHandlerDeps) {
  const {
    isDev, healthPath, healthHandler, resolveRequestId, finish, withHsts, serverError, assetMap, publicMap, serveFile, pluginHost, actions, dispatchAction,
    fastPrerenderedMap, fastStaticPages, hasActions, regionPaths, router, trustProxy, httpsSite, consent, trustedOrigins, refuseCrossSite, holdToGlobalCap, notifyError, renderNotFound,
  } = deps
  const pluginRouter = pluginHost.router
  const { servePluginRoute, pluginMethodNotAllowed, serveMatchedFileRoute } = createRouteServers(deps)

  const matchFastRoute = (
    request: Request,
    staticPath: string,
    remoteIp: string | undefined,
    requestId: string,
  ): Promise<Response> | Response | undefined => {
    const pre = fastPrerenderedMap.get(staticPath)
    if (pre !== undefined && (!hasActions || !hasActionErrorCookie(request)) && (!regionPaths.has(staticPath) || !hasRegionHeader(request))) {
      const out = serveFile(request, pre)
      return out instanceof Promise ? out.then(res => withRequestId(res, requestId)) : withRequestId(out, requestId)
    }
    const fast = fastStaticPages.get(staticPath)
    if (fast !== undefined && (!hasActions || !hasActionErrorCookie(request))) {
      noteRoute(request, staticPath)
      return fast(request, remoteIp, undefined, requestId)
    }
    return undefined
  }

  // `bodyLimited` is set under `serve()`, where Bun.serve already enforces maxRequestBodySize on every body, chunked ones included.
  return function handleInternal(request: Request, remoteIp?: string, setIdleTimeout?: (seconds: number) => void, bodyLimited = false): Response | Promise<Response> {
    const requestId = resolveRequestId(request)
    const onUnhandled = (error: unknown): Response => {
      notifyError(error, request, 'route', requestId)
      return withHsts(withRequestId(isDev && (typeof PRUNELLE_STANDALONE === 'undefined' || !PRUNELLE_STANDALONE) ? devErrorResponse(error, request) : serverError(), requestId), request)
    }
    const guardAsync = (out: Response | Promise<Response>): Response | Promise<Response> => (
      out instanceof Promise ? out.catch(onUnhandled) : out
    )
    try {
      const rawPathname = fastPathname(request.url)
      // Avoid allocating a `DecodedPath` wrapper when the pathname has no percent-escapes and resolves on a fast path.
      let decodedPath: RequestPath | undefined
      let staticPath: string | undefined
      if (rawPathname.includes('%')) {
        decodedPath = decodeRequestPath(rawPathname)
        if (decodedPath === undefined)
          return finish(badRequest(), request, undefined, requestId)
        staticPath = decodedPath.staticPath
      }
      else {
        staticPath = rawPathname
      }
      if (staticPath === healthPath)
        return guardAsync(healthHandler(request, requestId))
      const getRequestPath = (): RequestPath => (decodedPath ??= literalPath(rawPathname))
      const read = isRead(request)

      // 1. Static client assets, then public/ files (explicit plugin routes take precedence over public/ files)
      if (read) {
        const staticFile = matchStaticOrPublic(request, staticPath, getRequestPath, assetMap, publicMap, pluginRouter)
        if (staticFile !== undefined) {
          const out = serveFile(request, staticFile)
          return guardAsync(out instanceof Promise ? out.then(res => withRequestId(res, requestId)) : withRequestId(out, requestId))
        }
      }

      // 2. Server actions (POST /_pru/action/<id>; non-POST runs applicable middlewares before 405)
      const registeredAction = staticPath !== undefined ? actions.byUrl(staticPath) : undefined
      if (registeredAction !== undefined)
        return guardAsync(dispatchAction(registeredAction, request, new URL(request.url), rawPathname, remoteIp, bodyLimited, requestId))

      // 3. Prerendered static HTML, then 4. the zero-overhead static route path
      if (read && staticPath !== undefined) {
        const fastRes = matchFastRoute(request, staticPath, remoteIp, requestId)
        if (fastRes !== undefined)
          return guardAsync(fastRes)
      }

      // 5. Full Router + Plugin Rewrites + Plugin Routes + Middleware + Streaming/Head/Error pipeline
      const requestPath = getRequestPath()
      const { scopedPath } = requestPath
      const { ctx, cookieStore } = makeRequestContext(request, {}, { trustProxy, httpsSite, remoteIp, consent, requestId })
      const timing = createTiming(isDev, request)

      // Apply plugin URL rewrites (e.g. @prunellejs/i18n stripping /fr prefix and setting ctx.locals.locale)
      let effectivePath = rawPathname
      for (const rewrite of pluginHost.rewrites) {
        const nextPath = rewrite(effectivePath, ctx)
        if (nextPath !== undefined)
          effectivePath = nextPath
      }
      if (pluginHost.rewrites.length > 0)
        markUrlDerivedLocals(ctx.locals)
      let effective = requestPath
      if (effectivePath !== rawPathname) {
        const rewritten = decodeRequestPath(effectivePath)
        if (rewritten === undefined)
          return finish(badRequest(), request, cookieStore, requestId)
        effective = rewritten
        const rewrittenAction = rewritten.staticPath !== undefined ? actions.byUrl(rewritten.staticPath) : undefined
        if (rewrittenAction !== undefined)
          return guardAsync(dispatchAction(rewrittenAction, request, ctx.url, effectivePath, remoteIp, bodyLimited, requestId, { ctx, cookieStore }))
      }
      const { scopedPath: effectiveScopedPath, staticPath: effectiveStaticPath } = effective

      const method = request.method.toUpperCase()
      const pluginMatch = matchPluginRoute(pluginRouter, requestPath, effective)
      const directPluginDef = pluginMatch?.data.get(method) ?? pluginMatch?.data.get('ALL')
      const headFallbackPluginDef = directPluginDef === undefined && method === 'HEAD' ? pluginMatch?.data.get('GET') : undefined
      const routeDef = directPluginDef ?? headFallbackPluginDef
      if (pluginMatch !== undefined && routeDef !== undefined) {
        noteRoute(request, routeDef.path)
        return guardAsync(servePluginRoute(request, ctx, cookieStore, pluginMatch, routeDef, headFallbackPluginDef !== undefined, effectiveScopedPath, scopedPath, bodyLimited, setIdleTimeout, requestId, timing))
      }
      const pluginPreflight = matchPluginPreflight(pluginMatch, request)
      if (pluginPreflight !== undefined)
        return finish(pluginPreflight, request, cookieStore, requestId)

      // Localized/rewritten public/ links (e.g. /fr/logo.png -> /logo.png)
      if (read && effectivePath !== rawPathname && effectiveStaticPath !== undefined) {
        const pub = publicMap.get(effectiveStaticPath)
        if (pub !== undefined) {
          const out = serveFile(request, pub)
          return guardAsync(out instanceof Promise ? out.then(res => withRequestId(res, requestId)) : withRequestId(out, requestId))
        }
      }

      const matched = router.match(effective)
      if (matched === undefined) {
        const originCheck = verifyOrigin(request, trustedOrigins, trustProxy, read ? undefined : ctx.url)
        if (!originCheck.ok)
          return refuseCrossSite(request, originCheck, cookieStore, requestId)
        const held = holdToGlobalCap(request, bodyLimited, cookieStore, requestId)
        if (held instanceof Response)
          return held
        ctx.request = held
        if (pluginMatch !== undefined)
          return guardAsync(pluginMethodNotAllowed(request, ctx, cookieStore, pluginMatch, effectiveScopedPath, scopedPath, requestId, timing))
        return guardAsync(renderNotFound(cookieStore, ctx.url, request, ctx, effective, scopedPath, timing))
      }

      ctx.params = matched.params
      return guardAsync(serveMatchedFileRoute(request, ctx, cookieStore, matched.data, method, effectiveScopedPath, scopedPath, staticPath, bodyLimited, setIdleTimeout, requestId, timing))
    }
    catch (error) {
      return onUnhandled(error)
    }
  }
}
