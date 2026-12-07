// Follows the local components a route file renders, so `prunelle check` sees a `<Head>` they set.

import { existsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const IMPORT_RE = /\bimport\s+([^'"`;]*?)\s+from\s*(['"])(\.{1,2}\/[^'"]*)\2/g
const NAMED_RE = /\{([^}]*)\}/
const AS_RE = /\s+as\s+/
const NAMESPACE_RE = /\*\s*as\s+/
const REGEX_CHARS_RE = /[$.*+?^()[\]{}|\\]/g
const EXTENSIONS = ['', '.tsx', '/index.tsx']

function resolveLocal(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier)
  for (const ext of EXTENSIONS) {
    const candidate = `${base}${ext}`
    if (candidate.endsWith('.tsx') && existsSync(candidate) && statSync(candidate).isFile())
      return candidate
  }
  return undefined
}

// The names an import clause binds: `A`, `{ B, C as D }`, `* as E`, or `A, { B }`.
function boundNames(clause: string): string[] {
  const names: string[] = []
  for (const part of (NAMED_RE.exec(clause)?.[1] ?? '').split(',')) {
    if (part.trim() !== '')
      names.push(part.split(AS_RE).pop()!.trim())
  }
  for (const part of clause.replace(NAMED_RE, '').replace(NAMESPACE_RE, '').split(',')) {
    if (part.trim() !== '')
      names.push(part.trim())
  }
  return names
}

const rendersTag = (code: string, name: string): boolean => new RegExp(`<${name.replace(REGEX_CHARS_RE, '\\$&')}(?![\\w$])`).test(code)

/** The local `.tsx` files `file` renders as a component (`<Name`), through their own renders in turn, `file` itself left out. `strippedOf` reads a file's code with its comments blanked. */
export function renderedLocalFiles(file: string, stripped: string, strippedOf: (file: string) => string): string[] {
  const seen = new Set<string>([file])
  const order: string[] = []
  const visit = (from: string, code: string): void => {
    for (const m of code.matchAll(IMPORT_RE)) {
      const target = resolveLocal(from, m[3]!)
      if (target === undefined || seen.has(target) || !boundNames(m[1]!).some(name => rendersTag(code, name)))
        continue
      seen.add(target)
      order.push(target)
      visit(target, strippedOf(target))
    }
  }
  visit(file, stripped)
  return order
}
