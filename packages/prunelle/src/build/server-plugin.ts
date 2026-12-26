// Shared Bun.build server plugin: compiles TSX for SSR, stubs non-module CSS, seeds module state, applies plugin transforms, and rewrites worker URLs.

import type { BunPlugin, PluginBuilder } from 'bun'
import type { IslandBinding } from '../compiler/index'
import type { BundleEnv } from './bundle'
import type { ClientTransforms } from './client-plugin'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { compileSsr } from '../compiler/ssr'
import { PRUNELLE_SPECIFIER_FILTER, TS_FILTER } from './client-plugin'
import { isInNodeModules, isTsFile, relPosix } from './files'
import { islandKey } from './islands'
import { isInside } from './is-inside'
import { PRUNELLE_SRC_ROOT, resolvePrunelleSpecifier, resolvesFromRoot } from './resolve'
import { nameModuleState } from './seed-ids'
import { rewriteWorkerUrls } from './server-workers'
import { createTsxReach } from './tsx-reach'

const PRUNELLE_SCOPE_RE = /^@prunellejs\//

// A path under node_modules that a link leads to app sources, such as a workspace package.
function isLinkedSource(resolved: string): boolean {
  try {
    return !isInNodeModules(realpathSync(resolved))
  }
  catch {
    return false
  }
}

export interface ServerBundlePluginOptions {
  env: BundleEnv
  serverRoot: string
  islandChunks: Map<string, string>
  transforms: ClientTransforms
  splitServer: boolean
  externalOutDir: boolean
  hasPrunellePkg: boolean
  workerFiles: readonly string[]
  /** When compiling directly into a standalone AOT binary, let `compile.ts` resolve `prunelle/*` to source/shims and bundle bare dependencies in. */
  forCompile?: boolean | undefined
}

function resolveServerImports(
  b: PluginBuilder,
  opts: Pick<ServerBundlePluginOptions, 'env' | 'externalOutDir' | 'hasPrunellePkg' | 'forCompile'>,
  reachesTsx: (file: string) => boolean,
): void {
  const { env, externalOutDir, hasPrunellePkg, forCompile = false } = opts
  const { isDev, root } = env
  b.onLoad({ filter: /.*/, namespace: 'prunelle-server-css' }, () => ({ contents: '', loader: 'js' }))
  if (forCompile) {
    // Plain `.css` stylesheets from source are embedded by `compile.ts` from `dist/client`; only `.module.css` exports class maps on the server, and built assets under `outDir` must keep their `with { type: "file" }` loader.
    b.onLoad({ filter: /\.css$/ }, args => args.path.endsWith('.module.css') || isInside(env.outDir, args.path) ? undefined : { contents: '', loader: 'js' })
    b.onResolve({ filter: PRUNELLE_SCOPE_RE }, (args) => {
      try {
        return { path: Bun.resolveSync(args.path, args.resolveDir || root) }
      }
      catch {
        return undefined
      }
    })
    return
  }

  b.onResolve({ filter: PRUNELLE_SPECIFIER_FILTER }, (args) => {
    const resolved = resolvePrunelleSpecifier(args.path)
    if (resolved === undefined)
      return undefined
    return hasPrunellePkg ? { path: args.path, external: true } : { path: resolved, external: true }
  })
  b.onResolve({ filter: new RegExp(`^${RegExp.escape(`${PRUNELLE_SRC_ROOT}/`)}`) }, args => ({ path: args.path, external: true }))
  b.onResolve({ filter: PRUNELLE_SCOPE_RE }, (args) => {
    try {
      return { path: Bun.resolveSync(args.path, args.resolveDir || root) }
    }
    catch {
      return undefined
    }
  })
  b.onResolve({ filter: /^[^./]/ }, (args) => {
    if (args.path === 'bun' || args.path.startsWith('bun:') || args.path.startsWith('node:') || args.path.startsWith('~icons/') || args.path.startsWith('virtual:') || isAbsolute(args.path))
      return undefined
    let resolved: string | undefined
    try {
      resolved = Bun.resolveSync(args.path, args.resolveDir || root)
    }
    catch {
      try {
        resolved = Bun.resolveSync(args.path, root)
      }
      catch {
        return undefined
      }
    }
    if (resolved.endsWith('.css'))
      return resolved.endsWith('.module.css') ? { path: resolved } : { path: resolved, namespace: 'prunelle-server-css' }
    if (resolved.endsWith('.tsx') || reachesTsx(resolved))
      return { path: resolved }
    if (isTsFile(resolved)) {
      if (!isInNodeModules(resolved))
        return { path: resolved }
      if (isDev && isLinkedSource(resolved))
        return { path: resolved }
    }
    if (externalOutDir)
      return { path: resolved, external: true }
    // The output resolves a bare import from the app: a dependency only the importing package can see (an isolated install keeps it under that package) is bundled, so a moved dist still runs (#567).
    return resolvesFromRoot(args.path, resolved, root) ? undefined : { path: resolved }
  })
}

