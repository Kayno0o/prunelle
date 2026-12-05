// Island discovery & reachability: which exports run in the browser, which modules render them, and the checks that keep server code out of them.

import type { ModuleAnalysis } from '../compiler/analyze'
import type { ServerOnlyInIsland } from '../compiler/interactivity'
import type { CompilerWarning } from '../compiler/mistakes'
import type { ModuleGraph } from './graph'
import type { IslandValueUse, LoadModule, PromotedWarning } from './island-promote'
import { basename, extname } from 'node:path'
import { asyncInteractiveError } from '../compiler/analyze'
import { findCrossFileServerOnly } from '../compiler/interactivity'
import { collectMistakes, serverOnlyTagError } from '../compiler/mistakes'
import { checkBodyPropsDestructure } from '../compiler/props-body'
import { findPrivateEnv, isServerOnlyModule } from '../compiler/server-only'
import { checkBareSignals } from '../compiler/signal-reads'
import { clientNeeds, clientView } from './client-prune'
import { isInNodeModules, isTsFile, relPosix } from './files'
import { collectExportedSignals, createPromoter, resolveExportTarget, resolveNamespaceModule } from './island-promote'
import { writesModuleState } from './seed-writes'

/** A component that is not an island, as a module renders it. */
export interface StaticTag { async: boolean }

export interface IslandTarget {
  id: string
  file: string
  exportName: string
  /** A component of the file it does not export under `exportName`: the client build adds `export { local as exportName }`. */
  local?: string | undefined
  defaultHydrate: string | undefined
}

export type ActionsByFile = Map<string, { exportName: string, url: string }[]>

export type IslandIssue
  = | { kind: 'async-interactive', file: string, offset: number, reason: string | undefined }
    | { kind: 'server-only-tag', file: string, serverOnly: ServerOnlyInIsland }
    | { kind: 'special-interactive', file: string, offset: number, reason: string | undefined }
    | { kind: 'interactive-action', file: string, name: string, offset: number, reason: string | undefined }
    | { kind: 'action-export', file: string, target: string, name: string, offset: number, reexport: boolean }
    | { kind: 'server-only-import', file: string, island: string, source: string, offset: number, reexport: boolean }
    | { kind: 'private-env', file: string, island: string, offset: number, envKind: 'process' | 'bun' }
    | { kind: 'compiler-mistake', file: string, offset: number, message: string }

export interface IslandPlan {
  /** Island roots keyed `file#exportName`. */
  targets: Map<string, IslandTarget>
  /** Per static module, the island each rendered tag stands for. */
  pageBindings: Map<string, Map<string, IslandTarget>>
  /** Per static module, the imported components its server code renders that are not islands, each with whether it is async. */
  staticTags: Map<string, Map<string, StaticTag>>
  /** CSS files imported (transitively) by an island: bundled with it, not as standalone styles. */
  cssFiles: Set<string>
  /** Modules island code imports from another module, whose SSR emits hydration markers everywhere. */
  reach: Set<string>
  /** Every module the browser loads for an island, the island roots included. */
  clientFiles: Set<string>
  /** Per module the browser loads only for the islands declared in it, the top-level names its client copy keeps (`pruneForClient`). */
  clientKeep: Map<string, Set<string>>
  /** Island and reachability issues found during analysis. */
  issues: IslandIssue[]
  /** Imported islands read as values, each making what holds it an island (`prunelle check` warns). */
  valueUses: IslandValueUse[]
  /** Compiler warnings triggered once a route is promoted to an island across files. */
  promotedWarnings: PromotedWarning[]
  /** Some module could write a module-level signal or store while an island renders on the server, so the page carries what it wrote. */
  seedsModuleState: boolean
}

export interface AnalyzeIslandsOptions {
  graph: ModuleGraph
  root: string
  pageFiles: readonly string[]
  specialFiles: readonly string[]
  /** Custom module loader (e.g. `prunelle check` collects parse errors and returns `undefined` on unparsable files). */
  load?: ((file: string) => ModuleAnalysis | undefined) | undefined
  /** Also walk reachability from every interactive module in `graph.analyses`, even if no route renders it yet. */
  includeAllInteractive?: boolean | undefined
  /** Check server-only module imports and private `process.env`/`Bun.env` reads during the static reachability walk. */
  checkLeaks?: boolean | undefined
}

