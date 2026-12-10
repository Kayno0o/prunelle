// Build-time route index for @prunellejs/i18n canonical-URL redirects: avoids 404s on dynamic prerendered routes
// and avoids invoking load() or downstream middleware before redirecting SSR HTML routes.

import type { FinalizeBuildContext } from 'prunelle/config'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type RouteEntry = FinalizeBuildContext['routes'][number]

export interface I18nBuildData {
  /** Canonical prerendered HTML URLs (normalized, no trailing slash except '/'). */
  prerenderedHtml: string[]
  /** Static SSR HTML page paths (e.g. '/', '/about'). */
  staticPages: string[]
  /** Dynamic SSR HTML page route patterns (e.g. '/blog/:slug', '/docs/*path'). */
  dynamicPages: string[]
  /** Single-language routes declaring `export const lang = '<tag>'`, keyed by route pattern. */
  routeLangs?: Record<string, string> | undefined
  /** Route patterns whose islands can render a link or form in the browser. */
  islandLinkRoutes?: string[] | undefined
}

export interface RouteLangIndex {
  readonly staticRoutes: ReadonlyMap<string, string>
  readonly dynamicRoutes: readonly { readonly pattern: readonly CompiledSegment[], readonly lang: string }[]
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

const ROUTE_SOURCE_EXTS = ['.tsx', '.ts', '.jsx', '.js']
const EXPORT_LANG_RE = /^export\s+(?:const|let|var)\s+(?:[^;\n]*,\s*)?lang(?:\s*:\s*[^=]+)?\s*=\s*(['"])([a-z]{2,3}(?:-[a-z\d]{2,8})*)\1/i
const IDENT_CHAR_RE = /[\w$]/

function skipQuoted(source: string, start: number, quote: string): number {
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote)
      return i + 1
    // Single- and double-quoted JS strings cannot span unescaped newlines (guards JSX apostrophes like `Don't`).
    if (quote !== '`' && ch === '\n')
      return i + 1
    i++
  }
  return i
}

/** Reads a route module's top-level `export const lang = '<bcp47>'` literal without executing the file. */
export function extractExportedLang(source: string): string | undefined {
  let i = 0
  let braceDepth = 0
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipQuoted(source, i, ch)
      continue
    }
    if (ch === '{') {
      braceDepth++
      i++
      continue
    }
    if (ch === '}') {
      if (braceDepth > 0)
        braceDepth--
      i++
      continue
    }
    if (braceDepth === 0 && ch === 'e' && source.startsWith('export', i)) {
      const prev = i > 0 ? source[i - 1]! : ''
      if (!IDENT_CHAR_RE.test(prev)) {
        const match = EXPORT_LANG_RE.exec(source.slice(i))
        if (match !== null)
          return match[2]
      }
    }
    i++
  }
  return undefined
}

function resolveRouteSourceFile(root: string, routesDir: string | undefined, routeFile: string): string | undefined {
  const stripped = routeFile.replace(/^server\//, '').replace(/\.js$/, '')
  const bases = routesDir !== undefined ? [routesDir, root] : [root]
  for (const base of bases) {
    for (const ext of ROUTE_SOURCE_EXTS) {
      const candidate = join(base, `${stripped}${ext}`)
      if (existsSync(candidate))
        return candidate
    }
  }
  return undefined
}

/** Discovers routes declaring a page-level `export const lang = '<tag>'` so i18n treats them as single-language pages. */
export function collectRouteLangs(root: string, routesDir: string | undefined, routes: readonly RouteEntry[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const route of routes) {
    const src = resolveRouteSourceFile(root, routesDir, route.file)
    if (src === undefined)
      continue
    const lang = extractExportedLang(readFileSync(src, 'utf8'))
    if (lang !== undefined)
      out[route.path] = lang
  }
  return out
}

export function buildRouteLangIndex(routeLangs: Readonly<Record<string, string>> | undefined): RouteLangIndex {
  const staticRoutes = new Map<string, string>()
  const dynamicRoutes: { readonly pattern: readonly CompiledSegment[], readonly lang: string }[] = []
  if (routeLangs !== undefined) {
    for (const [pattern, lang] of Object.entries(routeLangs)) {
      if (pattern.includes(':') || pattern.includes('*')) {
        const norm = normalizePathname(pattern)
        dynamicRoutes.push({ pattern: norm === '/' ? [] : norm.slice(1).split('/').map(parseSegment), lang })
      }
      else {
        staticRoutes.set(normalizePathname(pattern), lang)
      }
    }
  }
  return { staticRoutes, dynamicRoutes }
}

/** Returns the route-level `export const lang` tag if `strippedPath` matches a single-language route. */
export function matchRouteLang(
  index: RouteLangIndex,
  strippedPath: string,
  params: Readonly<Record<string, string>>,
): string | undefined {
  if (index.staticRoutes.size === 0 && index.dynamicRoutes.length === 0)
    return undefined
  const decodedPath = decodePathname(strippedPath)
  if (decodedPath === undefined)
    return undefined
  const direct = index.staticRoutes.get(decodedPath)
  if (direct !== undefined)
    return direct
  if (index.dynamicRoutes.length === 0)
    return undefined
  const parts = decodedPath === '/' ? [] : decodedPath.slice(1).split('/')
  for (const entry of index.dynamicRoutes) {
    if (matchPattern(entry.pattern, parts, params))
      return entry.lang
  }
  return undefined
}

/** Collects prerendered HTML URLs and SSR HTML page routes for persistence in `manifest.pluginData`. */
export function collectI18nBuildData(routes: readonly RouteEntry[], routeLangs?: Readonly<Record<string, string>>): I18nBuildData {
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
    ...(routeLangs !== undefined && Object.keys(routeLangs).length > 0 ? { routeLangs: { ...routeLangs } } : {}),
    islandLinkRoutes: routes.filter(route => route.islandLinks === true).map(route => route.path),
  }
}

export function buildCanonicalRouteIndex(data: I18nBuildData | undefined): CanonicalRouteIndex | undefined {
  if (data === undefined || !Array.isArray(data.prerenderedHtml) || !Array.isArray(data.staticPages) || !Array.isArray(data.dynamicPages))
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
