// The build manifest: its shape, and the per-route entries (islands, styles, layouts, middlewares) computed from the module graph.

import type { AppCookie } from '../compiler/cookie-inventory'
import type { RouteCacheSpec } from '../server/route-cache'
import type { ModuleGraph } from './graph'
import type { IslandPlan } from './islands'
import type { StatusPageManifestEntry } from './status-pages'
import { join } from 'node:path'
import { isRouteCacheable } from '../compiler/cacheability'
import { mergeCookies, scanCookieSets } from '../compiler/cookie-inventory'
import { isInside } from './is-inside'
import { createIslandLinkScanner } from './island-links'
import { createReachWalker } from './reach'
import { ancestorFiles, fileToRoutePath, MIDDLEWARE_NAMES, pageLayoutFiles } from './routes'
import { buildStatusPageEntries } from './status-pages'

export type { StatusPageKind, StatusPageManifestEntry } from './status-pages'


export interface ActionManifestEntry {
  url: string
  file: string
  exportName: string
  /** `_middleware.ts` chain of the folder declaring the action, outermost first. */
  middlewares: string[]
}

export interface RouteManifestEntry {
  path: string
  file: string
  layouts: string[]
  middlewares: string[]
  /** True when the route is an API endpoint (exports no `default` page or handles `GET` directly). */
  isApi?: boolean | undefined
  /** The language tag of the page's literal `export const lang = 'fr'`: a page written in one language, which a multilingual app does not translate. */
  lang?: string | undefined
  hasLoad?: boolean | undefined
  isIsland?: boolean | undefined
  islandChunk?: string | undefined
  islandHydrate?: string | undefined
  /** Top-level keys of `load()` data statically read by a page island (`undefined` when `data` escapes). */
  islandDataKeys?: string[] | undefined
  islandChunks: string[]
  eagerIslandChunks?: string[] | undefined
  /** True when an island of the page, or a module it imports, renders an `<a>` or a `<form>` in the browser. */
  islandLinks?: true | undefined
  /** Per-route stylesheets (global plugin styles + CSS imported by this route, its layouts, and its islands). */
  styles?: string[] | undefined
  /** Per-route raw <head> HTML tags injected by plugins via `ctx.addRouteHead()`. */
  headTags?: string[] | undefined
  usesRenderContext?: boolean | undefined
  /** The route, a layout or a component it renders imports `<Region>`. */
  usesRegion?: boolean | undefined
  /** `false` when static analysis proves no reachable module imports `<Suspense>`. */
  usesSuspense?: boolean | undefined
  /** `false` when static analysis proves no reachable module can emit `data-pru-keep-scroll`. */
  usesKeepScroll?: boolean | undefined
  /** `false` when static analysis proves no reachable module reads `currentRequest()` or calls a server action. */
  usesRequestScope?: boolean | undefined
  prerender?: boolean | undefined
  /** Prerendered only because `autoPrerender` found it static, so the build may render it at request time instead. */
  autoPrerender?: boolean | undefined
  /** Route response cache policy from `export const cache = ...`. */
  cache?: RouteCacheSpec | undefined
  /** True when static analysis proves the page reads nothing from the request or clock. */
  cacheable?: boolean | undefined
  prerendered?: Record<string, string> | undefined
  /** CSP hashes of the app's `<style>` blocks per prerendered URL, for the pages that have any. */
  prerenderedStyleHashes?: Record<string, string[]> | undefined
}

export interface BuildManifest {
  /** Names what the browser of this build loads, its hashed scripts and stylesheets: a page from another build cannot take this one's region markup. */
  buildId?: string | undefined
  runtimeScript: string | undefined
  /** The core `<Region>` client bundle, loaded by routes with `usesRegion`. */
  regionScript?: string | undefined
  /** The prop revivers, preloaded by a page whose island props hold a Date, Map, Set or another tagged value. */
  reviveScript?: string | undefined
  /** Entry URL (runtime, island, region bundle) to the chunks it imports statically, transitively: a page preloads them with the entry. */
  chunkImports?: Record<string, string[]> | undefined
  /** A plugin's `clientEntry` is in the runtime, so every page loads it, islands or not. */
  runtimeOnEveryPage?: boolean | undefined
  /** True when island chunks self-hydrate eager `<pru-island>` elements so eager-only routes skip `runtime.js` (#362). */
  directEagerIslands?: boolean | undefined
  styles: string[]
  /** Stylesheets applied globally (plugin CSS, ctx.addStyle, and root layout CSS) — used by _error/_404. */
  globalStyles?: string[] | undefined
  headTags?: string[] | undefined
  routes: RouteManifestEntry[]

