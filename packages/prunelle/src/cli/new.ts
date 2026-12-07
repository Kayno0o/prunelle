// `prunelle new <name> [--template minimal|fullstack|blog|app|plugin] [--force]` project scaffolder: copies `templates/_shared` and `templates/<template>`, or `templates/plugin` alone.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { DEFAULT_DECLARATION_PATH, draftAccessibilityStatement } from '../a11y/declaration'
import { isNotSourceDir, relPosix, walkFiles } from '../build/files'

export type ScaffoldTemplate = 'minimal' | 'fullstack' | 'blog' | 'app' | 'plugin'

export interface ScaffoldOptions {
  template?: ScaffoldTemplate | undefined
  force?: boolean | undefined
  prunelleVersion?: string | undefined
  /** Overrides the built-in templates directory (used by tests to stage throwaway template fixtures). */
  templatesDir?: string | undefined
}

const TEMPLATES_DIR = join(import.meta.dir, '../../templates')

// npm leaves dotfiles like `.gitignore` out of a package, so the template stores them without the leading dot.
const RENAMED: Record<string, string> = { 'gitignore': '.gitignore', 'dockerignore': '.dockerignore', 'mcp.json': '.mcp.json' }

// What a fresh `git init` leaves in a folder: it does not make the folder one with work in it.
const FRESH_REPO_ENTRIES = new Set(['.git'])

export function scaffoldProject(targetDir: string, options: ScaffoldOptions = {}): { root: string, files: string[], overwritten: string[] } {
  const root = resolve(targetDir)
  const name = basename(root).toLowerCase().replace(/[^a-z0-9-_]/g, '-') || 'prunelle-app'
  const template: ScaffoldTemplate = options.template ?? 'minimal'
  const prunelleVersion = options.prunelleVersion ?? `^${pkg.version}`

  if (existsSync(root) && readdirSync(root).some(entry => !FRESH_REPO_ENTRIES.has(entry)) && !options.force)
    throw new Error(`prunelle new: directory "${root}" is not empty (pass --force to overwrite)`)

  const written: string[] = []
  const overwritten: string[] = []
  // A plugin is a package, not an app: it gets none of an app's pages, Docker files or accessibility statement.
  const isPlugin = template === 'plugin'
  const templatesRoot = options.templatesDir ?? TEMPLATES_DIR
  for (const dir of isPlugin ? [join(templatesRoot, template)] : [join(templatesRoot, '_shared'), join(templatesRoot, template)]) {
    for (const abs of walkFiles(dir, { skipDir: isNotSourceDir, keep: entry => entry.isFile() })) {
      const rel = RENAMED[relPosix(dir, abs)] ?? relPosix(dir, abs)
      const text = readFileSync(abs, 'utf8').replaceAll('__APP_NAME__', name).replaceAll('__PRUNELLE_VERSION__', prunelleVersion).replaceAll('__BUN_VERSION__', Bun.version)
      if (existsSync(join(root, rel)))
        overwritten.push(rel)
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), text)
      written.push(rel)
    }
  }
  if (isPlugin)
    return { root, files: written, overwritten }
  // Drafted rather than copied, so it is dated on the day the app is made and never drifts from what `prunelle a11y --draft` writes.
  if (existsSync(join(root, DEFAULT_DECLARATION_PATH)))
    overwritten.push(DEFAULT_DECLARATION_PATH)
  written.push(draftAccessibilityStatement({ root, force: options.force }).relativePath)
  return { root, files: written, overwritten }
}
