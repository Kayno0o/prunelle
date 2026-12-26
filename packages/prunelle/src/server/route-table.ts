// The page routes of a build, compiled once at startup: each route's modules, middlewares and document options, and the handler of a page nothing can intercept.

import type { BuildManifest, RouteManifestEntry } from '../build/index'
import type { Html, HydrateStrategy } from '../jsx-runtime'
import type { AppRuntimeContext } from '../plugins/index'
import type { RenderContext } from '../ssr/context'
import type { DocumentOptions } from '../ssr/index'
import type { ActionRegistry } from './action-registry'
import type { ServedFile } from './assets'
import type { CompressionCache } from './compress'
import type { NormalizedConsentConfig } from './consent'
import type { CookieStore } from './cookies'
import type { Cors } from './cors'
import type { DocumentHooks, DynamicDocShell, HtmlHeaders } from './document'
import type { NotifyError } from './errors'
import type { PhaseTiming, RequestIdResolver } from './health'
import type { Middleware, RequestContext } from './http'
import type { LoadedLayoutModule, LoadedMiddlewareModule, LoadedPageModule } from './page'
import type { ParamMatcherMap } from './param-matchers'
import type { RequestKind } from './plugin-host'
import type { PrivateReadTracker, RouteCache, RouteCacheSingleflightResult, RouteCacheSpec } from './route-cache'
import type { FastHandler, FastStaticPageOptions } from './routing'
import type { TrustProxy } from './security'
import type { LayoutMeta } from './spa-layouts'
import type { StreamTracker } from './stream'
import { runWithAppContext } from '../plugins/context'
import { createRenderContext, hasRenderedRegions, runWithRenderContext } from '../ssr/context'
import { raw, renderDocument, ssrChild, ssrIsland } from '../ssr/index'
import { getActionError } from './action'
import { ACTION_ERROR_COOKIE, hydrateActionErrorFlash } from './action-flash'
import { markFlashedFields } from './field-errors'

declare const PRUNELLE_SERVER_ACTIONS: boolean | undefined
import { compressedHtmlResponse, compressedHtmlStream, markCompressionHandled, mergeVaryValue } from './compress'
import { createCors } from './cors'
import { cancelQuietly, markHandled } from './discard'
import { addedInlineStyleHashes, buildDynamicDocShell, headTagStyleHashes, mergeStyleHashes, renderFromDynamicShell, resolveRenderedIslands, revivePreload } from './document'
import { endTimer, startTimer } from './health'
import { isNotFound, makeRequestContext, responseStatusOf, runChain } from './http'
import { allowedMethodsHeader, hasPublicFavicon, mergedHeadTags, pickPageIslandProps, stripHeadBody } from './page'
import { BUILTIN_PARAM_MATCHERS } from './param-matchers'
import { hasRegionHeader, invalidRegionResponse, requestedRegion, respondRegion, withRegionVary } from './region'
import { currentRequest, runInRequest } from './request-scope'
import { GATED_ROUTE_CACHE_CONTROL, isCacheableRequest, markUrlDerivedLocals, parseCacheDuration, routeCacheKey, routeCacheKeyFromUrl, serveCachedHit, trackPrivateReads, withCacheControl } from './route-cache'
import { fileRouteMaxBodySize, resolveFileMethodContract } from './route-contract'
import { validateRouteInput, withQuerySchema } from './route-input'
import { Router } from './router'
import { createFastStaticPageHandler, methodNotAllowed } from './routing'
import { styleHashesOf } from './security'
import { hasActionErrorCookie, isRead } from './serve-handlers'
import { compileLayoutMeta, isChildrenOnlyLayout, matchedChildrenOnlyPrefix, needsPurityCheck, recordLayoutPurity, resolveLayoutKeys, routeParamsMetaTag, snapshotLayoutEffects, withSpaLayoutHeaders, wrapLayoutOutlet } from './spa-layouts'
import { STREAM_TAIL_MARK, streamDocument } from './stream'

export const HTTP_METHOD_EXPORTS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

/** Returns the exported HTTP method handler for `method` only when `method` is a standard HTTP method export. */
export function routeMethodHandler(mod: LoadedPageModule, method: string): ((c: RequestContext) => Response | Promise<Response>) | undefined {
  if (!HTTP_METHOD_EXPORTS.has(method))
    return undefined
  const handler = mod[method]
  return typeof handler === 'function' ? handler as (c: RequestContext) => Response | Promise<Response> : undefined
}

