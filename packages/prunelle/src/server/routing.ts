// Request pathname decoding, manifest prefix/ancestor middleware lookup, 405 helper, and fast static page handler.

import type { ActionManifestEntry, BuildManifest, RouteManifestEntry } from '../build/index'
import type { Html, HydrateStrategy } from '../jsx-runtime'
import type { DocumentOptions } from '../ssr/index'
import type { RenderContext } from '../ssr/context'
import type { ActionRegistry } from './action-registry'
import type { CompressionCache } from './compress'
import type { NormalizedConsentConfig } from './consent'
import type { CookieStore } from './cookies'
import type { HtmlHeaders } from './document'
import type { NotifyError } from './errors'
import type { PhaseTiming, RequestIdResolver } from './health'
import type { DeniedInfo, Middleware, RequestContext } from './http'
import type { PrunelleLocals } from './public'
import type { LoadedLayoutModule, LoadedMiddlewareModule, LoadedPageModule } from './page'
import type { ParamMatcherMap } from './param-matchers'
import type { RequestPath } from './request-path'
import type { TrustProxy } from './security'
import { createRenderContext, hasRenderedRegions, runWithRenderContext, runWithSyncRenderContext } from '../ssr/context'
import { raw, renderDocument, ssrChild, ssrIsland } from '../ssr/index'
import { withKeepScroll } from '../ssr/navigation'
import { compressedHtmlResponse, maybeCompressResponse, withVaryAcceptEncoding } from './compress'
import { headTagStyleHashes, mergeStyleHashes } from './document'
import { createTiming, endTimer, finishRenderTiming, formatServerTiming, resolveFallbackRequestId, startTimer } from './health'
import { acceptsHtml, getDeniedInfo, isNotFound, makeRequestContext } from './http'
import { pickPageIslandProps } from './page'
import { BUILTIN_PARAM_MATCHERS } from './param-matchers'
import { withRegionVary } from './region'
import { decodeRequestPath, pathPrefix } from './request-path'
import { Router } from './router'
import { styleHashesOf } from './security'

const MIDDLEWARE_BASENAME_RE = /(?:^|\/)_middleware\.js$/
const ROUTE_GROUP_RE = /^\([^/()]+\)$/
const OPTIONAL_PARAM_SEG_RE = /^\[\[([^\[\]]+)\]\]$/
const CATCH_ALL_SEG_RE = /^\[\.\.\.([^\[\]]+)\]$/
const PARAM_SEG_RE = /^\[([^\[\]]+)\]$/
const CATCH_ALL_BRACKET_RE = /\[\.\.\.([^\]]+)\]/g
const PARAM_BRACKET_RE = /\[([^\]]+)\]/g

export type FastHandler = (req: Request, remoteIp?: string, url?: URL, requestId?: string) => Response | Promise<Response>

/** Extracts the raw pathname from an absolute URL string without allocating a `URL` instance. */
export function fastPathname(urlStr: string): string {
  const schemeEnd = urlStr.indexOf('://')
  if (schemeEnd === -1)
    return new URL(urlStr).pathname
  const slashIdx = urlStr.indexOf('/', schemeEnd + 3)
  if (slashIdx === -1)
    return '/'
  const q = urlStr.indexOf('?', slashIdx)
  const h = urlStr.indexOf('#', slashIdx)
  const end = q === -1 ? h : h === -1 ? q : (q < h ? q : h)
  return end === -1 ? urlStr.slice(slashIdx) : urlStr.slice(slashIdx, end)
}


export function methodNotAllowed(allow: string): Response {
  return new Response('Method Not Allowed', allow ? { status: 405, headers: { allow } } : { status: 405 })
}

/** Encodes a static route/asset path for Bun.serve's `routes` table (which requires ASCII keys and treats `*` as a wildcard). */
export function toBunRouteKey(path: string): string | undefined {
  if (path.includes('*'))
    return undefined
  return path.split('/').map((seg) => {
    if (seg.includes('%')) {
      const decoded = decodeRequestPath(`/${seg}`)
      if (decoded?.staticPath !== undefined)
        return encodeURIComponent(decoded.staticPath.slice(1))
    }
    return encodeURIComponent(seg)
  }).join('/')
}

function dirnamePrefix(file: string): string {
  const slash = file.lastIndexOf('/')
  return slash === -1 ? '' : file.slice(0, slash + 1)
}

