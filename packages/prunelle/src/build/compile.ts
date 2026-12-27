// Single-executable standalone compiler (`prunelle build --compile [outfile]`)
// Embeds routes, plugins, prerendered HTML, and native zero-copy assets via `with { type: "file" }`.

import type { BunPlugin } from 'bun'
import type { PrunelleConfig } from '../plugins/types'
import type { BundleEnv } from './bundle'
import type { BuildManifest } from './index'
import type { ServerEntryModule } from './server-entry'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pluginTransforms } from './bundle'
import { formatBunBuildLogs, relPosix } from './files'
import { isInside } from './is-inside'
import { SERVER_ENTRY_FILE, serverEntrySource } from './server-entry'
import { createServerBundlePlugin } from './server-plugin'

export type CompileExplainReport = 'text' | 'json' | 'guards' | 'guards-json' | 'trim' | 'allocations' | 'forms' | 'statistics'

export interface CompileTrimOptions {
  /** Only keep ICU data for these locale tags (e.g. `['en', 'fr']`); requesting any other locale exits the binary. */
  locales?: readonly string[] | undefined
  /** Bun trim feature names to keep even when static analysis sees no call site. */
  allow?: readonly string[] | undefined
  /** Bun trim feature names to remove even if referenced (calls throw `ERR_FEATURE_REMOVED`). */
  remove?: readonly string[] | undefined
  /** Include trim size-savings notes in build logs. */
  log?: boolean | undefined
}

export interface CompileOptions {
  /** Output binary path (defaults to `dist/server-bin`, or `dist/server-bin.aot` when `runtime: false`). */
  outfile?: string | undefined
  /** Ahead-of-time native machine code compilation via Bun 1.5 (default: true). Pass false to emit a JIT bytecode binary. */
  aot?: boolean | undefined
  /** Bundle the Bun runtime into the output executable (default: true). Pass false to emit a small `.aot` program run with `bun --aot-program-file <outfile>`. */
  runtime?: boolean | undefined
  /** Strip unused Bun and Node.js runtime APIs from the executable (default: same as `aot` when `runtime !== false`). Pass an object to configure `locales`, `allow`, `remove`, or `log`. */
  trim?: boolean | CompileTrimOptions | undefined
  /** Allow runtime `eval()`/`new Function()`/`node:vm` inside AOT binaries (default: false). */
  allowEval?: boolean | undefined
  /** Build an AOT executable that records startup execution order to `BUN_AOT_ORDER_OUT=<path>` for profile-guided layout. */
  aotRecordOrder?: boolean | undefined
  /** Profile-guided layout order file(s) previously recorded with `aotRecordOrder: true`. */
  aotOrder?: string | readonly string[] | undefined
  /** Request Bun 1.5 AOT explain report(s) (`true` maps to `'text'`). */
  explain?: boolean | CompileExplainReport | readonly CompileExplainReport[] | undefined
  /** Receives Bun 1.5 AOT explain lines in-process without printing to stdout. */
  onExplain?: ((lines: readonly string[]) => void) | undefined
}

/** Where `--compile` writes the binary: a path inside the output folder goes into the stage, so the swap keeps it. */
export function compileOutfile(compile: string | true | CompileOptions, root: string, stageDir: string, finalOutDir: string): string {
  const sharedRuntime = typeof compile === 'object' && compile.runtime === false
  const target = typeof compile === 'object' ? compile.outfile : compile
  if (target === true || target === undefined)
    return join(stageDir, sharedRuntime ? 'server-bin.aot' : 'server-bin')
  const outfile = resolve(root, target)
  return isInside(finalOutDir, outfile) ? join(stageDir, relative(finalOutDir, outfile)) : outfile
}

export interface CompileSourceContext {
  env: BundleEnv
  fileConfig: PrunelleConfig
  configSrc?: string | undefined
  serverRoot: string
  islandChunks: Map<string, string>
  bundledModules: readonly ServerEntryModule[]
  workerFiles: readonly string[]
}