export interface CompiledRoute {
  entry: RouteManifestEntry
  mod: LoadedPageModule
  layouts: LoadedLayoutModule[]
  dirMiddlewares: Middleware[]
  /** Precomputed plugin + directory middlewares for non-rewritten static paths. */
  middlewares: Middleware[]
  /** Under an app `_middleware.ts` or a path-scoped plugin middleware, which may let only some visitors in. */
  gated: boolean
  /** Dynamic segments (`:param` / `*rest`), so the path names no single URL. */
  dynamic: boolean
  /** Options every document of this route shares; a request adds its body, head and islands. */
  doc: DocumentOptions
  /** Prebuilt static `<head>` prefix/tail parts for zero-regex non-streamed renders. */
  dynamicShell: DynamicDocShell
  headStyleHashes: string[]
  /** The route's `export const idleTimeout` in whole seconds, as `server.timeout()` takes it. */
  idleTimeout: number | undefined
  /** File-level `export const cors`, precompiled once at startup. */
  cors?: Cors | undefined
  /** File-level `export const maxBodySize`, validated once at startup. */
  maxBodySize?: number | undefined
  /** Precomputed SPA layout keys and children-only flags when `@prunellejs/spa` is active. */
  layoutMetas?: LayoutMeta[] | undefined
  layoutChildrenOnly?: boolean[] | undefined
}

function routeIdleTimeout(value: unknown): number | undefined {
  const ms = value === undefined ? undefined : parseCacheDuration(value, true)
  return ms === undefined ? undefined : Math.ceil(ms / 1000)
}

function routeDocument(manifest: BuildManifest, entry: RouteManifestEntry, mod: LoadedPageModule, lang: string, alwaysLoadRuntime: boolean, navigation: DocumentOptions['navigation'], hasFavicon: boolean): DocumentOptions {
  const directIslands = manifest.directEagerIslands === true
    && !alwaysLoadRuntime
    && entry.usesRegion !== true
    && entry.islandChunks.length > 0
    && (entry.eagerIslandChunks === undefined || entry.eagerIslandChunks.length === entry.islandChunks.length)
  return {
    body: '',
    headTags: mergedHeadTags(manifest, entry),
    lang: typeof mod.lang === 'string' ? mod.lang : lang,
    runtimeScript: manifest.runtimeScript,
    chunkImports: manifest.chunkImports,
    alwaysLoadRuntime,
    navigation,
    hasFavicon,
    regionScript: entry.usesRegion === true ? manifest.regionScript : undefined,
    buildId: manifest.buildId,
    styles: entry.styles ?? manifest.styles,
    ...(directIslands ? { directIslands: true } : {}),
  }
}

type SharedFastOptions = Omit<FastStaticPageOptions, 'entry' | 'mod' | 'layouts' | 'doc' | 'reviveScript' | 'hasIslands' | 'hasLoad'>

export interface RouteTableOptions {
  manifest: BuildManifest
  modules: Record<string, unknown>
  paramMatchers?: ParamMatcherMap | undefined
  lang: string
  alwaysLoadRuntime: boolean
  hasSpa?: boolean | undefined
  navigation: DocumentOptions['navigation']
  hasFavicon?: boolean | undefined
  middlewaresFor: (path: string, kind?: RequestKind) => readonly Middleware[]
  /** Whether a plugin middleware scoped to a path covers `path`, so it may let only some visitors in. */
  isGatedByPlugin: (path: string) => boolean
  /** Whether a plugin rewrite, head hook, HTML transform or route may change what `path` answers. */
  pluginIntercepts: (path: string) => boolean
  fast: SharedFastOptions
}

export type FastCachedHitHandler = (request: Request, requestId?: string) => Response | undefined

