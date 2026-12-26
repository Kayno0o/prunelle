// What a page reaches through its imports and the islands it renders: island chunks, stylesheets, files, render-context and region use.

import type { ModuleAnalysis } from '../compiler/index'
import type { ModuleGraph } from './graph'
import type { IslandPlan, IslandTarget } from './islands'
import { islandKey } from './islands'

const REGION_SOURCES = new Set(['prunelle', 'prunelle/internal/ssr'])

function analysisImportsRegion(analysis: ModuleAnalysis): boolean {
  return analysis.imports.some(imp => REGION_SOURCES.has(imp.source) && imp.specifiers.some(s => s.imported === 'Region' || s.imported === '*'))
}

function analysisImportsSuspense(analysis: ModuleAnalysis): boolean {
  return analysis.imports.some(imp => REGION_SOURCES.has(imp.source) && imp.specifiers.some(s => s.imported === 'Suspense' || s.imported === '*'))
}

/** True when any analyzed module in the build graph imports `<Region>`. */
export function graphUsesRegion(graph: ModuleGraph): boolean {
  for (const analysis of graph.analyses.values()) {
    if (analysisImportsRegion(analysis))
      return true
  }
  return false
}

interface ModuleEdge {
  source: string
  specifiers?: readonly { local: string, imported: string }[] | undefined
  start: number
}

function orderedEdges(analysis: ModuleAnalysis): readonly ModuleEdge[] {
  const reexports = analysis.reexports
  if (reexports === undefined || reexports.length === 0)
    return analysis.imports
  return [...analysis.imports, ...reexports].sort((a, b) => a.start - b.start)
}

function edgeBindings(edge: ModuleEdge, bindings: ReadonlyMap<string, IslandTarget> | undefined): IslandTarget[] {
  if (bindings === undefined || edge.specifiers === undefined)
    return []
  const matched: IslandTarget[] = []
  for (const spec of edge.specifiers) {
    if (spec.imported === '*') {
      const prefix = `${spec.local}.`
      for (const [tag, target] of bindings) {
        if (tag.startsWith(prefix))
          matched.push(target)
      }
    }
    else {
      const target = bindings.get(spec.local)
      if (target !== undefined)
        matched.push(target)
    }
  }
  return matched
}

export interface FileReach {
  /** Island chunks reachable from the file, and the subset loaded eagerly. */
  chunks: Set<string>
  eager: Set<string>
  styles: Set<string>
  /** All reachable source files (`.ts`/`.tsx`) walked from this file. */
  files: Set<string>
  usesRenderContext: boolean
  usesRegion: boolean
  usesSuspense: boolean
}

// How far a visit reaches. Level 0 follows imports, stopping at an island that renders nothing static (its imports ship inside it): island chunks.
// Level 1 follows every import: render-context and region use. Level 2 also follows the islands a module renders: files and styles.
// Each level reaches a superset of the one before, so a visit at a level also counts for the levels after it.
const ISLANDS = 0
const IMPORTS = 1
const RENDERED = 2

