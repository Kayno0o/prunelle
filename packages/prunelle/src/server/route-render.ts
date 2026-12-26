// Compiled page/layout/region document rendering with sync fast-path and RenderContext pooling.

import type { Html, HydrateStrategy } from '../jsx-runtime'
import type { RenderContext } from '../ssr/context'
import type { ResolvedDocumentHead } from './document'
import type { PhaseTiming } from './health'
import type { RequestContext } from './http'
import type { LoadedLayoutModule } from './page'
import type { PrunelleLocals } from './public'
import type { PrivateReadTracker } from './route-cache'
import type { CompiledRoute, CompiledRouteRendererDeps } from './route-table'
import { createRenderContext, hasRenderedRegions, runWithRenderContext, runWithSyncRenderContext } from '../ssr/context'
import { raw, renderDocument, ssrChild, ssrIsland } from '../ssr/index'
import { getActionError } from './action'
import { ACTION_ERROR_COOKIE } from './action-flash'
import { compressedHtmlStream, markCompressionHandled, mergeVaryValue } from './compress'
import { addedInlineStyleHashes, mergeStyleHashes, renderFromDynamicShell, resolveRenderedIslands, revivePreload } from './document'
import { markFlashedFields } from './field-errors'
import { endTimer, startTimer } from './health'
import { responseStatusOf } from './http'
import { pickPageIslandProps } from './page'
import { respondRegion, withRegionVary } from './region'
import { currentRequest, runInRequest } from './request-scope'
import { styleHashesOf } from './security'
import { matchedChildrenOnlyPrefix, needsPurityCheck, recordLayoutPurity, resolveLayoutKeys, routeParamsMetaTag, snapshotLayoutEffects, withSpaLayoutHeaders, wrapLayoutOutlet } from './spa-layouts'
import { STREAM_TAIL_MARK, streamDocument } from './stream'

declare const PRUNELLE_SERVER_ACTIONS: boolean | undefined

export type RenderedPageOutput =
  | { kind: 'stream', response: Response }
  | { kind: 'html', html: string, headers: Record<string, string>, status: number }

interface BodyResult {
  body: string
  skippedKey?: string | undefined
}

// Monomorphic page props with lazy `url` and `locals` so pages reading only `{ data }` or `{ params }` avoid `new URL()` and `locals` Proxy allocation.
const CompiledPageProps = class {
  readonly params: Record<string, string>
  readonly data: unknown
  private _ctx: RequestContext
  private _tracker: PrivateReadTracker | undefined

  constructor(ctx: RequestContext, tracker: PrivateReadTracker | undefined, data: unknown) {
    this.params = ctx.params
    this.data = data
    this._ctx = ctx
    this._tracker = tracker
  }

  get url(): URL {
    return this._ctx.url
  }

  get locals(): PrunelleLocals {
    return this._tracker !== undefined ? this._tracker.locals : this._ctx.locals
  }
}

// Monomorphic layout props avoiding object-literal `get cookies()` deopts and deferring `url`/`cookies`/`locals` until read.
const CompiledLayoutProps = class {
  readonly children: Html
  readonly params: Record<string, string>
  private _ctx: RequestContext

  constructor(children: Html, ctx: RequestContext) {
    this.children = children
    this.params = ctx.params
    this._ctx = ctx
  }

  get url(): URL {
    return this._ctx.url
  }

  get locals(): PrunelleLocals {
    return this._ctx.locals
  }

  get cookies(): RequestContext['cookies'] {
    return this._ctx.cookies
  }
}

export function makeCompiledPageProps(ctx: RequestContext, tracker: PrivateReadTracker | undefined, data: unknown): Record<string, unknown> {
  return new CompiledPageProps(ctx, tracker, data) as unknown as Record<string, unknown>
}

export function consumeActionFlash(html: string, ctx: RequestContext, hasFlash: boolean): string | Promise<string> {
  if (!hasFlash || (typeof PRUNELLE_SERVER_ACTIONS !== 'undefined' && !PRUNELLE_SERVER_ACTIONS))
    return html
  ctx.cookies.delete(ACTION_ERROR_COOKIE)
  return markFlashedFields(html, getActionError(ctx.locals))
}

