#!/usr/bin/env bun
// The prunelle CLI: `prunelle new`, `prunelle check`, `prunelle dev`, `prunelle build`, `prunelle start`, `prunelle upgrade`, plus plugin-registered commands
// (e.g. `prunelle ui-eject <grammar> [dest]`, `prunelle mcp-footprint`). Parsing, help, typo hints, completion and exit codes come from @kaynooo/cli-kit.

import { resolve } from 'node:path'

export interface RunCliOptions {
  cwd?: string | undefined
}

interface FastBuildArgs {
  root: string
  static: boolean
  autoPrerender: boolean | undefined
  analyze: boolean
  analyzeJson: boolean
  maxJs: number | undefined
}

// Fast-path parser for plain `prunelle build ...` invocations so clean builds skip loading `@kaynooo/cli-kit`'s 37-module barrel.
// Any `--help`, unknown flag, bad value, or non-build command falls through to `@kaynooo/cli-kit` with identical help, typo hints, completions and exit codes.
function parseFastBuild(args: readonly string[], cwd: string): FastBuildArgs | undefined {
  let rootFlag: string | undefined
  let dir: string | undefined
  let isStatic = false
  let autoPrerender = false
  let analyze = false
  let json = false
  let maxJsRaw: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--static') { isStatic = true }
    else if (arg === '--auto-prerender') { autoPrerender = true }
    else if (arg === '--analyze') { analyze = true }
    else if (arg === '--json') { json = true }
    else if (arg === '--root') {
      const next = args[++i]
      if (next === undefined || next.startsWith('-')) return undefined
      rootFlag = next
    }
    else if (arg.startsWith('--root=')) { rootFlag = arg.slice('--root='.length) }
    else if (arg === '--max-js') {
      const next = args[++i]
      if (next === undefined || next.startsWith('-')) return undefined
      maxJsRaw = next
    }
    else if (arg.startsWith('--max-js=')) { maxJsRaw = arg.slice('--max-js='.length) }
    else if (arg.startsWith('-') || dir !== undefined) { return undefined }
    else { dir = arg }
  }

  if (json && !analyze)
    return undefined
  let maxJs: number | undefined
  if (maxJsRaw !== undefined) {
    const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb)?$/i.exec(maxJsRaw.trim())
    if (m === null) return undefined
    const unit = (m[2] ?? 'b').toLowerCase()
    const scale = unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1
    maxJs = Math.round(Number(m[1]) * scale)
  }
  return {
    root: resolve(cwd, rootFlag ?? dir ?? '.'),
    static: isStatic,
    autoPrerender: autoPrerender ? true : undefined,
    analyze,
    analyzeJson: analyze && json,
    maxJs,
  }
}

export async function runCli(argv: readonly string[], options: RunCliOptions = {}): Promise<number> {
  if (argv[0] === 'build') {
    const parsed = parseFastBuild(argv.slice(1), options.cwd ?? process.cwd())
    if (parsed !== undefined) {
      const { build } = await import('../build/run')
      const t0 = performance.now()
      try {
        const manifest = await build(parsed)
        const ms = (performance.now() - t0).toFixed(1)
        if (!parsed.analyzeJson)
          console.log(`prunelle build done in ${ms} ms (${manifest.routes.length} routes, ${manifest.assets.length} client assets, ${manifest.actions.length} actions)`)
        return 0
      }
      catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        const prefix = ['prunelle build: ', 'prunelle: '].find(p => raw.startsWith(p))
        process.stderr.write(`${prefix !== undefined ? `prunelle build: ${raw.slice(prefix.length)}` : raw}\n`)
        return 1
      }
    }
  }
  const { runKitCli } = await import('./kit')
  return runKitCli(argv, options.cwd)
}

if (import.meta.main) {
  const code = await runCli(Bun.argv.slice(2))
  if (code !== 0)
    process.exit(code)
}
