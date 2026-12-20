// Errors and status pages: `onError` hooks, nested `_404`/`_error`/`_401`/`_403`/`_429`/`_503` lookup, and HTML `ctx.deny()` rendering.

import type { BuildManifest, StatusPageKind, StatusPageManifestEntry } from '../build/index'
import type { Html } from '../jsx-runtime'
import type { PrunellePlugin, ServerErrorInfo } from '../plugins/index'
import type { DocumentOptions } from '../ssr/index'
import type { Cookies } from './cookies'
import { CookieStore } from './cookies'
import type { DocumentHooks, HtmlHeaders } from './document'
import type { DeniedInfo, RequestContext } from './http'
import type { ParamMatcherMap } from './param-matchers'
import { createRenderContext, runWithRenderContext } from '../ssr/context'
import { raw, renderDocument, ssrChild } from '../ssr/index'
import { bodyRefusal, BodyTooLargeError } from './body-cap'
import { cancelQuietly } from './discard'
import { addedInlineStyleHashes, headTagStyleHashes, mergeStyleHashes, resolveRenderedIslands, revivePreload } from './document'
import { devErrorPage, devErrorText, devErrorView } from './dev-error'

declare const PRUNELLE_STANDALONE: boolean | undefined
import { acceptsHtml, wantsJson } from './http'
import { errorJsonLine } from './request-log'
import { hasPublicFavicon } from './page'
import { BUILTIN_PARAM_MATCHERS } from './param-matchers'
import { decodeRequestPath, pathPrefix } from './request-path'
import { Router } from './router'
import { styleHashesOf } from './security'

export type NotifyError = (error: unknown, request: Request, source: ServerErrorInfo['source'], requestId?: string) => void

const describeNonError = (error: unknown): string => error instanceof Response
  ? `prunelle: a Response (HTTP ${error.status}) was thrown instead of returned; return it from load() or the route handler instead.`
  : String(error)

/** The text of an error a dev response shows: its stack, which starts with its message. */
export const errorDetail = (error: unknown): string => error instanceof Error ? error.stack ?? error.message : describeNonError(error)

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : describeNonError(error)

const escapeHtml = Bun.escapeHTML

const STATUS_KINDS = new Set<string>(['401', '403', '404', '429', '503'])