const EMPTY_SET = new Set<string>()
const UNSAFE_ID_CHARS_RE = /[^a-z0-9_.-]/g

export function islandKey(target: { file: string, exportName: string }): string {
  return `${target.file}#${target.exportName}`
}

/** A non-interactive module with exported actions is replaced by action stubs in the browser bundle. */
export function isStubbedActionFile(analysis: ModuleAnalysis | undefined): boolean {
  return analysis !== undefined && !analysis.isInteractive && analysis.exportedActions.length > 0
}

export function clientLeakError(leaks: Set<string>): Error {
  return new Error(`prunelle build (client): server code is reachable from an island:\n${[...leaks].map(l => `  ${l}`).join('\n')}\nMove server logic to a server action or async server component.`)
}

function checkImportedBareSignals(graph: ModuleGraph, load: LoadModule, root: string, issues: IslandIssue[]): void {
  for (const [file, analysis] of [...graph.analyses]) {
    if (isInNodeModules(file) || !isTsFile(file))
      continue
    const importedSignals = new Set<string>()
    const importedSignalMembers = new Map<string, Set<string>>()
    for (const imp of analysis.imports) {
      const resolved = graph.resolve(file, imp.source)
      if (resolved === undefined || !isTsFile(resolved))
        continue
      for (const spec of imp.specifiers) {
        if (spec.imported === '*') {
          const members = new Set<string>()
          collectExportedSignals(graph, load, resolved, members)
          if (members.size > 0)
            importedSignalMembers.set(spec.local, members)
        }
        else {
          const target = resolveExportTarget(graph, load, resolved, spec.imported)
          if (target !== undefined && (graph.analyses.get(target.file) ?? load(target.file))?.signalExports.includes(target.exportName) === true)
            importedSignals.add(spec.local)
        }
      }
    }
    if (importedSignals.size === 0 && importedSignalMembers.size === 0)
      continue
    const { mistakes } = collectMistakes(() => checkBareSignals(analysis.program, EMPTY_SET, relPosix(root, file), importedSignals, importedSignalMembers))
    for (const m of mistakes)
      issues.push({ kind: 'compiler-mistake', file, offset: m.start ?? 0, message: m.message })
  }
}

function checkCrossFileServerOnlyTags(graph: ModuleGraph, load: LoadModule, issues: IslandIssue[]): void {
  const loadMod = (f: string): ModuleAnalysis | undefined => graph.analyses.get(f) ?? load(f)
  const resolveTarget = (fromFile: string, source: string, exportName: string): { file: string, exportName: string } | undefined => {
    const resolved = graph.resolve(fromFile, source)
    return resolved !== undefined && isTsFile(resolved) ? resolveExportTarget(graph, load, resolved, exportName) : undefined
  }
  for (const [file, analysis] of [...graph.analyses]) {
    if (isInNodeModules(file) || !analysis.isInteractive)
      continue
    const serverOnly = findCrossFileServerOnly(file, analysis, loadMod, resolveTarget)
    if (serverOnly !== undefined)
      issues.push({ kind: 'server-only-tag', file, serverOnly })
  }
}

/** The export a rendered tag stands for when `spec` imports it: `<Counter />`, `<UI.Counter />`, or a namespace exported on, as in `<inner.B />` and `<W.X.B />`. */
function tagTarget(graph: ModuleGraph, load: LoadModule, spec: { local: string, imported: string }, resolved: string, tag: string): { file: string, exportName: string } | undefined {
  if (tag === spec.local)
    return spec.imported === '*' ? undefined : resolveExportTarget(graph, load, resolved, spec.imported)
  if (!tag.startsWith(`${spec.local}.`))
    return undefined
  const path = tag.slice(spec.local.length + 1).split('.')
  let module: string | undefined = spec.imported === '*' ? resolved : resolveNamespaceModule(graph, load, resolved, spec.imported)
  for (const segment of path.slice(0, -1))
    module = module === undefined ? undefined : resolveNamespaceModule(graph, load, module, segment)
  return module === undefined ? undefined : resolveExportTarget(graph, load, module, path.at(-1)!)
}

