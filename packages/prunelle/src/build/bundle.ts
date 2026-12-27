// The two Bun.build passes: the client (runtime + island chunks + standalone CSS) and the server (routes compiled for SSR).

import type { BunPlugin } from 'bun'
import type { BuildPluginTarget, PrunellePlugin } from '../plugins/index'
import type { Asides } from './asides'
import type { ClientTransforms } from './client-plugin'
import type { BuildCache, ModuleGraph } from './graph'
import type { ActionsByFile, IslandPlan } from './islands'
import type { ServerWorkers } from './server-workers'
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pluginSetsLang } from '../compiler/compliance'
import { clientPlugin, localIslandExports } from './client-plugin'
import { buildAsides } from './asides'
import { isInNodeModules, relPosix, runBunBuild } from './files'
import { isInside } from './is-inside'
import { stampFiles, stampsMatch } from './graph'
import { clientRuntimeFeatures, entryStaticImports, hydrateStrategies, islandLoaderFeatures, writeClientEntries } from './client-entries'

export { runParallelIslandBuild }
import { recordMetafileOutputs, scanEnvLeaks, standaloneCssFiles } from './client-outputs'

export { standaloneCssFiles }
import { clientLeakError } from './islands'
import { pluginHookError } from './plugin-host'
import { runParallelIslandBuild } from './parallel-island-build'
import { precompressFiles } from './precompress'
import { graphUsesRegion } from './reach'
import { PUBLIC_ENV_FILE, publicEnvDefines, publicEnvModule, writePublicEnvFile } from './public-env'
import { createServerBundlePlugin } from './server-plugin'

export { createServerBundlePlugin }
import { serverWorkerFiles, workerOutput } from './server-workers'
import { mergingSupports } from './supports'

export interface BundleEnv {
  root: string
  outDir: string
  clientDir: string
  serverDir: string
  assetPrefix: string
  /** `lang` from the config, handed to plugin `bunPlugins` factories. */
  lang?: string | undefined
  /** `publicEnv` from the config: the `PUBLIC_*` variables read from `env.js` at run time. */
  publicEnv?: readonly string[] | undefined
  isStatic?: boolean | undefined
  minify: boolean
  isDev: boolean
  /** Split the server bundle by route so `prunelle dev` can keep unchanged chunks loaded; single-entry builds isolate every reload/test cleanly. */
  splitServer?: boolean | undefined
  nodeEnv?: string | undefined
  analyze?: boolean | undefined
  graph: ModuleGraph
  cache: BuildCache | undefined
  plugins: PrunellePlugin[]
  actionsByFile: ActionsByFile
  islands: IslandPlan
  /** The workers server modules start by `new Worker(new URL('./x.ts', import.meta.url))`, built beside the server bundle. */
  workers?: ServerWorkers | undefined
  /** The server bundle goes into a `--compile` binary, whose one file holds every chunk. */
  compile?: boolean | undefined
}

export function linkOrCopyFile(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true })
  try {
    linkSync(src, dst)
  }
  catch {
    copyFileSync(src, dst)
  }
}

const prunedClientCss = new WeakMap<BuildCache, Map<string, Uint8Array>>()

/** Keeps intermediate CSS bytes pruned by stylesheet consolidation so the next `buildClient` cache hit can restore them before consolidating again. */
export function setPrunedClientCss(cache: BuildCache | undefined, files: Map<string, Uint8Array>): void {
  if (cache === undefined)
    return
  if (files.size > 0)
    prunedClientCss.set(cache, files)
  else
    prunedClientCss.delete(cache)
}

function reuseDirFiles(srcDir: string, dstDir: string, relFiles?: readonly string[], fallbackFiles?: ReadonlyMap<string, Uint8Array>): boolean {
  if (!existsSync(srcDir))
    return false
  if (relFiles !== undefined) {
    for (const rel of relFiles) {
      const from = join(srcDir, rel)
      const to = join(dstDir, rel)
      if (existsSync(from)) {
        linkOrCopyFile(from, to)
        continue
      }
      const bytes = fallbackFiles?.get(rel)
      if (bytes === undefined)
        return false
      mkdirSync(dirname(to), { recursive: true })
      writeFileSync(to, bytes)
    }
    return true
  }
  let count = 0
  for (const ent of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
    if (!ent.isFile())
      continue
    const from = join(ent.parentPath, ent.name)
    const rel = relative(srcDir, from)
    linkOrCopyFile(from, join(dstDir, rel))
    count++
  }
  return count > 0
}