async function finishLayoutsAsync(
  route: CompiledRoute,
  firstPending: Promise<unknown>,
  startIndex: number,
  skip: number,
  keys: readonly string[] | undefined,
  layoutFns: readonly LoadedLayoutModule['default'][] | undefined,
  ctx: RequestContext,
  rctx: RenderContext,
  firstPuritySnap: ReturnType<typeof snapshotLayoutEffects> | undefined,
): Promise<BodyResult> {
  const { layouts, layoutChildrenOnly } = route
  let inner = ssrChild((await firstPending) as Html)
  if (firstPuritySnap !== undefined && startIndex >= 0) {
    const fn = layoutFns !== undefined ? layoutFns[startIndex]! : (layouts[startIndex]!.__pruSyncDefault ?? layouts[startIndex]!.default)
    recordLayoutPurity(fn, rctx, firstPuritySnap)
  }
  const nextIndex = startIndex === -1 ? layouts.length - 1 : startIndex - 1
  for (let i = nextIndex; i >= skip; i--) {
    const layoutFn = layoutFns !== undefined ? layoutFns[i]! : (layouts[i]!.__pruSyncDefault ?? layouts[i]!.default)
    const childHtml = keys !== undefined ? wrapLayoutOutlet(keys[i]!, inner) : inner
    const puritySnap = keys !== undefined && needsPurityCheck(layoutFn, layoutChildrenOnly![i] === true) ? snapshotLayoutEffects(rctx) : undefined
    const wrapped = runWithRenderContext(rctx, () => layoutFn(new CompiledLayoutProps(raw(childHtml), ctx) as unknown as Parameters<typeof layoutFn>[0]))
    inner = ssrChild((wrapped instanceof Promise ? await wrapped : wrapped) as Html)
    if (puritySnap !== undefined)
      recordLayoutPurity(layoutFn, rctx, puritySnap)
  }
  if (skip > 0 && keys !== undefined)
    return { body: wrapLayoutOutlet(keys[skip - 1]!, inner), skippedKey: keys[skip - 1]! }
  return { body: inner }
}

function renderRouteBody(
  route: CompiledRoute,
  data: unknown,
  pageProps: Record<string, unknown>,
  ctx: RequestContext,
  rctx: RenderContext,
  canSkipLayouts: boolean,
): BodyResult | Promise<BodyResult> {
  const { entry, mod, layouts, layoutMetas, layoutChildrenOnly } = route
  const pageFn = mod.__pruSyncDefault ?? mod.default!
  const keys = layoutMetas !== undefined ? resolveLayoutKeys(layoutMetas, ctx.params) : undefined
  const layoutFns = keys !== undefined ? layouts.map(l => l.__pruSyncDefault ?? l.default) : undefined
  const skip = keys !== undefined && canSkipLayouts ? matchedChildrenOnlyPrefix(ctx.request, keys, layoutFns!, layoutChildrenOnly!) : 0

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
    if (rendered instanceof Promise)
      return finishLayoutsAsync(route, rendered, -1, skip, keys, layoutFns, ctx, rctx, undefined)
    inner = ssrChild(rendered as Html)
  }

  for (let i = layouts.length - 1; i >= skip; i--) {
    const layoutFn = layoutFns !== undefined ? layoutFns[i]! : (layouts[i]!.__pruSyncDefault ?? layouts[i]!.default)
    const childHtml = keys !== undefined ? wrapLayoutOutlet(keys[i]!, inner) : inner
    const puritySnap = keys !== undefined && needsPurityCheck(layoutFn, layoutChildrenOnly![i] === true) ? snapshotLayoutEffects(rctx) : undefined
    const wrapped = layoutFn(new CompiledLayoutProps(raw(childHtml), ctx) as unknown as Parameters<typeof layoutFn>[0])
    if (wrapped instanceof Promise)
      return finishLayoutsAsync(route, wrapped, i, skip, keys, layoutFns, ctx, rctx, puritySnap)
    inner = ssrChild(wrapped as Html)
    if (puritySnap !== undefined)
      recordLayoutPurity(layoutFn, rctx, puritySnap)
  }
  if (skip > 0 && keys !== undefined)
    return { body: wrapLayoutOutlet(keys[skip - 1]!, inner), skippedKey: keys[skip - 1]! }
  return { body: inner }
}

