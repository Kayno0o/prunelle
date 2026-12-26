// Prunelle single-pass builder:
// - Discovers file routes, nested _layout.tsx, _middleware.ts, _error.tsx, _404.tsx, actions, and automatic islands
// - Builds client (1 pass, minimal runtime + island chunks + action stubs) and server (1 pass)
// - Supports hybrid prerender, --static export, and --compile single-executable builds (lazy-loaded only when requested)

import type { ComplianceConfig } from '../compiler/compliance'
import type { AppRuntimeContext } from '../plugins/context'
import type { PrunellePlugin } from '../plugins/index'
import type { BudgetConfig, PrunelleConfig } from '../plugins/types'
import type { CompileOptions, CompileSourceContext } from './compile'
export type { CompileExplainReport, CompileOptions, CompileTrimOptions } from './compile'
import type { BuildCache } from './graph'
import type { ActionsByFile } from './islands'
import type { BuildManifest } from './manifest'
import type { PublicFiles } from './plugin-host'
import type { BundleReport, IslandOrigin } from './report'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { collectProjectComplianceWarnings, pluginChecksTitle, pluginSetsLang, shouldEmitWarning } from '../compiler/compliance'
import { graphForwardedSrcWarnings, withoutGatedForwardLoads } from '../compiler/compliance-forwarded-calls'
import { formatCodeFrame, formatDiagnostic, formatLoc } from '../compiler/shared'
import { createAppContext, loadConfig, resolvePlugins, runWithAppContext } from '../plugins/index'
import { keepSiteConfigPlugin } from '../plugins/site-config'
import { actionHash } from '../server/action-hash'
import { recordCachedPluginAssets, refreshCacheWatches, relocateCache, restoreCachedPluginAssets } from './cache-state'
import { assertSafeOutDir, fileSize, isHiddenPublicPath, isInNodeModules, normalizeAssetPrefix, relPosix, walkAllFiles, walkRoutes } from './files'
import { loadDiskBuildCache, saveDiskBuildCache } from './disk-cache'
import { ModuleGraph } from './graph'
import { formatIslandValueWarnings } from './island-promote'
import { formatIslandSchemaWarnings } from './island-validation-weight'
import { planIslands } from './islands'
import { assertOwnOutDir, processSuffix, removeDeadProcessDirs, removeStaleStages, stageDirFor, swapStage } from './output'
import { createPluginHost, createPublicFiles } from './plugin-host'
import { preloadZlib } from './precompress'
import { nodeEnvWarning, renderProblems, serverNodeEnvReads } from './render-rules'
import { resolvePrunelleSpecifier } from './resolve'
import { assertNoRouteConflicts, discoverRouteMatchers, fileToRoutePath, hasRouteHandlerExport, missingPathsProblem, normalizeRoutePattern, pageLayoutFiles, routeExportProblem, routeFileProblem, SPECIAL_ROUTE_FILES, staticQueryProblem } from './routes'
import { SERVER_ENTRY_FILE, serverEntrySource } from './server-entry'
import { findServerWorkers, serverWorkerFiles, workerOutput } from './server-workers'
import { findUnknownStatusPages } from './status-pages'

export interface BuildOptions {
  root: string
  routesDir?: string | undefined
  outDir?: string | undefined
  publicDir?: string | undefined
  minify?: boolean | undefined
  assetPrefix?: string | undefined
  site?: string | undefined
  /** `<html lang>` of every page; defaults to `lang` in `prunelle.config.ts`. */
  lang?: string | undefined
  plugins?: PrunellePlugin[] | undefined
  /** Reusable incremental cache for `prunelle dev` (skips re-parsing/re-compiling unchanged files). */
  cache?: BuildCache | undefined
  /** Print a per-route JS/CSS bundle weight report using Bun.build's metafile. */
  analyze?: boolean | undefined
  /** Print the `--analyze` bundle weight report as JSON instead of a human-readable table. */
  analyzeJson?: boolean | undefined
  /** Receives the computed `BundleReport` in-process without printing to stdout (used by `prunelle mcp`). */
  onAnalyze?: ((report: BundleReport) => void) | undefined
  /** Fail the build when a route's eager JS, gzipped, is over this many bytes, naming the route and its islands. */
  maxJs?: number | undefined
  /** Export a static site directly into outDir (dist/) with no server/ folder left behind. */
  static?: boolean | undefined
  /** Run build-time prerendering for routes exporting `prerender = true` (default: true; disabled in `prunelle dev`). */
  prerender?: boolean | undefined
  /** Automatically prerender static pages that read nothing from the request or clock (and have no middleware or `cache` export). */
  autoPrerender?: boolean | undefined
  /** Copy `public/` files into `outDir/public` (default: true; disabled in `prunelle dev` where `public/` is served directly). */
  copyPublic?: boolean | undefined
  /** Compile into a single standalone executable at this path (or true -> dist/server-bin, or CompileOptions for AOT/trim control). */
  compile?: string | boolean | CompileOptions | undefined
  /** Run in development mode (keeps NODE_ENV as development and skips production client asset precompression; auto-detected via PRUNELLE_DEV=1). */
  dev?: boolean | undefined
  /** Write `.br` and `.gz` sidecars for client assets, public files and prerendered pages (defaults to `!dev`, or `true` for `--static`). */
  precompress?: boolean | undefined
  /** Split the server bundle across route chunks (defaults to `dev`; false yields one `_entry.js` for clean `?v=` reloads). */
  splitServer?: boolean | undefined
  /** Explicit NODE_ENV threaded through AppRuntimeContext and client defines without mutating process.env. */
  nodeEnv?: string | undefined
  /** Print the warnings `prunelle check` also reports (default: true; `testApp()` turns them off so each test file does not repeat them). */
  warnings?: boolean | undefined
}

