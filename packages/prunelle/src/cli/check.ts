// `prunelle check [dir]`: validates routes, Prunelle compiler & island rules (unified with `prunelle build`), config, and TypeScript types.

import type { IslandIssue, IslandPlan } from '../build/islands'
import type { ModuleAnalysis } from '../compiler/analyze'
import type { ComplianceConfig } from '../compiler/compliance'
import type { AppSurface, CheckPluginContext, CheckRoute, PrunelleConfig, PrunellePlugin } from '../plugins/index'
import { existsSync, readFileSync } from 'node:fs'
import type { CompilerWarning } from '../compiler/mistakes'
import { basename, join, relative, resolve } from 'node:path'
import { isInNodeModules, isNotSourceDir, isTsFile, relPosix, walkFiles, walkRoutes } from '../build/files'
import type { BuildCache } from '../build/graph'
import { loadDiskBuildCache, saveDiskBuildCache } from '../build/disk-cache'
import { ModuleGraph, reviveAnalysis, slimAnalysis } from '../build/graph'
import { formatIslandValueWarnings } from '../build/island-promote'
import { formatIslandSchemaWarnings } from '../build/island-validation-weight'
import { nodeEnvWarning, renderProblems, serverNodeEnvReads } from '../build/render-rules'
import { analyzeIslands } from '../build/islands'
import { resolvePrunelleSpecifier } from '../build/resolve'
import { discoverRouteMatchers, fileToRoutePath, hasRouteHandlerExport, missingPathsProblem, normalizeRoutePattern, pageLayoutFiles, routeExportProblemLocation, routeFileProblem, SPECIAL_ROUTE_FILES } from '../build/routes'
import { writeRouteTypes } from '../build/route-types'
import { findUnknownStatusPages } from '../build/status-pages'
import { analyzeModule } from '../compiler/analyze'
import { findCachedRoutePrivateReads } from '../compiler/cacheability'
import { collectProjectComplianceWarnings, pluginChecksTitle, pluginSetsLang, shouldEmitWarning } from '../compiler/compliance'
import { graphForwardedSrcWarnings, withoutGatedForwardLoads } from '../compiler/compliance-forwarded-calls'
import { collectMistakes, PrunelleMistake, serverOnlyTagError } from '../compiler/mistakes'
import { DIAGNOSTIC_PREFIX_RE, formatDiagnostic, formatLoc } from '../compiler/shared'
import { createAppContext, loadConfig, resolvePlugins, runWithAppContext } from '../plugins/index'
import { collectRequirements } from '../plugins/requires'
import { actionHash } from '../server/action'
import { normalizeConsentConfig } from '../server/consent'
import { HTTP_METHOD_EXPORTS } from '../server/route-table'
import { appSurface } from '../server/surface'
import { cookieWarnings } from './check-consent'
import { checkAppForms } from './check-forms'
import { movedImportWarning, unresolvedImport } from './check-imports'
import { checkAppLinks } from './check-links'
import { checkRegionTargets } from './check-regions'
import { unknownCacheTagWarnings } from './check-cache'
import { experimentalPlugins } from './check-tiers'
import { csrfOffWarnings, externalRedirectWarnings, htmlSinkWarnings, proxyWithoutSiteWarnings, publicDotfileWarnings, securityConfigWarnings } from './check-security'
import type { TypecheckRun } from './typecheck'
import { formatTypecheckError, runAotCheck, runTypecheck, typeErrors } from './typecheck'

export type { TypecheckRun }

export interface CheckResult {
  ok: boolean
  checkedFiles: number
  errors: string[]
  warnings: string[]
  /** The experimental plugins the app's config uses (#501), each named once by package. */
  experimental: string[]
  typecheck: TypecheckRun
}

/** One diagnostic of `prunelle check --json`; one without a place (a typecheck dump) has no file, line or col. */
export interface CheckDiagnostic {
  file?: string
  line?: number
  col?: number
  severity: 'error' | 'warning'
  message: string
}

const DIAGNOSTIC_RE = /^(.+?):(\d+):(\d+): (error|warning): ([\s\S]*)$/
// The `[pwa/manifest-missing]` tag a plugin's warning names its rule with.
const PLUGIN_RULE_RE = /\[([a-z0-9-]+\/[a-z0-9-]+)\]/

