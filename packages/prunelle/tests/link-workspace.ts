import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

const PACKAGES_DIR = join(import.meta.dir, '../..')

// Links prunelle and every @prunellejs package of the repo into an app's node_modules, so a scaffolded template resolves whichever plugins it imports.
export function linkWorkspacePackages(appDir: string): void {
  mkdirSync(join(appDir, 'node_modules/@prunellejs'), { recursive: true })
  for (const folder of readdirSync(PACKAGES_DIR)) {
    const manifest = join(PACKAGES_DIR, folder, 'package.json')
    if (!existsSync(manifest))
      continue
    const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name: string }
    if (name === 'prunelle' || name.startsWith('@prunellejs/'))
      symlinkSync(join(PACKAGES_DIR, folder), join(appDir, 'node_modules', name), 'dir')
  }
}