/** The server build a static export renders its pages from, under `.prunelle-cache/`. */
const STATIC_STAGE_PREFIX = '.static-stage-'

/** Everything one build run needs, resolved once from the options and `prunelle.config.ts`. */
interface BuildRun {
  options: BuildOptions
  fileConfig: PrunelleConfig
  root: string
  plugins: PrunellePlugin[]
  routesDir: string
  publicDir: string
  finalOutDir: string
  /** The folder swapped in as `finalOutDir` once every step passed. */
  stageDir: string
  /** Where the build writes: `stageDir`, or for a static export a server build in `.prunelle-cache/` that `stageDir` takes pages from. */
  outDir: string
  stageSuffix: string
  assetPrefix: string
  site: string | undefined
  lang: string | undefined
  publicEnv: readonly string[] | undefined
  /** Byte caps from `budget` in `prunelle.config.ts`, `--max-js` taking over `js`. */
  budget: { js: number | undefined, jsSource: string, firstLoad: number | undefined }
  defaultPort: number | undefined
  compliance: ComplianceConfig | undefined
  consentMaxAge: number | undefined
  autoPrerender: boolean
  minify: boolean
  isDev: boolean
  precompress: boolean
  nodeEnv: string | undefined
  appCtx: AppRuntimeContext
  publicFiles: PublicFiles
  /** Background client JS precompression settled before cleaning up `stageDir` if the build fails mid-flight. */
  pendingPrecompress?: Promise<void> | undefined
}

export async function build(options: BuildOptions): Promise<BuildManifest> {
  if (options.static && options.compile) {
    throw new Error('prunelle build: --static and --compile cannot be used together (static export produces HTML/assets without a server binary).')
  }

  const root = resolve(options.root)
  const isDev = options.dev ?? (process.env.PRUNELLE_DEV === '1' ? (await import('../server/env')).devFromEnv() : false)
  const effectiveNodeEnv = options.nodeEnv ?? (isDev ? undefined : (process.env.NODE_ENV ?? 'production'))
  // Overlap bundle module loading with async `prunelle.config.ts` import.
  const bundleModPromise = import('./bundle')
  const fileConfig = await loadConfig(root, { dev: isDev, nodeEnv: effectiveNodeEnv })
  const budget = options.maxJs !== undefined || fileConfig.budget !== undefined
    ? await resolveBudget(options.maxJs, fileConfig.budget)
    : { js: undefined, jsSource: 'budget.js', firstLoad: undefined }
  const routesDir = resolve(root, options.routesDir ?? fileConfig.routesDir ?? 'src/routes')
  const finalOutDir = resolve(root, options.outDir ?? fileConfig.outDir ?? 'dist')
  const publicDir = resolve(root, options.publicDir ?? fileConfig.publicDir ?? 'public')

  assertSafeOutDir(root, finalOutDir, routesDir, publicDir)

  const cacheBaseDir = join(root, '.prunelle-cache')
  const cacheExisted = existsSync(cacheBaseDir)
  const stageSuffix = processSuffix()
  const stageDir = stageDirFor(finalOutDir, stageSuffix)
  const outDir = options.static ? join(cacheBaseDir, `${STATIC_STAGE_PREFIX}${stageSuffix}`) : stageDir
  const assetPrefix = normalizeAssetPrefix(options.assetPrefix ?? fileConfig.assetPrefix ?? '/_pru')
  assertOwnOutDir(root, finalOutDir)
  removeStaleStages(finalOutDir)
  removeDeadProcessDirs(cacheBaseDir, STATIC_STAGE_PREFIX)
  const site = (options.site ?? fileConfig.site)?.replace(/\/$/, '') || undefined
  const publicFiles = createPublicFiles()
  const appCtx = createAppContext({
    root,
    outDir,
    publicDir: join(outDir, 'public'),
    assetPrefix,
    site,
    dev: isDev,
    nodeEnv: effectiveNodeEnv,
    onRegisterPublicFile: publicFiles.register,
  })

  const run: BuildRun = {
    options, fileConfig, root, plugins: resolvePlugins(keepSiteConfigPlugin(options.plugins, fileConfig.plugins)), routesDir, publicDir, finalOutDir, stageDir, outDir, stageSuffix, assetPrefix, site,
    lang: options.lang ?? fileConfig.lang, publicEnv: fileConfig.publicEnv, budget, defaultPort: fileConfig.port, compliance: fileConfig.compliance,
    consentMaxAge: fileConfig.consent?.maxAge, autoPrerender: options.autoPrerender ?? fileConfig.autoPrerender ?? false, minify: options.minify ?? true, isDev, precompress: options.precompress ?? (options.static === true ? true : !isDev), nodeEnv: effectiveNodeEnv, appCtx, publicFiles,
  }
  try {
    return await runWithAppContext(appCtx, () => runBuild(run, bundleModPromise))
  }
  finally {
    if (run.pendingPrecompress !== undefined)
      await Promise.allSettled([run.pendingPrecompress])
    rmSync(stageDir, { recursive: true, force: true })
    if (options.static) {
      rmSync(outDir, { recursive: true, force: true })
      if (!cacheExisted && existsSync(cacheBaseDir) && readdirSync(cacheBaseDir).length === 0)
        rmSync(cacheBaseDir, { recursive: true, force: true })
    }
  }
}