export function diagnosticData(text: string, severity: 'error' | 'warning'): CheckDiagnostic {
  const m = DIAGNOSTIC_RE.exec(text)
  if (m === null)
    return { severity, message: text }
  return { file: m[1]!, line: Number(m[2]), col: Number(m[3]), severity: m[4] as 'error' | 'warning', message: m[5]! }
}


function walkTsFiles(dir: string): string[] {
  return walkFiles(dir, {
    skipDir: isNotSourceDir,
    keep: entry => isTsFile(entry.name) && !entry.name.endsWith('.d.ts'),
  })
}

function sourceOf(file: string, sources: Map<string, string>): string {
  let code = sources.get(file)
  if (code === undefined) {
    code = readFileSync(file, 'utf8')
    sources.set(file, code)
  }
  return code
}

function locOf(root: string, file: string, sources: Map<string, string>, offset = 0): string {
  const rel = relPosix(root, file)
  const code = sources.get(file)
  return code !== undefined ? formatLoc(rel, code, offset) : `${rel}:1:1`
}

function normalizeDiagnosticPath(root: string, file: string, message: string): string {
  const rel = relPosix(root, file)
  const relMessage = message.replaceAll(file, rel)
  if (DIAGNOSTIC_PREFIX_RE.test(relMessage))
    return relMessage
  return formatDiagnostic(`${rel}:1:1`, relMessage)
}

// Analyzes a file once, reporting every compiler mistake or parse error at its place. A file whose analysis stopped short is remembered in `unparsable` so later graph walks do not re-report it.
function loadCheckedModule(
  file: string,
  root: string,
  analyses: Map<string, ModuleAnalysis>,
  sources: Map<string, string>,
  unparsable: Set<string>,
  errors: string[],
  fileWarnings: { file: string, warning: CompilerWarning }[],
  compliance?: ComplianceConfig | undefined,
  site?: string | undefined,
  diskCache?: BuildCache | undefined,
  graph?: ModuleGraph | undefined,
): ModuleAnalysis | undefined {
  const existing = analyses.get(file)
  if (existing !== undefined)
    return existing
  if (unparsable.has(file) || !isTsFile(file))
    return undefined
  const stamp = diskCache !== undefined && graph !== undefined ? graph.stamp(file) : undefined
  const cached = stamp !== undefined ? diskCache!.analyses.get(file) : undefined
  if (cached !== undefined && cached.size === stamp!.size) {
    let hit = cached.mtimeMs === stamp!.mtimeMs
    if (!hit && cached.hash !== undefined) {
      const code = sourceOf(file, sources)
      if (Bun.hash(code).toString(36) === cached.hash) {
        cached.mtimeMs = stamp!.mtimeMs
        diskCache!.dirty = true
        hit = true
      }
    }
    if (hit) {
      const code = cached.mtimeMs === stamp!.mtimeMs ? cached.code : sourceOf(file, sources)
      sources.set(file, code)
      const revived = reviveAnalysis(cached.analysis, code)
      analyses.set(file, revived)
      for (const w of revived.warnings) {
        if (!isInNodeModules(file) && shouldEmitWarning(w, compliance, site))
          fileWarnings.push({ file, warning: w })
      }
      return revived
    }
  }
  const code = sourceOf(file, sources)
  const { value, mistakes, error } = collectMistakes(() => analyzeModule(file, code))
  const rel = relPosix(root, file)
  for (const m of mistakes)
    errors.push(formatDiagnostic(locOf(root, file, sources, m.start), m.message.replaceAll(file, rel)))
  if (value !== undefined) {
    analyses.set(file, value)
    if (mistakes.length === 0 && diskCache !== undefined && stamp !== undefined) {
      diskCache.analyses.set(file, { mtimeMs: stamp.mtimeMs, size: stamp.size, hash: Bun.hash(code).toString(36), code, analysis: slimAnalysis(value) })
      diskCache.dirty = true
    }
    for (const w of value.warnings) {
      if (!isInNodeModules(file) && shouldEmitWarning(w, compliance, site))
        fileWarnings.push({ file, warning: w })
    }
    return value
  }
  unparsable.add(file)
  const msg = error instanceof Error ? error.message : String(error)
  errors.push(error instanceof PrunelleMistake && error.start !== undefined
    ? formatDiagnostic(locOf(root, file, sources, error.start), msg.replaceAll(file, rel))
    : normalizeDiagnosticPath(root, file, msg))
  return undefined
}