export function pluginBunPlugins(env: Pick<BundleEnv, 'plugins' | 'root' | 'assetPrefix' | 'minify' | 'lang'>, target: BuildPluginTarget): BunPlugin[] {
  const { root, assetPrefix, minify, lang } = env
  const multiLocale = pluginSetsLang(env.plugins)
  return env.plugins.flatMap((p) => {
    const bp = p.bunPlugins
    return typeof bp === 'function' ? bp({ root, assetPrefix, minify, target, lang, multiLocale }) : bp ?? []
  })
}

/** Plugin `transform` hooks, applied in order to every module the bundles load. The first throw is kept in `failure`, since Bun turns it into a log line. */
export function pluginTransforms(plugins: PrunellePlugin[]): ClientTransforms {
  const list = plugins.filter(p => typeof p.transform === 'function')
  const transforms: ClientTransforms = {
    active: list.length > 0,
    key: list.map(p => p.name).join(','),
    failure: undefined,
    apply(code, id, target) {
      let cur = code
      for (const plugin of list) {
        let next: string | void
        try {
          next = plugin.transform!(cur, id, target)
        }
        catch (error) {
          transforms.failure ??= pluginHookError(plugin, 'transform', error)
          throw transforms.failure
        }
        if (typeof next === 'string')
          cur = next
      }
      return cur
    },
  }
  return transforms
}


export interface ClientBuild {
  /** Island key to the URL of its chunk. */
  islandChunks: Map<string, string>
  srcCssToUrl: Map<string, string>
  /** Island key to the URL of the CSS bundled with it. */
  islandCssUrl: Map<string, string>
  /** Emitted files, relative to the client dir. */
  assetFiles: string[]
  styleUrls: string[]
  runtimeScript: string | undefined
  regionScript: string | undefined
  /** The prop revivers, which the loader imports for an island whose props hold a Date, Map, Set or another tagged value. */
  reviveScript: string | undefined
  /** Entry URL to the chunks it imports statically, transitively, for the page's preloads. */
  chunkImports: Record<string, string[]>
  /** True when eager-only routes can load island chunks directly as `<script type="module">` without `runtime.js` (#362). */
  directEagerIslands?: boolean | undefined
  metafile: Bun.BuildOutput['metafile']
  /** Already-read client JS output bytes, reused by precompression to avoid a second disk read. */
  emittedBytes?: Map<string, Uint8Array<ArrayBuffer>> | undefined
  /** Background precompression started immediately after `scanEnvLeaks` so Brotli Q11 overlaps with metafile recording, route manifest building, and manifest writing. */
  precompressPromise?: Promise<void> | undefined
  precompressedPaths?: ReadonlySet<string> | undefined
}



function buildClientSignature(
  env: BundleEnv,
  standaloneCss: readonly string[],
  pluginClientEntries: readonly string[],
  hasRegions: boolean,
  hasSpa: boolean,
  transformsKey: string,
  strategies: ReturnType<typeof hydrateStrategies>['strategies'],
  hasClientOnlyHydrate: boolean,
  loaderFeatures: ReturnType<typeof islandLoaderFeatures>,
  runtimeFeatures: ReturnType<typeof clientRuntimeFeatures>,
  envDefines: Readonly<Record<string, string>>,
): string {
  if (env.cache === undefined)
    return ''
  return JSON.stringify({
    minify: env.minify,
    assetPrefix: env.assetPrefix, lang: env.lang, multiLocale: pluginSetsLang(env.plugins),
    isDev: env.isDev,
    seeds: env.islands.seedsModuleState,
    nodeEnv: env.nodeEnv ?? (env.isDev ? 'development' : 'production'),
    transforms: transformsKey,
    strategies,
    hasClientOnlyHydrate,
    loaderFeatures,
    runtimeFeatures,
    pluginClientEntries,
    hasRegions,
    hasSpa,
    standaloneCss: [...standaloneCss].sort(),
    islands: [...env.islands.targets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, t]) => [k, t.id, t.file, t.exportName, t.defaultHydrate ?? '']),
    actions: [...env.actionsByFile.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([f, list]) => [f, list.map(a => `${a.exportName}=${a.url}`)]),
    envDefines: Object.entries(envDefines).sort(([a], [b]) => a.localeCompare(b)),
    publicEnvModule: runtimeFeatures.hasPublicEnv ? publicEnvModule(env.publicEnv ?? []) : undefined,
    bunPlugins: env.plugins.filter(p => p.bunPlugins !== undefined).map(p => p.name),
    cssSources: env.plugins.some(p => p.affectsClientCss === true)
      ? [...env.graph.analyses.keys()].filter(f => !isInNodeModules(f)).sort()
      : [],
  })
}

