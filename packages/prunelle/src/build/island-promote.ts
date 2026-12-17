// Which modules run in the browser: following re-exports to the binding they name, and promoting what reads an interactive import.

import type { ModuleAnalysis } from '../compiler/analyze'
import type { ComplianceConfig } from '../compiler/compliance'
import type { CompilerWarning } from '../compiler/mistakes'
import type { IslandIssue } from './islands'
import type { ModuleGraph } from './graph'
import { realpathSync } from 'node:fs'
import { wholeLoadShippedWarning } from '../compiler/mistakes'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { withStateReads } from '../compiler/interactivity'
import { walkScoped } from '../compiler/scope'
import { formatDiagnostic, formatLoc } from '../compiler/shared'
import { filterPromotedSpreadWarnings } from '../compiler/spread-handlers'
import { isInNodeModules, isTsFile, relPosix } from './files'

export type LoadModule = (file: string) => ModuleAnalysis | undefined

export const MAX_REEXPORT_DEPTH = 8

/** Follows `export { x } from './y'` and `export * from './y'` chains using `load` so parse errors are never swallowed. */
export function resolveExportTarget(
  graph: ModuleGraph,
  load: LoadModule,
  file: string,
  exportName: string,
  depth = 0,
  seen = new Set<string>(),
): { file: string, exportName: string } | undefined {
  if (depth > MAX_REEXPORT_DEPTH)
    throw new Error(`prunelle compiler: "${exportName}" is re-exported through more than ${MAX_REEXPORT_DEPTH} files in ${relPosix(graph.root, file)}: import it from a file fewer re-exports away from where it is declared.`)
  const key = `${file}\0${exportName}`
  if (seen.has(key))
    return { file, exportName }
  seen.add(key)

  const analysis = load(file)
  if (analysis === undefined)
    return undefined
  const direct = analysis.reexports.find(r => r.exported === exportName)
  if (direct !== undefined) {
    const next = graph.resolve(file, direct.source)
    if (next !== undefined && isTsFile(next))
      return resolveExportTarget(graph, load, next, direct.local, depth + 1, seen)
  }

  if (analysis.exportedNames.includes(exportName))
    return { file, exportName }

  // Follow `export * from './y'` barrel re-exports (named exports only, per ESM spec `export *` never re-exports `default`).
  if (exportName !== 'default') {
    for (const re of analysis.reexports) {
      if (re.exported !== '*')
        continue
      const next = graph.resolve(file, re.source)
      if (next === undefined || !isTsFile(next))
        continue
      const candidate = resolveExportTarget(graph, load, next, exportName, depth + 1, seen)
      if (candidate !== undefined && load(candidate.file)?.exportedNames.includes(candidate.exportName))
        return candidate
    }
  }

  return { file, exportName }
}

/** The module a namespace stands for once exported by `file` as `name`: `export * as name from './m'`, or `import * as name from './m'` then `export { name }`, through any re-export chain. */
export function resolveNamespaceModule(graph: ModuleGraph, load: LoadModule, file: string, name: string, depth = 0): string | undefined {
  if (depth > MAX_REEXPORT_DEPTH)
    return undefined
  const analysis = load(file)
  if (analysis === undefined)
    return undefined
  const direct = analysis.reexports.find(r => r.exported === name)
  if (direct !== undefined) {
    const next = graph.resolve(file, direct.source)
    if (next === undefined || !isTsFile(next))
      return undefined
    return direct.local === '*' ? next : resolveNamespaceModule(graph, load, next, direct.local, depth + 1)
  }
  for (const re of analysis.reexports) {
    if (re.exported !== '*')
      continue
    const next = graph.resolve(file, re.source)
    const found = next !== undefined && isTsFile(next) ? resolveNamespaceModule(graph, load, next, name, depth + 1) : undefined
    if (found !== undefined)
      return found
  }
  return undefined
}

