// testApp() builds an app once per test run: `bun test` runs every file in one process, so a later call with the same build options, environment and files reuses the build the first one made.

import type { BuildCache, BuildManifest } from '../build/index'
import type { FileStamp } from '../build/graph'
import type { PrunellePlugin } from '../plugins/types'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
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
  precompress?: boolean | undefined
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

const MAX_REUSED_BUILDS = 64

const lastBuilds = new Map<string, { build: TestBuild, outside: ReadonlyMap<string, FileStamp> }>()

/** A cached build of `root` in this process when nothing it depends on has changed since. */
export function reusableBuild(root: string, options: ReusableBuildOptions): TestBuild | undefined {
  const key = buildKey(root, options)
  const entry = lastBuilds.get(key)
  if (entry === undefined)
    return undefined
  if (!existsSync(entry.build.outDir) || !stampsMatch(entry.outside)) {
    lastBuilds.delete(key)
    return undefined
  }
  lastBuilds.delete(key)
  lastBuilds.set(key, entry)
  return entry.build
}

/** Remembers a build of `root`, keyed on the files as the build left them (it writes route types into `src/`) and on the files it read that the fingerprint leaves out (outside the root, or ignored by git), which `cache` recorded. */
export function rememberBuild(root: string, options: ReusableBuildOptions, build: TestBuild, cache: BuildCache): void {
  const files = appFiles(root)
  const fingerprinted = new Set(files)
  const outside = new Map<string, FileStamp>()
  for (const stamps of [cache.lastClient?.inputStamps, cache.lastServer?.inputStamps]) {
    for (const [file, stamp] of stamps ?? []) {
      if (!fingerprinted.has(relative(root, file).split(sep).join('/')))
        outside.set(file, stamp)
    }
  }
  const key = buildKey(root, options, files)
  lastBuilds.delete(key)
  lastBuilds.set(key, { build, outside })
  while (lastBuilds.size > MAX_REUSED_BUILDS) {
    const oldest = lastBuilds.keys().next().value
    if (oldest === undefined)
      break
    lastBuilds.delete(oldest)
  }
}

function buildKey(root: string, options: ReusableBuildOptions, files = appFiles(root)): string {
  const env = Object.entries(process.env).sort(([a], [b]) => a < b ? -1 : 1)
  return `${root}\n${JSON.stringify(options)}\n${JSON.stringify(env)}\n${fingerprint(root, files)}`
}

/** The files of the app, relative to `root` with `/`, sorted, out of the folders testApp() skips: as git lists them, leaving out what the app ignores (a database folder, a cache), or by walking the root outside a repository. */
function appFiles(root: string): string[] {
  const listed = gitFiles(root)?.filter(file => !file.split('/').slice(0, -1).some(dir => SKIPPED_DIRS.has(dir)))
  // A root git lists nothing in is ignored by an enclosing repository, so git cannot say what it holds.
  return listed !== undefined && listed.length > 0 ? listed.sort() : walkFiles(root)
}

function gitFiles(root: string): string[] | undefined {
  try {
    const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
    // A nested repository comes as its folder, ending with `/`.
    return listed.exitCode === 0 ? listed.stdout.toString().split('\0').filter(file => file !== '' && !file.endsWith('/')) : undefined
  }
  catch {
    // No git on this machine: the walk does without it.
    return undefined
  }
}

function walkFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string, rel: string): void => {
    for (const entry of readable(() => readdirSync(dir, { withFileTypes: true })) ?? []) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name))
          walk(join(dir, entry.name), relPath)
      }
      else if (entry.isFile()) {
        files.push(relPath)
      }
    }
  }
  walk(root, '')
  return files.sort()
}

// What `read` returns, or undefined when the file or folder is gone or this user may not read it, such as a container's database folder.
function readable<T>(read: () => T): T | undefined {
  try {
    return read()
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT')
      return undefined
    throw error
  }
}

function fingerprint(root: string, files: readonly string[]): string {
  const parts: string[] = []
  for (const file of files) {
    const path = join(root, file)
    const stat = readable(() => statSync(path))
    if (stat === undefined)
      continue
    const content = stat.size <= HASHED_MAX_BYTES ? readable(() => readFileSync(path)) : undefined
    parts.push(`${file}:${stat.size}:${content === undefined ? stat.mtimeMs : Bun.hash(content).toString(36)}`)
  }
  return Bun.hash(parts.join('\n')).toString(36)
}
