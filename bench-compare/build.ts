import type { AppName } from './apps'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { APPS } from './apps'
import { timeClean } from './clean-build'

export interface BuildResult {
  // Seconds.
  wall: number
  // What the build deploys, bytes.
  raw: number
  files: number
}

interface Build {
  command: string[]
  // Removed before each build, relative to the app: its output and the caches its tool keeps.
  clean: string[]
  // Where the deployed output is, relative to the app.
  counted: string[]
  // Files under `counted` that are tooling's, not deployed, as paths relative to the app.
  ignored?: RegExp
}

export interface BuildLabel {
  name: string
  app: AppName
  build: Build
}

const REPO = join(import.meta.dir, '..')
const DIR = join(import.meta.dir, 'apps')
const BUN = process.execPath
// Source maps and precompressed copies are not what a build is judged by: prunelle and kay write `.br` and `.gz` beside every file, and a map is for debugging.
const NOT_DEPLOYED = /\.(?:map|br|gz|zst)$/
const TELEMETRY = { NEXT_TELEMETRY_DISABLED: '1', NUXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', NODE_ENV: 'production' }
const PRUNELLE_CLI = join(REPO, 'packages', 'prunelle', 'src', 'cli', 'index.ts')
const PRUNELLE_APP = join(REPO, 'bench-app')
const KAY_CLI = join('node_modules', 'kay', 'src', 'cli.ts')
const VITE = join('node_modules', 'vite', 'bin', 'vite.js')

// Each app's clean production build the way its framework runs it, the caches its tool keeps removed first. `kay build` checks the project as `kay check` does, so it is timed with and without; `prunelle check` is a command of its own that `prunelle build` does not run; Next's build type-checks as it goes.
export const BUILDS: BuildLabel[] = [
  { name: 'prunelle', app: 'prunelle', build: { command: [BUN, PRUNELLE_CLI, 'build', '--root', PRUNELLE_APP], clean: [join(PRUNELLE_APP, 'dist'), join(PRUNELLE_APP, '.prunelle'), join(PRUNELLE_APP, '.prunelle-cache')], counted: [join(PRUNELLE_APP, 'dist')] } },
  { name: 'kay', app: 'kay', build: { command: [BUN, KAY_CLI, 'build', '--quiet'], clean: ['.kay'], counted: ['.kay/client/dist', '.kay/client/pages'] } },
  { name: 'kay --no-check', app: 'kay', build: { command: [BUN, KAY_CLI, 'build', '--quiet', '--no-check'], clean: ['.kay'], counted: ['.kay/client/dist', '.kay/client/pages'] } },
  { name: 'solid', app: 'solid', build: { command: [BUN, 'build.ts'], clean: ['dist'], counted: ['dist'] } },
  { name: 'solidstart', app: 'solidstart', build: { command: [BUN, VITE, 'build'], clean: ['.output', 'node_modules/.nitro', 'node_modules/.vite'], counted: ['.output'] } },
  { name: 'svelte', app: 'svelte', build: { command: [BUN, 'build.ts'], clean: ['dist'], counted: ['dist'] } },
  { name: 'sveltekit', app: 'sveltekit', build: { command: [BUN, VITE, 'build'], clean: ['dist', '.svelte-kit', 'node_modules/.vite'], counted: ['dist'] } },
  { name: 'astro', app: 'astro', build: { command: [BUN, join('node_modules', 'astro', 'bin', 'astro.mjs'), 'build'], clean: ['dist', '.astro', 'node_modules/.astro', 'node_modules/.vite'], counted: ['dist'] } },
  { name: 'next', app: 'next', build: { command: [BUN, join('node_modules', 'next', 'dist', 'bin', 'next'), 'build'], clean: ['.next'], counted: ['.next'], ignored: /^\.next\/(?:cache|diagnostics|types|trace[^/]*)(?:\/|$)|\.nft\.json$/ } },
  { name: 'nuxt', app: 'nuxt', build: { command: [BUN, join('node_modules', 'nuxt', 'bin', 'nuxt.mjs'), 'build'], clean: ['.nuxt', '.output', 'node_modules/.cache', 'node_modules/.vite'], counted: ['.output'] } },
]

// A folder the build did not write counts for nothing: kay writes `pages` only when it prerenders something.
function files(dir: string): string[] {
  if (!existsSync(dir))
    return []

  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
}

// Every file the build deployed. `counted` paths are relative to `appDir`, or absolute.
export function weighOutput(appDir: string, counted: string[], ignored?: RegExp): Omit<BuildResult, 'wall'> {
  let raw = 0
  let count = 0

  for (const path of counted.flatMap(dir => files(resolve(appDir, dir)))) {
    if (NOT_DEPLOYED.test(path) || ignored?.test(relative(appDir, path)))
      continue

    raw += statSync(path).size
    count++
  }

  return { raw, files: count }
}

// Clean builds of every app, one after the other and before anything else is timed: `runs` of each, the wall time their median, the size that of the last, which does not vary.
export async function buildAll(runs: number, onBuild: (name: string) => void, apps: readonly AppName[] = APPS): Promise<Record<string, BuildResult>> {
  const results: Record<string, BuildResult> = {}

  for (const { name, app, build } of BUILDS.filter(label => apps.includes(label.app))) {
    const cwd = join(DIR, app)

    onBuild(name)

    const wall = await timeClean({ command: build.command, cwd, env: TELEMETRY, outputs: build.clean, builds: runs })

    results[name] = { wall, ...weighOutput(cwd, build.counted, build.ignored) }
  }

  return results
}