function discoverBindings(
  graph: ModuleGraph,
  load: LoadModule,
  loadPromoted: LoadModule,
  pageSet: ReadonlySet<string>,
  registerIsland: (file: string, exportName: string, local?: string) => IslandTarget,
): Pick<IslandPlan, 'pageBindings' | 'staticTags'> {
  const pageBindings = new Map<string, Map<string, IslandTarget>>()
  const staticTags = new Map<string, Map<string, StaticTag>>()
  for (const file of [...graph.analyses.keys()]) {
    if (!file.endsWith('.tsx'))
      continue
    const analysis = graph.analyses.get(file)!
    if (analysis.exports.get('default')?.interactive === true && pageSet.has(file)) {
      registerIsland(file, 'default')
      if (analysis.staticJsxTags.size === 0)
        continue
    }
    if (analysis.staticJsxTags.size === 0)
      continue

    // Only names rendered as tags from server-side code become islands: `<Counter />`, or `<UI.Counter />` through a namespace import.
    const bindings = new Map<string, IslandTarget>()
    const statics = new Map<string, StaticTag>()
    for (const imp of analysis.imports) {
      const resolved = graph.resolve(file, imp.source)
      if (resolved === undefined || !isTsFile(resolved))
        continue
      for (const spec of imp.specifiers) {
        for (const tag of analysis.staticJsxTags) {
          const target = tagTarget(graph, load, spec, resolved, tag)
          const component = target?.file.endsWith('.tsx') === true ? loadPromoted(target.file) : undefined
          if (target === undefined || component === undefined)
            continue
          if (component.exports.get(target.exportName)?.interactive === true)
            bindings.set(tag, registerIsland(target.file, target.exportName))
          else
            statics.set(tag, { async: component.asyncLocals.has(component.exportLocals.get(target.exportName) ?? target.exportName) })
        }
      }
    }
    // A component of the same file that runs in the browser, rendered as a tag from its server code, is an island of its own.
    for (const local of analysis.localIslands.keys()) {
      const exportName = [...analysis.exportLocals].find(([, l]) => l === local)?.[0]
      if (exportName !== undefined)
        bindings.set(local, registerIsland(file, exportName))
      else
        bindings.set(local, registerIsland(file, analysis.exportLocals.has(local) ? `${local}$island` : local, local))
    }
    if (bindings.size > 0)
      pageBindings.set(file, bindings)
    if (statics.size > 0)
      staticTags.set(file, statics)
  }
  return { pageBindings, staticTags }
}

function checkReachEdges(
  graph: ModuleGraph,
  load: LoadModule,
  file: string,
  island: string,
  analysis: ModuleAnalysis,
  checkFileLeaks: boolean,
  cssFiles: Set<string>,
  issues: IslandIssue[],
  enqueue: (target: string, island: string) => void,
): void {
  const reported = new Set<string>()
  const loadTarget = (target: string): ModuleAnalysis | undefined =>
    isInNodeModules(target) ? graph.analyses.get(target) : load(target)

  const reportActionExport = (target: string, name: string, offset: number, reexport: boolean): void => {
    const key = `action:${target}:${name}`
    if (!reported.has(key)) {
      reported.add(key)
      issues.push({ kind: 'action-export', file, target, name, offset, reexport })
    }
  }

  const checkSpecifiers = (target: string, targetAnalysis: ModuleAnalysis | undefined, names: readonly string[], offset: number, reexport: boolean): boolean => {
    if (isStubbedActionFile(targetAnalysis)) {
      for (const name of names) {
        if (name !== '*' && !targetAnalysis!.exportedActions.includes(name))
          reportActionExport(target, name, offset, reexport)
      }
      return true
    }
    // Check wildcard-barrel re-exports (`export * from './actions'`), leaving explicit named re-exports to the barrel itself.
    for (const name of names) {
      if (name === '*' || targetAnalysis?.reexports.some(r => r.exported === name) === true)
        continue
      const resolvedTarget = resolveExportTarget(graph, load, target, name)
      if (resolvedTarget !== undefined && resolvedTarget.file !== target) {
        const finalAnalysis = loadTarget(resolvedTarget.file)
        if (isStubbedActionFile(finalAnalysis) && !finalAnalysis!.exportedActions.includes(resolvedTarget.exportName))
          reportActionExport(resolvedTarget.file, resolvedTarget.exportName, offset, reexport)
      }
    }
    return false
  }

  const visitEdge = (source: string, offset: number, reexport: boolean, names: readonly string[]): void => {
    if (isServerOnlyModule(source)) {
      if (checkFileLeaks && !reported.has(source)) {
        reported.add(source)
        issues.push({ kind: 'server-only-import', file, island, source, offset, reexport })
      }
      return
    }
    const target = graph.resolve(file, source)
    if (target === undefined)
      return
    if (target.endsWith('.css')) {
      cssFiles.add(target)
      return
    }
    if (!isTsFile(target))
      return
    if (!checkSpecifiers(target, loadTarget(target), names, offset, reexport))
      enqueue(target, island)
  }

  for (const imp of analysis.imports)
    visitEdge(imp.source, imp.start, false, imp.specifiers.map(s => s.imported))
  for (const re of analysis.reexports)
    visitEdge(re.source, re.start, true, [re.local])
  for (const dyn of analysis.dynamicImports)
    visitEdge(dyn.source, dyn.start, false, [])
}

