// Resolves an import the way prunelle build follows it: relative files, then packages and tsconfig aliases through Bun's resolver; prunelle, node:, bun and virtual prefixes stay unresolved.

import { statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }

export const PRUNELLE_SRC_ROOT = resolve(import.meta.dir, '..')


const JS_SUFFIX_RE = /\.(?:js|jsx|mjs)$/

export function resolveImportPath(fromFile: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(fromFile), specifier)
    let candidates: string[]
    if (extname(base) === '') {
      candidates = [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts'), base]
    }
    else {
      // NodeNext projects write `./Counter.js` for `Counter.tsx`: the source file stands behind the suffix, as for TypeScript.
      const bare = base.replace(JS_SUFFIX_RE, '')
      candidates = [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts'), ...(bare === base ? [] : [`${bare}.tsx`, `${bare}.ts`])]
    }
    for (const c of candidates) {
      if (statSync(c, { throwIfNoEntry: false })?.isFile())
        return c
    }
    return undefined
  }
  if (
    specifier === 'prunelle'
    || specifier.startsWith('prunelle/')
    || specifier.startsWith('node:')
    || specifier === 'bun'
    || specifier.startsWith('bun:')
    || specifier.startsWith('~icons/')
    || specifier.startsWith('virtual:')
  ) {
    return undefined
  }
  try {
    const resolved = Bun.resolveSync(specifier, dirname(fromFile))
    return resolved.endsWith('.tsx') || resolved.endsWith('.ts') || resolved.endsWith('.css') ? resolved : undefined
  }
  catch {
    return undefined
  }
}

/** Whether a bare import resolves from `root` to the same file as from its importer: false when only the importing package can see it. */
export function resolvesFromRoot(specifier: string, resolved: string, root: string): boolean {
  try {
    return Bun.resolveSync(specifier, root) === resolved
  }
  catch {
    return false
  }
}

const PRUNELLE_PKG_ROOT = resolve(PRUNELLE_SRC_ROOT, '..')

const PRUNELLE_SPECIFIER_FILES = new Map<string, string>(
  Object.entries(pkg.exports as Record<string, string>).map(([subpath, target]) => [
    subpath === '.' ? 'prunelle' : `prunelle/${subpath.slice(2)}`,
    resolve(PRUNELLE_PKG_ROOT, target),
  ]),
)

/** Maps `prunelle` and its subpaths to their source file. */
export function resolvePrunelleSpecifier(specifier: string): string | undefined {
  return PRUNELLE_SPECIFIER_FILES.get(specifier)
}