export interface CompileExecutableOptions {
  root: string
  outDir: string
  clientDir: string
  manifest: BuildManifest
  assetPrefix: string
  site?: string | undefined
  defaultPort?: number | undefined
  outfile: string
  /** Ahead-of-time native machine code compilation via Bun 1.5 (default: true). */
  aot?: boolean | undefined
  /** Bundle the Bun runtime into the output executable (default: true). Pass false for a small `.aot` program file. */
  runtime?: boolean | undefined
  /** Strip unused Bun and Node.js runtime APIs from the executable (default: same as `aot` when `runtime !== false`). */
  trim?: boolean | CompileTrimOptions | undefined
  /** Allow runtime `eval()`/`new Function()`/`node:vm` inside AOT binaries (default: false, blocking code generation from strings and trimming the JS interpreter). */
  allowEval?: boolean | undefined
  /** Build an AOT executable that records startup function order to `BUN_AOT_ORDER_OUT=<path>` for PGO. */
  aotRecordOrder?: boolean | undefined
  /** Profile-guided layout order file(s) previously recorded with `aotRecordOrder: true`. */
  aotOrder?: string | readonly string[] | undefined
  /** Request Bun 1.5 AOT explain report(s) (`true` maps to `'text'`). */
  explain?: boolean | CompileExplainReport | readonly CompileExplainReport[] | undefined
  /** Receives Bun 1.5 AOT explain lines in-process without printing to stdout. */
  onExplain?: ((lines: readonly string[]) => void) | undefined
  /** Raw TypeScript/TSX server graph so AOT compiles route modules directly with full static types and server feature-shaking. */
  source?: CompileSourceContext | undefined
  resolvePrunelleSpecifier: (specifier: string) => string | undefined
  bunPlugins?: BunPlugin[] | undefined
}

const COMPILE_SPECIFIER_SHIMS: Readonly<Record<string, string>> = {
  'prunelle': join(import.meta.dir, '../compile-root.ts'),
  'prunelle/server': join(import.meta.dir, '../server/compile-public.ts'),
  'prunelle/config': join(import.meta.dir, '../plugins/compile-config.ts'),
}

const STORE_RE = /\bstore\b/
const STORE_API_RE = /\b(?:parseStoreSpec|SHARED_STORE)\b/
const COOKIE_TABLE_RE = /\bCookieTable\b/
const CONSENT_RE = /\b(?:consent|ConsentBanner|ConsentPreferences|ConsentGate)\b/
const CSP_REPORTS_RE = /\bcspReports\b/
const HTTP2_RE = /\bhttp2\b/
const HTTP3_RE = /\bhttp3\b/
const ACTION_RE = /\b(?:action|useAction|actionError|getActionError)\b/
const STREAMING_RE = /\b(?:Suspense|ReadableStream)\b/

function graphHasPattern(source: CompileSourceContext, pattern: RegExp): boolean {
  for (const file of source.env.graph.analyses.keys()) {
    if (pattern.test(source.env.graph.source(file)))
      return true
  }
  return false
}