  /** Explicit root `_layout.tsx` compiled module path (never inferred from subdirectory layouts). */
  rootLayoutFile?: string | undefined
  errorFile?: string | undefined
  notFoundFile?: string | undefined
  /** Discovered status/error pages (`_401`, `_403`, `_404`, `_429`, `_503`, `_error`), root and nested. */
  statusPages?: StatusPageManifestEntry[] | undefined
  /** Custom app param matchers (`src/params/<name>.ts`), mapping matcher name to compiled module key. */
  paramMatchers?: Record<string, string> | undefined
  /** Built worker files (`new Worker(new URL('./x.worker.ts', import.meta.url))` in server code), which `--compile` embeds as entrypoints of their own. */
  workers?: string[] | undefined
  actions: ActionManifestEntry[]
  islands: Record<string, string>
  assets: string[]
  /** The app's cookies read from its `cookies.set` calls, for `<CookieTable>`. */
  cookies?: AppCookie[] | undefined
  /** The previous build's client files this one dropped, kept one more deploy for pages loaded before it (#3663); never linked from a page. */
  carriedAssets?: string[] | undefined
  publicFiles: string[]
  /** Serializable build-time metadata persisted by plugins via `ctx.setData()`, read via `api.getBuildData()`. */
  pluginData?: Record<string, Record<string, unknown>> | undefined
}

export interface RouteEntries {
  routes: RouteManifestEntry[]
  statusPages: StatusPageManifestEntry[]
  /** Stylesheets of every page: the plugins' CSS, then the root layout's. */
  globalStyles: string[]
  /** The plugins' CSS alone. */
  globalPluginStyles: string[]
  /** Reachable source files for each route path (layouts + page + islands + local deps). */
  routeSourceFiles: Map<string, string[]>
  /** Reachable source files of the root layout and status/error pages. */
  globalSourceFiles: string[]
}

const RAW_SPECIFIERS = new Set(['raw', '*'])
const REQUEST_SCOPE_SPECIFIERS = new Set(['currentRequest', 'perRequest', 'persisted', 'searchParam', 'action', 'getActionError', 'getLocale', 'ConsentBanner', 'ConsentPreferences', 'CookieTable', '*'])
const LAYOUT_FILE_RE = /(?:^|[/\\])_layout\.[cm]?[jt]sx?$/

function isKnownSafeExternal(source: string): boolean {
  return source === 'prunelle' || source.startsWith('prunelle/') || source.startsWith('node:') || source === 'bun' || source.endsWith('.css')
}