export function compileRouteTable(options: RouteTableOptions): { router: Router<CompiledRoute>, fastStaticPages: Map<string, FastHandler>, cacheableStaticRoutes: CompiledRoute[], maxBodySize: number } {
  const { manifest, modules, paramMatchers, lang, alwaysLoadRuntime, hasSpa, navigation, middlewaresFor, isGatedByPlugin, pluginIntercepts, fast } = options
  const hasFavicon = options.hasFavicon ?? hasPublicFavicon(manifest)
  const router = new Router<CompiledRoute>(paramMatchers ?? BUILTIN_PARAM_MATCHERS)
  const fastStaticPages = new Map<string, FastHandler>()
  const cacheableStaticRoutes: CompiledRoute[] = []
  let maxBodySize = 0
  for (const entry of manifest.routes) {
    const mod = withQuerySchema(modules[entry.file] as LoadedPageModule, entry.file)
    const layouts = entry.layouts.map(l => modules[l] as LoadedLayoutModule)
    const dirMiddlewares = entry.middlewares.map(m => (modules[m] as LoadedMiddlewareModule).default)
    const hasLoad = Boolean(entry.hasLoad && typeof mod.load === 'function')
    const dynamic = entry.path.includes(':') || entry.path.includes('*')
    const doc = routeDocument(manifest, entry, mod, lang, alwaysLoadRuntime, navigation, hasFavicon)
    const idleTimeout = routeIdleTimeout(mod.idleTimeout)
    const fileCors = createCors(mod.cors)
    const fileMaxBody = fileRouteMaxBodySize(mod, entry.file)
    if (fileMaxBody !== undefined && fileMaxBody > maxBodySize)
      maxBodySize = fileMaxBody

    // Zero-overhead path for a static route with no middleware, no <Head>/<Suspense>, no route cache, and no intercepting plugin hook
    const ungatedStatic = middlewaresFor(entry.path, hasLoad ? 'dynamic' : 'static').length === 0
      && !pluginIntercepts(entry.path) && !dynamic && dirMiddlewares.length === 0
      && typeof mod.default === 'function' && mod.GET === undefined && idleTimeout === undefined && fileCors === undefined
    if (ungatedStatic && !entry.usesRenderContext && entry.cache === undefined)
      fastStaticPages.set(entry.path, createFastStaticPageHandler({ ...fast, entry, mod, layouts, doc, reviveScript: manifest.reviveScript, hasIslands: entry.islandChunks.length > 0, hasLoad }))

    // A gate may refuse a request, so a CDN must not hand a cached 200 to everyone: the route is cached by the server only.
    const middlewares = [...middlewaresFor(entry.path), ...dirMiddlewares]
    const gated = dirMiddlewares.length > 0 || isGatedByPlugin(entry.path)
    const routeEntry = entry.cache !== undefined && gated ? { ...entry, cache: { ...entry.cache, cacheControl: GATED_ROUTE_CACHE_CONTROL } } : entry
    const dynamicShell = buildDynamicDocShell(doc, entry.islandChunks, entry.eagerIslandChunks, entry.usesKeepScroll === false)
    const layoutMetas = hasSpa === true && entry.layouts.length > 0 ? compileLayoutMeta(entry.layouts) : undefined
    const layoutChildrenOnly = layoutMetas !== undefined ? layouts.map(l => isChildrenOnlyLayout(l.__pruSyncDefault ?? l.default)) : undefined
    const compiled: CompiledRoute = { entry: routeEntry, mod, layouts, dirMiddlewares, middlewares, gated, dynamic, doc, dynamicShell, headStyleHashes: headTagStyleHashes(doc.headTags), idleTimeout, cors: fileCors, maxBodySize: typeof mod.maxBodySize === 'number' ? mod.maxBodySize : undefined, layoutMetas, layoutChildrenOnly }
    router.add(entry.path, compiled)
    if (ungatedStatic && entry.cache !== undefined && entry.prerender !== true && typeof mod.HEAD !== 'function')
      cacheableStaticRoutes.push(compiled)
  }
  return { router, fastStaticPages, cacheableStaticRoutes, maxBodySize }
}

/** Builds zero-ceremony hit handlers for ungated static cached routes; misses return `undefined` and fall through to the full pipeline. */
export function buildFastCachedPages(
  routes: readonly CompiledRoute[],
  deps: CompiledRouteRendererDeps,
  withHsts: (res: Response, request: Request) => Response,
): Map<string, FastCachedHitHandler> {
  const map = new Map<string, FastCachedHitHandler>()
  const { routeCache, compressCache, resolveRequestId, notifyError } = deps
  if (routeCache === undefined || routes.length === 0)
    return map
  for (const route of routes) {
    const cacheSpec = route.entry.cache
    if (cacheSpec === undefined)
      continue
    map.set(route.entry.path, (request: Request, requestId?: string): Response | undefined => {
      const key = routeCacheKeyFromUrl(request.url)
      const now = Date.now()
      const entry = routeCache.lookupEntry(key, now)
      if (entry === undefined)
        return undefined
      const reqId = requestId ?? resolveRequestId(request)
      if (now >= entry.freshUntil) {
        const url = new URL(request.url)
        routeCache.revalidate(
          key,
          () => revalidateCompiledRoute(deps, route, url, {}, key, cacheSpec, route.middlewares),
          error => notifyError(error, request, 'route', reqId),
          now,
          cacheSpec.tags,
        )
      }
      return withHsts(routeCache.respondHit(entry, request, reqId, compressCache, now, true), request)
    })
  }
  return map
}

function lookupPrerendered<T>(map: ReadonlyMap<string, T>, staticPath: string | undefined): T | undefined {
  if (staticPath === undefined)
    return undefined
  const normPath = staticPath.length > 1 && staticPath.endsWith('/') ? staticPath.slice(0, -1) : staticPath
  return map.get(staticPath) ?? map.get(normPath)
}

