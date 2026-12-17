// Layout-aware SPA navigation helpers: deterministic layout keys, outlet comment markers, and partial outer-layout elision.

import type { RenderContext } from '../ssr/context'
import { escAttr } from '../ssr/index'
import { mergeVaryValue } from './compress'

export const SPA_HEADER = 'x-pru-spa'
export const SPA_LAYOUTS_HEADER = 'x-pru-spa-layouts'
export const SPA_LAYOUT_HEADER = 'x-pru-spa-layout'

// Matches functions whose sole parameter destructures `children` only (no `url`, `locals`, `params`, or rest), so they cannot read or retain the props object.
const CHILDREN_ONLY_LAYOUT_RE = /^(?:async\s+)?(?:function(?:\s+[\w$]+)?\s*)?\(\s*\{\s*children(?:\s*:\s*[\w$]+)?\s*,?\s*\}\s*\)/

export function isChildrenOnlyLayout(fn: unknown): boolean {
  if (typeof fn !== 'function')
    return false
  const src = Function.prototype.toString.call(fn)
  return CHILDREN_ONLY_LAYOUT_RE.test(src) && !/\barguments\b/.test(src)
}

export interface LayoutMeta {
  /** Short deterministic hash of the layout file path (never leaks server paths to HTML). */
  hash: string
  /** Dynamic route param names present in this layout's directory path (e.g. `['org']` for `routes/orgs/[org]/_layout.js`). */
  paramNames: readonly string[]
}

const LAYOUT_PARAM_RE = /\[\[\.{0,3}([a-zA-Z0-9_]+)(?:=[^\]]+)?\]\]|\[\.{0,3}([a-zA-Z0-9_]+)(?:=[^\]]+)?\]/g

function hashLayoutPath(file: string): string {
  // 32-bit FNV-1a hex hash: deterministic across processes, tiny on the wire.
  let h = 0x811C9DC5
  for (let i = 0; i < file.length; i++) {
    h ^= file.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export function compileLayoutMeta(layoutFiles: readonly string[]): LayoutMeta[] {
  return layoutFiles.map((file) => {
    const paramNames: string[] = []
    LAYOUT_PARAM_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = LAYOUT_PARAM_RE.exec(file)) !== null) {
      const name = m[1] ?? m[2]
      if (name !== undefined && !paramNames.includes(name))
        paramNames.push(name)
    }
    return { hash: hashLayoutPath(file), paramNames }
  })
}

export function resolveLayoutKey(meta: LayoutMeta, params: Readonly<Record<string, string>>): string {
  if (meta.paramNames.length === 0)
    return meta.hash
  let key = meta.hash
  for (const name of meta.paramNames)
    key += `:${encodeURIComponent(params[name] ?? '')}`
  return key
}

export function resolveLayoutKeys(metas: readonly LayoutMeta[], params: Readonly<Record<string, string>>): string[] {
  const keys = new Array<string>(metas.length)
  for (let i = 0; i < metas.length; i++)
    keys[i] = resolveLayoutKey(metas[i]!, params)
  return keys
}

export function wrapLayoutOutlet(key: string, html: string): string {
  return `<!--pru-l:${key}-->${html}<!--/pru-l:${key}-->`
}

// Per-layout-function cache of whether a `children`-only layout emits zero <Head>/<style>/<Suspense>/<Region> side effects.
const pureLayoutCache = new WeakMap<Function, boolean>()

export interface LayoutSideEffectsSnapshot {
  headParts: number
  title: string | undefined
  inlineStyles: number
  pending: number
  regions: number
  htmlAttrs: number
}

export function snapshotLayoutEffects(rctx: RenderContext): LayoutSideEffectsSnapshot {
  return {
    headParts: rctx.headParts.length,
    title: rctx.title,
    inlineStyles: rctx.inlineStyles?.length ?? 0,
    pending: rctx.pending.length,
    regions: rctx.regionNames.size,
    htmlAttrs: Object.keys(rctx.htmlAttrs).length,
  }
}

export function recordLayoutPurity(fn: Function, rctx: RenderContext, before: LayoutSideEffectsSnapshot): void {
  const dirty = rctx.headParts.length !== before.headParts
    || rctx.title !== before.title
    || (rctx.inlineStyles?.length ?? 0) !== before.inlineStyles
    || rctx.pending.length !== before.pending
    || rctx.regionNames.size !== before.regions
    || Object.keys(rctx.htmlAttrs).length !== before.htmlAttrs
  pureLayoutCache.set(fn, !dirty)
}

export function isElidableLayout(fn: Function, childrenOnly: boolean): boolean {
  return childrenOnly && pureLayoutCache.get(fn) === true
}

export function needsPurityCheck(fn: Function, childrenOnly: boolean): boolean {
  return childrenOnly && !pureLayoutCache.has(fn)
}

/** Parses `x-pru-spa-layouts` (`k0,k1,...`, outermost first) and returns how many leading verified-pure `children`-only layouts match and can be skipped. */
export function matchedChildrenOnlyPrefix(
  request: Request,
  serverKeys: readonly string[],
  layoutFns: readonly Function[],
  childrenOnly: readonly boolean[],
): number {
  const raw = request.headers.get(SPA_LAYOUTS_HEADER)
  if (raw === null || raw === '')
    return 0
  const clientKeys = raw.split(',')
  let matched = 0
  const limit = Math.min(serverKeys.length, clientKeys.length)
  for (let i = 0; i < limit; i++) {
    if (clientKeys[i]!.trim() !== serverKeys[i] || !isElidableLayout(layoutFns[i]!, childrenOnly[i] === true))
      break
    matched++
  }
  return matched
}

export function withSpaLayoutHeaders(headers: Record<string, string>, skippedKey: string | undefined): Record<string, string> {
  if (skippedKey === undefined)
    return headers
  return {
    ...headers,
    [SPA_LAYOUT_HEADER]: skippedKey,
    vary: mergeVaryValue(headers.vary ?? headers.Vary, SPA_LAYOUTS_HEADER),
  }
}

export function hasRouteParams(params: Readonly<Record<string, string>>): boolean {
  for (const _ in params)
    return true
  return false
}

export function routeParamsMetaTag(params: Readonly<Record<string, string>>): string {
  return hasRouteParams(params) ? `<meta name="pru-route-params" content="${escAttr(JSON.stringify(params))}">` : ''
}