export async function buildClient(env: BundleEnv, standaloneCss: string[], precompressClientJs = false): Promise<ClientBuild> {
  const { root, clientDir, graph, cache, actionsByFile, islands } = env
  const result: ClientBuild = {
    islandChunks: new Map(),
    srcCssToUrl: new Map(),
    islandCssUrl: new Map(),
    assetFiles: [],
    styleUrls: [],
    runtimeScript: undefined,
    regionScript: undefined,
    reviveScript: undefined,
    chunkImports: {},
    metafile: undefined,
  }
  const pluginClientEntries = env.plugins.map(p => p.clientEntry).filter((e): e is string => Boolean(e))
  const hasRegions = graphUsesRegion(graph)
  if (islands.targets.size === 0 && pluginClientEntries.length === 0 && !hasRegions && standaloneCss.length === 0) {
    if (cache !== undefined) {
      cache.lastClient = undefined
      prunedClientCss.delete(cache)
    }
    return result
  }

  const transforms = pluginTransforms(env.plugins)
  const hasSpa = env.plugins.some(p => p.name === 'spa' || p.name === '@prunellejs/spa')
  const { strategies, hasClientOnlyHydrate } = hydrateStrategies(graph.analyses.values())
  const loaderFeatures = islandLoaderFeatures(env)
  const runtimeFeatures = clientRuntimeFeatures(env, pluginClientEntries, loaderFeatures.hasScriptProps)

  const reuseBundle = cache !== undefined && !cache.persistentOnly
  const envDefines = publicEnvDefines(env.publicEnv)
  const clientSignature = reuseBundle
    ? buildClientSignature(env, standaloneCss, pluginClientEntries, hasRegions, hasSpa, transforms.key, strategies, hasClientOnlyHydrate, loaderFeatures, runtimeFeatures, envDefines)
    : ''

  const reused = reuseBundle ? reuseClientBuild(env, clientSignature) : undefined
  if (reused !== undefined)
    return reused

  // Bun hashes an entry's path into its chunk name, so the entries use one stable virtual path per app: a dev rebuild or a static stage keeps every unchanged chunk name without touching disk.
  const directEagerIslands = !env.isDev && islands.targets.size > 0 && pluginClientEntries.length === 0 && !runtimeFeatures.hasDynamicIslands && !loaderFeatures.hasSlots && !loaderFeatures.hasScriptProps
  if (directEagerIslands)
    result.directEagerIslands = true
  const entriesDir = join(root, '.prunelle-cache/entries')
  const { entryPoints, files: entryFiles, islandEntryToKey, runtimeEntryPath, regionEntryPath } = writeClientEntries(env, entriesDir, { pluginClientEntries, hasRegions, hasClientOnlyHydrate, directEager: directEagerIslands, standaloneCss, publicEnvUrl: runtimeFeatures.hasPublicEnv ? `${env.assetPrefix}/${PUBLIC_ENV_FILE}` : undefined })

  const clientLeaks = new Set<string>()
  const inlinedEnvKey = (key: string): boolean => key === 'NODE_ENV' || `process.env.${key}` in envDefines
  const plugin = clientPlugin({ root, isDev: env.isDev, graph, cache, actionsByFile, transforms, leaks: clientLeaks, localExports: localIslandExports(islands.targets.values()), clientKeep: islands.clientKeep, seedsModuleState: islands.seedsModuleState })
  const asides = await buildAsides(env, islands.targets.size > 0 && runtimeFeatures.hasReviveProps, islands.targets.size > 0 && actionsByFile.size > 0)
  const hasStrategies = strategies.visible || strategies.idle || strategies.interaction || strategies.media

  const clientResult = await runBunBuild('client', env.root, () => {
    if (clientLeaks.size > 0)
      throw clientLeakError(clientLeaks)
    if (transforms.failure !== undefined)
      throw transforms.failure
  }, {
    entrypoints: entryPoints,
    files: entryFiles,
    outdir: clientDir,
    target: 'browser',
    format: 'esm',
    splitting: true,
    minify: env.minify,
    metafile: true,
    naming: '[name]-[hash].[ext]',
    external: runtimeFeatures.hasPublicEnv ? [...asides.external, `${env.assetPrefix}/${PUBLIC_ENV_FILE}`] : asides.external,
    define: {
      ...asides.define,
      PRUNELLE_STRATEGIES: String(hasStrategies),
      PRUNELLE_VISIBLE: String(strategies.visible),
      PRUNELLE_IDLE: String(strategies.idle),
      PRUNELLE_INTERACTION: String(strategies.interaction),
      PRUNELLE_MEDIA: String(strategies.media),
      PRUNELLE_CLIENT_ONLY: hasClientOnlyHydrate ? 'true' : 'false',
      PRUNELLE_SLOTS: String(loaderFeatures.hasSlots),
      PRUNELLE_SCRIPT_PROPS: String(loaderFeatures.hasScriptProps),
      PRUNELLE_HAS_REVIVE: String(runtimeFeatures.hasReviveProps),
      PRUNELLE_DYNAMIC_ISLANDS: String(env.isDev || hasRegions || hasSpa || runtimeFeatures.hasDynamicIslands),
      PRUNELLE_SVG: String(runtimeFeatures.hasSvg),
      PRUNELLE_USE_ID: String(runtimeFeatures.hasUseId),
      PRUNELLE_USER_EFFECT: String(runtimeFeatures.hasUserEffect),
      PRUNELLE_SIGNAL_EQUALS: String(runtimeFeatures.hasSignalEquals),
      PRUNELLE_SELECTOR_FN: String(runtimeFeatures.hasSelectorFn),
      PRUNELLE_KEY_SHORTCUTS: String(runtimeFeatures.hasKeyShortcuts),
      PRUNELLE_COMPUTED: String(runtimeFeatures.hasComputed),
      PRUNELLE_STORE: String(runtimeFeatures.hasStore),
      PRUNELLE_CATCH: String(runtimeFeatures.hasCatch),
      PRUNELLE_RECORD_WRITES: String(runtimeFeatures.hasRecordWrites),
      PRUNELLE_LOOP_MULTI: String(runtimeFeatures.hasLoopMulti),
      PRUNELLE_LOOP_INDEX: String(runtimeFeatures.hasLoopIndex),
      PRUNELLE_LOOP_HYDRATE: String(runtimeFeatures.hasLoopHydrate),
      ...(!runtimeFeatures.hasReviveProps ? { PRUNELLE_REVIVE: 'false' } : {}),
      PRUNELLE_BROWSER: 'true',
      'process.env.NODE_ENV': JSON.stringify(env.nodeEnv ?? (env.isDev ? 'development' : 'production')),
      ...envDefines,
    },
    plugins: [plugin, ...mergingSupports(pluginBunPlugins(env, 'client'))],
  })

  const { metafile } = clientResult
  result.metafile = metafile
  const metaPaths = new Map<string, string>()
  const resolveMetaPath = (p: string): string => {
    let abs = metaPaths.get(p)
    if (abs === undefined) {
      const fromCwd = resolve(process.cwd(), p)
      abs = existsSync(fromCwd) || islandEntryToKey.has(fromCwd) || fromCwd === runtimeEntryPath || fromCwd === regionEntryPath ? fromCwd : resolve(clientDir, p)
      metaPaths.set(p, abs)
    }
    return abs
  }

  result.emittedBytes = scanEnvLeaks(clientResult.outputs, metafile, env, resolveMetaPath, inlinedEnvKey, clientLeaks)
  if (clientLeaks.size > 0)
    throw clientLeakError(clientLeaks)

  // Start Brotli Q11 + gzip precompression on emitted client JS right away so it overlaps with metafile parsing, server patch, route entries, and manifest write.
  if (precompressClientJs && result.emittedBytes.size > 0) {
    const jsPaths = [...result.emittedBytes.keys(), ...asides.files.filter(f => f.endsWith('.js')).map(f => join(clientDir, f))]
    result.precompressedPaths = new Set(jsPaths)
    result.precompressPromise = precompressFiles(jsPaths, 256, root, result.emittedBytes)
  }

  recordMetafileOutputs(result, metafile, env, islandEntryToKey, runtimeEntryPath, regionEntryPath, resolveMetaPath)

  recordClientFiles(result, clientResult.outputs, env, asides)
  if (runtimeFeatures.hasPublicEnv)
    result.assetFiles.push(writePublicEnvFile(env))

  if (reuseBundle && cache !== undefined) {
    const affectsClientCss = env.plugins.some(p => p.affectsClientCss === true)
    const cssSourceFiles = affectsClientCss ? [...graph.analyses.keys()].filter(f => !isInNodeModules(f)) : []
    rememberClientBuild(cache, result, { signature: clientSignature, clientDir, inputFiles: [...standaloneCss, ...pluginClientEntries, ...cssSourceFiles], entriesDir, actionsByFile, graph, resolveMetaPath })
  }
  return result
}

