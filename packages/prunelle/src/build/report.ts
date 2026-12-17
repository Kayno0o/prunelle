// The `--analyze` report and the `--max-js` budget: eager JS and CSS weight per route, from the manifest and the client metafile (or the chunks' own imports), and the islands behind it.

import type { EcoIndexGrade, RouteEcoIndex } from './ecoindex'
import type { ModuleGraph } from './graph'
import type { IslandPlan } from './islands'
import type { BuildManifest } from './manifest'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { computeEcoIndex, countDomElements, measureRouteEcoIndex } from './ecoindex'
import { relPosix } from './files'
import { distLocator, firstLoadUrls, measureFirstLoad, STATIC_CHUNK_IMPORT_RE } from './first-load'

export type { EcoIndexGrade, RouteEcoIndex }
export { computeEcoIndex, countDomElements }

export interface IslandOrigin {
  /** The component's export name, `default` for a page or a default export. */
  name: string
  /** Root-relative source file. */
  file: string
  /** Why prunelle runs it in the browser, e.g. `uses onClick`. */
  reason: string
}

export interface RouteIsland extends IslandOrigin {
  /** Loaded with the page, so counted in the route's eager JS. */
  eager: boolean
}

export interface RouteBundleMetrics {
  path: string
  jsRaw: number
  jsGzip: number
  cssRaw: number
  cssGzip: number
  jsFiles: number
  cssFiles: number
  /** Fonts the page preloads or its stylesheets declare, brotli. */
  fonts: number
  /** Everything a first visit fetches except the HTML (CSS, eager JS and its imports, fonts, images, icons), brotli. */
  firstLoad: number
  islands: RouteIsland[]
  /** GreenIT EcoIndex score and footprint measured on prerendered HTML output (worst URL for dynamic routes). */
  ecoIndex?: RouteEcoIndex | undefined
}

export interface BundleReport {
  routes: RouteBundleMetrics[]
  totalJsGzip: number
  totalCssGzip: number
  topModules: { path: string, bytes: number }[]
}

/** Each island chunk URL, mapped to the component it hydrates and why that component became an island. */
export function islandOrigins(islands: IslandPlan, islandChunks: Map<string, string>, graph: ModuleGraph, root: string): Map<string, IslandOrigin> {
  const origins = new Map<string, IslandOrigin>()
  for (const [key, target] of islands.targets) {
    const url = islandChunks.get(key)
    if (url === undefined)
      continue
    const analysis = graph.load(target.file)
    const reason = target.local === undefined ? analysis.exports.get(target.exportName)?.reason : analysis.localIslands.get(target.local)?.reason
    origins.set(url, { name: target.local ?? target.exportName, file: relPosix(root, target.file), reason: reason ?? 'is interactive' })
  }
  return origins
}