/** What a dev server answers with an unhandled error: as JSON with its whole stack when the request wants it, else the dev error page a build error gets too, or its text for a client that takes no HTML. */
export function devErrorResponse(error: unknown, request: Request): Response {
  if (wantsJson(request)) {
    if (request.method === 'HEAD')
      return new Response(null, { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } })
    return Response.json({ ok: false, status: 500, error: errorMessage(error), stack: errorDetail(error) }, { status: 500 })
  }
  const view = devErrorView(errorDetail(error))
  if (acceptsHtml(request) && request.method !== 'HEAD')
    return devErrorPage(view, `Error in ${request.method} ${new URL(request.url).pathname}`)
  return new Response(request.method === 'HEAD' ? null : devErrorText(view), { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

/** An unhandled error as dev prints it, followed by its causes and, for an AggregateError, the errors it holds, each folded the same way. */
function devErrorLog(error: unknown, depth = 0): string {
  const out = [devErrorText(devErrorView(errorDetail(error)))]
  if (depth >= 4 || !(error instanceof Error))
    return out[0]!
  if (error.cause !== undefined)
    out.push(`Caused by: ${devErrorLog(error.cause, depth + 1)}`)
  if (error instanceof AggregateError) {
    for (const inner of error.errors)
      out.push(`Holds: ${devErrorLog(inner, depth + 1)}`)
  }
  return out.join('\n')
}

export interface ErrorNotifierOptions {
  /** With no `onError` hook to hear an unhandled error, `console.error` does (unless a `sink` captures it outside dev, as `testApp` and prerender do). */
  dev?: boolean | undefined
  /** Hears every unhandled error, hooks or not: how `testApp().errors` fills. */
  sink?: ((info: ServerErrorInfo) => void) | undefined
  /** `log.format`: `'json'` prints that error as one JSON line. */
  format?: 'text' | 'json' | undefined
}

export function createErrorNotifier(onError: ((info: ServerErrorInfo) => void) | undefined, plugins: readonly PrunellePlugin[], options: ErrorNotifierOptions = {}): NotifyError {
  const errorHooks: { owner: string, hook: (info: ServerErrorInfo) => void }[] = []
  if (onError !== undefined)
    errorHooks.push({ owner: 'prunelle.config.ts', hook: onError })
  for (const p of plugins) {
    if (p.onError !== undefined)
      errorHooks.push({ owner: p.name, hook: p.onError })
  }
  return (error, request, source, requestId) => {
    const normalized = error instanceof Response
      ? (void cancelQuietly(error.body), new Error(describeNonError(error)))
      : error
    const info: ServerErrorInfo = requestId !== undefined ? { error: normalized, request, source, requestId } : { error: normalized, request, source }
    options.sink?.(info)
    if (errorHooks.length === 0 && (options.dev === true || options.sink === undefined)) {
      const idSuffix = requestId !== undefined ? ` [${requestId}]` : ''
      if (options.format === 'json')
        console.error(errorJsonLine(normalized, request, source, requestId))
      else if (options.dev === true && (typeof PRUNELLE_STANDALONE === 'undefined' || !PRUNELLE_STANDALONE))
        console.error(`prunelle: unhandled error in ${source} ${request.method} ${new URL(request.url).pathname}${idSuffix}\n${devErrorLog(normalized)}`)
      else
        console.error(`prunelle: unhandled error in ${source} ${request.method} ${new URL(request.url).pathname}${idSuffix}`, normalized)
    }
    for (const { owner, hook } of errorHooks) {
      try {
        hook(info)
      }
      catch (hookError) {
        console.error(`prunelle: the onError hook of ${owner} threw; the other hooks still run.`, hookError)
      }
    }
  }
}

interface LayoutModule {
  default: (props: { children: Html, url?: URL, params?: Record<string, string>, locals?: object, cookies?: Cookies }) => Html | string | Promise<Html | string>
}

interface StatusPageModule {
  default?: (props: Record<string, unknown>) => Html | string | Promise<Html | string>
}

interface CompiledStatusPage {
  entry: StatusPageManifestEntry
  render: (props: Record<string, unknown>) => Html | string | Promise<Html | string>
  layouts: LayoutModule[]
  doc: DocumentOptions
}

interface StatusPageHit {
  page: CompiledStatusPage
  params?: Record<string, string>
}

interface StatusPageLookup {
  findAll: (kind: StatusPageKind, url?: URL, routeFile?: string) => StatusPageHit[]
}

function dirnamePrefix(file: string): string {
  const slash = file.lastIndexOf('/')
  return slash === -1 ? '' : file.slice(0, slash + 1)
}

function parentDirPrefix(dir: string): string | undefined {
  if (dir === '')
    return undefined
  const trimmed = dir.endsWith('/') ? dir.slice(0, -1) : dir
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? '' : trimmed.slice(0, slash + 1)
}

function legacyStatusEntries(manifest: BuildManifest, routesPrefix: string): StatusPageManifestEntry[] {
  const layouts = manifest.rootLayoutFile !== undefined ? [manifest.rootLayoutFile] : []
  const styles = manifest.globalStyles ?? manifest.styles
  const entries: StatusPageManifestEntry[] = []
  if (manifest.errorFile !== undefined)
    entries.push({ kind: 'error', dirPattern: '/', dirPrefix: routesPrefix, file: manifest.errorFile, layouts, styles, islandChunks: [] })
  if (manifest.notFoundFile !== undefined)
    entries.push({ kind: '404', dirPattern: '/', dirPrefix: routesPrefix, file: manifest.notFoundFile, layouts, styles, islandChunks: [] })
  return entries
}

function buildStatusPageLookup(
  manifest: BuildManifest,
  modules: Record<string, unknown>,
  baseDoc: DocumentOptions,
  routesPrefix: string,
  paramMatchers: ParamMatcherMap,
): StatusPageLookup {
  const rawEntries = manifest.statusPages ?? legacyStatusEntries(manifest, routesPrefix)
  const byDirPrefix = new Map<StatusPageKind, Map<string, CompiledStatusPage>>()
  const byUrlRouter = new Map<StatusPageKind, Router<CompiledStatusPage>>()
  const groupCandidates = new Map<StatusPageKind, Map<string, CompiledStatusPage[]>>()

  for (const entry of rawEntries) {
    const mod = modules[entry.file] as StatusPageModule | undefined
    if (typeof mod?.default !== 'function')
      continue
    const layouts = entry.layouts
      .map(key => modules[key] as LayoutModule | undefined)
      .filter((l): l is LayoutModule => typeof l?.default === 'function')
    const compiled: CompiledStatusPage = {
      entry,
      render: mod.default,
      layouts,
      doc: { ...baseDoc, styles: entry.styles },
    }
    let dirMap = byDirPrefix.get(entry.kind)
    if (dirMap === undefined) {
      dirMap = new Map()
      byDirPrefix.set(entry.kind, dirMap)
    }
    dirMap.set(entry.dirPrefix, compiled)

    if (entry.inGroup === true) {
      let byPattern = groupCandidates.get(entry.kind)
      if (byPattern === undefined) {
        byPattern = new Map()
        groupCandidates.set(entry.kind, byPattern)
      }
      const list = byPattern.get(entry.dirPattern) ?? []
      list.push(compiled)
      byPattern.set(entry.dirPattern, list)
    }
    else {
      let router = byUrlRouter.get(entry.kind)
      if (router === undefined) {
        router = new Router<CompiledStatusPage>(paramMatchers)
        byUrlRouter.set(entry.kind, router)
      }
      router.add(entry.dirPattern, compiled)
    }
  }

  const groupUrlRouter = new Map<StatusPageKind, Router<CompiledStatusPage>>()
  for (const [kind, byPattern] of groupCandidates) {
    const router = new Router<CompiledStatusPage>(paramMatchers)
    let added = false
    for (const [pattern, list] of byPattern) {
      if (list.length === 1) {
        router.add(pattern, list[0]!)
        added = true
      }
    }
    if (added)
      groupUrlRouter.set(kind, router)
  }

  return {
    findAll(kind, url, routeFile) {
      const out: StatusPageHit[] = []
      const seen = new Set<CompiledStatusPage>()
      const push = (page: CompiledStatusPage, params?: Record<string, string>) => {
        if (seen.has(page))
          return
        seen.add(page)
        out.push(params !== undefined ? { page, params } : { page })
      }

      if (routeFile !== undefined) {
        const dirMap = byDirPrefix.get(kind)
        if (dirMap !== undefined) {
          let dir: string | undefined = dirnamePrefix(routeFile)
          while (dir !== undefined) {
            const hit = dirMap.get(dir)
            if (hit !== undefined)
              push(hit)
            if (dir === routesPrefix || !dir.startsWith(routesPrefix))
              break
            dir = parentDirPrefix(dir)
          }
          const rootHit = dirMap.get(routesPrefix)
          if (rootHit !== undefined)
            push(rootHit)
        }
        return out
      }

      const decoded = decodeRequestPath(url?.pathname ?? '/')
      if (decoded === undefined)
        return out
      const urlRouter = byUrlRouter.get(kind)
      if (urlRouter !== undefined) {
        for (let i = decoded.segments.length; i >= 0; i--) {
          const matched = urlRouter.match(pathPrefix(decoded, i))
          if (matched !== undefined)
            push(matched.data, matched.params)
        }
      }
      const fallbackGroup = groupUrlRouter.get(kind)
      if (fallbackGroup !== undefined) {
        for (let i = decoded.segments.length; i >= 0; i--) {
          const matched = fallbackGroup.match(pathPrefix(decoded, i))
          if (matched !== undefined)
            push(matched.data, matched.params)
        }
      }
      return out
    },
  }
}

function minimalStatusHtml(status: number, message: string, lang: string): string {
  const safeLang = escapeHtml(lang)
  const safeMsg = escapeHtml(message)
  return `<!DOCTYPE html><html lang="${safeLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${status}</title></head><body><main><h1>${status}</h1><p>${safeMsg}</p></main></body></html>`
}

export interface FallbackPagesOptions {
  manifest: BuildManifest
  modules: Record<string, unknown>
  routesPrefix?: string | undefined
  paramMatchers?: ParamMatcherMap | undefined
  lang: string
  alwaysLoadRuntime: boolean
  navigation?: string | undefined
  hasFavicon?: boolean | undefined
  dev: boolean
  document: DocumentHooks
  htmlHeaders: HtmlHeaders
  notifyError: NotifyError
  finish: (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
}

async function wrapStatusLayouts(
  layouts: readonly LayoutModule[],
  inner: string,
  url: URL,
  params: Record<string, string>,
  locals: object,
  ctx: RequestContext | undefined,
  req: Request | undefined,
): Promise<string> {
  let wrapped = inner
  let jar = ctx?.cookies
  const cookiesOf = (): Cookies => (jar ??= req !== undefined ? CookieStore.fromRequest(req, false, false) : new CookieStore(null))
  for (let i = layouts.length - 1; i >= 0; i--)
    wrapped = ssrChild(await layouts[i]!.default({ children: raw(wrapped), url, params, locals, get cookies() { return cookiesOf() } }) as Html)
  return wrapped
}

export function createFallbackPages(options: FallbackPagesOptions) {
  const { manifest, modules, document, htmlHeaders, notifyError, finish } = options
  const routesPrefix = options.routesPrefix ?? (
    manifest.rootLayoutFile ?? manifest.errorFile ?? manifest.notFoundFile
      ? dirnamePrefix((manifest.rootLayoutFile ?? manifest.errorFile ?? manifest.notFoundFile)!)
      : 'server/'
  )
  const baseDoc: DocumentOptions = {
    body: '',
    headTags: manifest.headTags,
    styles: manifest.globalStyles ?? manifest.styles,
    runtimeScript: manifest.runtimeScript,
    chunkImports: manifest.chunkImports,
    alwaysLoadRuntime: options.alwaysLoadRuntime,
    navigation: options.navigation,
    hasFavicon: options.hasFavicon ?? hasPublicFavicon(manifest),
    lang: options.lang,
  }
  const fallbackHeadStyleHashes = headTagStyleHashes(baseDoc.headTags)
  const lookup = buildStatusPageLookup(manifest, modules, baseDoc, routesPrefix, options.paramMatchers ?? BUILTIN_PARAM_MATCHERS)

  async function renderCompiledStatusPage(
    page: CompiledStatusPage,
    status: number,
    props: Record<string, unknown>,
    effUrl: URL,
    params: Record<string, string>,
    req?: Request,
    ctx?: RequestContext,
  ): Promise<Response | undefined> {
    try {
      const locals = ctx?.locals ?? {}
      const rctx = createRenderContext(undefined, undefined, ctx?.consent, req !== undefined ? error => notifyError(error, req, 'route', ctx?.requestId) : undefined)
      const body = await runWithRenderContext(rctx, async () => {
        const inner = ssrChild(await page.render(props) as Html)
        try {
          return await wrapStatusLayouts(page.layouts, inner, effUrl, params, locals, ctx, req)
        }
        catch (layoutErr) {
          if (req !== undefined)
            notifyError(layoutErr, req, 'route', ctx?.requestId)
          return inner
        }
      })
      const { hasIslands, eagerChunks } = resolveRenderedIslands(rctx, body)
      const docHead = await document.resolveDocumentHead(rctx, manifest.headTags, effUrl, req, ctx, status)
      const docHtml = renderDocument({
        ...page.doc,
        body,
        head: docHead.head,
        lang: docHead.lang,
        htmlAttrs: docHead.htmlAttrs,
        preloadChunks: [...eagerChunks, ...revivePreload(rctx, manifest.reviveScript)],
        hasIslands,
      })
      const html = await document.applyHtmlTransforms(docHtml, effUrl, req, ctx)
      const styleHashes = mergeStyleHashes(fallbackHeadStyleHashes, docHead.styleHashes, styleHashesOf(rctx.inlineStyles), addedInlineStyleHashes(docHtml, html))
      return new Response(req?.method === 'HEAD' ? null : html, { status, headers: htmlHeaders(hasIslands, false, true, styleHashes) })
    }
    catch (err) {
      if (req !== undefined)
        notifyError(err, req, 'route', ctx?.requestId)
      return undefined
    }
  }

  async function buildErrorResponse(error: unknown, url?: URL, req?: Request, ctx?: RequestContext, routeFile?: string): Promise<Response> {
    const effUrl = url ?? new URL('http://localhost/500')
    const candidates = lookup.findAll('error', effUrl, routeFile)
    // Outside dev the page gets a bare error: a thrown message can name a host, a table or a credential, and it lands in HTML anyone can load.
    const shown = options.dev ? error : Object.assign(new Error('Internal Server Error'), { stack: 'Error: Internal Server Error' })
    for (const found of candidates) {
      const params = ctx !== undefined && Object.keys(ctx.params).length > 0 ? ctx.params : (found.params ?? {})
      const rendered = await renderCompiledStatusPage(
        found.page,
        500,
        { error: shown, status: 500, message: errorMessage(shown), url: effUrl, params, locals: ctx?.locals ?? {} },
        effUrl,
        params,
        req,
        ctx,
      )
      if (rendered !== undefined)
        return rendered
    }
    if (options.dev && req !== undefined && (typeof PRUNELLE_STANDALONE === 'undefined' || !PRUNELLE_STANDALONE))
      return devErrorResponse(error, req)
    if (candidates.length > 0) {
      return new Response(req?.method === 'HEAD' ? null : minimalStatusHtml(500, 'Internal Server Error', options.lang), {
        status: 500,
        headers: htmlHeaders(false, false, true, fallbackHeadStyleHashes),
      })
    }
    return new Response(req?.method === 'HEAD' ? null : 'Internal Server Error', { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }

  async function buildNotFoundResponse(url?: URL, req?: Request, ctx?: RequestContext, routeFile?: string): Promise<Response> {
    const effUrl = url ?? new URL('http://localhost/404')
    for (const found of lookup.findAll('404', effUrl, routeFile)) {
      const params = ctx !== undefined && Object.keys(ctx.params).length > 0 ? ctx.params : (found.params ?? {})
      const rendered = await renderCompiledStatusPage(
        found.page,
        404,
        { status: 404, message: 'Not Found', url: effUrl, params, locals: ctx?.locals ?? {} },
        effUrl,
        params,
        req,
        ctx,
      )
      if (rendered !== undefined)
        return rendered
    }
    return new Response(req?.method === 'HEAD' ? null : 'Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }

  async function renderDenied(denied: DeniedInfo, url: URL, req: Request, ctx?: RequestContext, routeFile?: string): Promise<Response> {
    const statusKey = String(denied.status)
    const statusHits = STATUS_KINDS.has(statusKey) ? lookup.findAll(statusKey as StatusPageKind, url, routeFile) : []
    for (const found of statusHits) {
      const params = ctx !== undefined && Object.keys(ctx.params).length > 0 ? ctx.params : (found.params ?? {})
      const props = { status: denied.status, message: denied.message, url, params, locals: ctx?.locals ?? {} }
      const rendered = await renderCompiledStatusPage(found.page, denied.status, props, url, params, req, ctx)
      if (rendered !== undefined)
        return rendered
    }
    for (const found of lookup.findAll('error', url, routeFile)) {
      const params = ctx !== undefined && Object.keys(ctx.params).length > 0 ? ctx.params : (found.params ?? {})
      const props = { error: new Error(denied.message), status: denied.status, message: denied.message, url, params, locals: ctx?.locals ?? {} }
      const rendered = await renderCompiledStatusPage(found.page, denied.status, props, url, params, req, ctx)
      if (rendered !== undefined)
        return rendered
    }
    return new Response(req.method === 'HEAD' ? null : minimalStatusHtml(denied.status, denied.message, options.lang), {
      status: denied.status,
      headers: htmlHeaders(false, false, true, fallbackHeadStyleHashes),
    })
  }

  async function renderError(error: unknown, cookieStore: CookieStore | undefined, url: URL, request: Request, ctx?: RequestContext, routeFile?: string): Promise<Response> {
    if (error instanceof BodyTooLargeError)
      return finish(bodyRefusal(request), request, cookieStore, ctx?.requestId)
    if (wantsJson(request)) {
      const res = options.dev && (typeof PRUNELLE_STANDALONE === 'undefined' || !PRUNELLE_STANDALONE)
        ? devErrorResponse(error, request)
        : (request.method === 'HEAD'
            ? new Response(null, { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } })
            : Response.json({ ok: false, status: 500, error: 'Internal Server Error' }, { status: 500 }))
      return finish(res, request, cookieStore, ctx?.requestId)
    }
    return finish(await buildErrorResponse(error, url, request, ctx, routeFile), request, cookieStore, ctx?.requestId)
  }

  return { buildNotFoundResponse, renderError, renderDenied }
}