function emitBuildWarnings(run: BuildRun, graph: ModuleGraph, routeFiles: readonly string[], promotedWarnings: readonly { file: string, warning: { start: number, message: string } }[]): void {
  if (run.options.warnings === false)
    return
  const seen = new Set<string>()
  const emitOne = (file: string, warning: { start: number, message: string }): void => {
    if (isInNodeModules(file) || !shouldEmitWarning(warning, run.compliance, run.site))
      return
    const key = `${file}\0${warning.start}\0${warning.message}`
    if (seen.has(key))
      return
    seen.add(key)
    const rel = relPosix(run.root, file)
    const loc = formatLoc(rel, graph.source(file), warning.start)
    console.warn(formatDiagnostic(loc, warning.message.replaceAll(file, rel), 'warning'))
  }
  const fileWarnings = [...graph.analyses].flatMap(([file, analysis]) => analysis.warnings.map(warning => ({ file, warning })))
  for (const { file, warning } of [...withoutGatedForwardLoads(fileWarnings, graph), ...promotedWarnings, ...graphForwardedSrcWarnings(graph)])
    emitOne(file, warning)
  if (!run.isDev) {
    const projectWarnings = collectProjectComplianceWarnings({ root: run.root, srcDir: join(run.root, 'src'), routesDir: run.routesDir, publicDir: run.publicDir, routeFiles, analyses: graph.analyses, source: file => graph.source(file), compliance: run.compliance, consentMaxAge: run.consentMaxAge, site: run.site, lang: run.lang, langFromPlugin: pluginSetsLang(run.plugins), titleChecked: pluginChecksTitle(run.plugins) })
    for (const warning of projectWarnings)
      console.warn(warning)
  }
}

/** Plans the islands, then runs the rules `prunelle check` also runs on the whole graph: what server code renders wrong, and dynamic prerendered routes with no `paths()`. Throws them all at once, each placed with a code frame. */
async function planCheckedIslands(root: string, routesDir: string, graph: ModuleGraph, pageFiles: string[], specialFiles: string[], isStatic: boolean, warnings: boolean): Promise<ReturnType<typeof planIslands>> {
  const islands = planIslands(graph, root, pageFiles, specialFiles)
  const placed: string[] = []
  const place = (file: string, offset: number, message: string): void => {
    const source = graph.source(file)
    placed.push(`${formatDiagnostic(formatLoc(relPosix(root, file), source, offset), message)}\n${formatCodeFrame(source, offset)}`)
  }
  const configFile = join(root, 'prunelle.config.ts')
  for (const [file, analysis] of graph.analyses) {
    const rel = relPosix(root, file)
    for (const offset of file === configFile || !warnings ? [] : serverNodeEnvReads(analysis, islands, file))
      console.warn(formatDiagnostic(formatLoc(rel, graph.source(file), offset), nodeEnvWarning(rel), 'warning'))
    if (!file.endsWith('.tsx') || isInNodeModules(file))
      continue
    for (const problem of renderProblems(analysis, islands, file, rel, 'prunelle build'))
      place(file, problem.offset, problem.message)
  }
  for (const file of pageFiles) {
    const analysis = graph.analyses.get(file)!
    const problem = missingPathsProblem(analysis, normalizeRoutePattern(fileToRoutePath(routesDir, file)), isStatic) ?? staticQueryProblem(analysis, isStatic)
    if (problem !== undefined)
      place(file, problem.offset, `prunelle build: ${problem.message}`)
  }
  if (pageFiles.some(f => graph.analyses.get(f)?.cache !== undefined)) {
    const { findCachedRoutePrivateReads } = await import('../compiler/cacheability')
    const cacheProblems = findCachedRoutePrivateReads({
      graph,
      pageFiles,
      layoutsFor: file => pageLayoutFiles(routesDir, file, graph.analyses.get(file)),
      toRel: file => relPosix(root, file),
      tool: 'prunelle build',
    })
    for (const problem of cacheProblems)
      place(problem.file, problem.offset, problem.message)
  }
  if (placed.length > 0)
    throw new Error(placed.join('\n\n'))
  return islands
}

