// Build-time route index for @prunellejs/i18n canonical-URL redirects: avoids 404s on dynamic prerendered routes
// and avoids invoking load() or downstream middleware before redirecting SSR HTML routes.

import type { FinalizeBuildContext } from 'prunelle/config'

type RouteEntry = FinalizeBuildContext['routes'][number]

export interface I18nBuildData {
  /** Canonical prerendered HTML URLs (normalized, no trailing slash except '/'). */
  prerenderedHtml: string[]
  /** Static SSR HTML page paths (e.g. '/', '/about'). */
  staticPages: string[]
  /** Dynamic SSR HTML page route patterns (e.g. '/blog/:slug', '/docs/*path'). */
  dynamicPages: string[]
}

interface CompiledSegment {
  readonly kind: 'static' | 'param' | 'optional' | 'catchall'
  readonly value: string
}

export interface CanonicalRouteIndex {
  readonly prerenderedHtml: ReadonlySet<string>
  readonly staticPages: ReadonlySet<string>
  readonly dynamicPages: readonly (readonly CompiledSegment[])[]
}

export function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname
}

function decodeSegments(pathname: string): string[] | undefined {
  const norm = normalizePathname(pathname)
  if (norm === '/')
    return []
  const raw = norm.slice(1).split('/')
  const out: string[] = []
  for (const seg of raw) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    }
    catch {
      return undefined
    }
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0'))
      return undefined
    out.push(decoded)
  }
  return out
}

function decodePathname(pathname: string): string | undefined {
  const segs = decodeSegments(pathname)
  if (segs === undefined)
    return undefined
  return segs.length === 0 ? '/' : `/${segs.join('/')}`
}

function isHtmlOutput(relOut: string): boolean {
  return relOut.endsWith('.html') || relOut.endsWith('.htm')
}

function parseSegment(seg: string): CompiledSegment {
  if (seg.startsWith('*')) {
    const body = seg.slice(1)
    const eq = body.indexOf('=')
    return { kind: 'catchall', value: (eq === -1 ? body : body.slice(0, eq)) || 'rest' }
  }
  if (seg.startsWith(':')) {
    const body = seg.slice(1)
    const optional = body.endsWith('?')
    const spec = optional ? body.slice(0, -1) : body
    const eq = spec.indexOf('=')
    return { kind: optional ? 'optional' : 'param', value: eq === -1 ? spec : spec.slice(0, eq) }
  }
  return { kind: 'static', value: seg }
}

/** Collects prerendered HTML URLs and SSR HTML page routes for persistence in `manifest.pluginData`. */
export function collectI18nBuildData(routes: readonly RouteEntry[]): I18nBuildData {
  const prerenderedHtml = new Set<string>()
  const staticPages = new Set<string>()
  const dynamicPages = new Set<string>()
  for (const route of routes) {
    if (route.prerendered !== undefined) {
      for (const [url, relOut] of Object.entries(route.prerendered)) {
        if (isHtmlOutput(relOut))
          prerenderedHtml.add(normalizePathname(url))
      }
    }
    if (typeof route.isIsland !== 'boolean')
      continue
    const isDynamic = route.path.includes(':') || route.path.includes('*')
    if (isDynamic) {
      if (!(route.prerender === true && route.prerendered !== undefined))
        dynamicPages.add(route.path)
    }
    else if (route.prerendered === undefined || Object.keys(route.prerendered).length === 0) {
      staticPages.add(normalizePathname(route.path))
    }
  }
  return {
    prerenderedHtml: [...prerenderedHtml],
    staticPages: [...staticPages],
    dynamicPages: [...dynamicPages],
  }
}

export function buildCanonicalRouteIndex(data: I18nBuildData | undefined): CanonicalRouteIndex | undefined {
  if (data === undefined)
    return undefined
  const dynamicPages = data.dynamicPages.map((pattern) => {
    const norm = normalizePathname(pattern)
    return norm === '/' ? [] : norm.slice(1).split('/').map(parseSegment)
  })
  return {
    prerenderedHtml: new Set(data.prerenderedHtml),
    staticPages: new Set(data.staticPages),
    dynamicPages,
  }
}

function matchPattern(
  pattern: readonly CompiledSegment[],
  parts: readonly string[],
  params: Readonly<Record<string, string>>,
  pi = 0,
  si = 0,
): boolean {
  if (pi === pattern.length)
    return si === parts.length
  const seg = pattern[pi]!
  if (seg.kind === 'catchall')
    return params[seg.value] === parts.slice(si).join('/')
  if (seg.kind === 'optional') {
    if (si < parts.length && params[seg.value] === parts[si] && matchPattern(pattern, parts, params, pi + 1, si + 1))
      return true
    return !Object.hasOwn(params, seg.value) && matchPattern(pattern, parts, params, pi + 1, si)
  }
  if (si >= parts.length)
    return false
  if (seg.kind === 'static')
    return seg.value === parts[si] && matchPattern(pattern, parts, params, pi + 1, si + 1)
  return params[seg.value] === parts[si] && matchPattern(pattern, parts, params, pi + 1, si + 1)
}

/** True when `target` is a known prerendered HTML page or `strippedPath` matches an SSR HTML page route. */
export function isCanonicalHtmlTarget(
  index: CanonicalRouteIndex,
  target: string,
  strippedPath: string,
  params: Readonly<Record<string, string>>,
): boolean {
  const normTarget = normalizePathname(target)
  if (index.prerenderedHtml.has(normTarget))
    return true
  if (normTarget.includes('%')) {
    const decodedTarget = decodePathname(normTarget)
    if (decodedTarget !== undefined && index.prerenderedHtml.has(decodedTarget))
      return true
  }
  const decodedPath = decodePathname(strippedPath)
  if (decodedPath === undefined)
    return false
  if (index.staticPages.has(decodedPath))
    return true
  if (index.dynamicPages.length === 0)
    return false
  const parts = decodedPath === '/' ? [] : decodedPath.slice(1).split('/')
  return index.dynamicPages.some(pattern => matchPattern(pattern, parts, params))
}
