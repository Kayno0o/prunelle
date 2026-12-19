// Single-executable standalone compiler (`prunelle build --compile [outfile]`)
// Embeds routes, plugins, prerendered HTML, and native zero-copy assets via `with { type: "file" }`.

import type { BunPlugin } from 'bun'
import type { BuildManifest } from './index'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatBunBuildLogs } from './files'
import { SERVER_ENTRY_FILE } from './server-entry'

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
  /** Strip unused Bun and Node.js runtime APIs from the executable (default: same as `aot`). */
  trim?: boolean | undefined
  resolvePrunelleSpecifier: (specifier: string) => string | undefined
  bunPlugins?: BunPlugin[] | undefined
}

const COMPILE_SPECIFIER_SHIMS: Readonly<Record<string, string>> = {
  'prunelle': join(import.meta.dir, '../compile-root.ts'),
  'prunelle/server': join(import.meta.dir, '../server/compile-public.ts'),
  'prunelle/config': join(import.meta.dir, '../plugins/compile-config.ts'),
}

export async function compileExecutable(opts: CompileExecutableOptions): Promise<void> {
  const { root, outDir, clientDir, manifest, assetPrefix, site, defaultPort, outfile, aot = true, trim = aot, resolvePrunelleSpecifier, bunPlugins = [] } = opts
  // Beside the server bundle, so the entrypoints share dist/server as their root and a worker is embedded where the bundle's `new URL('./x.worker.js', import.meta.url)` points.
  const entryPath = join(outDir, 'server', '__compile_entry.ts')
  const entryJs = join(outDir, 'server', SERVER_ENTRY_FILE)
  const lifecycle = join(import.meta.dir, '../server/lifecycle.ts')
  const listen = join(import.meta.dir, '../server/listen.ts')
  const imports: string[] = []

  // Embed client assets, public files and prerendered pages natively via `with { type: "file" }` (0 base64, 0 startup decode!), each with the sidecars the build compressed it into.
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
  const embeddedAssets: string[] = []
  for (const rel of [...manifest.assets, ...(manifest.carriedAssets ?? [])]) {
    const abs = join(clientDir, rel)
    if (existsSync(abs))
      embed(embeddedAssets, rel, abs)
  }
  const embeddedPublic: string[] = []
  const embeddedPublicEtags: string[] = []
  for (const rel of manifest.publicFiles) {
    const abs = join(outDir, 'public', rel)
    if (!existsSync(abs))
      continue
    embed(embeddedPublic, rel, abs)
    embeddedPublicEtags.push(`${JSON.stringify(rel)}: ${JSON.stringify(`W/"${Bun.hash(readFileSync(abs)).toString(36)}"`)}`)
  }
  const embeddedPrerenderedFiles: string[] = []
  const embeddedPrerenderedEtags: string[] = []
  for (const r of manifest.routes) {
    if (r.prerendered) {
      for (const [, relHtml] of Object.entries(r.prerendered)) {
        const abs = join(outDir, relHtml)
        if (!existsSync(abs))
          continue
        embed(embeddedPrerenderedFiles, relHtml, abs)
        // An embedded file has no mtime to version it by.
        embeddedPrerenderedEtags.push(`${JSON.stringify(relHtml)}: ${JSON.stringify(`W/"${Bun.hash(readFileSync(abs)).toString(36)}"`)}`)
      }
    }
  }

  const siteProp = site !== undefined ? ` site: ${JSON.stringify(site)},` : ''
  const healthPath = `${assetPrefix.replace(/\/$/, '')}/health`
  const code = [
    ...imports,
    // Static imports for CLI flags & lifecycle; `_entry.js` is imported with a static literal path after `--health` so health probes skip server module initialization while Bun 1.5 AOT still analyzes and trims it statically.
    `import { listenFlags, listenSettings, parsePort } from ${JSON.stringify(listen)};`,
    `import { handleSignals } from ${JSON.stringify(lifecycle)};`,
    // The flags and checks of `prunelle start`: `--port`, `--host`, an invalid port refused, the loopback notice.
    `const failUsage = (error: unknown): never => { console.error(error instanceof Error ? error.message : String(error)); process.exit(2); };`,
    `const flags = listenFlags(Bun.argv.slice(2));`,
    `const formatHost = (h: string) => h.includes(':') && !h.startsWith('[') ? \`[\${h}]\` : h;`,
    `if (Bun.argv.includes('--health')) { let healthPort = 0; try { healthPort = parsePort(flags.port ?? process.env.PORT, ${JSON.stringify(defaultPort ?? 3000)}); } catch (error) { failUsage(error); } const hostname = flags.host ?? (process.env.HOST || undefined); const rawHost = !hostname || hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname; const r = await fetch(\`http://\${formatHost(rawHost)}:\${healthPort}\${${JSON.stringify(healthPath)}}\`).catch(() => null); process.exit(r && r.ok ? 0 : 1); }`,
    `const _envKey = 'NODE_ENV';`,
    `process.env[_envKey] ??= 'production';`,
    `const { createApp, prunelleConfig } = await import(${JSON.stringify(entryJs)});`,
    `const listening = await listenSettings(flags, process.env, prunelleConfig.port, undefined).catch(failUsage);`,
    `const { port, hostname } = listening;`,
    `const manifest = ${JSON.stringify(manifest)};`,
    `const assets = { ${embeddedAssets.join(', ')} };`,
    `const publicAssets = { ${embeddedPublic.join(', ')} };`,
    `const publicEtags = { ${embeddedPublicEtags.join(', ')} };`,
    `const prerenderedFiles = { ${embeddedPrerenderedFiles.join(', ')} };`,
    `const prerenderedEtags = { ${embeddedPrerenderedEtags.join(', ')} };`,
    `const app = await createApp({ assetPrefix: ${JSON.stringify(assetPrefix)},${siteProp} manifest, assets, publicAssets, publicEtags, prerenderedFiles, prerenderedEtags });`,
    `const server = app.serve(port, hostname);`,
    `handleSignals(app, server);`,
    `console.log(\`prunelle server listening on http://\${formatHost(hostname ?? 'localhost')}:\${server.port}\`);`,
    `if (listening.notice) console.warn(listening.notice);`,
  ].join('\n')

  writeFileSync(entryPath, code)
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
    let res: Awaited<ReturnType<typeof Bun.build>>
    try {
      res = await Bun.build({
        // Bun embeds a Worker file only when it is an entrypoint too.
        entrypoints: [entryPath, ...(manifest.workers ?? []).map(file => join(outDir, file))],
        // The host passes the environment: a .env or bunfig.toml (with its preload) in whatever cwd the binary starts in is not the app's.
        compile: {
          outfile,
          autoloadDotenv: false,
          autoloadBunfig: false,
          ...(aot ? { aot: true } : {}),
          ...(trim ? { trim: true } : {}),
        },
        minify: true,
        plugins: [prunelleResolvePlugin, ...bunPlugins],
      })
    }
    catch (err) {
      if (err instanceof AggregateError && err.errors.length > 0)
        throw new Error(`prunelle build: --compile failed:\n${formatBunBuildLogs(err.errors, root)}`)
      throw err
    }
    if (!res.success) {
      const msgs = formatBunBuildLogs(res.logs, root)
      throw new Error(`prunelle build: --compile failed:\n${msgs}`)
    }
  }
  finally {
    rmSync(entryPath, { force: true })
  }
}