export function analyzeBundleWeights(
  manifest: BuildManifest,
  clientDir: string,
  assetPrefix = '/_pru',
  metafile?: Bun.BuildOutput['metafile'],
  origins = new Map<string, IslandOrigin>(),
  publicDirs: readonly string[] = [],
  prerenderBaseDir?: string | undefined,
): BundleReport {
  const locate = distLocator({ clientDir, assetPrefix, publicDirs })
  const prefix = `${assetPrefix.replace(/\/$/, '')}/`
  const sizeCache = new Map<string, { raw: number, gzip: number }>()

  const getSize = (url: string): { raw: number, gzip: number } => {
    const cached = sizeCache.get(url)
    if (cached !== undefined)
      return cached
    if (!url.startsWith(prefix))
      return { raw: 0, gzip: 0 }
    const abs = join(clientDir, url.slice(prefix.length))
    if (!existsSync(abs))
      return { raw: 0, gzip: 0 }
    const buf = readFileSync(abs)
    const entry = { raw: buf.byteLength, gzip: Bun.gzipSync(buf, { level: 9 }).byteLength }
    sizeCache.set(url, entry)
    return entry
  }

  // Collect transitive JS chunk imports from metafile so eager JS includes shared runtime chunks!
  const jsDeps = new Map<string, string[]>()
  const moduleBytes = new Map<string, number>()
  if (metafile !== undefined) {
    for (const [outKey, info] of Object.entries(metafile.outputs)) {
      const rel = outKey.replace(/^\.\//, '')
      const url = `${prefix}${rel}`
      if (rel.endsWith('.js')) {
        const deps: string[] = []
        for (const imp of info.imports ?? []) {
          if (imp.kind === 'import-statement')
            deps.push(`${prefix}${imp.path.replace(/^\.\//, '')}`)
        }
        jsDeps.set(url, deps)
      }
      for (const [inPath, inInfo] of Object.entries(info.inputs ?? {}))
        moduleBytes.set(inPath, (moduleBytes.get(inPath) ?? 0) + inInfo.bytesInOutput)
    }
  }

  // Without the metafile, a chunk's static imports are read from the emitted file itself.
  const depsOf = (url: string): readonly string[] => {
    const known = jsDeps.get(url)
    if (known !== undefined || metafile !== undefined || !url.startsWith(prefix))
      return known ?? []
    const abs = join(clientDir, url.slice(prefix.length))
    const deps = existsSync(abs) ? [...readFileSync(abs, 'utf8').matchAll(STATIC_CHUNK_IMPORT_RE)].map(m => posix.join(posix.dirname(url), m[1]!)) : []
    jsDeps.set(url, deps)
    return deps
  }

  const collectTransitiveJs = (urls: readonly string[]): Set<string> => {
    const seen = new Set<string>()
    const stack = [...urls]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (seen.has(cur))
        continue
      seen.add(cur)
      for (const dep of depsOf(cur))
        stack.push(dep)
    }
    return seen
  }

  const routes: RouteBundleMetrics[] = manifest.routes.map((r) => {
    const eager = r.eagerIslandChunks ?? r.islandChunks
    const directRoute = manifest.directEagerIslands === true
      && manifest.runtimeOnEveryPage !== true
      && r.usesRegion !== true
      && r.islandChunks.length > 0
      && eager.length === r.islandChunks.length
    const eagerJsRoots: string[] = []
    if (((r.islandChunks.length > 0 && !directRoute) || manifest.runtimeOnEveryPage === true) && manifest.runtimeScript !== undefined)
      eagerJsRoots.push(manifest.runtimeScript)
    if (r.usesRegion === true && manifest.regionScript !== undefined)
      eagerJsRoots.push(manifest.regionScript)
    for (const c of eager)
      eagerJsRoots.push(c)
    const islands: RouteIsland[] = []
    for (const chunk of r.islandChunks) {
      const origin = origins.get(chunk)
      if (origin !== undefined)
        islands.push({ ...origin, eager: eager.includes(chunk) })
    }

    const jsSet = collectTransitiveJs(eagerJsRoots)
    let jsRaw = 0
    let jsGzip = 0
    for (const u of jsSet) {
      const s = getSize(u)
      jsRaw += s.raw
      jsGzip += s.gzip
    }

    const cssList = r.styles ?? manifest.styles
    let cssRaw = 0
    let cssGzip = 0
    for (const u of cssList) {
      const s = getSize(u)
      cssRaw += s.raw
      cssGzip += s.gzip
    }

    const headUrls = firstLoadUrls([...manifest.headTags ?? [], ...r.headTags ?? []].join(''))
    const load = measureFirstLoad([...cssList, ...eagerJsRoots, ...headUrls], locate)
    const ecoIndex = prerenderBaseDir !== undefined
      ? measureRouteEcoIndex(r, { prerenderBaseDir, locate })
      : undefined

    return {
      path: r.path,
      fonts: load.fonts,
      firstLoad: load.total,
      jsRaw,
      jsGzip,
      cssRaw,
      cssGzip,
      jsFiles: jsSet.size,
      cssFiles: cssList.length,
      islands,
      ...(ecoIndex !== undefined ? { ecoIndex } : {}),
    }
  })

  let totalJsGzip = 0
  let totalCssGzip = 0
  for (const rel of manifest.assets) {
    const s = getSize(`${prefix}${rel}`)
    if (rel.endsWith('.js'))
      totalJsGzip += s.gzip
    else if (rel.endsWith('.css'))
      totalCssGzip += s.gzip
  }

  const topModules = [...moduleBytes.entries()]
    .map(([path, bytes]) => ({ path, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10)

  return { routes, totalJsGzip, totalCssGzip, topModules }
}

const kb = (b: number): string => `${(b / 1024).toFixed(2)} KB`
const islandLine = (island: RouteIsland): string => `${island.name} (${island.file}) ${island.reason}`

export function formatBundleReport(report: BundleReport): string {
  const hasEco = report.routes.some(r => r.ecoIndex !== undefined)
  const lines = [
    '\n=== PRUNELLE BUNDLE WEIGHT REPORT ===',
    `Total emitted: JS ${kb(report.totalJsGzip)} gz | CSS ${kb(report.totalCssGzip)} gz`,
    '',
    'Route'.padEnd(28) + 'Eager JS (gz)'.padStart(16) + 'CSS (gz)'.padStart(14) + 'Fonts (br)'.padStart(14) + 'First load (br)'.padStart(18) + 'Files'.padStart(10) + (hasEco ? 'EcoIndex'.padStart(12) : ''),
  ]
  for (const r of report.routes) {
    const ecoCell = hasEco
      ? (r.ecoIndex !== undefined ? `${r.ecoIndex.grade} (${Math.round(r.ecoIndex.score)})` : '-').padStart(12)
      : ''
    lines.push(
      r.path.padEnd(28)
      + kb(r.jsGzip).padStart(16)
      + kb(r.cssGzip).padStart(14)
      + kb(r.fonts).padStart(14)
      + kb(r.firstLoad).padStart(18)
      + `${r.jsFiles}j/${r.cssFiles}c`.padStart(10)
      + ecoCell,
    )
    if (r.ecoIndex?.url !== undefined)
      lines.push(`  worst page: ${r.ecoIndex.url} (${r.ecoIndex.dom} DOM, ${r.ecoIndex.requests} req, ${kb(r.ecoIndex.weightBytes)} br, ${r.ecoIndex.ghgGrams} gCO2e)`)
    if (r.ecoIndex?.external !== undefined)
      lines.push(`  ${r.ecoIndex.external} third-party request${r.ecoIndex.external === 1 ? '' : 's'} counted in the EcoIndex but not weighed${r.ecoIndex.url === undefined ? '' : ` (on ${r.ecoIndex.url})`}`)
    for (const island of r.islands)
      lines.push(`  ${island.eager ? 'island' : 'island, deferred'}: ${islandLine(island)}`)
  }
  lines.push('', 'First load is what a first visit downloads besides the page\'s HTML: CSS, eager JS and its imports, fonts, images and icons, brotli.')
  if (hasEco)
    lines.push('EcoIndex is a static estimate (A–G, 0–100): it scores prerendered pages from the build\'s HTML and files (DOM elements, first-visit requests, brotli transfer weight), not from a browser visit, with estimated gCO2e and water per view.')
  if (report.topModules.length > 0) {
    lines.push('', 'Top modules (minified output bytes):')
    for (const m of report.topModules.slice(0, 8))
      lines.push(`  ${kb(m.bytes).padStart(9)}  ${m.path}`)
  }
  return lines.join('\n')
}

export function formatBundleReportJson(report: BundleReport): string {
  return JSON.stringify(report, null, 2)
}

const routeCount = (n: number): string => (n === 1 ? 'one route' : `${n} routes`)

/** Throws naming each route whose eager JS, gzipped, is over `maxBytes`, with the islands it loads with the page; `source` is the setting that set it. */
export function checkJsBudget(report: BundleReport, maxBytes: number, source = '--max-js'): void {
  const over = report.routes.filter(r => r.jsGzip > maxBytes)
  if (over.length === 0)
    return
  const lines = over.map((r) => {
    const eager = r.islands.filter(island => island.eager).map(islandLine)
    return `  ${r.path} ships ${kb(r.jsGzip)} of eager JS: ${eager.length > 0 ? eager.join('; ') : 'the prunelle runtime alone'}`
  })
  throw new Error(`prunelle build: eager JS over ${source} ${kb(maxBytes)} (gzip) on ${routeCount(over.length)}:\n${lines.join('\n')}\nDefer an island with export const hydrate = 'visible', move its state into fewer components, or raise ${source}.`)
}

/** What a route's first visit downloads: its stylesheets, scripts and fonts, or, on a prerendered page, the heaviest page with its HTML and images. */
export const routeFirstLoad = (r: RouteBundleMetrics): number => Math.max(r.firstLoad, r.ecoIndex?.weightBytes ?? 0, r.ecoIndex?.heaviest?.bytes ?? 0)

/** Throws naming each route whose first load, brotli, is over `budget.firstLoad`. */
export function checkFirstLoadBudget(report: BundleReport, maxBytes: number): void {
  const over = report.routes.filter(r => routeFirstLoad(r) > maxBytes)
  if (over.length === 0)
    return
  const lines = over.map((r) => {
    const bytes = routeFirstLoad(r)
    const target = r.ecoIndex?.heaviest !== undefined && r.ecoIndex.heaviest.bytes >= r.firstLoad
      ? r.ecoIndex.heaviest.url
      : r.ecoIndex?.url ?? r.path
    return `  ${target} downloads ${kb(bytes)} on a first visit`
  })
  throw new Error(`prunelle build: first load over budget.firstLoad ${kb(maxBytes)} (brotli) on ${routeCount(over.length)}:\n${lines.join('\n')}\nResize or compress the heaviest images with @prunellejs/images, subset the fonts, defer islands, or raise budget.firstLoad in prunelle.config.ts.`)
}