export function createServerBundlePlugin(opts: ServerBundlePluginOptions): BunPlugin {
  const { env, serverRoot, islandChunks, transforms, splitServer, workerFiles } = opts
  const { root, graph, cache, islands } = env
  const workers = env.workers ?? new Map()
  const reachesTsx = createTsxReach(graph)
  const serverLoadFilter = islands.seedsModuleState || transforms.active || workers.size > 0 ? TS_FILTER : /\.tsx$/

  return {
    name: opts.forCompile ? 'prunelle-compile-server' : 'prunelle-server',
    setup(b) {
      resolveServerImports(b, opts, reachesTsx)
      const loadModule = (args: { path: string }): { contents: string, loader: 'ts' | 'tsx' } | undefined => {
        if (!args.path.endsWith('.tsx')) {
          if (isInNodeModules(args.path) || isInside(args.path, PRUNELLE_SRC_ROOT))
            return undefined
          const raw = graph.source(args.path)
          const named = islands.seedsModuleState ? nameModuleState(raw, args.path, relPosix(root, args.path), 'server') : raw
          const transformed = transforms.active ? transforms.apply(named, args.path, 'server') : named
          return transformed !== raw ? { contents: transformed, loader: 'ts' } : undefined
        }
        const analysis = graph.analyses.get(args.path)
        const rawBindings = islands.pageBindings.get(args.path)
        const isInteractive = analysis?.isInteractive === true
        // Island code of another module may render any component of a module it imports; in its own module, only the code an island reaches.
        const emitMarkers = islands.reach.has(args.path) || (isInteractive && analysis.browserSpans)
        const extTypes = graph.externalTypesFor(args.path)
        let islandMap: Map<string, IslandBinding> | undefined
        let key = `${env.isDev ? 'd:' : ''}${opts.forCompile ? 't:' : ''}${islands.seedsModuleState ? 'n' : ''}${isInteractive ? '1' : '0'}:${emitMarkers === true ? '1' : emitMarkers === false ? '0' : 's'}|t=${transforms.key}${extTypes.key}`
        if (rawBindings !== undefined) {
          islandMap = new Map()
          for (const [localName, target] of rawBindings) {
            const chunk = islandChunks.get(islandKey(target))
            if (chunk !== undefined) {
              islandMap.set(localName, { id: target.id, chunk, defaultHydrate: target.defaultHydrate })
              key += `|${localName}=${chunk}:${target.defaultHydrate ?? ''}`
            }
          }
        }
        const stamp = graph.stamp(args.path)
        const cachedSsr = stamp !== undefined ? cache?.ssrCompiled.get(args.path) : undefined
        if (cachedSsr !== undefined && cachedSsr.size === stamp!.size && cachedSsr.key === key) {
          if (cachedSsr.mtimeMs === stamp!.mtimeMs)
            return { contents: cachedSsr.code, loader: 'tsx' }
          if (cachedSsr.hash !== undefined && cachedSsr.hash === graph.sourceHash(args.path)) {
            cachedSsr.mtimeMs = stamp!.mtimeMs
            if (cache !== undefined)
              cache.dirty = true
            return { contents: cachedSsr.code, loader: 'tsx' }
          }
        }
        const compiled = compileSsr(args.path, graph.source(args.path), {
          analysis,
          externalTypes: extTypes.types,
          islands: islandMap,
          isIsland: isInteractive,
          emitMarkers,
          devSourceRoot: env.isDev ? root : undefined,
          preserveTypes: opts.forCompile === true,
        } as Parameters<typeof compileSsr>[2])
        const code = transforms.apply(islands.seedsModuleState ? nameModuleState(compiled.code, args.path, relPosix(root, args.path), 'server') : compiled.code, args.path, 'server')
        if (cache !== undefined && stamp !== undefined) {
          cache.ssrCompiled.set(args.path, { mtimeMs: stamp.mtimeMs, size: stamp.size, hash: graph.sourceHash(args.path), key, code })
          cache.dirty = true
        }
        return { contents: code, loader: 'tsx' }
      }
      b.onLoad({ filter: serverLoadFilter }, (args) => {
        const loaded = loadModule(args)
        if (opts.forCompile)
          return loaded
        const urls = workers.get(args.path)
        if (urls === undefined)
          return loaded
        return {
          contents: rewriteWorkerUrls(loaded?.contents ?? graph.source(args.path), urls, serverRoot, splitServer && env.compile !== true, workerFiles.includes(args.path) ? args.path : undefined, args.path),
          loader: loaded?.loader ?? (args.path.endsWith('.tsx') ? 'tsx' : 'ts'),
        }
      })
    },
  }
}
