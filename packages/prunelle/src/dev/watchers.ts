// prunelle dev's file watchers: src/, the routes and public folders, the root's prunelle.config.ts, plugin watchPaths, and the folders of the files the last build read.

import type { FSWatcher } from 'node:fs'
import type { loadConfig } from '../plugins/index'
import { existsSync, readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isInNodeModules } from '../build/files'
import { isInside } from '../build/is-inside'
import { createAppContext, resolvePlugins, runWithAppContext } from '../plugins/index'

export type ChangeKind = 'css' | 'code' | 'public' | 'full' | 'config'

type PrunelleConfig = Awaited<ReturnType<typeof loadConfig>>

// A source edit changes the bundled bytes; any other file (content, data, public/) may be read when a module loads.
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|css)$/

export function srcChangeKind(name: string): ChangeKind | undefined {
  // A declaration file changes no bundled byte: prunelle-routes.d.ts, which a build writes, must not set off the next one.
  if (name.endsWith('.d.ts'))
    return undefined
  if (name.endsWith('.css') && !name.endsWith('.module.css'))
    return 'css'
  return CODE_FILE_RE.test(name) ? 'code' : 'full'
}

type ScanLoader = 'js' | 'jsx' | 'ts' | 'tsx'

// A `.ts` file is read as TS, not TSX: there `<T>(x: T) => x` is a generic arrow, not a JSX tag (#108).
function scanLoader(file: string): ScanLoader {
  if (file.endsWith('.tsx'))
    return 'tsx'
  if (file.endsWith('.jsx'))
    return 'jsx'
  return /\.[cm]?js$/.test(file) ? 'js' : 'ts'
}

// The files outside node_modules that `entry` imports, transitively, `entry` left out.
export function localImports(entry: string): string[] {
  const transpilers = new Map<ScanLoader, Bun.Transpiler>()
  const importsOf = (file: string, source: string): string[] => {
    const loader = scanLoader(file)
    let transpiler = transpilers.get(loader)
    if (transpiler === undefined) {
      transpiler = new Bun.Transpiler({ loader })
      transpilers.set(loader, transpiler)
    }
    try {
      return transpiler.scanImports(source).map(entry => entry.path)
    }
    catch {
      return [] // a syntax error, which the config load reports itself
    }
  }
  const seen = new Set<string>([entry])
  const queue = [entry]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    let source: string
    try {
      source = readFileSync(file, 'utf8')
    }
    catch {
      continue // deleted since it was resolved
    }
    for (const path of importsOf(file, source)) {
      let resolved: string
      try {
        resolved = Bun.resolveSync(path, dirname(file))
      }
      catch {
        continue // a specifier that does not resolve from here, which the config load reports itself
      }
      if (!isAbsolute(resolved) || isInNodeModules(resolved) || seen.has(resolved))
        continue
      seen.add(resolved)
      queue.push(resolved)
    }
  }
  seen.delete(entry)
  return [...seen]
}

const isInsideDir = (parent: string, target: string): boolean => isInside(parent, target, { orSame: true })