function validateRoutesAndMatchers(root: string, routesDir: string, allRouteFiles: readonly string[], specialFiles: readonly string[], candidateFiles: readonly string[], graph: ModuleGraph): { pageFiles: string[], customMatchers: Map<string, string> } {
  const unknownStatus = findUnknownStatusPages(root, allRouteFiles)
  if (unknownStatus.length > 0)
    throw new Error(`prunelle build: ${unknownStatus[0]!.message}`)
  const routesRel = relPosix(root, routesDir)
  for (const f of [...specialFiles, ...candidateFiles]) {
    const analysis = graph.analyses.get(f)!
    const problem = routeFileProblem(analysis, relPosix(root, f), routesRel) ?? routeExportProblem(analysis, relPosix(root, f))
    if (problem !== undefined)
      throw new Error(`prunelle build: ${problem}`)
  }
  // A file exporting only actions stays in routes/ for its folder's middleware.
  const pageFiles = candidateFiles.filter(f => hasRouteHandlerExport(graph.analyses.get(f)!))
  assertNoRouteConflicts(root, routesDir, pageFiles)
  const { customFiles, problems } = discoverRouteMatchers({
    root,
    routesDir,
    routeFiles: [...specialFiles, ...pageFiles],
    loadAnalysis: file => graph.load(file),
  })
  if (problems.length > 0)
    throw new Error(`prunelle build: ${problems[0]!.message}`)
  return { pageFiles, customMatchers: customFiles }
}

function collectActionsByFile(graph: ModuleGraph, root: string, assetPrefix: string): ActionsByFile {
  const actionsByFile: ActionsByFile = new Map()
  for (const [file, analysis] of graph.analyses) {
    if (analysis.exportedActions.length > 0) {
      const rel = relPosix(root, file)
      actionsByFile.set(file, analysis.exportedActions.map(exportName => ({
        exportName,
        url: `${assetPrefix}/action/${actionHash(rel, exportName)}`,
      })))
    }
  }
  return actionsByFile
}

function copyPublicFiles(publicDir: string, outPublicDir: string, publicFiles: PublicFiles, copyPublic: boolean): void {
  for (const abs of walkAllFiles(publicDir).sort()) {
    const rel = relative(publicDir, abs)
    if (isHiddenPublicPath(rel))
      continue
    publicFiles.register(rel)
    if (copyPublic) {
      mkdirSync(dirname(join(outPublicDir, rel)), { recursive: true })
      copyFileSync(abs, join(outPublicDir, rel))
    }
  }
}

function collectNonEmptyClientAssets(
  clientDir: string,
  assetPrefix: string,
  client: { assetFiles: readonly string[], srcCssToUrl: Map<string, string>, islandCssUrl: Map<string, string>, styleUrls: string[] },
): { assets: string[], builtClientAssets: Set<string> } {
  const assets: string[] = []
  const dropped = new Set<string>()
  for (const rel of client.assetFiles) {
    const abs = join(clientDir, rel)
    const size = fileSize(abs)
    if (size === 0 || size === undefined) {
      if (size === 0)
        rmSync(abs, { force: true })
      dropped.add(`${assetPrefix}/${rel}`)
    }
    else {
      assets.push(rel)
    }
  }
  if (dropped.size > 0) {
    for (const map of [client.srcCssToUrl, client.islandCssUrl]) {
      for (const [k, url] of map) {
        if (dropped.has(url))
          map.delete(k)
      }
    }
    client.styleUrls = client.styleUrls.filter(url => !dropped.has(url))
  }
  return { assets, builtClientAssets: new Set(assets) }
}

async function validateAppForms(run: BuildRun, routeFiles: readonly string[], graph: ModuleGraph, hasActions: boolean): Promise<void> {
  if (!hasActions)
    return
  const { checkAppForms } = await import('../cli/check-forms')
  const formCheck = await checkAppForms({ root: run.root, routesDir: run.routesDir, routeFiles, graph, compliance: run.compliance })
  if (formCheck.errors.length > 0)
    throw new Error(formCheck.errors.join('\n'))
  if (!run.isDev && run.options.warnings !== false) {
    for (const warning of formCheck.warnings)
      console.warn(warning)
  }
}

/** The app's folder when a server file lives outside the routes folder, else the routes folder. */
function serverRootFor(root: string, routesDir: string, ...outsideRoutes: boolean[]): string {
  return outsideRoutes.includes(true) ? root : routesDir
}

function openBuildCache(root: string, explicit: BuildCache | undefined): { diskCache: BuildCache | undefined, activeCache: BuildCache } {
  const diskCache = explicit === undefined ? loadDiskBuildCache(root) : undefined
  return { diskCache, activeCache: explicit ?? diskCache! }
}