function runTrackedBody(
  route: CompiledRoute,
  data: unknown,
  pageProps: Record<string, unknown>,
  ctx: RequestContext,
  rctx: RenderContext,
  canSkipLayouts: boolean,
  privateTracker?: PrivateReadTracker,
): BodyResult | Promise<BodyResult> {
  const activeCtx = privateTracker?.ctx ?? ctx
  const prevScope = privateTracker !== undefined ? currentRequest() : undefined
  if (prevScope === undefined)
    return renderRouteBody(route, data, pageProps, activeCtx, rctx, canSkipLayouts)
  return runInRequest({ ctx: activeCtx, actions: prevScope.actions, memo: (prevScope.memo ??= new Map()) }, () => renderRouteBody(route, data, pageProps, activeCtx, rctx, canSkipLayouts))
}

function finalizeDocument(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  rctx: RenderContext,
  status: number,
  body: string,
  skippedKey: string | undefined,
  resolvedHead: ResolvedDocumentHead,
  renderStart: number,
  setIdleTimeout?: (seconds: number) => void,
  timing?: PhaseTiming,
  privateTracker?: PrivateReadTracker,
): RenderedPageOutput | Promise<RenderedPageOutput> {
  const { entry, doc } = route
  const hookCtx = privateTracker?.ctx ?? ctx
  // A route's `export const lang` names the language it is written in, so a plugin head hook such as i18n's cannot replace it.
  const pageLang = typeof route.mod.lang === 'string' ? route.mod.lang : undefined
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

  if (isStreamed)
    return finalizeStreamedDocument(deps, route, ctx, rctx, status, body, skippedKey, docHead, preloadChunks, hasIslands, hasRegions, needsIslandStyle, trustedStyleHashes, renderStart, setIdleTimeout, timing, hookCtx)

  const disableDirect = rctx.revives || renderedIslands.hasDeferred
  const docHtml = (disableDirect ? undefined : renderFromDynamicShell(route.dynamicShell, body, docHead.head, docHead.lang, docHead.htmlAttrs, hasIslands, preloadChunks))
    ?? renderDocument({ ...doc, ...(disableDirect ? { directIslands: false } : {}), body, head: docHead.head, lang: docHead.lang, htmlAttrs: docHead.htmlAttrs, preloadChunks, hasIslands, skipKeepScroll: entry.usesKeepScroll === false })
  if (deps.hasHtmlTransformers)
    return finishTransformedHtml(deps, docHtml, ctx, hookCtx, status, needsIslandStyle, trustedStyleHashes, hasRegions, skippedKey, renderStart, timing)
  endTimer(timing, 'render', renderStart)
  const headers = withSpaLayoutHeaders(withRegionVary(deps.htmlHeaders(needsIslandStyle, false, true, trustedStyleHashes), hasRegions), skippedKey)
  return { kind: 'html', html: docHtml, headers, status }
}

async function finishTransformedHtml(
  deps: CompiledRouteRendererDeps,
  docHtml: string,
  ctx: RequestContext,
  hookCtx: RequestContext,
  status: number,
  needsIslandStyle: boolean,
  trustedStyleHashes: readonly string[],
  hasRegions: boolean,
  skippedKey: string | undefined,
  renderStart: number,
  timing?: PhaseTiming,
): Promise<RenderedPageOutput> {
  const html = await deps.applyHtmlTransforms(docHtml, ctx.url, ctx.request, hookCtx)
  const finalStyleHashes = mergeStyleHashes(trustedStyleHashes, addedInlineStyleHashes(docHtml, html))
  endTimer(timing, 'render', renderStart)
  const headers = withSpaLayoutHeaders(withRegionVary(deps.htmlHeaders(needsIslandStyle, false, true, finalStyleHashes), hasRegions), skippedKey)
  return { kind: 'html', html, headers, status }
}