interface GraphWarnings {
  graph: Parameters<typeof withoutGatedForwardLoads>[1]
  /** The per-file warnings, held back until the graph shows which a component's own gate takes back. */
  fileWarnings: readonly { file: string, warning: CompilerWarning }[]
  promoted: readonly { file: string, warning: CompilerWarning }[]
  unparsable: ReadonlySet<string>
  root: string
  sources: Map<string, string>
  compliance: ComplianceConfig | undefined
  site: string | undefined
}

// The per-file warnings but those for a component call whose component renders that URL only inside its own gate, then the ones only the whole graph shows: promoted ones and a component's forwarded `src`.
function pushGraphWarnings({ graph, fileWarnings, promoted, unparsable, root, sources, compliance, site }: GraphWarnings, warnings: string[]): void {
  const liveFileWarnings = fileWarnings.filter(({ file, warning }) => graph.analyses.get(file)?.warnings.includes(warning) ?? true)
  const graphWide = [...promoted, ...graphForwardedSrcWarnings(graph, unparsable)].filter(({ file, warning }) => !isInNodeModules(file) && shouldEmitWarning(warning, compliance, site))
  for (const { file, warning } of [...withoutGatedForwardLoads(liveFileWarnings, graph, unparsable), ...graphWide])
    warnings.push(formatDiagnostic(locOf(root, file, sources, warning.start), warning.message.replaceAll(file, relPosix(root, file)), 'warning'))
}

function formatIslandIssue(issue: IslandIssue, root: string, sources: Map<string, string>): string {
  const rel = relPosix(root, issue.file)
  switch (issue.kind) {
    case 'async-interactive':
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), `prunelle check: async route component cannot use browser interactivity (${issue.reason}). Move interactive state/handlers into a non-async component and render it from the async page.`)
    case 'server-only-tag':
      return formatDiagnostic(locOf(root, issue.file, sources, issue.serverOnly.offset), serverOnlyTagError(rel, issue.serverOnly).message)
    case 'special-interactive':
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), `prunelle check: ${rel} uses browser interactivity (${issue.reason}), but it renders on the server only. Move the interactive part into a component and render that component from ${rel}.`)
    case 'interactive-action':
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), `prunelle check: ${rel} exports server action "${issue.name}" and also uses browser interactivity${issue.reason ? ` (${issue.reason})` : ''}: server action code would leak into the browser bundle. Move "${issue.name}" into a separate non-interactive file (e.g. a .ts actions module).`)
    case 'action-export': {
      const verb = issue.reexport ? 're-exports' : 'imports'
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), `prunelle check: ${verb} non-action "${issue.name}" from server action file ${relPosix(root, issue.target)}. Move ${issue.name} into a module without actions.`)
    }
    case 'server-only-import': {
      const islandRel = relPosix(root, issue.island)
      const message = issue.reexport
        ? `prunelle check: re-exports from server-only module "${issue.source}" and is reachable from the island in ${islandRel}.`
        : issue.file === issue.island
          ? `prunelle check: interactive island imports server-only module "${issue.source}". Move server logic to a server action or async server component.`
          : `prunelle check: imports server-only module "${issue.source}" and is reachable from the island in ${islandRel}. Move server logic to a server action or async server component.`
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), message)
    }
    case 'private-env': {
      const isImportMeta = issue.envKind === 'process' && sources.get(issue.file)?.slice(issue.offset, issue.offset + 15).startsWith('import.meta') === true
      const envName = issue.envKind === 'bun' ? 'Bun.env' : isImportMeta ? 'import.meta.env' : 'process.env'
      const hint = issue.envKind === 'bun'
        ? 'Bun.env is server-only and is not inlined in browser bundles; use process.env.PUBLIC_* for build-time client values.'
        : isImportMeta
          ? 'Only import.meta.env.PUBLIC_* and MODE/DEV/PROD reach the browser.'
          : 'Only process.env.PUBLIC_* reaches the browser.'
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), `prunelle check: reads ${envName} and is reachable from the island in ${relPosix(root, issue.island)}. ${hint}`)
    }
    case 'compiler-mistake':
      return formatDiagnostic(locOf(root, issue.file, sources, issue.offset), issue.message)
  }
}