async function runBuild(run: BuildRun, bundleModPromise: Promise<typeof import('./bundle')>): Promise<BuildManifest> {
  const { options, root, plugins, routesDir, outDir, assetPrefix, isDev, publicFiles } = run
  const clientDir = join(outDir, 'client')
  const serverDir = join(outDir, 'server')
  const isStatic = options.static === true

  const allRouteFiles = walkRoutes(routesDir).sort()
  const specialFiles = allRouteFiles.filter(f => SPECIAL_ROUTE_FILES.has(basename(f)))
  const candidateFiles = allRouteFiles.filter(f => !basename(f).startsWith('_'))
  const rootLayoutSrc = join(routesDir, '_layout.tsx')
  const errorSrc = join(routesDir, '_error.tsx')
  const notFoundSrc = join(routesDir, '_404.tsx')
  const hasRootLayout = existsSync(rootLayoutSrc)
  const hasErrorFile = existsSync(errorSrc)
  const hasNotFoundFile = existsSync(notFoundSrc)

  // Every reachable .ts/.tsx file is analyzed & validated BEFORE wiping outDir, so build errors keep the last working dist/.
  // prunelle.config.ts enters the graph too, so an action or component reached only from it is analyzed and gets its URL.
  const configSrc = join(root, 'prunelle.config.ts')
  const hasConfigFile = existsSync(configSrc)
  const { diskCache, activeCache } = openBuildCache(root, options.cache)
  const graph = new ModuleGraph(root, activeCache)
  for (const f of [...specialFiles, ...candidateFiles, ...(hasConfigFile ? [configSrc] : [])])
    graph.load(f)

  const { pageFiles, customMatchers } = validateRoutesAndMatchers(root, routesDir, allRouteFiles, specialFiles, candidateFiles, graph)
  const customMatcherFiles = [...new Set(customMatchers.values())]

  const actionsByFile = collectActionsByFile(graph, root, assetPrefix)
  const islands = await planCheckedIslands(root, routesDir, graph, pageFiles, specialFiles, isStatic, options.warnings !== false)
  await validateAppForms(run, allRouteFiles, graph, actionsByFile.size > 0)

  mkdirSync(clientDir, { recursive: true })
  mkdirSync(serverDir, { recursive: true })
  const pluginCssFiles = plugins
    .flatMap(p => p.css ?? [])
    .map(c => resolve(root, c))
    .filter(c => existsSync(c))
  const wantsAnalyze = wantsBundleAnalysis(run)
  const { workers, warnings: workerWarnings } = findServerWorkers(graph, islands.clientFiles)
  if (!isDev && options.warnings !== false) {
    for (const warning of workerWarnings)
      console.warn(warning)
  }
  const env = { root, outDir, clientDir, serverDir, assetPrefix, lang: run.lang, publicEnv: run.publicEnv, isStatic, minify: run.minify, isDev, splitServer: options.splitServer ?? isDev, nodeEnv: run.nodeEnv, analyze: wantsAnalyze, graph, cache: activeCache, plugins, actionsByFile, islands, workers, compile: Boolean(options.compile) }

  const routeEntryFiles = new Set([...specialFiles, ...pageFiles])
  const standaloneActionFiles = [...actionsByFile.keys()].filter(f => !routeEntryFiles.has(f))
  // `_entry.js` imports all of these; each stays an entrypoint so its code lands in a content-named chunk that `prunelle dev` keeps loaded while it is unchanged.
  const bundledModules = [...specialFiles, ...pageFiles, ...standaloneActionFiles, ...customMatcherFiles]
  const serverEntries = [...bundledModules, ...(hasConfigFile ? [configSrc] : [])]
  const serverRoot = serverRootFor(root, routesDir, standaloneActionFiles.length > 0, customMatcherFiles.length > 0, hasConfigFile, workers.size > 0)
  const toOutRel = (srcFile: string): string =>
    relPosix(outDir, join(serverDir, relative(serverRoot, srcFile).replace(/\.(tsx|ts)$/, '.js')))
  const activeConfigSrc = hasConfigFile ? configSrc : undefined
  const serverEntryModules = bundledModules.map(file => ({ file, key: toOutRel(file), source: relPosix(root, file) }))
  const serverEntry = {
    file: join(serverRoot, SERVER_ENTRY_FILE),
    source: serverEntrySource({
      modules: serverEntryModules,
      config: activeConfigSrc !== undefined ? { file: activeConfigSrc, source: relPosix(root, activeConfigSrc) } : undefined,
      assembler: 'prunelle/internal/app-entry',
    }),
  }
  if (existsSync(serverEntry.file))
    throw new Error(`prunelle build: ${relPosix(root, serverEntry.file)} is the path of prunelle's server entry; rename that file.`)

  const canPrecompressClientJs = run.precompress && !isDev && !isStatic
  if (run.precompress && !isDev)
    preloadZlib()
  // Overlap `manifest.ts` (+ `cookie-inventory`) loading with native `Bun.build` worker threads.
  const manifestModPromise = import('./manifest')
  const { buildClient, buildServer, linkOrCopyFile, pluginBunPlugins, runParallelIslandBuild, setPrunedClientCss, standaloneCssFiles } = await bundleModPromise
  const clientSkipsBefore = options.cache?.stats.clientSkips ?? 0
  const serverSkipsBefore = options.cache?.stats.serverSkips ?? 0
  const clientPass = async () => {
    const built = await buildClient(env, standaloneCssFiles(graph, pluginCssFiles, islands.cssFiles), canPrecompressClientJs)
    run.pendingPrecompress = built.precompressPromise
    return built
  }
  const runServer = (chunks: Map<string, string>) => buildServer(env, serverEntries, serverRoot, chunks, serverEntry)
  const client = islands.targets.size === 0
    ? (await Promise.all([clientPass(), runServer(new Map())]))[0]
    : options.cache === undefined
      ? await runParallelIslandBuild(islands.targets.keys(), clientPass, runServer)
      : await clientPass().then(async (built) => { await runServer(built.islandChunks); return built })

  const anyPassSkipped = options.cache !== undefined
    && (options.cache.stats.clientSkips > clientSkipsBefore || options.cache.stats.serverSkips > serverSkipsBefore)

  if (options.cache !== undefined)
    refreshCacheWatches(options.cache, graph, [...pluginCssFiles, ...(hasConfigFile ? [configSrc] : [])])

  const { assets, builtClientAssets } = collectNonEmptyClientAssets(clientDir, assetPrefix, client)

  const { appCookiesOf, buildActionEntries, buildRouteEntries, clientBuildId } = await manifestModPromise
  const { routes, statusPages, globalStyles, routeSourceFiles, globalSourceFiles } = buildRouteEntries({
    graph, islands, islandChunks: client.islandChunks, srcCssToUrl: client.srcCssToUrl, islandCssUrl: client.islandCssUrl,
    routesDir, pageFiles, specialFiles, pluginCssFiles, isStatic, autoPrerender: run.autoPrerender, toOutRel,
  })
  const paramMatchers = customMatchers.size > 0
    ? Object.fromEntries([...customMatchers.entries()].map(([name, file]) => [name, toOutRel(file)]))
    : undefined

  // public/ files are listed in the manifest and copied into outDir/public (`prunelle dev` serves public/ directly instead)
  const outPublicDir = join(outDir, 'public')
  copyPublicFiles(run.publicDir, outPublicDir, publicFiles, options.copyPublic !== false)

  const host = createPluginHost({
    plugins, appCtx: run.appCtx, root, routesDir, outDir, clientDir, outPublicDir, publicDir: run.publicDir, assetPrefix, site: run.site, minify: run.minify,
    isStatic, isDev, precompress: run.precompress, precompressed: client.precompressedPaths, routes, statusPages, routeSourceFiles, globalSourceFiles, publicFiles, assets, styleUrls: client.styleUrls, globalStyles,
  })
  await host.runBuild()
  restoreCachedPluginAssets(options.cache, clientDir, assets, anyPassSkipped, linkOrCopyFile)
  const consolidated = client.styleUrls.length > 0 || globalStyles.length > 0
    ? (await import('./style-bundles')).consolidateStylesheets({
        clientDir, assetPrefix, minify: run.minify, isDev, srcCssToUrl: client.srcCssToUrl, capturePruned: options.cache !== undefined,
        routes, statusPages, globalStyles, assets, styleUrls: client.styleUrls,
      })
    : { emitted: new Set<string>(), pruned: undefined }
  if (consolidated.pruned !== undefined)
    setPrunedClientCss(options.cache, consolidated.pruned)
  await host.precompressOutput(client.emittedBytes)

  const manifest: BuildManifest = {
    runtimeScript: client.runtimeScript, regionScript: client.regionScript, reviveScript: client.reviveScript, chunkImports: client.chunkImports, runtimeOnEveryPage: plugins.some(p => Boolean(p.clientEntry)), directEagerIslands: client.directEagerIslands,
    styles: client.styleUrls,
    globalStyles,
    ...(host.headTags.length > 0 ? { headTags: host.headTags } : {}),
    routes,
    ...(hasRootLayout ? { rootLayoutFile: toOutRel(rootLayoutSrc) } : {}),
    errorFile: hasErrorFile ? toOutRel(errorSrc) : undefined,
    notFoundFile: hasNotFoundFile ? toOutRel(notFoundSrc) : undefined,
    ...(statusPages.length > 0 ? { statusPages } : {}),
    ...(paramMatchers !== undefined ? { paramMatchers } : {}),
    ...(workers.size > 0 ? { workers: serverWorkerFiles(workers).map(f => relPosix(outDir, join(serverDir, workerOutput(serverRoot, f)))) } : {}),
    actions: buildActionEntries(actionsByFile, routesDir, toOutRel),
    islands: Object.fromEntries(client.islandChunks),
    assets,
    publicFiles: publicFiles.files,
    ...(Object.keys(host.pluginData).length > 0 ? { pluginData: host.pluginData } : {}),
    ...appCookiesOf(graph),
  }
  manifest.buildId = clientBuildId(manifest)
  const writeManifest = (): void => writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  writeManifest()
  // Run advisory warnings and IDE route types while background Brotli Q11 compression finishes on libuv workers.
  emitBuildWarnings(run, graph, allRouteFiles, islands.promotedWarnings)
  if (!isDev && options.warnings !== false)
    emitIslandWarnings(run, graph, islands, client, clientDir, assetPrefix)
  if (existsSync(join(root, 'tsconfig.json')))
    (await import('./route-types')).writeRouteTypes(root, routesDir, pageFiles, serverEntries)
  const analyzeOrigins = wantsAnalyze
    ? (await import('./report')).islandOrigins(islands, client.islandChunks, graph, root)
    : undefined

  const compileSource = compileSourceFor(run, env, activeConfigSrc, serverRoot, client.islandChunks, serverEntryModules, workers)

  await landBuild(run, { manifest, writeManifest, host, env, pluginBunPlugins, assets, builtClientAssets, consolidatedCssAssets: consolidated.emitted, hasNotFoundFile, metafile: client.metafile, analyzeOrigins, outPublicDir, pendingPrecompress: client.precompressPromise, compileSource })
  saveDiskBuildCache(root, diskCache)
  return manifest
}