function serverFeatureDefines(manifest: BuildManifest, source: CompileSourceContext | undefined): Record<string, string> {
  const base: Record<string, string> = {
    PRUNELLE_STANDALONE: 'true',
    PRUNELLE_BROWSER: 'false',
    PRUNELLE_COMPUTED: 'true',
    PRUNELLE_RECORD_WRITES: 'true',
    PRUNELLE_CATCH: 'true',
    PRUNELLE_USER_EFFECT: 'true',
    PRUNELLE_SIGNAL_EQUALS: 'true',
  }
  if (source === undefined)
    return base
  const configText = source.configSrc !== undefined && existsSync(source.configSrc) ? readFileSync(source.configSrc, 'utf8') : ''
  const sharedStore = source.fileConfig.store !== undefined
    || STORE_RE.test(configText)
    || graphHasPattern(source, STORE_API_RE)
  const cookieTable = graphHasPattern(source, COOKIE_TABLE_RE)
  const consent = source.fileConfig.consent !== undefined
    || CONSENT_RE.test(configText)
    || graphHasPattern(source, CONSENT_RE)
  const cspReports = (source.fileConfig.security !== false && source.fileConfig.security?.cspReports === true)
    || CSP_REPORTS_RE.test(configText)
  const http2 = source.fileConfig.http2 === true || HTTP2_RE.test(configText)
  const http3 = source.fileConfig.http3 === true || HTTP3_RE.test(configText)
  const actions = manifest.actions.length > 0 || graphHasPattern(source, ACTION_RE)
  const streaming = manifest.routes.some(r => r.isApi === true)
    || source.env.plugins.some(p => p.server !== undefined)
    || graphHasPattern(source, STREAMING_RE)
  return {
    ...base,
    PRUNELLE_COMPILE: 'true',
    PRUNELLE_SERVER_SHARED_STORE: String(sharedStore),
    PRUNELLE_SERVER_COOKIE_TABLE: String(cookieTable),
    PRUNELLE_SERVER_CONSENT: String(consent),
    PRUNELLE_SERVER_CSP_REPORTS: String(cspReports),
    PRUNELLE_SERVER_HTTP2: String(http2),
    PRUNELLE_SERVER_HTTP3: String(http3),
    PRUNELLE_SERVER_ACTIONS: String(actions),
    PRUNELLE_SERVER_STREAMING: String(streaming),
  }
}

interface EmbeddedAssetRefs {
  imports: string[]
  assets: string[]
  publicAssets: string[]
  publicEtags: string[]
  prerenderedFiles: string[]
  prerenderedEtags: string[]
}

function collectEmbeddedAssets(outDir: string, clientDir: string, manifest: BuildManifest): EmbeddedAssetRefs {
  const imports: string[] = []
  let fileIdx = 0
  const embed = (entries: string[], rel: string, abs: string): void => {
    for (const ext of ['', '.br', '.gz']) {
      if (ext === '' || existsSync(`${abs}${ext}`)) {
        const v = `_f${fileIdx++}`
        imports.push(`import ${v} from ${JSON.stringify(`${abs}${ext}`)} with { type: "file" };`)
        entries.push(`${JSON.stringify(`${rel}${ext}`)}: ${v}`)
      }
    }
  }
  const assets: string[] = []
  for (const rel of [...manifest.assets, ...(manifest.carriedAssets ?? [])]) {
    const abs = join(clientDir, rel)
    if (existsSync(abs))
      embed(assets, rel, abs)
  }
  const publicAssets: string[] = []
  const publicEtags: string[] = []
  for (const rel of manifest.publicFiles) {
    const abs = join(outDir, 'public', rel)
    if (!existsSync(abs))
      continue
    embed(publicAssets, rel, abs)
    publicEtags.push(`${JSON.stringify(rel)}: ${JSON.stringify(`W/"${Bun.hash(readFileSync(abs)).toString(36)}"`)}`)
  }
  const prerenderedFiles: string[] = []
  const prerenderedEtags: string[] = []
  for (const r of manifest.routes) {
    if (r.prerendered) {
      for (const [, relHtml] of Object.entries(r.prerendered)) {
        const abs = join(outDir, relHtml)
        if (!existsSync(abs))
          continue
        embed(prerenderedFiles, relHtml, abs)
        // An embedded file has no mtime to version it by.
        prerenderedEtags.push(`${JSON.stringify(relHtml)}: ${JSON.stringify(`W/"${Bun.hash(readFileSync(abs)).toString(36)}"`)}`)
      }
    }
  }
  return { imports, assets, publicAssets, publicEtags, prerenderedFiles, prerenderedEtags }
}

