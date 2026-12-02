// testApp() builds an app once per test run: `bun test` runs every file in one process, so a later call with the same build options, environment and files reuses the build the first one made.

import type { BuildManifest } from '../build/index'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The build options that change what a build writes; a call passing `plugins` or an analysis callback always builds. */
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
}

const SKIPPED_DIRS = new Set(['node_modules', '.git', '.prunelle-cache', '.prunelle-dev', 'dist', 'data', 'data-prod'])
// Files up to this size are fingerprinted by content, larger ones by size and modification time.
const HASHED_MAX_BYTES = 64 * 1024

/** A build testApp() made: the folder it wrote and its manifest. */
export interface TestBuild {
  outDir: string
  manifest: BuildManifest
}

const lastBuilds = new Map<string, { key: string, build: TestBuild }>()

/** This process's last build of `root` when nothing it depends on has changed since. */
export function reusableBuild(root: string, options: ReusableBuildOptions): TestBuild | undefined {
  const last = lastBuilds.get(root)
  return last !== undefined && last.key === buildKey(root, options) ? last.build : undefined
}

/** Remembers a build of `root`, keyed on the files as the build left them: it writes route types into `src/`. */
export function rememberBuild(root: string, options: ReusableBuildOptions, build: TestBuild): void {
  lastBuilds.set(root, { key: buildKey(root, options), build })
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