export function moduleHasInteractiveExport(graph: ModuleGraph, load: LoadModule, file: string, seen = new Set<string>()): boolean {
  if (seen.has(file))
    return false
  seen.add(file)
  const analysis = graph.analyses.get(file) ?? load(file)
  if (analysis === undefined)
    return false
  if (analysis.stateExports.length > 0 || [...analysis.exports.values()].some(e => e.interactive))
    return true
  for (const re of analysis.reexports) {
    const next = graph.resolve(file, re.source)
    if (next === undefined || !isTsFile(next))
      continue
    if (re.local === '*') {
      if (moduleHasInteractiveExport(graph, load, next, seen))
        return true
    }
    else {
      const target = resolveExportTarget(graph, load, next, re.local)
      const targetAnalysis = target === undefined ? undefined : (graph.analyses.get(target.file) ?? load(target.file))
      if (target !== undefined && (targetAnalysis?.stateExports.includes(target.exportName) === true || targetAnalysis?.exports.get(target.exportName)?.interactive === true))
        return true
    }
  }
  return false
}

export function collectExportedSignals(graph: ModuleGraph, load: LoadModule, file: string, out: Set<string>, seen = new Set<string>()): void {
  if (seen.has(file))
    return
  seen.add(file)
  const analysis = graph.analyses.get(file) ?? load(file)
  if (analysis === undefined)
    return
  for (const name of analysis.signalExports)
    out.add(name)
  for (const re of analysis.reexports) {
    const next = graph.resolve(file, re.source)
    if (next === undefined || !isTsFile(next))
      continue
    if (re.exported === '*') {
      collectExportedSignals(graph, load, next, out, seen)
    }
    else {
      const target = resolveExportTarget(graph, load, next, re.local)
      if (target !== undefined && (graph.analyses.get(target.file) ?? load(target.file))?.signalExports.includes(target.exportName) === true)
        out.add(re.exported)
    }
  }
}

function interactivityChanged(prev: ModuleAnalysis, next: { isInteractive: boolean, exports: Map<string, { interactive: boolean }>, localIslands: Map<string, unknown> }): boolean {
  if (prev.isInteractive !== next.isInteractive)
    return true
  for (const [name, fact] of next.exports) {
    if (prev.exports.get(name)?.interactive !== fact.interactive)
      return true
  }
  return next.localIslands.size !== prev.localIslands.size || [...next.localIslands.keys()].some(name => !prev.localIslands.has(name))
}

/** An imported island a module reads as a value (`const D = Counter`, `{ C: Counter }`, `c={Counter}`), which makes what holds it an island. */
export interface IslandValueUse { file: string, offset: number, offsets?: readonly number[] | undefined, name: string }

/** A compiler warning that only applies once a module is promoted to an island across files. */
export interface PromotedWarning { file: string, warning: CompilerWarning }

const COMPONENT_NAME_RE = /^[A-Z]/
const PRUNELLE_NODE_MODULES_RE = /[\\/]node_modules[\\/]@prunellejs[\\/]/

function isPromotableFile(file: string): boolean {
  if (!isTsFile(file) || file.endsWith('.d.ts'))
    return false
  if (!isInNodeModules(file) || PRUNELLE_NODE_MODULES_RE.test(file))
    return true
  try {
    return !isInNodeModules(realpathSync(file))
  }
  catch {
    return false
  }
}

// Every binding's value read of `local`, in source order.
const allValueReads = (analysis: ModuleAnalysis, local: string): number[] =>
  analysis.bindings.map(b => b.valueRefs.get(local)).filter((offset): offset is number => offset !== undefined)

// Where `local` is the whole initialiser of an exported `const`, which re-exports it under that name instead of reading it.
function exportAliasStarts(analysis: ModuleAnalysis, local: string): Set<number> {
  const starts = new Set<number>()
  for (const stmt of analysis.program.body) {
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.declaration?.type !== 'VariableDeclaration')
      continue
    for (const d of stmt.declaration.declarations) {
      if (d.id.type === 'Identifier' && d.init?.type === 'Identifier' && d.init.name === local)
        starts.add(d.init.start)
    }
  }
  return starts
}