async function renderRouteBody(route: CompiledRoute, data: unknown, pageProps: Record<string, unknown>, ctx: RequestContext, rctx: RenderContext, canSkipLayouts: boolean): Promise<{ body: string, skippedKey?: string | undefined }> {
  const { entry, mod, layouts, layoutMetas, layoutChildrenOnly } = route
  const pageFn = mod.__pruSyncDefault ?? mod.default!
  let inner: string
  if (entry.isIsland && entry.islandChunk !== undefined) {
    inner = ssrIsland(
      entry.islandChunk,
      () => ssrChild(pageFn(pageProps) as Html),
      pickPageIslandProps(data, entry, mod),
      entry.islandHydrate as HydrateStrategy | undefined,
      true,
      mod.default!.name,
    )
  }
  else {
    const rendered = pageFn(pageProps)
    inner = ssrChild((rendered instanceof Promise ? await rendered : rendered) as Html)
  }
  const keys = layoutMetas !== undefined ? resolveLayoutKeys(layoutMetas, ctx.params) : undefined
  const layoutFns = keys !== undefined ? layouts.map(l => l.__pruSyncDefault ?? l.default) : undefined
  const skip = keys !== undefined && canSkipLayouts ? matchedChildrenOnlyPrefix(ctx.request, keys, layoutFns!, layoutChildrenOnly!) : 0
  for (let i = layouts.length - 1; i >= skip; i--) {
    const layoutFn = layoutFns !== undefined ? layoutFns[i]! : (layouts[i]!.__pruSyncDefault ?? layouts[i]!.default)
    const childHtml = keys !== undefined ? wrapLayoutOutlet(keys[i]!, inner) : inner
    const puritySnap = keys !== undefined && needsPurityCheck(layoutFn, layoutChildrenOnly![i] === true) ? snapshotLayoutEffects(rctx) : undefined
    // Lazy getter so cached routes whose layouts ignore `cookies` do not trigger `privateTracker.ctx.cookies`.
    const wrapped = layoutFn({ children: raw(childHtml), url: ctx.url, params: ctx.params, locals: ctx.locals, get cookies() { return ctx.cookies } })
    inner = ssrChild((wrapped instanceof Promise ? await wrapped : wrapped) as Html)
    if (puritySnap !== undefined)
      recordLayoutPurity(layoutFn, rctx, puritySnap)
  }
  if (skip > 0 && keys !== undefined)
    return { body: wrapLayoutOutlet(keys[skip - 1]!, inner), skippedKey: keys[skip - 1]! }
  return { body: inner }
}

function runTrackedBody(route: CompiledRoute, data: unknown, pageProps: Record<string, unknown>, ctx: RequestContext, rctx: RenderContext, canSkipLayouts: boolean, privateTracker?: PrivateReadTracker): Promise<{ body: string, skippedKey?: string | undefined }> {
  const activeCtx = privateTracker?.ctx ?? ctx
  const prevScope = privateTracker !== undefined ? currentRequest() : undefined
  if (prevScope === undefined)
    return renderRouteBody(route, data, pageProps, activeCtx, rctx, canSkipLayouts)
  return runInRequest({ ctx: activeCtx, actions: prevScope.actions, memo: (prevScope.memo ??= new Map()) }, () => renderRouteBody(route, data, pageProps, activeCtx, rctx, canSkipLayouts))
}