/** Watches files through their parent directory (filtering by basename) so atomic rename saves on Linux keep firing. */
function watchFilesByParentDir(files: Iterable<string>, onMatch: (filename: string) => void, out: FSWatcher[]): void {
  const byDir = new Map<string, Set<string>>()
  for (const file of files) {
    const dir = dirname(file)
    if (!existsSync(dir))
      continue
    let names = byDir.get(dir)
    if (names === undefined) {
      names = new Set()
      byDir.set(dir, names)
    }
    names.add(basename(file))
  }
  for (const [dir, names] of byDir) {
    try {
      out.push(watch(dir, (_ev, filename) => {
        if (typeof filename === 'string' && names.has(filename))
          onMatch(filename)
      }))
    }
    catch (err) {
      console.warn(`[prunelle dev] could not watch ${dir}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

export interface DevWatcherOptions {
  root: string
  devRoot: string
  srcDir: string
  routesDir: string | undefined
  schedule: (kind: ChangeKind | undefined) => void
}

export function createDevWatchers({ root, devRoot, srcDir, routesDir, schedule }: DevWatcherOptions) {

  const rootWatchers: FSWatcher[] = []
  const dirWatchers = new Map<string, FSWatcher>()
  const pluginWatchers: FSWatcher[] = []
  const graphWatchers = new Map<string, FSWatcher>()
  const rootGraphFiles = new Set<string>()
  let activeRoutesDir = resolve(root, routesDir ?? 'src/routes')
  let activePublicDir = resolve(root, 'public')
  let builtPublic = new Set<string>()
  // An edit to a file the last build listed changes no bundle; one added or removed changes the list.
  const publicChangeKind = (name: string): ChangeKind =>
    builtPublic.has(name) && existsSync(join(activePublicDir, name)) ? 'public' : 'full'

  function isCoveredByStaticWatchers(dir: string): boolean {
    if (dir === root)
      return false
    for (const base of dirWatchers.keys()) {
      if (isInsideDir(base, dir))
        return true
    }
    return false
  }

  function syncStatic(cfg: PrunelleConfig): void {
    activeRoutesDir = resolve(root, routesDir ?? cfg.routesDir ?? 'src/routes')
    activePublicDir = resolve(root, cfg.publicDir ?? 'public')
    const desired = new Map<string, (filename: string) => void>()
    if (existsSync(srcDir))
      desired.set(srcDir, name => schedule(srcChangeKind(name)))
    if (!isInsideDir(srcDir, activeRoutesDir) && existsSync(activeRoutesDir))
      desired.set(activeRoutesDir, name => schedule(srcChangeKind(name)))
    if (existsSync(activePublicDir))
      desired.set(activePublicDir, name => schedule(publicChangeKind(name)))
    for (const [dir, w] of dirWatchers) {
      if (!desired.has(dir)) {
        w.close()
        dirWatchers.delete(dir)
      }
    }
    for (const [dir, handler] of desired) {
      if (dirWatchers.has(dir))
        continue
      dirWatchers.set(dir, watch(dir, { recursive: true }, (_ev, filename) => {
        handler(typeof filename === 'string' ? filename : '')
      }))
    }
  }

  return {
    get publicDir(): string {
      return activePublicDir
    },
    syncStatic,

    refreshPlugins(cfg: PrunelleConfig, assetPrefix: string): void {
      for (const w of pluginWatchers)
        w.close()
      pluginWatchers.length = 0
      const seen = new Set<string>(dirWatchers.keys())
      const watchFiles: string[] = []
      const watchCtx = createAppContext({ root, outDir: devRoot, publicDir: activePublicDir, assetPrefix, site: cfg.site, dev: true })
      for (const plugin of resolvePlugins(cfg.plugins)) {
        const paths = runWithAppContext(watchCtx, () =>
          typeof plugin.watchPaths === 'function' ? plugin.watchPaths(root) : (plugin.watchPaths ?? []))
        for (const p of paths) {
          const abs = resolve(root, p)
          if (seen.has(abs) || !existsSync(abs))
            continue
          seen.add(abs)
          if (statSync(abs).isDirectory())
            pluginWatchers.push(watch(abs, { recursive: true }, () => schedule('full')))
          else
            watchFiles.push(abs)
        }
      }
      watchFilesByParentDir(watchFiles, () => schedule('full'), pluginWatchers)
    },

    syncBuild(watchedFiles: ReadonlySet<string>, publicFiles: readonly string[]): void {
      builtPublic = new Set(publicFiles)
      rootGraphFiles.clear()
      const nextDirs = new Set<string>()
      let realRoot: string
      try {
        realRoot = realpathSync(root)
      }
      catch {
        realRoot = root
      }
      for (const file of watchedFiles) {
        if (isInNodeModules(file))
          continue
        if (isInsideDir(devRoot, file) || isInsideDir(join(root, '.prunelle-cache'), file))
          continue
        const dir = dirname(file)
        // Never watch unfiltered project root (which would fire on .prunelle-dev, .prunelle-cache, lockfiles); filter to tracked root filenames in watchRoot.
        if (dir === root || dir === realRoot) {
          if (file !== join(root, 'prunelle.config.ts') && file !== join(realRoot, 'prunelle.config.ts'))
            rootGraphFiles.add(basename(file))
          continue
        }
        if (isCoveredByStaticWatchers(dir))
          continue
        nextDirs.add(dir)
      }
      for (const [dir, watcher] of graphWatchers) {
        if (!nextDirs.has(dir)) {
          watcher.close()
          graphWatchers.delete(dir)
        }
      }
      for (const dir of nextDirs) {
        if (graphWatchers.has(dir) || !existsSync(dir))
          continue
        try {
          graphWatchers.set(dir, watch(dir, (_ev, filename) => {
            const name = typeof filename === 'string' ? filename : ''
            schedule(srcChangeKind(name))
          }))
        }
        catch (err) {
          console.warn(`[prunelle dev] could not watch ${dir}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    },

    // The root, non-recursively: prunelle.config.ts, tracked root graph files, and a public, routes or src folder created after startup; with `configImports`, the local files prunelle.config.ts imports too.
    watchRoot(currentConfig: () => PrunelleConfig, configImports: boolean): void {
      if (configImports)
        watchFilesByParentDir(localImports(join(root, 'prunelle.config.ts')), () => schedule('config'), rootWatchers)
      rootWatchers.push(watch(root, (_ev, filename) => {
        if (filename === 'prunelle.config.ts') {
          schedule('config')
          return
        }
        if (typeof filename === 'string' && rootGraphFiles.has(filename)) {
          schedule(srcChangeKind(filename))
          return
        }
        const changed = typeof filename === 'string' && filename !== '' ? resolve(root, filename) : undefined
        for (const dir of [activePublicDir, activeRoutesDir, srcDir]) {
          if (!dirWatchers.has(dir) && existsSync(dir) && (changed === undefined || isInsideDir(changed, dir))) {
            syncStatic(currentConfig())
            schedule(dir === activePublicDir ? 'full' : 'code')
            break
          }
        }
      }))
    },

    close(): void {
      for (const w of [...rootWatchers, ...dirWatchers.values(), ...pluginWatchers, ...graphWatchers.values()])
        w.close()
      rootWatchers.length = 0
      pluginWatchers.length = 0
      dirWatchers.clear()
      graphWatchers.clear()
    },
  }
}