// All unshadowed non-JSX value reads of `local` in `analysis.program`, used only when a line-ignore hides the first recorded offset.
function allProgramValueReads(analysis: ModuleAnalysis, local: string): number[] {
  const offsets: number[] = []
  for (const stmt of analysis.program.body) {
    if (stmt.type === 'ImportDeclaration' || stmt.type === 'ExportAllDeclaration')
      continue
    const target = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (target === null)
      continue
    walkScoped(target, {
      onIdentifier(id) {
        if (id.name === local)
          offsets.push(id.start)
      },
    })
  }
  return offsets
}

/** Formats `[rgesn/island-by-value]` warnings for `prunelle check` and production `prunelle build`, honoring `compliance.ignore` and `prunelle-ignore`. */
export function formatIslandValueWarnings(
  uses: readonly IslandValueUse[],
  root: string,
  graph: Pick<ModuleGraph, 'analyses'>,
  sourceOf: (file: string) => string,
  compliance: ComplianceConfig | undefined,
): string[] {
  const rule = 'rgesn/island-by-value'
  if (uses.length === 0 || isRuleIgnored(rule, compliance))
    return []
  const ignoresByFile = new Map<string, ReturnType<typeof parsePrunelleIgnores>>()
  const warnings: string[] = []
  for (const use of uses) {
    const code = sourceOf(use.file)
    let ignores = ignoresByFile.get(use.file)
    if (ignores === undefined) {
      ignores = parsePrunelleIgnores(code)
      ignoresByFile.set(use.file, ignores)
    }
    if (ignores.fileRules.has(rule))
      continue
    const recorded = use.offsets ?? [use.offset]
    let offset = recorded.find(o => !isIgnoredAt(ignores, rule, o))
    if (offset === undefined) {
      const analysis = graph.analyses.get(use.file)
      if (analysis !== undefined)
        offset = allProgramValueReads(analysis, use.name).find(o => !isIgnoredAt(ignores, rule, o))
    }
    if (offset === undefined)
      continue
    const rel = relPosix(root, use.file)
    warnings.push(formatDiagnostic(formatLoc(rel, code, offset), `[${rule}] ${use.name} is an island read as a value, not rendered as <${use.name} />, so what holds it hydrates as an island and ships its code too: render <${use.name} /> itself where it shows, or // prunelle-ignore ${rule} when the whole component should hydrate.`, 'warning'))
  }
  return warnings
}