const PRUNELLE_SPECIFIER_RE = /^prunelle(?:\/|$)/

async function loadSurfaceModule(file: string, sources: Map<string, string>): Promise<Record<string, unknown> | undefined> {
  const hash = Bun.hash(sourceOf(file, sources)).toString(36)
  try {
    return await import(`${file}?pru-surface=${hash}`) as Record<string, unknown>
  }
  catch {
    try {
      const built = await Bun.build({
        entrypoints: [file],
        target: 'bun',
        plugins: [{
          name: 'prunelle-surface-resolve',
          setup(b) {
            b.onResolve({ filter: PRUNELLE_SPECIFIER_RE }, (args) => {
              const resolved = resolvePrunelleSpecifier(args.path)
              return resolved !== undefined ? { path: resolved, external: true } : undefined
            })
          },
        }],
      })
      const output = built.outputs[0]
      if (!built.success || output === undefined)
        return undefined
      const js = await output.text()
      return await import(`data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`) as Record<string, unknown>
    }
    catch {
      return undefined
    }
  }
}

async function buildCheckSurface(
  root: string,
  assetPrefix: string,
  routes: readonly CheckRoute[],
  analyses: ReadonlyMap<string, ModuleAnalysis>,
  sources: Map<string, string>,
): Promise<AppSurface> {
  const actionEntries: { file: string, exportName: string, url: string }[] = []
  const routeEntries: { path: string, file: string }[] = []
  const filesToLoad = new Set<string>()
  for (const [file, analysis] of analyses) {
    if (isInNodeModules(file) || analysis.exportedActions.length === 0)
      continue
    filesToLoad.add(file)
    const rel = relPosix(root, file)
    for (const exportName of analysis.exportedActions)
      actionEntries.push({ file, exportName, url: `${assetPrefix}/action/${exportName}-${actionHash(rel, exportName)}` })
  }
  for (const r of routes) {
    const analysis = analyses.get(r.file)
    if (analysis === undefined || analysis.exportedNames.includes('default'))
      continue
    if (!analysis.exportedNames.some(name => HTTP_METHOD_EXPORTS.has(name)))
      continue
    filesToLoad.add(r.file)
    routeEntries.push({ path: r.path, file: r.file })
  }
  const modules: Record<string, unknown> = {}
  await Promise.all([...filesToLoad].map(async (file) => {
    const mod = await loadSurfaceModule(file, sources)
    if (mod !== undefined)
      modules[file] = mod
  }))
  return appSurface({ actions: actionEntries, routes: routeEntries }, modules)
}

// Each plugin's check(ctx) runs inside a real AppRuntimeContext; what it reports without a place lands on prunelle.config.ts, and a warning whose `[ns/rule]` tag `compliance.ignore` lists is dropped.
async function runPluginChecks(plugins: readonly PrunellePlugin[], paths: { root: string, routesDir: string, publicDir: string, outDir: string, assetPrefix: string, site: string | undefined, consentCategories: readonly string[], store: string | undefined, ignore: readonly string[], routes: readonly CheckRoute[], analyses: ReadonlyMap<string, ModuleAnalysis>, sources: Map<string, string> }, errors: string[], warnings: string[]): Promise<void> {
  const { root, routesDir, publicDir, outDir, assetPrefix, site, consentCategories, store, ignore, routes, analyses, sources } = paths
  const appCtx = createAppContext({ root, outDir, publicDir: join(outDir, 'public'), assetPrefix, site, dev: false })
  const placed = (message: string, severity: 'error' | 'warning'): string =>
    DIAGNOSTIC_PREFIX_RE.test(message) ? message : formatDiagnostic('prunelle.config.ts:1:1', message, severity)
  let surfacePromise: Promise<AppSurface> | undefined
  const pluginCtx: CheckPluginContext = {
    root,
    routesDir,
    publicDir,
    site,
    routes,
    error: message => errors.push(placed(message, 'error')),
    warn: (message) => {
      const rule = PLUGIN_RULE_RE.exec(message)?.[1]
      if (rule === undefined || !ignore.includes(rule))
        warnings.push(placed(message, 'warning'))
    },
    provide: appCtx.provide,
    inject: appCtx.inject,
    surface: () => (surfacePromise ??= buildCheckSurface(root, assetPrefix, routes, analyses, sources)),
  }
  for (const plugin of plugins) {
    if (plugin.check === undefined)
      continue
    try {
      await runWithAppContext(appCtx, () => plugin.check!(pluginCtx))
    }
    catch (err) {
      errors.push(placed(`${plugin.name}: ${err instanceof Error ? err.message : String(err)}`, 'error'))
    }
  }
  const { unmet, failed } = await runWithAppContext(appCtx, () => collectRequirements(plugins, { root, site, consentCategories, store }))
  for (const line of unmet)
    warnings.push(placed(`${line} (a production start refuses until it is set)`, 'warning'))
  for (const line of failed)
    errors.push(placed(line, 'error'))
}