function buildBunCompileConfig(opts: Pick<CompileExecutableOptions, 'root' | 'outfile' | 'aot' | 'runtime' | 'trim' | 'allowEval' | 'aotRecordOrder' | 'aotOrder' | 'explain'>): Bun.CompileBuildOptions {
  const { root, outfile, aot = true, runtime = true, allowEval = false, aotRecordOrder = false, aotOrder, explain } = opts
  if (!runtime && !aot)
    throw new Error('prunelle build: compile.runtime: false (--shared-runtime) requires AOT compilation: remove --no-aot.')
  if (!runtime && opts.trim !== undefined && opts.trim !== false)
    throw new Error('prunelle build: compile.runtime: false (--shared-runtime) writes a runtime-less .aot file and cannot be combined with compile.trim or --trim-locales.')
  if (aotRecordOrder && !aot)
    throw new Error('prunelle build: compile.aotRecordOrder (--pgo-record) requires AOT compilation: remove --no-aot.')
  if (aotOrder !== undefined && !aot)
    throw new Error('prunelle build: compile.aotOrder (--pgo) requires AOT compilation: remove --no-aot.')
  if (aotRecordOrder && aotOrder !== undefined)
    throw new Error('prunelle build: --pgo-record and --pgo cannot be combined: record a profile first, then rebuild with --pgo <file>.')
  if (explain !== undefined && explain !== false && !aot)
    throw new Error('prunelle build: compile.explain (--explain) requires AOT compilation: remove --no-aot.')

  const trimOpt = opts.trim === undefined ? (runtime ? aot : false) : opts.trim
  const trim: Bun.CompileBuildOptions['trim'] = trimOpt === false
    ? undefined
    : trimOpt === true
      ? true
      : {
          ...(trimOpt.locales !== undefined ? { locales: [...trimOpt.locales] } : {}),
          ...(trimOpt.allow !== undefined ? { allow: [...trimOpt.allow] as Bun.Build.TrimFeature[] } : {}),
          ...(trimOpt.remove !== undefined ? { remove: [...trimOpt.remove] as Bun.Build.TrimFeature[] } : {}),
          ...(trimOpt.log !== undefined ? { log: trimOpt.log } : {}),
        }
  const resolvedOrder = aotOrder === undefined
    ? undefined
    : typeof aotOrder === 'string'
      ? resolve(root, aotOrder)
      : aotOrder.map(p => resolve(root, p))
  const resolvedExplain: Bun.CompileBuildOptions['explain'] = explain === undefined || explain === false
    ? undefined
    : explain === true
      ? 'text'
      : typeof explain === 'string'
        ? explain
        : [...explain]

  return {
    outfile,
    autoloadDotenv: false,
    autoloadBunfig: false,
    ...(aot
      ? {
          aot: true,
          functionSource: false,
          ...(runtime ? {} : { runtime: false }),
          ...(allowEval ? {} : { disallowCodeGenerationFromStrings: 'strict' as const }),
          ...(aotRecordOrder ? { aotRecordOrder: true } : {}),
          ...(resolvedOrder !== undefined ? { aotOrder: resolvedOrder } : {}),
          ...(resolvedExplain !== undefined ? { explain: resolvedExplain } : {}),
        }
      : {}),
    ...(trim !== undefined ? { trim } : {}),
  }
}