export interface CompiledRouteRendererDeps {
  manifest: BuildManifest
  prerenderedMap: ReadonlyMap<string, ServedFile>
  serveFile: (request: Request, file: ServedFile) => Response | Promise<Response>
  buildNotFoundResponse: (url?: URL, req?: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  htmlHeaders: HtmlHeaders
  resolveDocumentHead: DocumentHooks['resolveDocumentHead']
  applyHtmlTransforms: DocumentHooks['applyHtmlTransforms']
  hasHtmlTransformers: boolean
  streamTimeout: number
  /** Where a streamed page registers, so shutdown can end it. */
  streams?: Pick<StreamTracker, 'trackPage'> | undefined
  compressCache: CompressionCache | undefined
  routeCache: RouteCache | undefined
  notifyError: NotifyError
  actions: ActionRegistry
  rewrites: readonly ((pathname: string, ctx: RequestContext) => string | undefined)[]
  trustProxy: TrustProxy
  httpsSite?: boolean | undefined
  consent: NormalizedConsentConfig | undefined
  resolveRequestId: RequestIdResolver
  serverAppCtx: AppRuntimeContext
  hasSpa?: boolean | undefined
}

type RenderedPageOutput =
  | { kind: 'stream', response: Response }
  | { kind: 'html', html: string, headers: Record<string, string>, status: number }

async function consumeActionFlash(html: string, ctx: RequestContext, hasFlash: boolean): Promise<string> {
  if (!hasFlash || (typeof PRUNELLE_SERVER_ACTIONS !== 'undefined' && !PRUNELLE_SERVER_ACTIONS))
    return html
  ctx.cookies.delete(ACTION_ERROR_COOKIE)
  return markFlashedFields(html, getActionError(ctx.locals))
}

function isPrefetchOrRefresh(request: Request): boolean {
  if (request.headers.get('x-pru-refresh') === '1')
    return true
  const purpose = (request.headers.get('purpose') ?? '').toLowerCase()
  if (purpose.includes('prefetch'))
    return true
  const secPurpose = (request.headers.get('sec-purpose') ?? '').toLowerCase()
  return secPurpose.includes('prefetch') || secPurpose.includes('prerender')
}

function detectActionErrorFlash(ctx: RequestContext): boolean {
  if (typeof PRUNELLE_SERVER_ACTIONS !== 'undefined' && !PRUNELLE_SERVER_ACTIONS)
    return false
  return ctx.request.method === 'GET' && !isPrefetchOrRefresh(ctx.request) && hasActionErrorCookie(ctx.request) && hydrateActionErrorFlash(ctx)
}

async function renderPageDocument(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  data: unknown,
  pageProps: Record<string, unknown>,
  ctx: RequestContext,
  hasFlash: boolean,
  setIdleTimeout?: (seconds: number) => void,
  timing?: PhaseTiming,
  privateTracker?: PrivateReadTracker,
): Promise<RenderedPageOutput> {
  const { entry, doc } = route
  const renderStart = startTimer(timing)
  const status = responseStatusOf(ctx) ?? 200
  const rctx = createRenderContext(undefined, undefined, privateTracker !== undefined ? privateTracker.consent : deps.consent !== undefined ? ctx.consent : undefined, error => deps.notifyError(error, ctx.request, 'route', ctx.requestId))
  const canSkipLayouts = privateTracker === undefined && entry.cache === undefined
  const renderedBody = await runWithRenderContext(rctx, () => runTrackedBody(route, data, pageProps, ctx, rctx, canSkipLayouts, privateTracker))
  let body = await consumeActionFlash(renderedBody.body, ctx, hasFlash)
  const skippedKey = renderedBody.skippedKey
  // A route's `export const lang` names the language it is written in, so a plugin head hook such as i18n's cannot replace it.
  const pageLang = typeof route.mod.lang === 'string' ? route.mod.lang : undefined
  // Plugin hooks get the tracked context too, so a head or transformHtml read of private request data keeps the page out of the cache.
  const hookCtx = privateTracker?.ctx ?? ctx
  const headOut = deps.resolveDocumentHead(rctx, doc.headTags as readonly string[] | undefined, ctx.url, ctx.request, hookCtx, status)
  const resolvedHead = headOut instanceof Promise ? await headOut : headOut
  const paramsTag = deps.hasSpa === true ? routeParamsMetaTag(ctx.params) : ''
  const headWithParams = paramsTag === '' ? resolvedHead.head : `${resolvedHead.head}${paramsTag}`
  const docHead = pageLang === undefined && paramsTag === ''
    ? resolvedHead
    : pageLang === undefined
      ? { head: headWithParams, lang: resolvedHead.lang, htmlAttrs: resolvedHead.htmlAttrs, styleHashes: resolvedHead.styleHashes }
      : { head: headWithParams, lang: pageLang, htmlAttrs: { ...resolvedHead.htmlAttrs, lang: pageLang }, styleHashes: resolvedHead.styleHashes }
  rctx.headFlushed = true
  const renderedIslands = resolveRenderedIslands(rctx, body)
  const isStreamed = rctx.pending.length > 0
  const hasIslands = renderedIslands.hasIslands || (isStreamed && entry.islandChunks.length > 0)
  const preloadChunks = !isStreamed && !rctx.revives
    ? renderedIslands.eagerChunks
    : [...isStreamed ? entry.eagerIslandChunks ?? entry.islandChunks : renderedIslands.eagerChunks, ...revivePreload(rctx, deps.manifest.reviveScript)]
  const hasRegions = hasRenderedRegions(rctx)
  const needsIslandStyle = hasIslands || (doc.regionScript !== undefined && doc.runtimeScript !== undefined)
  const trustedStyleHashes = docHead.styleHashes.length === 0 && rctx.inlineStyles === undefined
    ? route.headStyleHashes
    : mergeStyleHashes(route.headStyleHashes, docHead.styleHashes, styleHashesOf(rctx.inlineStyles))

  if (isStreamed) {
    endTimer(timing, 'render', renderStart)
    const streamStart = startTimer(timing)
    if (ctx.request.method === 'HEAD') {
      rctx.aborted = true
      endTimer(timing, 'stream', streamStart)
      const headers = withSpaLayoutHeaders(withRegionVary(deps.htmlHeaders(needsIslandStyle, true, true, trustedStyleHashes), hasRegions), skippedKey)
      if (deps.compressCache !== undefined)
        headers.vary = mergeVaryValue(headers.vary, 'Accept-Encoding')
      return { kind: 'stream', response: markCompressionHandled(new Response(null, { status, headers })) }
    }
    setIdleTimeout?.(0)
    const docShell = renderDocument({ ...doc, body: body + STREAM_TAIL_MARK, head: docHead.head, lang: docHead.lang, htmlAttrs: docHead.htmlAttrs, preloadChunks, hasIslands, hasSuspense: true })
    const shell = deps.hasHtmlTransformers ? await deps.applyHtmlTransforms(docShell, ctx.url, ctx.request, hookCtx) : docShell
    const streamStyleHashes = mergeStyleHashes(trustedStyleHashes, addedInlineStyleHashes(docShell, shell))
    rctx.headersFlushed = true
    endTimer(timing, 'stream', streamStart)
    const transformChunk = deps.hasHtmlTransformers ? (html: string) => deps.applyHtmlTransforms(html, ctx.url, ctx.request, hookCtx) : undefined
    const response = await compressedHtmlStream(streamDocument(shell, rctx, deps.streamTimeout, error => deps.notifyError(error, ctx.request, 'route', ctx.requestId), transformChunk, deps.streams), status, withSpaLayoutHeaders(withRegionVary(deps.htmlHeaders(needsIslandStyle, true, true, streamStyleHashes), hasRegions), skippedKey), ctx.request, deps.compressCache)
    return { kind: 'stream', response }
  }

  const disableDirect = rctx.revives || renderedIslands.hasDeferred
  const docHtml = (disableDirect ? undefined : renderFromDynamicShell(route.dynamicShell, body, docHead.head, docHead.lang, docHead.htmlAttrs, hasIslands, preloadChunks))
    ?? renderDocument({ ...doc, ...(disableDirect ? { directIslands: false } : {}), body, head: docHead.head, lang: docHead.lang, htmlAttrs: docHead.htmlAttrs, preloadChunks, hasIslands, skipKeepScroll: entry.usesKeepScroll === false })
  const html = deps.hasHtmlTransformers ? await deps.applyHtmlTransforms(docHtml, ctx.url, ctx.request, hookCtx) : docHtml
  const finalStyleHashes = deps.hasHtmlTransformers ? mergeStyleHashes(trustedStyleHashes, addedInlineStyleHashes(docHtml, html)) : trustedStyleHashes
  endTimer(timing, 'render', renderStart)
  const headers = withSpaLayoutHeaders(withRegionVary(deps.htmlHeaders(needsIslandStyle, false, true, finalStyleHashes), hasRegions), skippedKey)
  return { kind: 'html', html, headers, status }
}

async function revalidateCompiledRoute(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  url: URL,
  params: Record<string, string>,
  cacheKey: string,
  cacheSpec: RouteCacheSpec,
  middlewares: readonly Middleware[],
): Promise<void> {
  const routeCache = deps.routeCache
  if (routeCache === undefined)
    return
  const render = routeCache.beginRender(cacheKey, cacheSpec.tags)
  try {
    await runWithAppContext(deps.serverAppCtx, async () => {
      const bgReq = new Request(url.href, { method: 'GET' })
      const bgReqId = deps.resolveRequestId(bgReq)
      const { ctx, cookieStore } = makeRequestContext(bgReq, { ...params }, { trustProxy: deps.trustProxy, httpsSite: deps.httpsSite, url, consent: deps.consent, requestId: bgReqId })
      for (const rewrite of deps.rewrites)
        rewrite(url.pathname, ctx)
      if (deps.rewrites.length > 0)
        markUrlDerivedLocals(ctx.locals)
      await deps.actions.run(ctx, async () => {
        let rendered: RenderedPageOutput | undefined
        let nonCacheable = false
        const res = await runChain(ctx, middlewares, async () => {
          const tracker = trackPrivateReads(ctx)
          let data: unknown
          if (route.entry.hasLoad && typeof route.mod.load === 'function') {
            try {
              data = await route.mod.load(tracker.ctx)
            }
            catch (error) {
              if (isNotFound(error)) {
                nonCacheable = true
                return new Response(null, { status: 404 })
              }
              if (error instanceof Response) {
                void cancelQuietly(error.body)
                throw new Error(`prunelle: load() threw a Response (HTTP ${error.status}) instead of returning it; return the Response from load() instead.`)
              }
              throw error
            }
            if (isNotFound(data) || data instanceof Response) {
              nonCacheable = true
              return data instanceof Response ? data : new Response(null, { status: 404 })
            }
          }
          const pageProps: Record<string, unknown> = { params: ctx.params, locals: tracker.locals, url: ctx.url, ...(data !== undefined ? { data } : {}) }
          rendered = await renderPageDocument(deps, route, data, pageProps, ctx, false, undefined, undefined, tracker)
          if (tracker.didReadPrivate() || responseStatusOf(ctx) !== undefined)
            nonCacheable = true
          return rendered.kind === 'html'
            ? new Response(null, { status: rendered.status, headers: rendered.headers })
            : rendered.response
        })
        if (!render.valid)
          return
        if (!nonCacheable && rendered?.kind === 'html' && res.status === 200 && !cookieStore.hasChanges)
          routeCache.set(cacheKey, rendered.html, withCacheControl(rendered.headers, cacheSpec.cacheControl), cacheSpec, undefined, render)
        else if (rendered !== undefined || (res.status !== 401 && res.status !== 403 && (res.status < 300 || res.status >= 400)))
          routeCache.delete(cacheKey)
      })
    })
  }
  finally {
    render.finish()
  }
}

async function runCompiledRouteLoad(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  timing?: PhaseTiming,
): Promise<{ kind: 'response', response: Response } | { kind: 'data', data: unknown }> {
  const { entry, mod } = route
  let data: unknown
  if (entry.hasLoad && typeof mod.load === 'function') {
    const loadStart = startTimer(timing)
    try {
      data = await mod.load(ctx)
    }
    catch (error) {
      if (isNotFound(error))
        return { kind: 'response', response: await deps.buildNotFoundResponse(ctx.url, ctx.request, ctx, entry.file) }
      if (error instanceof Response) {
        void cancelQuietly(error.body)
        throw new Error(`prunelle: load() threw a Response (HTTP ${error.status}) instead of returning it; return the Response from load() instead.`)
      }
      throw error
    }
    endTimer(timing, 'load', loadStart)
  }
  if (isNotFound(data))
    return { kind: 'response', response: await deps.buildNotFoundResponse(ctx.url, ctx.request, ctx, entry.file) }
  if (data instanceof Response)
    return { kind: 'response', response: data }
  return { kind: 'data', data }
}

async function resolvePrerenderedOrApi(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  isRegion: boolean,
  staticPath?: string,
): Promise<Response | undefined> {
  const { entry, mod } = route
  if (isRead(ctx.request)) {
    const pre = lookupPrerendered(deps.prerenderedMap, staticPath)
    if (pre !== undefined && !isRegion && (ctx.request.method === 'HEAD' || !hasActionErrorCookie(ctx.request)))
      return deps.serveFile(ctx.request, pre)
    if (pre === undefined && entry.prerender === true && entry.prerendered !== undefined && route.dynamic)
      return deps.buildNotFoundResponse(ctx.url, ctx.request, ctx, entry.file)
  }
  const method = ctx.request.method.toUpperCase()
  const contract = resolveFileMethodContract(mod, method, route.cors, route.maxBodySize)
  if (contract.handler !== undefined)
    return await validateRouteInput(contract.schema, ctx, { allowForm: contract.allowForm }) ?? await contract.handler(ctx)
  if (method === 'HEAD' && typeof mod.GET === 'function')
    return await validateRouteInput(contract.schema, ctx, { allowForm: contract.allowForm }) ?? stripHeadBody(await mod.GET(ctx))
  return undefined
}

async function renderRegionResponse(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  pageProps: Record<string, unknown>,
  hasFlash: boolean,
): Promise<Response> {
  const { entry, mod, doc } = route
  const regionTransform = hasFlash || deps.hasHtmlTransformers
    ? async (html: string) => {
        const marked = await consumeActionFlash(html, ctx, hasFlash)
        return deps.hasHtmlTransformers ? deps.applyHtmlTransforms(marked, ctx.url, ctx.request, ctx) : marked
      }
    : undefined
  return respondRegion(
    ctx.request, mod, pageProps, entry.path, deps.htmlHeaders,
    rctx => deps.resolveDocumentHead(rctx, doc.headTags as readonly string[] | undefined, ctx.url, ctx.request, ctx, responseStatusOf(ctx) ?? 200),
    deps.streamTimeout, error => deps.notifyError(error, ctx.request, 'route', ctx.requestId),
    regionTransform,
    doc.buildId,
  )
}

export function createCompiledRouteRenderer(deps: CompiledRouteRendererDeps) {
  return async function renderCompiledRoute(
    route: CompiledRoute,
    ctx: RequestContext,
    cookieStore: CookieStore,
    setIdleTimeout?: (seconds: number) => void,
    staticPath?: string,
    timing?: PhaseTiming,
    middlewares: readonly Middleware[] = route.middlewares,
  ): Promise<Response> {
    const { entry, mod } = route
    if (route.idleTimeout !== undefined)
      setIdleTimeout?.(route.idleTimeout)
    const isRegion = hasRegionHeader(ctx.request)

    const early = await resolvePrerenderedOrApi(deps, route, ctx, isRegion, staticPath)
    if (early !== undefined)
      return early

    if (typeof mod.default !== 'function' || !isRead(ctx.request))
      return methodNotAllowed(allowedMethodsHeader(mod))
    if (isRegion && requestedRegion(ctx.request) === undefined)
      return invalidRegionResponse(ctx.request)

    const hasFlash = detectActionErrorFlash(ctx)
    const cacheSpec = deps.routeCache !== undefined && !isRegion && !hasFlash && isCacheableRequest(ctx.request) ? entry.cache : undefined
    const cacheKey = cacheSpec !== undefined ? routeCacheKey(ctx.url) : undefined
    let inflight: PromiseWithResolvers<RouteCacheSingleflightResult | undefined> | undefined
    if (cacheSpec !== undefined && cacheKey !== undefined && deps.routeCache !== undefined) {
      // A gate may read a cookie, a header or the client address, none of which an anonymous background render carries: a gated route revalidates synchronously on the request that passed it.
      const cached = serveCachedHit(
        deps.routeCache,
        cacheKey,
        ctx.request,
        ctx.requestId,
        deps.compressCache,
        route.gated ? undefined : () => revalidateCompiledRoute(deps, route, ctx.url, ctx.params, cacheKey, cacheSpec, middlewares),
        error => deps.notifyError(error, ctx.request, 'route', ctx.requestId),
      )
      if (cached !== undefined)
        return cached
      const existing = deps.routeCache.getInflight(cacheKey)
      if (existing !== undefined) {
        const shared = await existing
        if (shared !== undefined)
          return deps.routeCache.respondSharedMiss(shared, ctx.request, ctx.requestId, deps.compressCache)
      }
      else {
        inflight = Promise.withResolvers<RouteCacheSingleflightResult | undefined>()
        markHandled(inflight.promise)
        deps.routeCache.trackInflight(cacheKey, inflight.promise, cacheSpec.tags)
      }
    }

    const render = cacheSpec !== undefined && cacheKey !== undefined && deps.routeCache !== undefined
      ? deps.routeCache.beginRender(cacheKey, cacheSpec.tags)
      : undefined
    try {
      const privateTracker = cacheSpec !== undefined ? trackPrivateReads(ctx) : undefined
      const loaded = await runCompiledRouteLoad(deps, route, privateTracker?.ctx ?? ctx, timing)
      if (loaded.kind === 'response')
        return loaded.response
      const pageProps: Record<string, unknown> = loaded.data !== undefined
        ? { params: ctx.params, locals: privateTracker?.locals ?? ctx.locals, url: ctx.url, data: loaded.data }
        : { params: ctx.params, locals: privateTracker?.locals ?? ctx.locals, url: ctx.url }

      if (isRegion)
        return renderRegionResponse(deps, route, ctx, pageProps, hasFlash)

      const rendered = await renderPageDocument(deps, route, loaded.data, pageProps, ctx, hasFlash, setIdleTimeout, timing, privateTracker)
      if (rendered.kind === 'stream')
        return rendered.response
      if (privateTracker?.didReadPrivate())
        return compressedHtmlResponse(rendered.html, rendered.status, withCacheControl(rendered.headers, 'private, no-store'), ctx.request, deps.compressCache)
      // A page that set its status answers it, and only a 200 is worth caching.
      if (cacheSpec !== undefined && cacheKey !== undefined && deps.routeCache !== undefined && !cookieStore.hasChanges && rendered.status === 200) {
        const cachedHeaders = withCacheControl(rendered.headers, cacheSpec.cacheControl)
        // A matching drop while this rendered may have changed what it read: answer with it, but keep it out of the cache.
        const stored = deps.routeCache.set(cacheKey, rendered.html, cachedHeaders, cacheSpec, undefined, render)
        inflight?.resolve({ storedKey: stored !== undefined ? cacheKey : undefined, html: rendered.html, headers: cachedHeaders })
        return deps.routeCache.respondMiss(stored, rendered.html, cachedHeaders, ctx.request, ctx.requestId, deps.compressCache)
      }
      return compressedHtmlResponse(rendered.html, rendered.status, rendered.headers, ctx.request, deps.compressCache)
    }
    catch (error) {
      inflight?.reject(error)
      throw error
    }
    finally {
      render?.finish()
      inflight?.resolve(undefined)
    }
  }
}