/** Walks what a module renders and imports to find the island chunks, stylesheets and render-context use behind it, in one pass per page. */
export function createReachWalker(graph: ModuleGraph, islands: IslandPlan, islandChunks: Map<string, string>, srcCssToUrl: Map<string, string>, islandCssUrl: Map<string, string>) {
  const { analyses } = graph
  const depsMemo = new Map<string, string[]>()
  const depsOf = (file: string): string[] => {
    let deps = depsMemo.get(file)
    if (deps === undefined) {
      deps = graph.localDeps(file)
      depsMemo.set(file, deps)
    }
    return deps
  }

  /** Adds the island chunks of a file reached at level 0; true when its imports ship inside the island and the level stops there. */
  function addIslandChunks(file: string, isRoot: boolean, analysis: ModuleAnalysis, reach: FileReach): boolean {
    if (analysis.isInteractive) {
      if (isRoot) {
        const chunk = islandChunks.get(`${file}#default`)
        if (chunk !== undefined) {
          reach.chunks.add(chunk)
          if (analysis.defaultHydrate === undefined || analysis.defaultHydrate === 'load')
            reach.eager.add(chunk)
        }
      }
      // Imports rendered only inside the module's islands ship within them; a static component beside an island renders its own.
      if (analysis.staticJsxTags.size === 0)
        return true
    }
    for (const [localName, target] of islands.pageBindings.get(file) ?? []) {
      const chunk = islandChunks.get(islandKey(target))
      if (chunk === undefined)
        continue
      reach.chunks.add(chunk)
      // Each use counts on its own: `$hydrate="load"` is eager whatever the island file says, and a use with no `$hydrate` takes the file's mode.
      const fileLoads = target.defaultHydrate === undefined || target.defaultHydrate === 'load'
      const uses = analysis.hydrateUses.get(localName)
      if (uses === undefined ? fileLoads : [...uses].some(mode => mode === 'load' || (mode === '' && fileLoads)))
        reach.eager.add(chunk)
    }
    return false
  }

  function walk(root: string): FileReach {
    const reach: FileReach = { chunks: new Set(), eager: new Set(), styles: new Set(), files: new Set(), usesRenderContext: false, usesRegion: false, usesSuspense: false }
    const seen = [new Set<string>(), new Set<string>(), new Set<string>()]

    function visit(file: string, level: number): void {
      const atIslands = level === ISLANDS && !seen[ISLANDS]!.has(file)
      const atImports = level <= IMPORTS && !seen[IMPORTS]!.has(file)
      const atRendered = !seen[RENDERED]!.has(file)
      if (!atIslands && !atImports && !atRendered)
        return
      if (atIslands)
        seen[ISLANDS]!.add(file)
      if (atImports)
        seen[IMPORTS]!.add(file)
      if (atRendered)
        seen[RENDERED]!.add(file)
      const analysis = analyses.get(file)
      if (atRendered)
        reach.files.add(file)
      if (analysis === undefined)
        return

      let pruned = false
      if (atIslands)
        pruned = addIslandChunks(file, file === root, analysis, reach)
      if (atImports && !reach.usesRenderContext && analysis.usesRenderContext)
        reach.usesRenderContext = true
      if (atImports && !reach.usesRegion && analysisImportsRegion(analysis))
        reach.usesRegion = true
      if (atImports && !reach.usesSuspense && analysisImportsSuspense(analysis))
        reach.usesSuspense = true

      // The imports follow at the lowest level this visit newly covers; a pruned island's imports are still walked for the levels after it.
      const next = atIslands ? (pruned ? IMPORTS : ISLANDS) : atImports ? IMPORTS : RENDERED
      const deps = depsOf(file)
      if (!atRendered) {
        for (const dep of deps)
          visit(dep, next)
        return
      }

      const depSet = new Set(deps)
      const visitedDeps = new Set<string>()
      const bindings = islands.pageBindings.get(file)
      const visitedBindings = new Set<IslandTarget>()
      const addTargetStyle = (target: IslandTarget): void => {
        if (visitedBindings.has(target))
          return
        visitedBindings.add(target)
        visit(target.file, RENDERED)
        const islCss = islandCssUrl.get(islandKey(target))
        if (islCss !== undefined)
          reach.styles.add(islCss)
      }

      // Walk imports and re-exports in source order so dependency CSS lands before the importer's CSS (#159).
      for (const edge of orderedEdges(analysis)) {
        const resolved = graph.resolve(file, edge.source)
        if (resolved === undefined)
          continue
        const cssUrl = srcCssToUrl.get(resolved)
        if (cssUrl !== undefined) {
          reach.styles.add(cssUrl)
          continue
        }
        if (depSet.has(resolved)) {
          visitedDeps.add(resolved)
          visit(resolved, next)
        }
        for (const target of edgeBindings(edge, bindings))
          addTargetStyle(target)
      }
      for (const dep of deps) {
        if (!visitedDeps.has(dep))
          visit(dep, next)
      }
      for (const target of bindings?.values() ?? [])
        addTargetStyle(target)
      if (file === root && analysis.isInteractive) {
        const islCss = islandCssUrl.get(`${file}#default`)
        if (islCss !== undefined)
          reach.styles.add(islCss)
      }
    }

    visit(root, ISLANDS)
    return reach
  }

  // Layouts are shared by many routes, so each file is walked once.
  const memo = new Map<string, FileReach>()
  return (file: string): FileReach => {
    let reach = memo.get(file)
    if (reach === undefined) {
      reach = walk(file)
      memo.set(file, reach)
    }
    return reach
  }
}