async function finalizeStreamedDocument(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  rctx: RenderContext,
  status: number,
  body: string,
  skippedKey: string | undefined,
  docHead: ResolvedDocumentHead,
  preloadChunks: string[],
  hasIslands: boolean,
  hasRegions: boolean,
  needsIslandStyle: boolean,
  trustedStyleHashes: readonly string[],
  renderStart: number,
  setIdleTimeout: ((seconds: number) => void) | undefined,
  timing: PhaseTiming | undefined,
  hookCtx: RequestContext,
): Promise<RenderedPageOutput> {
  const { doc } = route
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

function afterBody(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  rctx: RenderContext,
  status: number,
  renderedBody: BodyResult,
  hasFlash: boolean,
  renderStart: number,
  setIdleTimeout?: (seconds: number) => void,
  timing?: PhaseTiming,
  privateTracker?: PrivateReadTracker,
): RenderedPageOutput | Promise<RenderedPageOutput> {
  const flashed = consumeActionFlash(renderedBody.body, ctx, hasFlash)
  if (flashed instanceof Promise) {
    return flashed.then(body => afterFlash(deps, route, ctx, rctx, status, body, renderedBody.skippedKey, renderStart, setIdleTimeout, timing, privateTracker))
  }
  return afterFlash(deps, route, ctx, rctx, status, flashed, renderedBody.skippedKey, renderStart, setIdleTimeout, timing, privateTracker)
}

function afterFlash(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  ctx: RequestContext,
  rctx: RenderContext,
  status: number,
  body: string,
  skippedKey: string | undefined,
  renderStart: number,
  setIdleTimeout?: (seconds: number) => void,
  timing?: PhaseTiming,
  privateTracker?: PrivateReadTracker,
): RenderedPageOutput | Promise<RenderedPageOutput> {
  const hookCtx = privateTracker?.ctx ?? ctx
  const headOut = deps.resolveDocumentHead(rctx, route.doc.headTags as readonly string[] | undefined, deps.hasHeadHooks ? ctx.url : undefined, ctx.request, hookCtx, status)
  if (headOut instanceof Promise) {
    return headOut.then(resolvedHead => finalizeDocument(deps, route, ctx, rctx, status, body, skippedKey, resolvedHead, renderStart, setIdleTimeout, timing, privateTracker))
  }
  return finalizeDocument(deps, route, ctx, rctx, status, body, skippedKey, headOut, renderStart, setIdleTimeout, timing, privateTracker)
}

export function renderPageDocument(
  deps: CompiledRouteRendererDeps,
  route: CompiledRoute,
  data: unknown,
  pageProps: Record<string, unknown>,
  ctx: RequestContext,
  hasFlash: boolean,
  setIdleTimeout?: (seconds: number) => void,
  timing?: PhaseTiming,
  privateTracker?: PrivateReadTracker,
): RenderedPageOutput | Promise<RenderedPageOutput> {
  const renderStart = startTimer(timing)
  const status = responseStatusOf(ctx) ?? 200
  const consent = privateTracker !== undefined ? privateTracker.consent : deps.consent !== undefined ? ctx.consent : undefined
  const onCaught = (error: unknown): void => deps.notifyError(error, ctx.request, 'route', ctx.requestId)
  const canSkipLayouts = privateTracker === undefined && route.entry.cache === undefined

  const renderWith = (rctx: RenderContext): RenderedPageOutput | Promise<RenderedPageOutput> => {
    const bodyOut = runTrackedBody(route, data, pageProps, ctx, rctx, canSkipLayouts, privateTracker)
    if (bodyOut instanceof Promise)
      return bodyOut.then(renderedBody => afterBody(deps, route, ctx, rctx, status, renderedBody, hasFlash, renderStart, setIdleTimeout, timing, privateTracker))
    return afterBody(deps, route, ctx, rctx, status, bodyOut, hasFlash, renderStart, setIdleTimeout, timing, privateTracker)
  }

  if (route.allSync)
    return runWithSyncRenderContext(false, onCaught, renderWith, consent)

  const rctx = createRenderContext(undefined, undefined, consent, onCaught)
  return runWithRenderContext(rctx, () => renderWith(rctx))
}

export async function renderRegionResponse(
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
    rctx => deps.resolveDocumentHead(rctx, doc.headTags as readonly string[] | undefined, deps.hasHeadHooks ? ctx.url : undefined, ctx.request, ctx, responseStatusOf(ctx) ?? 200),
    deps.streamTimeout, error => deps.notifyError(error, ctx.request, 'route', ctx.requestId),
    regionTransform,
    doc.buildId,
  )
}
