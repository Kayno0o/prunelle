// testApp() builds an app once per test run: `bun test` runs every file in one process, so a later call with the same build options, environment and files reuses the build the first one made.

import type { BuildCache, BuildManifest } from '../build/index'
import type { FileStamp } from '../build/graph'
import type { PrunellePlugin } from '../plugins/types'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { stampsMatch } from '../build/graph'

/** The build options that change what a build writes; a call with build-time plugins or an analysis callback always builds. */
export interface ReusableBuildOptions {
  routesDir?: string | undefined
  publicDir?: string | undefined
  minify?: boolean | undefined
  assetPrefix?: string | undefined
  site?: string | undefined
  cache?: unknown
  maxJs?: unknown
  prerender?: unknown
  autoPrerender?: unknown
  copyPublic?: boolean | undefined
  dev?: boolean | undefined
  nodeEnv?: string | undefined
  pluginsOverridden?: boolean | undefined
}

/** True when a plugin participates in `prunelle build` (its hooks or assets change what `dist/` holds). */
export function hasBuildHooks(plugin: PrunellePlugin): boolean {
  return plugin.build !== undefined
    || plugin.afterPrerender !== undefined
    || plugin.transform !== undefined
    || plugin.bunPlugins !== undefined
    || (plugin.css !== undefined && plugin.css.length > 0)
    || plugin.affectsClientCss === true
    || Boolean(plugin.clientEntry)
    || plugin.prerenderPaths !== undefined
}

/** True when the build wrote any prerendered HTML (where runtime hooks like `head`, `transformHtml` or `server` ran at build time). */
export function hasPrerenderedRoutes(manifest: BuildManifest): boolean {
  return manifest.routes.some(route => route.prerendered !== undefined && Object.keys(route.prerendered).length > 0)
}

const SKIPPED_DIRS = new Set(['node_modules', '.git', '.prunelle-cache', '.prunelle-dev', 'dist', 'data', 'data-prod'])
// Files up to this size are fingerprinted by content, larger ones by size and modification time.
const HASHED_MAX_BYTES = 64 * 1024

/** A build testApp() made: the folder it wrote and its manifest. */
export interface TestBuild {
  outDir: string
  manifest: BuildManifest
}

const lastBuilds = new Map<string, { key: string, build: TestBuild, outside: ReadonlyMap<string, FileStamp> }>()

function slotKey(root: string, options: ReusableBuildOptions): string {
  return options.pluginsOverridden === true ? `${root}\0plugins` : root
}

/** This process's last build of `root` when nothing it depends on has changed since. */
export function reusableBuild(root: string, options: ReusableBuildOptions): TestBuild | undefined {
  const last = lastBuilds.get(slotKey(root, options))
  return last !== undefined && last.key === buildKey(root, options) && stampsMatch(last.outside) ? last.build : undefined
}

/** Remembers a build of `root`, keyed on the files as the build left them (it writes route types into `src/`) and on the files it read outside the root, which `cache` recorded. */
export function rememberBuild(root: string, options: ReusableBuildOptions, build: TestBuild, cache: BuildCache): void {
  const outside = new Map<string, FileStamp>()
  for (const stamps of [cache.lastClient?.inputStamps, cache.lastServer?.inputStamps]) {
    for (const [file, stamp] of stamps ?? []) {
      if (!fingerprinted(root, file))
        outside.set(file, stamp)
    }
  }
  lastBuilds.set(slotKey(root, options), { key: buildKey(root, options), build, outside })
}

/** Whether `fingerprint()` already reads `file`: under the root and out of the folders it skips. */
function fingerprinted(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).slice(0, -1).some(dir => SKIPPED_DIRS.has(dir))
}

function buildKey(root: string, options: ReusableBuildOptions): string {
  const env = Object.entries(process.env).sort(([a], [b]) => a < b ? -1 : 1)
  return `${JSON.stringify(options)}\n${JSON.stringify(env)}\n${fingerprint(root)}`
}

function fingerprint(root: string): string {
  const parts: string[] = []
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = join(dir, entry.name)
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name))
          walk(path, relPath)
        continue
      }
      if (!entry.isFile())
        continue
      const { size, mtimeMs } = statSync(path)
      parts.push(`${relPath}:${size}:${size <= HASHED_MAX_BYTES ? Bun.hash(readFileSync(path)).toString(36) : mtimeMs}`)
    }
  }
  walk(root, '')
  return Bun.hash(parts.join('\n')).toString(36)
}