function mayReadEnv(code: string): boolean {
  return code.includes('env') && (code.includes('process') || code.includes('Bun') || code.includes('import.meta'))
}

/** Walks what the browser loads from the island roots. A root no other island code imports is walked as its client copy, the code its islands reach, so the server code beside them stays out. */
function walkIslandReach(
  graph: ModuleGraph,
  load: LoadModule,
  roots: readonly string[],
  clientKeep: Map<string, Set<string>>,
  checkLeaks: boolean,
  issues: IslandIssue[],
): { reach: Set<string>, clientFiles: Set<string>, cssFiles: Set<string> } {
  const reach = new Set<string>()
  const cssFiles = new Set<string>()
  const visited = new Set<string>()
  const queue: { file: string, island: string }[] = []

  const enqueue = (file: string, island: string): void => {
    if (file !== island) {
      if (file.endsWith('.tsx'))
        reach.add(file)
      // Imported by other island code, the module ships whole: walk it again if only its client copy was.
      if (clientKeep.delete(file) && visited.has(file)) {
        queue.push({ file, island })
        return
      }
    }
    if (visited.has(file))
      return
    visited.add(file)
    queue.push({ file, island })
  }

  for (const root of roots)
    enqueue(root, root)

  for (let i = 0; i < queue.length; i++) {
    const { file, island } = queue[i]!
    const inNodeModules = isInNodeModules(file)
    const keep = clientKeep.get(file)
    const full = inNodeModules ? graph.analyses.get(file) : load(file)
    const analysis = keep === undefined || full === undefined ? full : clientView(full, graph.source(file), keep)
    if (analysis === undefined)
      continue
    if (file !== island && isStubbedActionFile(analysis))
      continue
    // Already reported as `interactive-action`; skip reach checks so we don't emit a contradictory "Move server logic to a server action" error.
    if (!inNodeModules && analysis.isInteractive && analysis.exportedActions.length > 0)
      continue

    const checkFileLeaks = checkLeaks && !inNodeModules
    checkReachEdges(graph, load, file, island, analysis, checkFileLeaks, cssFiles, issues, enqueue)
    if (checkFileLeaks && mayReadEnv(graph.source(file))) {
      const envMatch = findPrivateEnv(analysis.program)
      if (envMatch !== undefined)
        issues.push({ kind: 'private-env', file, island, offset: envMatch.offset, envKind: envMatch.kind })
    }
  }

  return { reach, clientFiles: visited, cssFiles }
}

