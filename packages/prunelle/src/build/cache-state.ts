// Incremental `prunelle dev` build-cache bookkeeping: watched file lists, cached plugin assets, and cache relocation after stage swap.

import type { BuildCache, ModuleGraph } from './graph'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const cachedPluginAssets = new WeakMap<BuildCache, { clientDir: string, files: string[] }>()

export function restoreCachedPluginAssets(
  cache: BuildCache | undefined,
  clientDir: string,
  assets: string[],
  anyPassSkipped: boolean,
  linkOrCopy: (src: string, dst: string) => void,
): void {
  if (cache === undefined || !anyPassSkipped)
    return
  const prev = cachedPluginAssets.get(cache)
  if (prev === undefined || prev.clientDir === clientDir)
    return
  const existing = new Set(assets)
  for (const rel of prev.files) {
    if (existing.has(rel))
      continue
    const from = join(prev.clientDir, rel)
    if (!existsSync(from))
      continue
    linkOrCopy(from, join(clientDir, rel))
    existing.add(rel)
    assets.push(rel)
  }
}

export function recordCachedPluginAssets(
  cache: BuildCache | undefined,
  clientDir: string,
  assets: readonly string[],
  builtClientAssets: ReadonlySet<string>,
  consolidatedCssAssets: ReadonlySet<string>,
): void {
  if (cache === undefined)
    return
  const files = assets.filter(rel => !builtClientAssets.has(rel) && !consolidatedCssAssets.has(rel))
  if (files.length > 0)
    cachedPluginAssets.set(cache, { clientDir, files })
  else
    cachedPluginAssets.delete(cache)
}

// A file removed between the existence check and this call keeps the path it was found at.
function realOrSelf(file: string): string {
  try {
    return realpathSync(file)
  }
  catch {
    return file
  }
}

/** Lists the files `prunelle dev` watches for the next rebuild, and drops the cached compiles of deleted files so a long session stays flat in memory. */
export function refreshCacheWatches(cache: BuildCache, graph: ModuleGraph, extraFiles: readonly string[]): void {
  const watched = cache.watchedFiles
  watched.clear()
  const recordWatched = (file: string) => {
    if (!existsSync(file))
      return
    watched.add(realOrSelf(file))
  }
  for (const f of graph.analyses.keys())
    recordWatched(f)
  for (const f of cache.lastClient?.inputStamps.keys() ?? [])
    recordWatched(f)
  for (const f of cache.lastServer?.inputStamps.keys() ?? [])
    recordWatched(f)
  for (const f of extraFiles)
    recordWatched(f)
  for (const compiled of [cache.analyses, cache.domCompiled, cache.ssrCompiled]) {
    for (const f of [...compiled.keys()]) {
      if (!existsSync(f))
        compiled.delete(f)
    }
  }
}

/** Points the cache's reusable folders at where the swap moved them, so the next build links from there. */
export function relocateCache(cache: BuildCache | undefined, from: string, to: string): void {
  if (cache === undefined)
    return
  const moved = (dir: string): string => dir.startsWith(from) ? to + dir.slice(from.length) : dir
  if (cache.lastClient !== undefined)
    cache.lastClient.clientDir = moved(cache.lastClient.clientDir)
  if (cache.lastServer !== undefined)
    cache.lastServer.serverDir = moved(cache.lastServer.serverDir)
  const assets = cachedPluginAssets.get(cache)
  if (assets !== undefined)
    assets.clientDir = moved(assets.clientDir)
}