// The last client build, when nothing it read changed: its files are linked into the new dir and its result handed back.
function reuseClientBuild(env: BundleEnv, clientSignature: string): ClientBuild | undefined {
  const { clientDir, cache } = env
  if (
    cache === undefined
    || env.analyze
    || cache.lastClient === undefined
    || cache.lastClient.signature !== clientSignature
    || !stampsMatch(cache.lastClient.inputStamps)
    || !reuseDirFiles(cache.lastClient.clientDir, clientDir, cache.lastClient.assetFiles, prunedClientCss.get(cache))
  ) {
    return undefined
  }
  cache.stats.clientSkips++
  cache.lastClient.clientDir = clientDir
  return {
    islandChunks: new Map(cache.lastClient.islandChunks),
    srcCssToUrl: new Map(cache.lastClient.srcCssToUrl),
    islandCssUrl: new Map(cache.lastClient.islandCssUrl),
    assetFiles: [...cache.lastClient.assetFiles],
    styleUrls: [...cache.lastClient.styleUrls],
    runtimeScript: cache.lastClient.runtimeScript,
    regionScript: cache.lastClient.regionScript,
    reviveScript: cache.lastClient.reviveScript,
    chunkImports: cache.lastClient.chunkImports,
    directEagerIslands: cache.lastClient.directEagerIslands,
    metafile: undefined,
  }
}

