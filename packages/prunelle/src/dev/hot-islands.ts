// prunelle dev's hot swap: after a rebuild, which islands of the open page get new code in place and which edits still reload it.

import type { BuildCache } from '../build/graph'
import type { BuildManifest } from '../build/manifest'

/** What each analysed source file read as, to tell which ones a rebuild changed. */
function sourceSnapshot(cache: BuildCache): Map<string, string> {
  return new Map([...cache.analyses].map(([file, entry]) => [file, entry.code]))
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return (a ?? []).join('\n') === (b ?? []).join('\n')
}

/**
 * The island chunk URLs to swap, old to new, or `undefined` when the page must reload.
 * Only the code of islands may have changed: the files this rebuild changed are island files with no `load()`, the scripts and styles every page loads are the same, and the same islands exist.
 */
function hotIslandSwaps(prev: BuildManifest, next: BuildManifest, before: ReadonlyMap<string, string>, cache: BuildCache): Record<string, string> | undefined {
  const keys = Object.keys(next.islands)
  if (keys.length !== Object.keys(prev.islands).length || keys.some(key => prev.islands[key] === undefined))
    return undefined
  if (prev.runtimeScript !== next.runtimeScript || prev.regionScript !== next.regionScript || prev.reviveScript !== next.reviveScript)
    return undefined
  if (!sameList(prev.styles, next.styles) || !sameList(prev.globalStyles, next.globalStyles) || !sameList(prev.headTags, next.headTags))
    return undefined
  const swaps: Record<string, string> = {}
  for (const key of keys) {
    if (prev.islands[key] !== next.islands[key])
      swaps[prev.islands[key]!] = next.islands[key]!
  }
  if (Object.keys(swaps).length === 0)
    return undefined
  const islandExports = new Map<string, Set<string>>()
  for (const key of keys) {
    const cut = key.lastIndexOf('#')
    const file = key.slice(0, cut)
    islandExports.set(file, (islandExports.get(file) ?? new Set()).add(key.slice(cut + 1)))
  }
  const files = new Set([...before.keys(), ...cache.analyses.keys()])
  let changed = 0
  for (const file of files) {
    if (before.get(file) === cache.analyses.get(file)?.code)
      continue
    // A file that is no island, one that exports more than its islands (static markup of the page), or whose server side (`load()`) shows in the open page, cannot be told apart from a change to the static page.
    const exported = islandExports.get(file)
    const analysis = cache.analyses.get(file)?.analysis
    if (exported === undefined || analysis?.hasLoadExport !== false || analysis.exportedNames.some(name => !exported.has(name)))
      return undefined
    changed++
  }
  return changed === 0 ? undefined : swaps
}

/** Remembers the last build's manifest and what each analysed file read as, so each rebuild can say which islands to swap. */
export function createHotSwaps(cache: BuildCache) {
  let last: BuildManifest | undefined
  let before = new Map<string, string>()
  return {
    /** Called before a rebuild reads the sources. */
    start(): void {
      before = sourceSnapshot(cache)
    },
    /** Called once the rebuild landed; `allowed` is false when the page must reload anyway. */
    land(manifest: BuildManifest, allowed: boolean): Record<string, string> | undefined {
      const swaps = allowed && last !== undefined ? hotIslandSwaps(last, manifest, before, cache) : undefined
      last = manifest
      return swaps
    },
  }
}
