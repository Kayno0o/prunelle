// Shared temp-directory, fixture-app and workspace-symlink helpers for the test suite.

import { afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PACKAGES_DIR = join(import.meta.dir, '../../..')
const MINIMAL_INDEX = 'export default function Home() { return <main>ok</main> }\n'

// Process-wide read-only minimal apps shared across test files so runtime-only plugin suites build once per `bun test` run.
const processMinimalApps = new Map<string, string>()
let exitCleanupRegistered = false

function sharedMinimalApp(indexSource: string): string {
  const existing = processMinimalApps.get(indexSource)
  if (existing !== undefined && existsSync(existing))
    return existing
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-minimal-'))
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), indexSource)
  processMinimalApps.set(indexSource, dir)
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.once('exit', () => {
      for (const d of processMinimalApps.values())
        rmSync(d, { recursive: true, force: true })
      processMinimalApps.clear()
    })
  }
  return dir
}

/** Links `prunelle` and every `@prunellejs/*` workspace package into `appDir/node_modules` (idempotent). */
export function linkWorkspacePackages(appDir: string): void {
  mkdirSync(join(appDir, 'node_modules/@prunellejs'), { recursive: true })
  for (const folder of readdirSync(PACKAGES_DIR)) {
    const manifest = join(PACKAGES_DIR, folder, 'package.json')
    if (!existsSync(manifest))
      continue
    const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name: string }
    if (name !== 'prunelle' && !name.startsWith('@prunellejs/'))
      continue
    const target = join(appDir, 'node_modules', name)
    if (!existsSync(target))
      symlinkSync(join(PACKAGES_DIR, folder), target, 'dir')
  }
}

export interface MakeAppOptions {
  prefix?: string | undefined
  linkWorkspace?: boolean | undefined
}

export interface TempFixtures {
  /** Creates a fresh temp directory removed in `afterAll`. */
  makeTemp(prefix?: string): string
  /** Creates a fresh temp app directory with `files` (relative paths) written into it. */
  makeApp(files: Record<string, string>, options?: MakeAppOptions): string
  /** Returns one shared minimal app directory (`src/routes/index.tsx`) for this file so runtime-only plugin tests reuse a single `testApp()` build. */
  minimalApp(indexSource?: string): string
  /** Removes every directory created through this tracker immediately. */
  cleanup(): void
}

/** Creates a temp-directory tracker whose directories are removed automatically in `afterAll`. */
export function useTempFixtures(defaultPrefix = 'prunelle-test-'): TempFixtures {
  const dirs: string[] = []

  const makeTemp = (prefix = defaultPrefix): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  const makeApp = (files: Record<string, string>, options: MakeAppOptions = {}): string => {
    const dir = makeTemp(options.prefix ?? defaultPrefix)
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    if (options.linkWorkspace === true)
      linkWorkspacePackages(dir)
    return dir
  }

  const minimalApp = (indexSource = MINIMAL_INDEX): string => sharedMinimalApp(indexSource)

  const cleanup = (): void => {
    for (const dir of dirs)
      rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  }

  afterAll(cleanup)
  return { makeTemp, makeApp, minimalApp, cleanup }
}
