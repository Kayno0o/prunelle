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
import { createReachWalker } from './reach'
import { ancestorFiles, fileToRoutePath, MIDDLEWARE_NAMES } from './routes'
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
  hasLoad?: boolean | undefined
  isIsland?: boolean | undefined
  islandChunk?: string | undefined
  islandHydrate?: string | undefined
  /** Top-level keys of `load()` data statically read by a page island (`undefined` when `data` escapes). */
  islandDataKeys?: string[] | undefined
  islandChunks: string[]
  eagerIslandChunks?: string[] | undefined
  /** Per-route stylesheets (global plugin styles + CSS imported by this route, its layouts, and its islands). */
  styles?: string[] | undefined
  /** Per-route raw <head> HTML tags injected by plugins via `ctx.addRouteHead()`. */
  headTags?: string[] | undefined
  usesRenderContext?: boolean | undefined
  /** The route, a layout or a component it renders imports `<Region>`. */
  usesRegion?: boolean | undefined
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

  const globalPluginStyles = [...new Set(options.pluginCssFiles.map(css => options.srcCssToUrl.get(css)).filter((url): url is string => url !== undefined))]
  const rootLayout = join(routesDir, '_layout.tsx')
  const globalStyles = [...new Set([...globalPluginStyles, ...(graph.analyses.has(rootLayout) ? reachOf(rootLayout).styles : [])])]
  const routeSourceFiles = new Map<string, string[]>()
  const globalSourceSet = new Set<string>(graph.analyses.has(rootLayout) ? reachOf(rootLayout).files : [])

  const routes = options.pageFiles.map((file): RouteManifestEntry => {
    const analysis = graph.analyses.get(file)
    const page = analysis?.exports.get('default')
    const layoutSrcs = ancestorFiles(routesDir, file, ['_layout.tsx'])
    const chunks = new Set<string>()
    const eagerChunks = new Set<string>()
    const styles = new Set<string>(globalPluginStyles)
    const reachableFiles = new Set<string>()
    let usesRenderContext = false
    let usesRegion = false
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
    }
    const routePath = fileToRoutePath(routesDir, file)
    routeSourceFiles.set(routePath, [...reachableFiles])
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
      hasLoad: analysis?.hasLoadExport,
      isIsland: page?.interactive,
      islandChunk: islandChunks.get(`${file}#default`),
      islandHydrate: analysis?.defaultHydrate,
      islandDataKeys: page?.interactive === true && analysis?.hasLoadExport === true ? analysis.defaultDataKeys : undefined,
      islandChunks: [...chunks],
      eagerIslandChunks: [...eagerChunks],
      styles: [...styles],
      usesRenderContext,
      usesRegion,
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
  const cookies = mergeCookies(files.flatMap(file => scanCookieSets(file, graph.source(file), graph.analyses.get(file)!.program)))
  return cookies.length > 0 ? { cookies: cookies.map(({ file: _file, start: _start, ...cookie }) => cookie) } : {}
}