function emitIslandWarnings(
  run: BuildRun,
  graph: ModuleGraph,
  islands: ReturnType<typeof planIslands>,
  client: { metafile: Bun.BuildOutput['metafile'], islandChunks: Map<string, string> },
  clientDir: string,
  assetPrefix: string,
): void {
  const { root, compliance } = run
  for (const warning of formatIslandValueWarnings(islands.valueUses, root, graph, f => graph.source(f), compliance))
    console.warn(warning)
  for (const warning of formatIslandSchemaWarnings(graph, islands, f => graph.source(f), compliance, { metafile: client.metafile, clientDir, assetPrefix, islandChunks: client.islandChunks }))
    console.warn(warning)
}

function compileSourceFor(run: BuildRun, env: CompileSourceContext['env'], configSrc: string | undefined, serverRoot: string, islandChunks: Map<string, string>, bundledModules: CompileSourceContext['bundledModules'], workers: ReturnType<typeof findServerWorkers>['workers']): CompileSourceContext | undefined {
  return run.options.compile ? { env, fileConfig: run.fileConfig, configSrc, serverRoot, islandChunks, bundledModules, workerFiles: serverWorkerFiles(workers) } : undefined
}

interface BuiltOutput {
  manifest: BuildManifest
  writeManifest: () => void
  host: ReturnType<typeof createPluginHost>
  env: Parameters<typeof import('./bundle').pluginBunPlugins>[0]
  pluginBunPlugins: typeof import('./bundle').pluginBunPlugins
  assets: string[]
  builtClientAssets: ReadonlySet<string>
  consolidatedCssAssets: ReadonlySet<string>
  hasNotFoundFile: boolean
  metafile: Bun.BuildOutput['metafile']
  analyzeOrigins: Map<string, IslandOrigin> | undefined
  outPublicDir: string
  pendingPrecompress?: Promise<void> | undefined
  compileSource?: CompileSourceContext | undefined
}