export async function compileExecutable(opts: CompileExecutableOptions): Promise<void> {
  const { root, outDir, clientDir, manifest, assetPrefix, site, defaultPort, aot = true, explain, onExplain, source, resolvePrunelleSpecifier, bunPlugins = [] } = opts
  const bunCompile = buildBunCompileConfig(opts)
  // Beside the server bundle, so the entrypoints share dist/server as their root and a worker is embedded where the bundle's `new URL('./x.worker.js', import.meta.url)` points.
  const entryPath = join(outDir, 'server', '__compile_entry.ts')
  const useTypedDirectAot = aot && source !== undefined
  const compileServerEntryFile = join(outDir, 'server', '__compile_server_entry.ts')
  const serverEntryImport = useTypedDirectAot
    ? './__compile_server_entry'
    : join(outDir, 'server', SERVER_ENTRY_FILE)
  const lifecycle = join(import.meta.dir, '../server/lifecycle')
  const listen = join(import.meta.dir, '../server/listen')
  const appEntry = join(import.meta.dir, '../server/app-entry')
  const configTypes = join(import.meta.dir, '../plugins/types')

  // Embed client assets, public files and prerendered pages natively via `with { type: "file" }` (0 base64, 0 startup decode!), each with the sidecars the build compressed it into.
  const { imports, assets: embeddedAssets, publicAssets: embeddedPublic, publicEtags: embeddedPublicEtags, prerenderedFiles: embeddedPrerenderedFiles, prerenderedEtags: embeddedPrerenderedEtags } = collectEmbeddedAssets(outDir, clientDir, manifest)

  const manifestDefaults = [
    ...(manifest.runtimeScript === undefined ? ['runtimeScript: undefined'] : []),
    ...(manifest.regionScript === undefined ? ['regionScript: undefined'] : []),
    ...(manifest.reviveScript === undefined ? ['reviveScript: undefined'] : []),
  ]
  const manifestLiteral = manifestDefaults.length > 0
    ? `{ ${manifestDefaults.join(', ')}, ...(${JSON.stringify(manifest)}) }`
    : JSON.stringify(manifest)
  const siteProp = site !== undefined ? ` site: ${JSON.stringify(site)},` : ''
  const healthPath = `${assetPrefix.replace(/\/$/, '')}/health`
  const code = [
    ...imports,
    `import type { AppEntryOptions } from ${JSON.stringify(appEntry)};`,
    // Static imports for CLI flags & lifecycle; the server entry is imported with a static literal path after `--health` so health probes skip server module initialization while Bun 1.5 AOT still analyzes and trims it statically.
    `import { listenFlags, listenSettings, parsePort, probeHealth } from ${JSON.stringify(listen)};`,
    `import { handleSignals } from ${JSON.stringify(lifecycle)};`,
    // The flags and checks of `prunelle start`: `--port`, `--host`, an invalid port refused, the loopback notice.
    `const failUsage = (error: unknown): never => { console.error(error instanceof Error ? error.message : String(error)); process.exit(2); };`,
    `const flags = listenFlags(Bun.argv.slice(2));`,
    `const formatHost = (h: string) => h.includes(':') && !h.startsWith('[') ? \`[\${h}]\` : h;`,
    `if (Bun.argv.includes('--health')) { let healthPort = 0; try { healthPort = parsePort(flags.port ?? process.env.PORT, ${JSON.stringify(defaultPort ?? 3000)}); } catch (error) { failUsage(error); } const hostname = flags.host ?? (process.env.HOST || undefined); const rawHost = !hostname || hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname; process.exit(await probeHealth(rawHost, healthPort, ${JSON.stringify(healthPath)}) ? 0 : 1); }`,
    `const _envKey = 'NODE_ENV';`,
    `process.env[_envKey] ??= 'production';`,
    `const { createApp, prunelleConfig } = await import(${JSON.stringify(serverEntryImport)});`,
    `const listening = await listenSettings(flags, process.env, prunelleConfig.port, undefined).catch(failUsage);`,
    `const { port, hostname } = listening;`,
    `const manifest: AppEntryOptions['manifest'] = ${manifestLiteral};`,
    `const assets: Record<string, string> = { ${embeddedAssets.join(', ')} };`,
    `const publicAssets: Record<string, string> = { ${embeddedPublic.join(', ')} };`,
    `const publicEtags: Record<string, string> = { ${embeddedPublicEtags.join(', ')} };`,
    `const prerenderedFiles: Record<string, string> = { ${embeddedPrerenderedFiles.join(', ')} };`,
    `const prerenderedEtags: Record<string, string> = { ${embeddedPrerenderedEtags.join(', ')} };`,
    `const app = await createApp({ assetPrefix: ${JSON.stringify(assetPrefix)},${siteProp} manifest, assets, publicAssets, publicEtags, prerenderedFiles, prerenderedEtags });`,
    `const server = app.serve(port, hostname);`,
    `handleSignals(app, server);`,
    `console.log(\`prunelle server listening on http://\${formatHost(hostname ?? 'localhost')}:\${server.port}\`);`,
    `if (listening.notice) console.warn(listening.notice);`,
  ].join('\n')

  writeFileSync(entryPath, code)
  if (useTypedDirectAot) {
    writeFileSync(compileServerEntryFile, serverEntrySource({
      modules: source.bundledModules,
      config: source.configSrc !== undefined ? { file: source.configSrc, source: relPosix(root, source.configSrc) } : undefined,
      assembler: appEntry,
      configTypes,
      typed: true,
    }))
  }
  try {
    const prunelleResolvePlugin: BunPlugin = {
      name: 'prunelle-compile-resolve',
      setup(b) {
        b.onResolve({ filter: /^prunelle(?:\/.*)?$/ }, (args) => {
          const shim = COMPILE_SPECIFIER_SHIMS[args.path]
          if (shim !== undefined)
            return { path: shim }
          const resolved = resolvePrunelleSpecifier(args.path)
          return resolved !== undefined ? { path: resolved } : undefined
        })
      },
    }
    const extraPlugins: BunPlugin[] = []
    if (useTypedDirectAot) {
      extraPlugins.push(
        createServerBundlePlugin({
          env: source.env,
          serverRoot: source.serverRoot,
          islandChunks: source.islandChunks,
          transforms: pluginTransforms(source.env.plugins),
          splitServer: false,
          externalOutDir: false,
          hasPrunellePkg: false,
          workerFiles: source.workerFiles,
          forCompile: true,
        }),
      )
    }
    // Walk up so workspace sub-apps inheriting a parent tsconfig with `noUnusedLocals` still disable unused checks for SSR-stripped JSX bindings.
    let tsconfigPath: string | undefined
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      const candidate = join(dir, 'tsconfig.json')
      if (existsSync(candidate)) {
        tsconfigPath = candidate
        break
      }
      if (dirname(dir) === dir)
        break
    }
    const compileTsconfigPath = useTypedDirectAot && tsconfigPath !== undefined
      ? join(root, `.prunelle-compile-tsconfig-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`)
      : undefined
    if (compileTsconfigPath !== undefined && tsconfigPath !== undefined) {
      const rel = relative(root, tsconfigPath).replaceAll('\\', '/')
      writeFileSync(compileTsconfigPath, JSON.stringify({
        extends: rel.startsWith('.') ? rel : `./${rel}`,
        compilerOptions: { noUnusedLocals: false, noUnusedParameters: false },
      }))
    }
    let res: Awaited<ReturnType<typeof Bun.build>>
    try {
      const workerEntrypoints = useTypedDirectAot
        ? source.workerFiles
        : (manifest.workers ?? []).map(file => join(outDir, file))
      res = await Bun.build({
        // Bun embeds a Worker file only when it is an entrypoint too.
        entrypoints: [entryPath, ...workerEntrypoints],
        ...(compileTsconfigPath !== undefined ? { tsconfig: compileTsconfigPath } : {}),
        define: serverFeatureDefines(manifest, source),
        // The host passes the environment: a .env or bunfig.toml (with its preload) in whatever cwd the binary starts in is not the app's.
        compile: bunCompile,
        minify: true,
        plugins: [prunelleResolvePlugin, ...extraPlugins, ...bunPlugins],
      })
    }
    catch (err) {
      if (err instanceof AggregateError && err.errors.length > 0)
        throw new Error(`prunelle build: --compile failed:\n${formatBunBuildLogs(err.errors, root)}`)
      throw err
    }
    finally {
      if (compileTsconfigPath !== undefined)
        rmSync(compileTsconfigPath, { force: true })
    }
    if (!res.success) {
      const msgs = formatBunBuildLogs(res.logs, root)
      throw new Error(`prunelle build: --compile failed:\n${msgs}`)
    }
    if (explain !== undefined && explain !== false) {
      const lines = res.logs.map(l => l.message).filter(m => m.length > 0)
      if (onExplain !== undefined)
        onExplain(lines)
      else if (lines.length > 0)
        console.log(lines.join('\n'))
    }
  }
  finally {
    rmSync(entryPath, { force: true })
    if (useTypedDirectAot)
      rmSync(compileServerEntryFile, { force: true })
  }
}