function checkCrossFileBrowserWarnings(
  graph: ModuleGraph,
  root: string,
  reach: ReadonlySet<string>,
  clientFiles: ReadonlySet<string>,
  initialBrowserSpans: ReadonlyMap<string, readonly [number, number][]>,
  promotedWarnings: PromotedWarning[],
): void {
  const checked = new Set<string>(clientFiles)
  for (const [file, analysis] of graph.analyses) {
    if (analysis.browserSpans.length > 0)
      checked.add(file)
  }
  for (const file of checked) {
    if (isInNodeModules(file) || !file.endsWith('.tsx'))
      continue
    const analysis = graph.analyses.get(file)
    if (analysis === undefined || !analysis.hasJsx)
      continue
    const inReach = reach.has(file)
    // A file outside `reach` whose `browserSpans` did not change during promotion was already checked with the exact same spans in `analyzeModule`.
    if (!inReach && initialBrowserSpans.get(file) === analysis.browserSpans)
      continue
    const code = graph.source(file)
    const spans: readonly [number, number][] = inReach ? [[0, code.length]] : analysis.browserSpans
    if (spans.length === 0)
      continue
    const rel = relPosix(root, file)
    const existing = new Set(analysis.warnings.map(w => `${w.start}\0${w.message.replaceAll(file, rel)}`))
    const extra: CompilerWarning[] = []
    checkBodyPropsDestructure(analysis.program, code, spans, analysis.jsxNodes, analysis.filename, extra)
    for (const warning of extra) {
      const key = `${warning.start}\0${warning.message.replaceAll(file, rel)}`
      if (!existing.has(key)) {
        existing.add(key)
        promotedWarnings.push({ file, warning })
      }
    }
  }
}

/** Shared island planning and reachability analyzer used by both `prunelle build` and `prunelle check`. */
export function analyzeIslands(options: AnalyzeIslandsOptions): IslandPlan {
  const { graph, root, pageFiles, specialFiles } = options
  const load: LoadModule = options.load ?? (file => graph.load(file))
  const issues: IslandIssue[] = []
  const targets = new Map<string, IslandTarget>()
  // Reserve 'runtime' and 'regions' so an island named Runtime.tsx or Regions.tsx never overwrites entriesDir/runtime.ts or entriesDir/regions.ts.
  const usedIds = new Set<string>(['runtime', 'regions'])
  const pageSet = new Set(pageFiles)

  function registerIsland(file: string, exportName: string, local?: string): IslandTarget {
    const key = islandKey({ file, exportName })
    const existing = targets.get(key)
    if (existing !== undefined)
      return existing
    // The id lands in a chunk URL, so a name holding `%`, `#`, `?`, `&` or the like keeps only letters, digits, `_`, `.` and `-`.
    const baseName = basename(file, extname(file)).toLowerCase().replace(UNSAFE_ID_CHARS_RE, '-')
    const expLower = exportName.toLowerCase().replace(UNSAFE_ID_CHARS_RE, '-')
    let id = exportName === 'default' || expLower === baseName ? baseName : `${baseName}-${expLower}`
    // The id names the entry file and the chunk: two islands sharing a basename (or 'runtime') keep it readable and add a hash of their path.
    if (usedIds.has(id))
      id = `${id}-${Bun.hash(relPosix(root, key)).toString(36).slice(0, 6)}`
    let suffix = 2
    while (usedIds.has(id))
      id = `${id}-${suffix++}`
    usedIds.add(id)
    const target: IslandTarget = { id, file, exportName, local, defaultHydrate: load(file)?.defaultHydrate }
    targets.set(key, target)
    return target
  }

  // A component or hook reading reactive state or calling an interactive hook runs in the browser too. The promoted analysis lives in this run's map only, so the cached one still reflects the file alone.
  const initialBrowserSpans = new Map<string, readonly [number, number][]>()
  for (const [file, analysis] of graph.analyses)
    initialBrowserSpans.set(file, analysis.browserSpans)
  const valueUses: IslandValueUse[] = []
  const promotedWarnings: PromotedWarning[] = []
  const { promoteAll, loadPromoted } = createPromoter(graph, load, issues, valueUses, promotedWarnings)
  promoteAll()
  checkImportedBareSignals(graph, load, root, issues)
  checkCrossFileServerOnlyTags(graph, load, issues)

  const { pageBindings, staticTags } = discoverBindings(graph, load, loadPromoted, pageSet, registerIsland)

  // A layout, error or 404 page renders on the server only, so interactivity written in it would never run.
  for (const file of specialFiles) {
    const page = graph.analyses.get(file)?.exports.get('default')
    if (page?.interactive === true)
      issues.push({ kind: 'special-interactive', file, offset: page.offset ?? 0, reason: page.reason })
  }

  // An interactive module ships to the browser, so co-locating `action()` in it would bundle server action code into the client.
  for (const [file, analysis] of graph.analyses) {
    if (isInNodeModules(file) || !analysis.isInteractive || analysis.exportedActions.length === 0)
      continue
    const name = analysis.exportedActions[0]!
    const offset = analysis.bindings.find(b => b.name === name)?.start ?? 0
    const reason = [...analysis.exports.values()].find(e => e.interactive)?.reason
      ?? analysis.bindings.find(b => b.fact !== undefined)?.fact?.reason
    issues.push({ kind: 'interactive-action', file, name, offset, reason })
  }

  const rootFiles = new Set<string>([...targets.values()].map(t => t.file))
  const clientKeep = clientKeepOf(targets.values(), load)
  if (options.includeAllInteractive) {
    // A module no route renders yet is walked as the client copy its islands would get.
    for (const [file, analysis] of graph.analyses) {
      if (!analysis.isInteractive || rootFiles.has(file))
        continue
      rootFiles.add(file)
      if (!isInNodeModules(file)) {
        const exported = [...analysis.exports].filter(([, e]) => e.interactive).map(([name]) => analysis.exportLocals.get(name) ?? name)
        clientKeep.set(file, clientNeeds(analysis, [...exported, ...analysis.localIslands.keys()]))
      }
    }
  }

  const { reach, clientFiles, cssFiles } = walkIslandReach(graph, load, [...rootFiles], clientKeep, options.checkLeaks === true, issues)
  checkCrossFileBrowserWarnings(graph, root, reach, clientFiles, initialBrowserSpans, promotedWarnings)
  return { targets, pageBindings, staticTags, cssFiles, reach, clientFiles, clientKeep, issues, valueUses, promotedWarnings, seedsModuleState: writesModuleState(graph) }
}