async function resolveBudget(maxJs: number | undefined, budget: BudgetConfig | undefined): Promise<BuildRun['budget']> {
  const { parseByteSize } = await import('./byte-size')
  const budgetBytes = (value: number | string | undefined, key: string): number | undefined => {
    if (value === undefined)
      return undefined
    const bytes = parseByteSize(value)
    if (bytes === undefined)
      throw new Error(`prunelle: ${key} in prunelle.config.ts is ${JSON.stringify(value)}, not a size: give bytes or KB, e.g. ${key.endsWith('js') ? '\'40kb\'' : '\'500kb\''}.`)
    return bytes
  }
  const js = budgetBytes(budget?.js, 'budget.js')
  return {
    js: maxJs ?? js,
    jsSource: maxJs !== undefined ? '--max-js' : 'budget.js',
    firstLoad: budgetBytes(budget?.firstLoad, 'budget.firstLoad'),
  }
}

function wantsBundleAnalysis(run: BuildRun): boolean {
  const { options, budget } = run
  return options.analyze === true || options.analyzeJson === true || budget.js !== undefined || budget.firstLoad !== undefined || options.onAnalyze !== undefined
}

async function emitBundleAnalysis(run: BuildRun, built: BuiltOutput, clientDir: string, prerenderBaseDir: string | undefined): Promise<void> {
  const { options, assetPrefix, budget } = run
  if (!wantsBundleAnalysis(run))
    return
  const { analyzeBundleWeights, checkFirstLoadBudget, checkJsBudget, formatBundleReport, formatBundleReportJson } = await import('./report')
  const report = analyzeBundleWeights(built.manifest, clientDir, assetPrefix, built.metafile, built.analyzeOrigins, [built.outPublicDir, run.publicDir], prerenderBaseDir)
  options.onAnalyze?.(report)
  if (options.analyzeJson === true)
    console.log(formatBundleReportJson(report))
  else if (options.analyze === true)
    console.log(formatBundleReport(report))
  if (budget.js !== undefined)
    checkJsBudget(report, budget.js, budget.jsSource)
  if (budget.firstLoad !== undefined)
    checkFirstLoadBudget(report, budget.firstLoad)
}