/** The emitted files, the stylesheets, each entry's static imports and the modules built aside, into the client build's result. */
function recordClientFiles(result: ClientBuild, outputs: readonly Bun.BuildArtifact[], env: BundleEnv, asides: Asides): void {
  for (const output of outputs) {
    const relFile = relPosix(env.clientDir, output.path)
    result.assetFiles.push(relFile)
    if (relFile.endsWith('.css'))
      result.styleUrls.push(`${env.assetPrefix}/${relFile}`)
  }
  result.chunkImports = entryStaticImports(result.metafile, env.assetPrefix)
  result.reviveScript = asides.reviveScript
  result.assetFiles.push(...asides.files)
}

/** Keeps what a client build produced, so the next build with the same signature and unchanged inputs reuses its files. */
function rememberClientBuild(
  cache: BuildCache,
  result: ClientBuild,
  options: { signature: string, clientDir: string, inputFiles: string[], entriesDir: string, actionsByFile: ActionsByFile, graph: ModuleGraph, resolveMetaPath: (p: string) => string },
): void {
  const { signature, clientDir, entriesDir, actionsByFile, graph, resolveMetaPath } = options
  cache.stats.clientBuilds++
  prunedClientCss.delete(cache)
  const inputFiles = new Set<string>(options.inputFiles)
  for (const inKey of Object.keys(result.metafile?.inputs ?? {})) {
    const abs = resolveMetaPath(inKey)
    // Skip generated entry shims and stubbed action files (whose signature tracks exported action names/URLs, not server body).
    if (abs.startsWith(entriesDir))
      continue
    if (actionsByFile.has(abs) && !graph.analyses.get(abs)?.isInteractive)
      continue
    inputFiles.add(abs)
  }
  cache.lastClient = {
    signature,
    clientDir,
    inputStamps: stampFiles(inputFiles),
    islandChunks: new Map(result.islandChunks),
    srcCssToUrl: new Map(result.srcCssToUrl),
    islandCssUrl: new Map(result.islandCssUrl),
    assetFiles: [...result.assetFiles],
    styleUrls: [...result.styleUrls],
    runtimeScript: result.runtimeScript,
    regionScript: result.regionScript,
    reviveScript: result.reviveScript,
    chunkImports: result.chunkImports,
    directEagerIslands: result.directEagerIslands,
  }
}

function hasInstalledPrunellePkg(outDir: string): boolean {
  if (outDir.includes(`${sep}.prunelle-cache${sep}`))
    return false
  for (let cur = outDir; ; cur = dirname(cur)) {
    if (existsSync(join(cur, 'node_modules', 'prunelle', 'package.json')))
      return existsSync(join(cur, 'package.json'))
    const parent = dirname(cur)
    if (parent === cur)
      return false
  }
}