export function createPromoter(
  graph: ModuleGraph,
  load: LoadModule,
  issues: IslandIssue[],
  valueUses: IslandValueUse[] = [],
  promotedWarnings: PromotedWarning[] = [],
): { promoteAll: () => void, loadPromoted: LoadModule } {
  const initialAsyncInteractive = new Set<string>()
  const initialServerOnly = new Set<string>()
  const reportedAsync = new Set<string>()
  const reportedServerOnly = new Set<string>()
  const reportedWholeLoad = new Set<string>()

  const recordInitial = (file: string, a: ModuleAnalysis): void => {
    if (a.hasAsyncDefault && a.exports.get('default')?.interactive === true)
      initialAsyncInteractive.add(file)
    if (a.serverOnly !== undefined)
      initialServerOnly.add(file)
  }
  for (const [file, a] of graph.analyses)
    recordInitial(file, a)

  // What an import names: reactive state, an interactive export (a component or a hook), or neither.
  const interactiveKind = (file: string, source: string, imported: string): 'state' | 'export' | undefined => {
    const resolved = graph.resolve(file, source)
    if (resolved === undefined || !isTsFile(resolved))
      return undefined
    if (imported === '*')
      return moduleHasInteractiveExport(graph, load, resolved) ? 'export' : undefined
    const target = resolveExportTarget(graph, load, resolved, imported)
    if (target === undefined)
      return undefined
    const targetAnalysis = graph.analyses.get(target.file) ?? load(target.file)
    if (targetAnalysis?.stateExports.includes(target.exportName) === true)
      return 'state'
    return targetAnalysis?.exports.get(target.exportName)?.interactive === true ? 'export' : undefined
  }
  const isInteractiveTarget = (file: string, source: string, imported: string): boolean => interactiveKind(file, source, imported) !== undefined

  const reportedValueUses = new Set<string>()
  const recordValueUses = (file: string, analysis: ModuleAnalysis): void => {
    for (const imp of analysis.imports) {
      for (const spec of imp.specifiers) {
        // `export const Y = B` is a re-export under another name, followed like `export { B as Y }`, not a value read.
        const offsets = spec.imported === '*' || !COMPONENT_NAME_RE.test(spec.local) ? [] : allValueReads(analysis, spec.local).filter(o => !exportAliasStarts(analysis, spec.local).has(o))
        if (offsets.length === 0 || reportedValueUses.has(`${file}#${spec.local}`) || interactiveKind(file, imp.source, spec.imported) !== 'export')
          continue
        reportedValueUses.add(`${file}#${spec.local}`)
        valueUses.push({ file, offset: offsets[0]!, offsets, name: spec.local })
      }
    }
  }

  const promoteOne = (file: string): boolean => {
    if (!isPromotableFile(file))
      return false
    const analysis = graph.analyses.get(file)
    if (analysis === undefined)
      return false
    const promoted = withStateReads(analysis, (imp, imported) => isInteractiveTarget(file, imp.source, imported))
    if (promoted === undefined)
      return false
    const page = promoted.exports.get('default')
    if (analysis.hasAsyncDefault && page?.interactive === true) {
      if (!initialAsyncInteractive.has(file) && !reportedAsync.has(file)) {
        reportedAsync.add(file)
        issues.push({ kind: 'async-interactive', file, offset: page.offset ?? 0, reason: page.reason })
      }
      return false
    }
    if (promoted.serverOnly !== undefined) {
      if (!initialServerOnly.has(file) && !reportedServerOnly.has(file)) {
        reportedServerOnly.add(file)
        issues.push({ kind: 'server-only-tag', file, serverOnly: promoted.serverOnly })
      }
      return false
    }
    if (!interactivityChanged(analysis, promoted))
      return false
    recordValueUses(file, analysis)
    let nextWarnings = filterPromotedSpreadWarnings(analysis.warnings, promoted, analysis.bindings)
    if (analysis.exports.get('default')?.interactive !== true && page?.interactive === true && analysis.hasLoadExport && analysis.defaultDataKeys === undefined && !analysis.exportedNames.includes('clientData') && !reportedWholeLoad.has(file)) {
      reportedWholeLoad.add(file)
      const defaultName = analysis.exportLocals.get('default')
      const start = analysis.bindings.find(b => b.name === defaultName)?.start ?? page.offset ?? 0
      const warning = wholeLoadShippedWarning(file, start)
      promotedWarnings.push({ file, warning })
      nextWarnings = [...nextWarnings, warning]
    }
    Object.assign(analysis, promoted, { warnings: nextWarnings })
    return true
  }

  const promoteAll = (): void => {
    for (let pass = 0; pass < MAX_REEXPORT_DEPTH; pass++) {
      let changed = false
      for (const file of [...graph.analyses.keys()]) {
        if (promoteOne(file))
          changed = true
      }
      if (!changed)
        break
    }
  }

  const loadPromoted: LoadModule = (file: string): ModuleAnalysis | undefined => {
    const existed = graph.analyses.has(file)
    const analysis = graph.analyses.get(file) ?? load(file)
    if (analysis === undefined)
      return undefined
    if (!existed) {
      recordInitial(file, analysis)
      promoteAll()
    }
    return graph.analyses.get(file) ?? analysis
  }

  return { promoteAll, loadPromoted }
}