/** Prerenders, runs the plugins' after-prerender hooks, exports or carries the previous build's dropped files, compiles, then swaps the stage in. */
async function landBuild(run: BuildRun, built: BuiltOutput): Promise<void> {
  const { options, root, plugins, outDir, assetPrefix, isDev, publicFiles } = run
  const { manifest, writeManifest, host, env, assets, builtClientAssets, consolidatedCssAssets, hasNotFoundFile } = built
  const clientDir = join(outDir, 'client')
  const isStatic = options.static === true

  // Hybrid prerendering / static export (skipped in `prunelle dev`, where routes render on-demand)
  const prerenderRoutes = options.prerender !== false || isStatic ? manifest.routes.filter(r => r.prerender) : []
  const prerenderDir = isStatic ? run.stageDir : join(outDir, 'prerendered')
  const prerendered = prerenderRoutes.length > 0 || isStatic
    ? await (await import('./prerender')).prerender({ root, outDir, assetPrefix, site: run.site, plugins, pluginOverride: options.plugins, isDev, nodeEnv: run.nodeEnv, isStatic, prerenderDir, routes: prerenderRoutes, routesDir: run.routesDir })
    : undefined

  try {
    const staticMod = isStatic ? await import('./static') : undefined
    const staticNotFoundOpts = {
      stageDir: prerenderDir, site: run.site, isDev, manifest, entry: prerendered?.entry,
      pluginOverride: options.plugins, app: prerendered?.app, errorFor: prerendered?.errorFor, hasNotFoundFile,
    }
    if (staticMod !== undefined)
      await staticMod.emitStaticNotFoundPages(staticNotFoundOpts)
    const ranAfterPrerender = await host.runAfterPrerender(isStatic ? prerenderDir : outDir)
    recordCachedPluginAssets(options.cache, clientDir, assets, builtClientAssets, consolidatedCssAssets)
    await host.precompressOutput()
    if (Object.keys(host.pluginData).length > 0)
      manifest.pluginData = host.pluginData
    if (built.pendingPrecompress !== undefined)
      await built.pendingPrecompress
    await emitBundleAnalysis(run, built, clientDir, prerendered !== undefined ? (isStatic ? prerenderDir : outDir) : undefined)

    if (staticMod !== undefined) {
      await staticMod.exportStatic({
        ...staticNotFoundOpts,
        root: run.root, finalOutDir: run.finalOutDir, outDir, clientDir, assetPrefix, assets, publicFiles,
        notFoundEmitted: true, precompress: run.precompress, stageSuffix: run.stageSuffix,
      })
    }
    else if (prerenderRoutes.length > 0 || ranAfterPrerender) {
      writeManifest()
    }
  }
  finally {
    await prerendered?.app?.dispose?.()
  }

  if (!isStatic && !isDev) {
    if (existsSync(run.finalOutDir)) {
      const { carryPreviousAssets } = await import('./carry')
      const carried = carryPreviousAssets(run.finalOutDir, outDir, 'client', manifest.assets)
      if (carried.length > 0) {
        manifest.carriedAssets = carried
        writeManifest()
      }
    }
    else {
      // Record this build's client assets so the next deploy can carry dropped chunks without eagerly importing `./carry` on clean builds.
      writeFileSync(join(outDir, '.prunelle-assets.json'), JSON.stringify({ dir: 'client', assets: [...manifest.assets], carried: [] }))
    }
  }

  if (options.compile) {
    const { compileExecutable, compileOutfile } = await import('./compile')
    const compileOpts = typeof options.compile === 'object' ? options.compile : undefined
    await compileExecutable({
      root,
      outDir,
      clientDir,
      manifest,
      assetPrefix,
      site: options.site !== undefined ? run.site : undefined,
      defaultPort: run.defaultPort,
      outfile: compileOutfile(options.compile, root, outDir, run.finalOutDir),
      aot: compileOpts?.aot,
      runtime: compileOpts?.runtime,
      trim: compileOpts?.trim,
      allowEval: compileOpts?.allowEval,
      aotRecordOrder: compileOpts?.aotRecordOrder,
      aotOrder: compileOpts?.aotOrder,
      explain: compileOpts?.explain,
      onExplain: compileOpts?.onExplain,
      source: built.compileSource,
      resolvePrunelleSpecifier,
      bunPlugins: built.pluginBunPlugins(env, 'compile'),
    })
  }

  if (!isStatic) {
    swapStage(outDir, run.finalOutDir, run.stageSuffix)
    relocateCache(options.cache, outDir, run.finalOutDir)
  }
}
