// prunelle dev's module store: each generation runs in its own `Bun.ModuleGraph`, so unchanged chunks keep their loaded instance across incremental saves while full reloads and `stop()` dispose old graphs, releasing their module cache, timers and handles.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

function createGraph(): Bun.ModuleGraph {
  return new Bun.ModuleGraph({
    onError(error, kind) {
      console.error(`[prunelle dev] module graph ${kind}:`, error)
    },
  })
}

export function createModuleStore(storeRoot: string) {
  const hashes = new Map<string, string>()
  let generation = 0
  let stale = false
  let activeGraph: Bun.ModuleGraph | undefined
  const retiredGraphs: Bun.ModuleGraph[] = []
  const generationDir = (g: number): string => join(storeRoot, `g${g}`)
  return {
    reloadAll(): void {
      stale = true
    },
    sync(serverDir: string): void {
      const nextFiles = new Map<string, { bytes: Buffer, hash: string }>()
      for (const entry of readdirSync(serverDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile())
          continue
        const from = join(entry.parentPath, entry.name)
        const rel = relative(serverDir, from).replaceAll('\\', '/')
        const bytes = readFileSync(from)
        const hash = Bun.hash(bytes).toString(36)
        nextFiles.set(rel, { bytes, hash })
      }

      if (stale) {
        stale = false
        hashes.clear()
        generation++
        if (activeGraph !== undefined) {
          retiredGraphs.push(activeGraph)
          activeGraph = undefined
        }
        // The previous generation stays for requests the old app is still serving.
        rmSync(generationDir(generation - 2), { recursive: true, force: true })
      }
      const storeDir = generationDir(generation)
      for (const [rel, { bytes, hash }] of nextFiles) {
        if (hashes.get(rel) === hash)
          continue
        const to = join(storeDir, rel)
        mkdirSync(dirname(to), { recursive: true })
        writeFileSync(to, bytes)
        hashes.set(rel, hash)
      }
      // Prune removed chunk files from current generation to avoid unbounded disk/map growth.
      for (const rel of [...hashes.keys()]) {
        if (!nextFiles.has(rel)) {
          hashes.delete(rel)
          rmSync(join(storeDir, rel), { force: true })
        }
      }
    },
    importFrom(serverDir: string) {
      const storeDir = generationDir(generation)
      activeGraph ??= createGraph()
      const graph = activeGraph
      return async (path: string): Promise<Record<string, unknown>> => {
        const rel = relative(serverDir, path).replaceAll('\\', '/')
        try {
          return await graph.import(`${join(storeDir, rel)}?v=${hashes.get(rel)}`) as Record<string, unknown>
        }
        catch (err) {
          stale = true
          throw err
        }
      }
    },
    /** Disposes retired `Bun.ModuleGraph` generations once the previous app has finished shutting down. */
    flushDisposed(): void {
      while (retiredGraphs.length > 0)
        retiredGraphs.shift()!.dispose()
    },
    /** Disposes the active and any retired `Bun.ModuleGraph` instances on dev server shutdown. */
    dispose(): void {
      this.flushDisposed()
      if (activeGraph !== undefined) {
        activeGraph.dispose()
        activeGraph = undefined
      }
    },
  }
}