function convertDirSegment(seg: string): string {
  const opt = OPTIONAL_PARAM_SEG_RE.exec(seg)
  if (opt !== null)
    return `:${opt[1]}?`
  const catchAll = CATCH_ALL_SEG_RE.exec(seg)
  if (catchAll !== null)
    return `*${catchAll[1]}`
  const param = PARAM_SEG_RE.exec(seg)
  if (param !== null)
    return `:${param[1]}`
  return seg.replace(CATCH_ALL_BRACKET_RE, '*$1').replace(PARAM_BRACKET_RE, ':$1')
}

function dirToRoutePattern(relDir: string): string {
  if (relDir === '')
    return '/'
  const parts = relDir.split('/').filter(p => p !== '' && !ROUTE_GROUP_RE.test(p))
  if (parts.length === 0)
    return '/'
  return `/${parts.map(convertDirSegment).join('/')}`
}

/** Infers the compiled module prefix for files under `routesDir` (e.g. `'server/'` or `'server/src/routes/'`). */
export function inferRoutesServerPrefix(manifest: BuildManifest): string {
  const rootSpecial = manifest.rootLayoutFile ?? manifest.errorFile ?? manifest.notFoundFile
  if (rootSpecial !== undefined)
    return dirnamePrefix(rootSpecial)

  for (const route of manifest.routes) {
    const fileParts = route.file.split('/')
    const pathSegs = route.path === '/' ? [] : route.path.replace(/^\/|\/$/g, '').split('/')
    const isIndex = fileParts[fileParts.length - 1] === 'index.js'
    let remaining = pathSegs.length + (isIndex ? 1 : 0)
    let idx = fileParts.length
    while (idx > 0 && remaining > 0) {
      idx--
      if (!ROUTE_GROUP_RE.test(fileParts[idx]!))
        remaining--
    }
    while (idx > 0 && ROUTE_GROUP_RE.test(fileParts[idx - 1]!))
      idx--
    if (remaining === 0) {
      const prefixParts = fileParts.slice(0, idx)
      return prefixParts.length === 0 ? '' : `${prefixParts.join('/')}/`
    }
  }

  for (const entry of manifest.actions) {
    if (entry.file.startsWith('server/src/routes/'))
      return 'server/src/routes/'
  }
  return 'server/'
}

/** Derives an action's route directory prefix (e.g. `'/admin'`) when declared under `routesDir`. */
export function actionRoutePrefix(
  entry: ActionManifestEntry,
  routesPrefix: string,
  routePathByFile: ReadonlyMap<string, string>,
): string | undefined {
  const exactRoutePath = routePathByFile.get(entry.file)
  if (exactRoutePath !== undefined)
    return exactRoutePath
  if (!entry.file.startsWith(routesPrefix))
    return undefined
  const rel = entry.file.slice(routesPrefix.length)
  const slash = rel.lastIndexOf('/')
  const relDir = slash === -1 ? '' : rel.slice(0, slash)
  return dirToRoutePattern(relDir)
}

export interface AncestorMiddlewareMatch {
  middlewares: Middleware[]
  params: Record<string, string>
}

/** Builds a lookup returning the outermost-to-innermost `_middleware.ts` chain for any unmatched pathname. */
export function createAncestorMiddlewareLookup(
  manifest: BuildManifest,
  modules: Record<string, unknown>,
  routesPrefix: string,
  paramMatchers: ParamMatcherMap = BUILTIN_PARAM_MATCHERS,
): (path: RequestPath) => AncestorMiddlewareMatch | undefined {
  const byPattern = new Map<string, Middleware[]>()
  const seenModules = new Set<string>()

  const addMiddlewareModule = (modKey: string): void => {
    if (seenModules.has(modKey))
      return
    seenModules.add(modKey)
    if (!modKey.startsWith(routesPrefix) || !MIDDLEWARE_BASENAME_RE.test(modKey))
      return
    const mod = modules[modKey] as LoadedMiddlewareModule | undefined
    if (typeof mod?.default !== 'function')
      return
    const rel = modKey.slice(routesPrefix.length)
    const relDir = rel.replace(MIDDLEWARE_BASENAME_RE, '')
    // A `(group)` middleware only applies to routes/actions inside that group, never to unrelated unmatched URLs.
    if (relDir !== '' && relDir.split('/').some(p => ROUTE_GROUP_RE.test(p)))
      return
    const pattern = dirToRoutePattern(relDir)
    let list = byPattern.get(pattern)
    if (list === undefined) {
      list = []
      byPattern.set(pattern, list)
    }
    list.push(mod.default)
  }

  for (const route of manifest.routes) {
    for (const mwKey of route.middlewares)
      addMiddlewareModule(mwKey)
  }
  for (const act of manifest.actions) {
    for (const mwKey of act.middlewares)
      addMiddlewareModule(mwKey)
  }
  for (const modKey of Object.keys(modules)) {
    if (modKey.startsWith(routesPrefix) && MIDDLEWARE_BASENAME_RE.test(modKey))
      addMiddlewareModule(modKey)
  }

  if (byPattern.size === 0)
    return () => undefined

  const dirRouter = new Router<Middleware[]>(paramMatchers)
  for (const [pattern, list] of byPattern)
    dirRouter.add(pattern, list)

  return (path: RequestPath): AncestorMiddlewareMatch | undefined => {
    const middlewares: Middleware[] = []
    const params: Record<string, string> = {}

    for (let i = 0; i <= path.segments.length; i++) {
      const matched = dirRouter.match(pathPrefix(path, i))
      if (matched !== undefined) {
        for (const mw of matched.data)
          middlewares.push(mw)
        Object.assign(params, matched.params)
      }
    }

    return middlewares.length > 0 ? { middlewares, params } : undefined
  }
}

