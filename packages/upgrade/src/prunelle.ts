// The `prunelle` installed beside this tool: its release is the one every renamed dependency moves to, and its entries are what an import is checked against.

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// The entry of `.` is `<package>/src/index.ts`.
const root = dirname(dirname(Bun.resolveSync('prunelle', import.meta.dir)))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string, exports: Record<string, string> }

export const PRUNELLE_VERSION: string = manifest.version

const ENTRIES = new Map(Object.entries(manifest.exports).map(([subpath, target]) => [subpath === '.' ? 'prunelle' : `prunelle/${subpath.slice(2)}`, resolve(root, target)]))

/** The source file of `prunelle` or one of its entries, undefined when prunelle has no such entry. */
export function prunelleEntry(specifier: string): string | undefined {
  return ENTRIES.get(specifier)
}