/** The modules `prunelle build` bundles into its server entry, found as it finds them: the route entries, every action file the route files it loads (`routeFiles`, an `_`-named one only when special) and the config reach, the param matchers and the config. */
function bundledModules(graph: ModuleGraph, routeEntries: readonly string[], routeFiles: readonly string[], matcherFiles: readonly string[], configFile: string): string[] {
  const config = existsSync(configFile) ? [configFile] : []
  const reached = new Set([...routeFiles, ...config])
  for (const file of reached) {
    for (const dep of graph.localDeps(file))
      reached.add(dep)
  }
  const actionFiles = [...reached].filter(file => (graph.analyses.get(file)?.exportedActions.length ?? 0) > 0)
  return [...routeEntries, ...actionFiles, ...matcherFiles, ...config]
}

function discoverProjectFiles(srcDir: string, routesDir: string, configFile: string): string[] {
  const fileSet = new Set<string>()
  if (existsSync(srcDir))
    walkTsFiles(srcDir).forEach(f => fileSet.add(f))
  if (existsSync(routesDir))
    walkTsFiles(routesDir).forEach(f => fileSet.add(f))
  if (existsSync(configFile))
    fileSet.add(configFile)
  return [...fileSet].sort()
}

function removedImportWarning(imp: { source: string, specifiers: readonly { imported: string }[] }): string | undefined {
  if (imp.source === '@prunellejs/auth') {
    const removed = imp.specifiers.find(s => s.imported === 'createRateLimiter' || s.imported === 'RateLimiter')
    if (removed !== undefined)
      return `prunelle check: ${removed.imported} was removed from @prunellejs/auth in 0.2.0: use \`rateLimit\` on \`api.route()\`/\`action()\`, \`api.rateLimiter()\` in a plugin, or \`createRateLimitStore()\` from \`prunelle/server\`.`
  }
  if (imp.source === '@prunellejs/cms' || imp.source.startsWith('@prunellejs/cms/'))
    return 'prunelle check: @prunellejs/cms was removed: remove it from prunelle.config.ts and package.json, and edit Markdown files directly or load from a headless CMS via @prunellejs/content `load()`.'
  if (imp.source === 'prunelle/config' && imp.specifiers.some(s => s.imported === 'a11y'))
    return 'prunelle check: `a11y()` was removed from prunelle/config: `prunelle a11y` is now a built-in CLI command, so remove `a11y()` from prunelle.config.ts.'
  if (imp.source === '@prunellejs/spa' && imp.specifiers.some(s => s.imported === 'regions'))
    return 'prunelle check: `regions()` was removed from @prunellejs/spa: `<Region>` swapping is built into `prunelle` automatically on routes rendering `<Region>`, so remove `regions()` from prunelle.config.ts and import `refreshRegion` from `prunelle`.'
  if (imp.source === '@prunellejs/spa/regions')
    return 'prunelle check: `@prunellejs/spa/regions` was removed: import `refreshRegion` from `prunelle` instead.'
  return undefined
}

// Each error the typecheck finds becomes an error of the check, in the check's own form (#497).
async function typecheckInto(root: string, skip: boolean, errors: string[]): Promise<TypecheckRun> {
  if (skip)
    return { ran: false, reason: 'skipped by --no-typecheck' }
  const { run, output } = await runTypecheck(root)
  if (output !== undefined)
    errors.push(...typeErrors(output, root).map(formatTypecheckError))
  return run
}