function createRouteFlagScanner(graph: ModuleGraph): (file: string) => { keepScroll: boolean, requestScope: boolean } {
  const memo = new Map<string, { keepScroll: boolean, requestScope: boolean }>()
  return (file: string) => {
    const cached = memo.get(file)
    if (cached !== undefined)
      return cached
    const analysis = graph.analyses.get(file)
    if (analysis === undefined) {
      const unknown = { keepScroll: true, requestScope: true }
      memo.set(file, unknown)
      return unknown
    }
    const code = graph.source(file)
    let keepScroll = code.includes('data-pru-keep-scroll')
      || code.includes('innerHTML')
      || code.includes('dangerouslySetInnerHTML')
      || code.includes('pru.html')
      || code.includes('require(')
      || analysis.hasJsxSpread
      || analysis.dynamicImports.length > 0
    let requestScope = code.includes('currentRequest')
      || code.includes('perRequest')
      || code.includes('pru.request')
      || (LAYOUT_FILE_RE.test(file) && code.includes('cookies'))
      || code.includes('require(')
      || analysis.dynamicImports.length > 0

    for (const imp of analysis.imports) {
      if (keepScroll && requestScope)
        break
      if (graph.resolve(file, imp.source) !== undefined)
        continue
      if (!isKnownSafeExternal(imp.source)) {
        keepScroll = true
        requestScope = true
        break
      }
      if (imp.source === 'prunelle' || imp.source.startsWith('prunelle/')) {
        for (const spec of imp.specifiers) {
          if (RAW_SPECIFIERS.has(spec.imported))
            keepScroll = true
          if (REQUEST_SCOPE_SPECIFIERS.has(spec.imported))
            requestScope = true
        }
      }
    }
    if ((!keepScroll || !requestScope) && analysis.reexports !== undefined) {
      for (const re of analysis.reexports) {
        if (graph.resolve(file, re.source) !== undefined)
          continue
        if (!isKnownSafeExternal(re.source)) {
          keepScroll = true
          requestScope = true
          break
        }
        if (re.source === 'prunelle' || re.source.startsWith('prunelle/')) {
          if (re.local === '*' || RAW_SPECIFIERS.has(re.local))
            keepScroll = true
          if (re.local === '*' || REQUEST_SCOPE_SPECIFIERS.has(re.local))
            requestScope = true
        }
      }
    }

    const result = { keepScroll, requestScope }
    memo.set(file, result)
    return result
  }
}

export function buildRouteEntries(options: {
  graph: ModuleGraph
  islands: IslandPlan
  islandChunks: Map<string, string>
  srcCssToUrl: Map<string, string>
  islandCssUrl: Map<string, string>
  routesDir: string
  pageFiles: string[]
  specialFiles?: readonly string[] | undefined
  pluginCssFiles: string[]
  isStatic: boolean
  /** Automatically prerender static cacheable pages (no middleware, not `prerender = false`, no `cache` export). */
  autoPrerender?: boolean | undefined
  /** Maps a source file to its compiled module, relative to the out dir. */
  toOutRel: (srcFile: string) => string
}): RouteEntries {
  const { graph, islands, islandChunks, routesDir, toOutRel } = options
  const reachOf = createReachWalker(graph, islands, islandChunks, options.srcCssToUrl, options.islandCssUrl)
  const scanFlags = createRouteFlagScanner(graph)
  const hasIslandLinks = createIslandLinkScanner(graph)

  const globalPluginStyles = [...new Set(options.pluginCssFiles.map(css => options.srcCssToUrl.get(css)).filter((url): url is string => url !== undefined))]
  const rootLayout = join(routesDir, '_layout.tsx')
  const globalStyles = [...new Set([...globalPluginStyles, ...(graph.analyses.has(rootLayout) ? reachOf(rootLayout).styles : [])])]
  const routeSourceFiles = new Map<string, string[]>()
  const globalSourceSet = new Set<string>(graph.analyses.has(rootLayout) ? reachOf(rootLayout).files : [])

  const routes = options.pageFiles.map((file): RouteManifestEntry => {
    const analysis = graph.analyses.get(file)
    const page = analysis?.exports.get('default')
    const layoutSrcs = pageLayoutFiles(routesDir, file, analysis)
    const chunks = new Set<string>()
    const eagerChunks = new Set<string>()
    const styles = new Set<string>(globalPluginStyles)
    const reachableFiles = new Set<string>()
    let usesRenderContext = false
    let usesRegion = false
    let usesSuspense = false
    for (const src of [...layoutSrcs, file]) {
      const reach = reachOf(src)
      for (const chunk of reach.chunks)
        chunks.add(chunk)
      for (const chunk of reach.eager)
        eagerChunks.add(chunk)
      for (const style of reach.styles)
        styles.add(style)
      for (const f of reach.files)
        reachableFiles.add(f)
      usesRenderContext ||= reach.usesRenderContext
      usesRegion ||= reach.usesRegion
      usesSuspense ||= reach.usesSuspense
    }
    const routePath = fileToRoutePath(routesDir, file)
    routeSourceFiles.set(routePath, [...reachableFiles])
    let usesKeepScroll = false
    let usesRequestScope = false
    for (const f of reachableFiles) {
      const flags = scanFlags(f)
      if (flags.keepScroll)
        usesKeepScroll = true
      if (flags.requestScope)
        usesRequestScope = true
      if (usesKeepScroll && usesRequestScope)
        break
    }
    const middlewareSrcs = ancestorFiles(routesDir, file, MIDDLEWARE_NAMES)
    const cacheable = isRouteCacheable({ graph, islands, file, layoutSrcs, middlewareCount: middlewareSrcs.length, routePath })
    const cache = analysis?.cache
    const autoPre = options.autoPrerender === true && cacheable && cache === undefined
    const isApi = analysis !== undefined && (!analysis.exportedNames.includes('default') || analysis.exportedNames.includes('GET'))
    return {
      path: routePath,
      file: toOutRel(file),
      layouts: layoutSrcs.map(toOutRel),
      middlewares: middlewareSrcs.map(toOutRel),
      ...(isApi ? { isApi: true } : {}),
      ...(analysis?.lang !== undefined ? { lang: analysis.lang } : {}),
      hasLoad: analysis?.hasLoadExport,
      isIsland: page?.interactive,
      islandChunk: islandChunks.get(`${file}#default`),
      islandHydrate: analysis?.defaultHydrate,
      islandDataKeys: page?.interactive === true && analysis?.hasLoadExport === true ? analysis.defaultDataKeys : undefined,
      islandChunks: [...chunks],
      eagerIslandChunks: [...eagerChunks],
      ...(hasIslandLinks(reachableFiles) ? { islandLinks: true } : {}),
      styles: [...styles],
      usesRenderContext,
      usesRegion,
      ...(usesSuspense ? {} : { usesSuspense: false }),
      ...(usesKeepScroll ? {} : { usesKeepScroll: false }),
      ...(usesRequestScope ? {} : { usesRequestScope: false }),
      prerender: analysis?.hasPrerender || options.isStatic || autoPre,
      ...(autoPre && analysis?.hasPrerender !== true && !options.isStatic ? { autoPrerender: true } : {}),
      ...(cache !== undefined ? { cache } : {}),
      ...(cacheable ? { cacheable: true } : {}),
    }
  })
  for (const special of options.specialFiles ?? []) {
    if (graph.analyses.has(special)) {
      for (const f of reachOf(special).files)
        globalSourceSet.add(f)
    }
  }
  const statusPages = buildStatusPageEntries({
    routesDir,
    specialFiles: options.specialFiles ?? [],
    globalPluginStyles,
    reachOf,
    toOutRel,
  })
  return { routes, statusPages, globalStyles, globalPluginStyles, routeSourceFiles, globalSourceFiles: [...globalSourceSet] }
}