export interface FastStaticPageOptions {
  entry: RouteManifestEntry
  mod: LoadedPageModule
  layouts: LoadedLayoutModule[]
  doc: DocumentOptions
  /** The prop revivers, preloaded by the responses whose island props need them. */
  reviveScript: string | undefined
  hasIslands: boolean
  hasLoad: boolean
  trustProxy: TrustProxy
  consent?: NormalizedConsentConfig | undefined
  htmlHeaders: HtmlHeaders
  compressCache: CompressionCache | undefined
  actions: ActionRegistry
  buildNotFoundResponse: (url?: URL, req?: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  renderError: (error: unknown, cookieStore: CookieStore | undefined, url: URL, request: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>
  renderDenied?: ((denied: DeniedInfo, url: URL, req: Request, ctx?: RequestContext, routeFile?: string) => Promise<Response>) | undefined
  notifyError: NotifyError
  finish: (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
  withHsts: (res: Response, request: Request) => Response
  dev?: boolean | undefined
  resolveRequestId?: RequestIdResolver | undefined
  httpsSite?: boolean | undefined
}

function buildFastDocShell(doc: DocumentOptions, eagerChunks: string[], reviveScript: string | undefined, hasIslands: boolean): { docPrefix: string, revivingPrefix: string, docSuffix: string } {
  const shellAround = (preloadChunks: string[]): [string, string] => {
    const shell = renderDocument({ ...doc, body: '\0', preloadChunks, hasIslands })
    const splitAt = shell.indexOf('\0')
    return [shell.slice(0, splitAt), shell.slice(splitAt + 1)]
  }
  const [docPrefix, docSuffix] = shellAround(eagerChunks)
  const revivingPrefix = reviveScript === undefined ? docPrefix : shellAround([...eagerChunks, reviveScript])[0]
  return { docPrefix, revivingPrefix, docSuffix }
}

interface FastHtmlResponderConfig {
  docPrefix: string
  revivingPrefix: string
  docSuffix: string
  headStyleHashes: readonly string[]
  needsIslandStyle: boolean
  baseVaryHeaders: Record<string, string>
  varyPremerged: boolean
  skipKeepScroll: boolean
  hasLoad: boolean
  htmlHeaders: HtmlHeaders
  compressCache: CompressionCache | undefined
  finish: FastStaticPageOptions['finish']
  withHsts: FastStaticPageOptions['withHsts']
}

function createFastHtmlResponder(cfg: FastHtmlResponderConfig) {
  const { docPrefix, revivingPrefix, docSuffix, headStyleHashes, needsIslandStyle, baseVaryHeaders, varyPremerged, skipKeepScroll, hasLoad, htmlHeaders, compressCache, finish, withHsts } = cfg
  const prebuiltHeaders = {
    raw: new Headers(baseVaryHeaders),
    gzip: new Headers({ ...baseVaryHeaders, 'content-encoding': 'gzip' }),
    zstd: new Headers({ ...baseVaryHeaders, 'content-encoding': 'zstd' }),
  }
  return (body: string, request: Request, rctx: RenderContext, reqId: string, cookieStore?: CookieStore, timing?: PhaseTiming): Response => {
    const prefix = rctx.revives ? revivingPrefix : docPrefix
    const html = skipKeepScroll ? prefix + body + docSuffix : withKeepScroll(prefix, body, docSuffix)
    const hasInlineStyles = rctx.inlineStyles !== undefined
    const hasRegions = hasRenderedRegions(rctx)
    const st = timing !== undefined ? finishRenderTiming(timing) : undefined
    let res: Response
    if (!hasInlineStyles && !hasRegions) {
      res = compressedHtmlResponse(html, 200, baseVaryHeaders, request, compressCache, !hasLoad, {
        varyPremerged,
        skipMarkHandled: true,
        prebuiltHeaders,
        requestId: reqId,
        serverTiming: st,
      })
    }
    else {
      const styleHashes = hasInlineStyles ? mergeStyleHashes(headStyleHashes, styleHashesOf(rctx.inlineStyles)) : headStyleHashes
      const headers = hasRegions ? withRegionVary(htmlHeaders(needsIslandStyle, false, true, styleHashes), true) : htmlHeaders(needsIslandStyle, false, true, styleHashes)
      res = compressedHtmlResponse(html, 200, headers, request, compressCache, !hasLoad, {
        skipMarkHandled: true,
        requestId: reqId,
        serverTiming: st,
      })
    }
    return cookieStore?.hasChanges ? finish(res, request, cookieStore, reqId, st) : withHsts(res, request)
  }
}

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})
const EMPTY_PAGE_PROPS: Record<string, unknown> = Object.freeze({})
const isAsyncFn = (fn: unknown): boolean => typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction'

function createLayoutWrapper(
  layouts: readonly LoadedLayoutModule[],
  respondHtml: ReturnType<typeof createFastHtmlResponder>,
  fail: (error: unknown, request: Request, url: URL, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, remoteIp?: string) => Promise<Response>,
) {
  const layoutFns = layouts.map(l => l.__pruSyncDefault ?? l.default)
  const singleLayout = layoutFns.length === 1 ? layoutFns[0]! : undefined
  const layoutProps = (inner: string, getUrl: () => URL, locals: PrunelleLocals) => ({
    children: raw(inner),
    get url() { return getUrl() },
    params: EMPTY_PARAMS,
    locals,
  })
  const finishSingleLayout = async (wrapped: Promise<Html | string>, request: Request, getUrl: () => URL, rctx: RenderContext, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, timing?: PhaseTiming): Promise<Response> => {
    try {
      return respondHtml(ssrChild(await wrapped as Html), request, rctx, reqId, cookieStore, timing)
    }
    catch (error) {
      return fail(error, request, getUrl(), reqId, cookieStore, ctx)
    }
  }
  return (inner: string, request: Request, getUrl: () => URL, locals: PrunelleLocals, rctx: RenderContext, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, timing?: PhaseTiming): Response | Promise<Response> => {
    if (layoutFns.length === 0)
      return respondHtml(inner, request, rctx, reqId, cookieStore, timing)
    if (singleLayout !== undefined) {
      const wrapped = singleLayout(layoutProps(inner, getUrl, locals))
      if (wrapped instanceof Promise)
        return finishSingleLayout(wrapped, request, getUrl, rctx, reqId, cookieStore, ctx, timing)
      return respondHtml(ssrChild(wrapped as Html), request, rctx, reqId, cookieStore, timing)
    }
    return (async () => {
      try {
        let cur = inner
        for (let i = layoutFns.length - 1; i >= 0; i--)
          cur = ssrChild(await layoutFns[i]!(layoutProps(cur, getUrl, locals)) as Html)
        return respondHtml(cur, request, rctx, reqId, cookieStore, timing)
      }
      catch (error) {
        return fail(error, request, getUrl(), reqId, cookieStore, ctx)
      }
    })()
  }
}

const EMPTY_LOCALS: PrunelleLocals = Object.freeze({})

function createSyncScopeRunner(
  notifyError: NotifyError,
  render: (request: Request, getUrl: () => URL, locals: PrunelleLocals, rctx: RenderContext, reqId: string, timing?: PhaseTiming) => Response | Promise<Response>,
  fail: (error: unknown, request: Request, url: URL, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, remoteIp?: string) => Promise<Response>,
  needsLocals: boolean,
) {
  let syncReq: Request | undefined
  let syncReqId: string | undefined
  const syncOnCaught = (error: unknown): void => {
    notifyError(error, syncReq!, 'route', syncReqId)
  }
  return (request: Request, remoteIp: string | undefined, getUrl: () => URL, reqId: string, timing?: PhaseTiming): Response | Promise<Response> => {
    const locals: PrunelleLocals = needsLocals ? {} : EMPTY_LOCALS
    const prevReq = syncReq
    const prevReqId = syncReqId
    syncReq = request
    syncReqId = reqId
    try {
      return runWithSyncRenderContext(true, syncOnCaught, (rctx) => {
        const out = render(request, getUrl, locals, rctx, reqId, timing)
        if (out instanceof Promise)
          rctx.onCaught = error => notifyError(error, request, 'route', reqId)
        return out
      })
    }
    catch (error) {
      return fail(error, request, getUrl(), reqId, undefined, undefined, remoteIp)
    }
    finally {
      syncReq = prevReq
      syncReqId = prevReqId
    }
  }
}

/** Builds the zero-overhead static-path page handler, keeping `actions.run()` active through load, render, and 404 fallback. */
export function createFastStaticPageHandler(options: FastStaticPageOptions): FastHandler {
  const { entry, mod, layouts, doc, reviveScript, hasIslands, hasLoad, trustProxy, consent, htmlHeaders, compressCache, actions, buildNotFoundResponse, renderError, renderDenied, notifyError, finish, withHsts } = options
  const isDev = options.dev === true
  const pageFn = mod.__pruSyncDefault ?? mod.default!
  const pageTakesNoArgs = pageFn.length === 0 && !entry.isIsland
  const allSync = !isAsyncFn(pageFn) && layouts.every(l => !isAsyncFn(l.__pruSyncDefault ?? l.default))
  const getRequestId: RequestIdResolver = options.resolveRequestId ?? (req => resolveFallbackRequestId(req, trustProxy))
  const { docPrefix, revivingPrefix, docSuffix } = buildFastDocShell(doc, entry.eagerIslandChunks ?? entry.islandChunks, reviveScript, hasIslands)
  const headStyleHashes = headTagStyleHashes(doc.headTags)
  const needsIslandStyle = hasIslands || (doc.regionScript !== undefined && doc.runtimeScript !== undefined)
  const baseHeaders = htmlHeaders(needsIslandStyle, false, true, headStyleHashes)
  const baseVaryHeaders = compressCache !== undefined ? withVaryAcceptEncoding(baseHeaders) : baseHeaders
  const skipRequestScope = !hasLoad && consent === undefined && entry.usesRequestScope === false
  const hasHeadHandler = typeof mod.HEAD === 'function'

  const fail = (error: unknown, request: Request, url: URL, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, remoteIp?: string): Promise<Response> => {
    notifyError(error, request, 'route', reqId)
    if (ctx === undefined) {
      const built = makeRequestContext(request, {}, { trustProxy, httpsSite: options.httpsSite, remoteIp, url, consent, requestId: reqId })
      return renderError(error, built.cookieStore, url, request, built.ctx, entry.file)
    }
    return renderError(error, cookieStore, url, request, ctx, entry.file)
  }
  const respondHtml = createFastHtmlResponder({
    docPrefix, revivingPrefix, docSuffix, headStyleHashes, needsIslandStyle, baseVaryHeaders,
    varyPremerged: compressCache !== undefined, skipKeepScroll: entry.usesKeepScroll === false,
    hasLoad, htmlHeaders, compressCache, finish, withHsts,
  })
  const wrapLayouts = createLayoutWrapper(layouts, respondHtml, fail)

  const finishAsyncRender = async (rendered: Promise<Html | string>, request: Request, getUrl: () => URL, locals: PrunelleLocals, rctx: RenderContext, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, timing?: PhaseTiming): Promise<Response> => {
    try {
      const resolved = await rendered
      return await runWithRenderContext(rctx, () => wrapLayouts(ssrChild(resolved as Html), request, getUrl, locals, rctx, reqId, cookieStore, ctx, timing))
    }
    catch (error) {
      return fail(error, request, getUrl(), reqId, cookieStore, ctx)
    }
  }

  const renderPage = (data: unknown, request: Request, getUrl: () => URL, locals: PrunelleLocals, rctx: RenderContext, reqId: string, cookieStore?: CookieStore, ctx?: RequestContext, timing?: PhaseTiming): Response | Promise<Response> => {
    if (timing !== undefined)
      timing.render = performance.now()
    const pageProps: Record<string, unknown> = pageTakesNoArgs
      ? EMPTY_PAGE_PROPS
      : data !== undefined
        ? { params: EMPTY_PARAMS, locals, get url() { return getUrl() }, data }
        : { params: EMPTY_PARAMS, locals, get url() { return getUrl() } }
    if (entry.isIsland && entry.islandChunk !== undefined) {
      return wrapLayouts(ssrIsland(
        entry.islandChunk,
        () => ssrChild(pageFn(pageProps) as Html),
        pickPageIslandProps(data, entry, mod),
        entry.islandHydrate as HydrateStrategy | undefined,
        true,
        mod.default!.name,
      ), request, getUrl, locals, rctx, reqId, cookieStore, ctx, timing)
    }
    const rendered = pageFn(pageProps)
    if (rendered instanceof Promise)
      return finishAsyncRender(rendered, request, getUrl, locals, rctx, reqId, cookieStore, ctx, timing)
    return wrapLayouts(ssrChild(rendered as Html), request, getUrl, locals, rctx, reqId, cookieStore, ctx, timing)
  }

  const runSyncFast = allSync
    ? createSyncScopeRunner(notifyError, (req, getUrl, locals, rctx, reqId, timing) => renderPage(undefined, req, getUrl, locals, rctx, reqId, undefined, undefined, timing), fail, !pageTakesNoArgs || layouts.length > 0)
    : undefined

  return (request, remoteIp, initialUrl, requestId?: string) => {
    const reqId = requestId ?? getRequestId(request)
    const timing = createTiming(isDev, request)
    let parsedUrl = initialUrl
    const getUrl = (): URL => (parsedUrl ??= new URL(request.url))
    if (skipRequestScope && !(hasHeadHandler && request.method === 'HEAD')) {
      if (runSyncFast !== undefined)
        return runSyncFast(request, remoteIp, getUrl, reqId, timing)
      const locals: PrunelleLocals = {}
      const rctx = createRenderContext(undefined, undefined, undefined, error => notifyError(error, request, 'route', reqId), true)
      try {
        return runWithRenderContext(rctx, () => renderPage(undefined, request, getUrl, locals, rctx, reqId, undefined, undefined, timing))
      }
      catch (error) {
        return fail(error, request, getUrl(), reqId, undefined, undefined, remoteIp)
      }
    }
    const url = getUrl()
    const { ctx, cookieStore } = makeRequestContext(request, {}, { trustProxy, httpsSite: options.httpsSite, remoteIp, url, consent, requestId: reqId })
    if (hasHeadHandler && request.method === 'HEAD') {
      return actions.run(ctx, async () => {
        try {
          return finish(await mod.HEAD!(ctx), request, cookieStore, reqId, formatServerTiming(timing))
        }
        catch (error) {
          return fail(error, request, url, reqId, cookieStore, ctx)
        }
      })
    }
    const rctx = createRenderContext(undefined, undefined, consent !== undefined ? ctx.consent : undefined, error => notifyError(error, request, 'route', reqId), true)
    try {
      if (!hasLoad)
        return actions.run(ctx, () => runWithRenderContext(rctx, () => renderPage(undefined, request, getUrl, ctx.locals, rctx, reqId, cookieStore, ctx, timing)))

      return actions.run(ctx, async () => {
        let loaded: unknown
        const loadStart = startTimer(timing)
        try {
          loaded = await mod.load!(ctx)
        }
        catch (error) {
          if (isNotFound(error))
            return finish(await maybeCompressResponse(await buildNotFoundResponse(url, request, ctx, entry.file), request, compressCache), request, cookieStore, reqId, formatServerTiming(timing))
          return fail(error, request, url, reqId, cookieStore, ctx)
        }
        endTimer(timing, 'load', loadStart)
        if (isNotFound(loaded))
          return finish(await maybeCompressResponse(await buildNotFoundResponse(url, request, ctx, entry.file), request, compressCache), request, cookieStore, reqId, formatServerTiming(timing))
        if (loaded instanceof Response) {
          const denied = getDeniedInfo(loaded)
          const out = denied !== undefined && renderDenied !== undefined && acceptsHtml(request)
            ? await renderDenied(denied, url, request, ctx, entry.file)
            : loaded
          return finish(await maybeCompressResponse(out, request, compressCache), request, cookieStore, reqId, formatServerTiming(timing))
        }
        try {
          return await runWithRenderContext(rctx, () => renderPage(loaded, request, getUrl, ctx.locals, rctx, reqId, cookieStore, ctx, timing))
        }
        catch (error) {
          return fail(error, request, url, reqId, cookieStore, ctx)
        }
      })
    }
    catch (error) {
      return fail(error, request, url, reqId, cookieStore, ctx)
    }
  }
}