function clientKeepOf(targets: Iterable<IslandTarget>, load: LoadModule): Map<string, Set<string>> {
  const locals = new Map<string, string[]>()
  for (const t of targets) {
    const list = locals.get(t.file) ?? []
    list.push(t.local ?? load(t.file)?.exportLocals.get(t.exportName) ?? t.exportName)
    locals.set(t.file, list)
  }
  const keep = new Map<string, Set<string>>()
  for (const [file, names] of locals) {
    const analysis = load(file)
    if (analysis !== undefined && !isInNodeModules(file))
      keep.set(file, clientNeeds(analysis, names))
  }
  return keep
}

export function planIslands(graph: ModuleGraph, root: string, pageFiles: string[], specialFiles: string[]): IslandPlan {
  const plan = analyzeIslands({ graph, root, pageFiles, specialFiles, checkLeaks: true })
  const leaks = new Set<string>()
  for (const issue of plan.issues) {
    const rel = relPosix(root, issue.file)
    if (issue.kind === 'async-interactive')
      throw asyncInteractiveError(issue.file, issue.reason)
    if (issue.kind === 'server-only-tag')
      throw serverOnlyTagError(rel, issue.serverOnly)
    if (issue.kind === 'special-interactive')
      throw new Error(`prunelle build: ${rel} uses browser interactivity (${issue.reason}), but it renders on the server only. Move the interactive part into a component and render that component from ${rel}.`)
    if (issue.kind === 'interactive-action')
      throw new Error(`prunelle build: ${rel} exports server action "${issue.name}" and also uses browser interactivity${issue.reason ? ` (${issue.reason})` : ''}: server action code would leak into the browser bundle. Move "${issue.name}" into a separate non-interactive file (e.g. a .ts actions module).`)
    if (issue.kind === 'action-export') {
      const verb = issue.reexport ? 're-exports' : 'imports'
      throw new Error(`prunelle build: ${rel} runs in the browser and ${verb} ${issue.name} from ${relPosix(root, issue.target)}, a file of server actions: the browser only gets its actions. Move ${issue.name} into a module without actions.`)
    }
    if (issue.kind === 'server-only-import')
      leaks.add(issue.reexport ? `${rel} re-exports from server-only module "${issue.source}"` : `${rel} imports server-only module "${issue.source}"`)
    if (issue.kind === 'compiler-mistake')
      throw new Error(issue.message)
    if (issue.kind === 'private-env')
      leaks.add(`${rel} reads process.env or Bun.env (only a process.env.PUBLIC_* set at build time is inlined)`)
  }
  if (leaks.size > 0)
    throw clientLeakError(leaks)
  return plan
}