async function aotCheckInto(root: string, routeFiles: readonly string[], current: TypecheckRun, errors: string[], warnings: string[]): Promise<TypecheckRun> {
  const configPath = join(root, 'prunelle.config.ts')
  const aotEntries = [...routeFiles, ...(existsSync(configPath) ? [configPath] : [])]
  const aotRes = await runAotCheck(root, aotEntries)
  const seenErrors = new Set(errors)
  for (const err of aotRes.errors) {
    if (!seenErrors.has(err)) {
      seenErrors.add(err)
      errors.push(err)
    }
  }
  warnings.push(...aotRes.warnings)
  return aotRes.run.ran ? aotRes.run : current
}

function collectSecurityWarnings(input: {
  root: string
  publicDir: string
  site: string | undefined
  loadedConfig: PrunelleConfig
  compliance: ComplianceConfig | undefined
  files: readonly string[]
  routeFiles: readonly string[]
  analyses: ReadonlyMap<string, ModuleAnalysis>
  islands: Pick<IslandPlan, 'clientFiles' | 'clientKeep'>
  sources: Map<string, string>
}): string[] {
  const { root, publicDir, site, loadedConfig, compliance, files, routeFiles, analyses, islands, sources } = input
  const read = (file: string): string => sourceOf(file, sources)
  const locate = (file: string, offset: number): string => locOf(root, file, sources, offset)
  const projectSourceFiles = [...new Set([...files, ...[...analyses.keys()].filter(f => !isInNodeModules(f))])]
  return [
    ...publicDotfileWarnings(publicDir, root),
    ...securityConfigWarnings(loadedConfig.security),
    ...proxyWithoutSiteWarnings(loadedConfig.trustProxy, site, compliance),
    ...csrfOffWarnings(routeFiles, read, locate, compliance, projectSourceFiles),
    ...externalRedirectWarnings(files, read, locate),
    ...htmlSinkWarnings(files, read, locate, { analyses, islands }, loadedConfig.security, compliance),
    ...unknownCacheTagWarnings(files, read, locate, new Set(routeFiles.flatMap(file => analyses.get(file)?.cache?.tags ?? []))),
    ...cookieWarnings(loadedConfig.consent !== undefined, files, read, locate, compliance),
  ]
}