/** `entry` is the generated `_entry.js`, an in-memory file bundled beside `entries` so it shares their chunks. */
export async function buildServer(env: BundleEnv, entries: string[], serverRoot: string, islandChunks: Map<string, string>, entry: { file: string, source: string }): Promise<string[]> {
  const { root, outDir, serverDir, cache, islands } = env
  const splitServer = env.splitServer ?? env.isDev
  const transforms = pluginTransforms(env.plugins)
  const externalOutDir = !isInside(root, outDir, { orSame: true })
  const workers = env.workers ?? new Map()
  const workerFiles = serverWorkerFiles(workers)

  const reuseBundle = cache !== undefined && !cache.persistentOnly
  const serverSignature = reuseBundle
    ? JSON.stringify({
        serverRoot,
        assetPrefix: env.assetPrefix, lang: env.lang, multiLocale: pluginSetsLang(env.plugins),
        isDev: env.isDev,
        splitServer,
        seeds: islands.seedsModuleState,
        transforms: transforms.key,
        entries: [...entries].sort(),
        workerFiles,
        compile: env.compile === true,
        islandChunks: [...islandChunks.entries()].sort(([a], [b]) => a.localeCompare(b)),
        reach: [...islands.reach].sort(),
        bindings: [...islands.pageBindings.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([f, map]) => [f, [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([l, t]) => [l, t.id, t.defaultHydrate ?? ''])]),
        bunPlugins: env.plugins.filter(p => p.bunPlugins !== undefined).map(p => p.name),
      })
    : ''

  if (
    reuseBundle
    && cache !== undefined
    && cache.lastServer !== undefined
    && cache.lastServer.signature === serverSignature
    && stampsMatch(cache.lastServer.inputStamps)
    && reuseDirFiles(cache.lastServer.serverDir, serverDir)
  ) {
    cache.stats.serverSkips++
    cache.lastServer.serverDir = serverDir
    return []
  }

  const serverPlugin = createServerBundlePlugin({
    env,
    serverRoot,
    islandChunks,
    transforms,
    splitServer,
    externalOutDir,
    hasPrunellePkg: !env.isDev && !externalOutDir && hasInstalledPrunellePkg(outDir),
    workerFiles,
  })

  const virtualFiles: Record<string, string> = { [entry.file]: entry.source }
  const serverWorkerEntrypoints = workerFiles.map((file) => {
    const rel = relPosix(serverRoot, file)
    if (!rel.startsWith('../') && rel !== '..')
      return file
    const shimPath = join(serverRoot, workerOutput(serverRoot, file))
    virtualFiles[shimPath] = `import ${JSON.stringify(file)}\n`
    return shimPath
  })

  const serverResult = await runBunBuild('server', env.root, () => {
    if (transforms.failure !== undefined)
      throw transforms.failure
  }, {
    entrypoints: [...(splitServer ? [...entries, entry.file] : [entry.file]), ...serverWorkerEntrypoints],
    files: virtualFiles,
    outdir: serverDir,
    root: serverRoot,
    target: 'bun',
    format: 'esm',
    splitting: splitServer,
    packages: 'external',
    minify: false,
    // A stack trace names the source file and line: Bun reads the map beside each chunk.
    sourcemap: 'linked',
    metafile: reuseBundle,
    define: {
      'process.env.NODE_ENV': 'process.env.NODE_ENV',
    },
    plugins: [serverPlugin, ...pluginBunPlugins(env, 'server')],
  })

  if (reuseBundle && cache !== undefined) {
    cache.stats.serverBuilds++
    const inputFiles = new Set<string>(entries)
    for (const inKey of Object.keys(serverResult.metafile?.inputs ?? {})) {
      const fromCwd = resolve(process.cwd(), inKey)
      const abs = existsSync(fromCwd) ? fromCwd : resolve(serverDir, inKey)
      if (!existsSync(abs))
        continue
      // Plain `.css` stylesheets are bundled exclusively by `buildClient`; CSS edits must not trigger a server rebuild.
      if (abs.endsWith('.css') && !abs.endsWith('.module.css'))
        continue
      inputFiles.add(abs)
    }
    cache.lastServer = {
      signature: serverSignature,
      serverDir,
      inputStamps: stampFiles(inputFiles),
    }
  }
  return serverResult.outputs.filter(o => o.path.endsWith('.js')).map(o => o.path)
}