export function buildActionEntries(actionsByFile: Map<string, { exportName: string, url: string }[]>, routesDir: string, toOutRel: (srcFile: string) => string): ActionManifestEntry[] {
  const entries: ActionManifestEntry[] = []
  for (const [srcFile, list] of actionsByFile) {
    const inRoutes = isInside(routesDir, srcFile, { orSame: true })
    const middlewares = inRoutes ? ancestorFiles(routesDir, srcFile, MIDDLEWARE_NAMES).map(toOutRel) : []
    for (const a of list)
      entries.push({ url: a.url, file: toOutRel(srcFile), exportName: a.exportName, middlewares })
  }
  return entries
}

/** The same for two builds whose pages load the same client files and head tags, each client file being named by its content hash. */
export function clientBuildId(manifest: BuildManifest): string {
  return Bun.hash(JSON.stringify([manifest.assets.toSorted(), manifest.headTags])).toString(36)
}

/** What `<CookieTable>` lists of the app's own cookies, from each module's `cookies.set` calls. */
export function appCookiesOf(graph: ModuleGraph): Pick<BuildManifest, 'cookies'> {
  const files = [...graph.analyses.keys()].sort()
  const cookies = mergeCookies(files.flatMap((file) => {
    const src = graph.source(file)
    if (!src.includes('cookies'))
      return []
    return scanCookieSets(file, src, graph.analyses.get(file)!.program)
  }))
  return cookies.length > 0 ? { cookies: cookies.map(({ file: _file, start: _start, ...cookie }) => cookie) } : {}
}