export async function checkProject(rootDir: string, options: { skipTypecheck?: boolean, aot?: boolean } = {}): Promise<CheckResult> {
  const root = resolve(rootDir)
  const errors: string[] = []

  // 1. Validate prunelle.config.ts
  let routesDir = resolve(root, 'src/routes')
  let outDir = resolve(root, 'dist')
  let publicDir = resolve(root, 'public')
  let assetPrefix = '/_pru'
  let site: string | undefined
  let compliance: ComplianceConfig | undefined
  let loadedConfig: PrunelleConfig = {}
  let plugins: Awaited<ReturnType<typeof loadConfig>>['plugins'] = []
  let consentCategories: readonly string[] = []
  try {
    const cfg = await loadConfig(root)
    loadedConfig = cfg
    plugins = resolvePlugins(cfg.plugins)
    consentCategories = normalizeConsentConfig(cfg.consent)?.categories ?? []
    site = cfg.site
    compliance = cfg.compliance
    if (cfg.routesDir !== undefined)
      routesDir = resolve(root, cfg.routesDir)
    if (cfg.outDir !== undefined)
      outDir = resolve(root, cfg.outDir)
    if (cfg.publicDir !== undefined)
      publicDir = resolve(root, cfg.publicDir)
    if (cfg.assetPrefix !== undefined)
      assetPrefix = cfg.assetPrefix.replace(/\/$/, '')
  }
  catch (err) {
    errors.push(formatDiagnostic('prunelle.config.ts:1:1', err instanceof Error ? err.message : String(err)))
  }

  // 2. Validate routesDir exists
  const hasRoutesDir = existsSync(routesDir)
  if (!hasRoutesDir) {
    const relRoutes = relative(root, routesDir) || routesDir
    errors.push(formatDiagnostic(`${relRoutes.replace(/\\/g, '/')}:1:1`, `prunelle check: missing routes directory: ${relRoutes}`))
  }

  // 3. Parse & run Prunelle static compiler analysis across src/, custom routesDir, and prunelle.config.ts
  const srcDir = resolve(root, 'src')
  const configFile = resolve(root, 'prunelle.config.ts')
  const files = discoverProjectFiles(srcDir, routesDir, configFile)
  const diskCache = loadDiskBuildCache(root)
  const graph = new ModuleGraph(root, diskCache)
  const { analyses } = graph
  const sources = new Map<string, string>()
  const unparsable = new Set<string>()
  const warnings: string[] = []
  const fileWarnings: { file: string, warning: CompilerWarning }[] = []
  const load = (file: string): ModuleAnalysis | undefined =>
    loadCheckedModule(file, root, analyses, sources, unparsable, errors, fileWarnings, compliance, site, diskCache, graph)

  // Then every module they import, as `prunelle build` loads them: a workspace package's components plan islands too (#34).
  const pending = [...files]
  for (let i = 0; i < pending.length; i++) {
    if (load(pending[i]!) !== undefined)
      pending.push(...graph.localDeps(pending[i]!).filter(dep => !analyses.has(dep)))
  }
  saveDiskBuildCache(root, diskCache)

  // Exact route discovery matching `prunelle build` (`walkRoutes` skips `_components/` dirs, `.d.ts`, `.test.ts`)
  const routeFiles = hasRoutesDir ? walkRoutes(routesDir).sort() : []
  errors.push(...findUnknownStatusPages(root, routeFiles).map(unknown => formatDiagnostic(`${relPosix(root, unknown.file)}:1:1`, `prunelle check: ${unknown.message}`)))
  const routeFileSet = new Set(routeFiles)
  const specialFiles = routeFiles.filter(f => SPECIAL_ROUTE_FILES.has(basename(f)))
  const pageFiles = routeFiles.filter(f => !basename(f).startsWith('_') && analyses.has(f) && hasRouteHandlerExport(analyses.get(f)!))
  const matcherDiscovery = discoverRouteMatchers({
    root,
    routesDir,
    routeFiles: [...specialFiles, ...pageFiles],
    loadAnalysis: load,
  })
  if (hasRoutesDir)
    writeRouteTypes(root, routesDir, pageFiles, bundledModules(graph, [...specialFiles, ...pageFiles], routeFiles.filter(f => SPECIAL_ROUTE_FILES.has(basename(f)) || !basename(f).startsWith('_')), [...matcherDiscovery.customFiles.values()], configFile))
  for (const problem of matcherDiscovery.problems)
    errors.push(formatDiagnostic(`${relPosix(root, problem.file)}:1:1`, `prunelle check: ${problem.message}`))

  // 3a. Unified island planning, state-read promotion, special-file checks & reachability checks (shared with `prunelle build`)
  const islands = analyzeIslands({
    graph,
    root,
    pageFiles,
    specialFiles,
    load,
    includeAllInteractive: true,
    checkLeaks: true,
  })
  for (const issue of islands.issues)
    errors.push(formatIslandIssue(issue, root, sources))
  pushGraphWarnings({ graph, fileWarnings, promoted: islands.promotedWarnings, unparsable, root, sources, compliance, site }, warnings)
  warnings.push(...formatIslandValueWarnings(islands.valueUses, root, graph, f => sourceOf(f, sources), compliance))
  warnings.push(...formatIslandSchemaWarnings(graph, islands, f => sourceOf(f, sources), compliance))

  // 3b. Static guardrails: non-serializable island props, route exports, route conflicts, missing paths()
  const seenRoutes = new Map<string, string>()
  for (const [file, analysis] of [...analyses]) {
    if (isInNodeModules(file))
      continue
    const rel = relPosix(root, file)
    for (const imp of analysis.imports) {
      const unresolved = unresolvedImport(file, rel, imp.source, imp.specifiers)
      if (unresolved !== undefined)
        errors.push(formatDiagnostic(locOf(root, file, sources, imp.start), unresolved))
      const removedWarning = removedImportWarning(imp) ?? movedImportWarning(imp.source, imp.specifiers)
      if (removedWarning !== undefined)
        warnings.push(formatDiagnostic(locOf(root, file, sources, imp.start), removedWarning, 'warning'))
    }
    if (file !== configFile) {
      for (const offset of serverNodeEnvReads(analysis, islands, file))
        warnings.push(formatDiagnostic(locOf(root, file, sources, offset), nodeEnvWarning(rel), 'warning'))
    }

    if (file.endsWith('.tsx')) {
      for (const problem of renderProblems(analysis, islands, file, rel, 'prunelle check'))
        errors.push(formatDiagnostic(locOf(root, file, sources, problem.offset), problem.message))
    }

    // Route-specific guardrails, on the files `prunelle build` reads as routes
    const isSpecial = SPECIAL_ROUTE_FILES.has(basename(file))
    if (routeFileSet.has(file) && (isSpecial || !basename(file).startsWith('_'))) {
      const fileProblem = routeFileProblem(analysis, rel, relPosix(root, routesDir))
      const problem = fileProblem === undefined ? routeExportProblemLocation(analysis, rel) : { message: fileProblem, offset: 0 }
      if (problem !== undefined)
        errors.push(formatDiagnostic(locOf(root, file, sources, problem.offset), `prunelle check: ${problem.message}`))
    }
    if (routeFileSet.has(file) && !basename(file).startsWith('_')) {
      if (hasRouteHandlerExport(analysis)) {
        const conflictKey = normalizeRoutePattern(fileToRoutePath(routesDir, file))
        const prev = seenRoutes.get(conflictKey)
        if (prev !== undefined) {
          errors.push(formatDiagnostic(`${rel}:1:1`, `prunelle check: conflicting routes "${prev}" and "${rel}" both match "${conflictKey}".`))
        }
        else {
          seenRoutes.set(conflictKey, rel)
        }

        const missing = missingPathsProblem(analysis, conflictKey, false)
        if (missing !== undefined)
          errors.push(formatDiagnostic(locOf(root, file, sources, missing.offset), `prunelle check: ${missing.message}`))
      }
    }
  }

  // 3c. Cached route private-read guardrails (#6)
  for (const problem of findCachedRoutePrivateReads({
    graph,
    pageFiles,
    layoutsFor: file => pageLayoutFiles(routesDir, file, graph.analyses.get(file)),
    toRel: file => relPosix(root, file),
    tool: 'prunelle check',
  })) {
    errors.push(formatDiagnostic(locOf(root, problem.file, sources, problem.offset), problem.message))
  }

  // 3d. French web law compliance checks (CSS third-party URLs, LCEN legal notice, RGAA accessibility statement)
  warnings.push(...collectProjectComplianceWarnings({ root, srcDir, routesDir, publicDir, routeFiles, analyses, source: file => sourceOf(file, sources), compliance, consentMaxAge: loadedConfig.consent?.maxAge, site, lang: loadedConfig.lang, langFromPlugin: pluginSetsLang(plugins), titleChecked: pluginChecksTitle(plugins) }))

  // 3d. Form field / schema checks & public action protection warnings (#4, #5)
  const formCheck = await checkAppForms({ root, routesDir, routeFiles, graph, sources, compliance })
  errors.push(...formCheck.errors)
  warnings.push(...formCheck.warnings)

  warnings.push(...collectSecurityWarnings({ root, publicDir, site, loadedConfig, compliance, files, routeFiles, analyses, islands, sources }))

  // 3e. Broken internal link & region target checks (#3, #379)
  warnings.push(...await checkAppLinks({ root, routesDir, publicDir, assetPrefix, site, config: loadedConfig, plugins, routeFiles, analyses, sources, errors }))
  errors.push(...checkRegionTargets({ graph, routesDir, pageFiles, locate: (file, offset) => locOf(root, file, sources, offset) }))

  // 3f. Plugin check(ctx) hooks
  await runPluginChecks(plugins, { root, routesDir, publicDir, outDir, assetPrefix, site, consentCategories, store: loadedConfig.store, ignore: compliance?.ignore ?? [], routes: pageFiles.map(file => ({ path: fileToRoutePath(routesDir, file), file, layouts: pageLayoutFiles(routesDir, file, graph.analyses.get(file)) })), analyses, sources }, errors, warnings)

  let typecheck = await typecheckInto(root, options.skipTypecheck === true, errors)
  if (options.aot === true)
    typecheck = await aotCheckInto(root, routeFiles, typecheck, errors, warnings)

  return { ok: errors.length === 0, checkedFiles: files.length, errors, warnings, experimental: experimentalPlugins(plugins), typecheck }
}
