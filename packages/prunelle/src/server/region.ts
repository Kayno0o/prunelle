// A request with `x-pru-region` gets that region's HTML alone: no layouts, no document, and the page's other regions never build their children.

import type { Html } from '../jsx-runtime'
import type { RenderContext } from '../ssr/context'

import type { HtmlHeaders } from './document'
import type { LoadedPageModule } from './page'

import { getAppContext, runWithAppContext } from '../plugins/index'
import { createRenderContext, runWithRenderContext } from '../ssr/context'
import { ssrChild } from '../ssr/index'
import { finishRegion } from '../ssr/region'
import { mergeVaryValue } from './compress'
import { currentRequest, runInRequest } from './request-scope'

export const REGION_HEADER = 'x-pru-region'

export function hasRegionHeader(request: Request): boolean {
  return request.headers.has(REGION_HEADER)
}

// The header is the region's path, outermost first: `results/sets` is `sets` inside `results`.
function parseRegionPath(header: string | null): string[] | undefined {
  if (header === null)
    return undefined
  const trimmed = header.trim()
  if (trimmed === '')
    return []
  const parts = trimmed.split('/')
  const cleaned: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i]!.trim()
    if (name === '')
      return []
    cleaned.push(name)
  }
  return cleaned
}

export function requestedRegion(request: Request): string | undefined {
  const path = parseRegionPath(request.headers.get(REGION_HEADER))
  return path !== undefined && path.length > 0 ? path.at(-1) : undefined
}

export function invalidRegionResponse(request: Request): Response {
  return new Response(request.method === 'HEAD' ? null : 'prunelle: invalid x-pru-region header: pass a non-empty region name or slash-separated path.', {
    status: 400,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'vary': REGION_HEADER },
  })
}

export function withRegionVary(headers: Record<string, string>, hasRegions: boolean): Record<string, string> {
  if (!hasRegions)
    return headers
  return { ...headers, vary: mergeVaryValue(headers.vary ?? headers.Vary, REGION_HEADER) }
}


const TITLE_INNER_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i

// The href of the page's `<link rel="icon">`, whichever order its attributes come in.
const ICON_HREF_RE = /<link\b(?=[^>]*\brel="icon")[^>]*\bhref="([^"]*)"/i
// The escapes an attribute value comes out of `escAttr` with, Bun's own included.
const ATTR_ENTITY_RE = /&(?:amp|quot|lt|gt|#x27|#39);/g
const ATTR_ENTITIES: Record<string, string> = { '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&#x27;': '\'', '&#39;': '\'' }
// A code point a header cannot carry, matched whole so an astral one is encoded and never split into lone surrogates.
const NOT_HEADER_SAFE_RE = /[^\x21-\x7E]/gu
// Above this the attributes are left out, so a proxy's response-header limit never fails the swap; the region then keeps its attributes.
const MAX_ATTRS_HEADER = 2048

/** Answers with the region's HTML, the page's title as it renders at this URL in `x-pru-title` and its icon in `x-pru-icon` (the title percent-encoded, the icon's address with its bytes outside printable ASCII percent-encoded), so the browser can retitle the tab without the head, and the region's own attributes in `x-pru-attrs` unless they pass 2 KB encoded. */
export async function respondRegion(
  request: Request,
  mod: LoadedPageModule,
  pageProps: Record<string, unknown>,
  routePath: string,
  htmlHeaders: HtmlHeaders,
  resolveHead: (rctx: RenderContext) => { head: string } | Promise<{ head: string }>,
  streamTimeout?: number,
  onError?: (error: unknown) => void,
  transformHtml?: (html: string) => Promise<string>,
  buildId?: string,
): Promise<Response> {
  const path = parseRegionPath(request.headers.get(REGION_HEADER))
  if (path === undefined || path.length === 0)
    return invalidRegionResponse(request)
  const name = path.at(-1)!
  const appCtx = getAppContext()
  const reqScope = currentRequest()
  const runInScope = <T>(fn: () => T): T => {
    const inner = reqScope !== undefined ? () => runInRequest(reqScope, fn) : fn
    return appCtx !== undefined ? runWithAppContext(appCtx, inner) : inner()
  }
  const rctx = createRenderContext(name, new Set(path.slice(0, -1)), reqScope?.ctx.consent, onError)
  const html = await runWithRenderContext(rctx, async () => {
    ssrChild(await mod.default!(pageProps) as Html)
    return await finishRegion(rctx, { streamTimeout, onError, runInScope })
  })
  if (html === undefined) {
    const message = `prunelle: the route ${routePath} does not render <Region name="${name}">: add it to the page, or point the link's data-pru-target at a region it has.`
    return new Response(request.method === 'HEAD' ? null : message, {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'vary': REGION_HEADER },
    })
  }
  const outHtml = request.method === 'HEAD' ? null : (transformHtml !== undefined ? await transformHtml(html) : html)
  const head = (await resolveHead(rctx)).head
  const title = TITLE_INNER_RE.exec(head)?.[1]
  const icon = ICON_HREF_RE.exec(head)?.[1]
  const attrs = encodeURIComponent(rctx.regionAttrs)
  const headers: Record<string, string> = { ...htmlHeaders(rctx.hasIslands, false, true), 'vary': REGION_HEADER, [REGION_HEADER]: path.join('/') }
  if (attrs.length <= MAX_ATTRS_HEADER)
    headers['x-pru-attrs'] = attrs
  if (title !== undefined)
    headers['x-pru-title'] = encodeURIComponent(title)
  if (icon !== undefined)
    headers['x-pru-icon'] = icon.replace(ATTR_ENTITY_RE, entity => ATTR_ENTITIES[entity]!).replace(NOT_HEADER_SAFE_RE, ch => encodeURIComponent(ch))
  if (buildId !== undefined)
    headers['x-pru-build'] = buildId
  return new Response(outHtml, { status: 200, headers })
}
