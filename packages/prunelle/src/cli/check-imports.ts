// Finds an import no file or package answers, so check names it before build stops on it.

import { dirname } from 'node:path'

const SKIPPED = /^(?:prunelle(?:\/|$)|~icons\/|virtual:)/

/** The problem with an import specifier Bun's resolver finds nothing for, or undefined when it resolves or prunelle resolves it itself. */
export function unresolvedImport(file: string, rel: string, source: string): string | undefined {
  if (SKIPPED.test(source))
    return undefined
  try {
    Bun.resolveSync(source, dirname(file))
    return undefined
  }
  catch {
    return source.startsWith('.')
      ? `prunelle check: import '${source}' in ${rel} does not resolve to a file: create it, or fix the path.`
      : `prunelle check: import '${source}' in ${rel} does not resolve to a package: run bun add ${packageName(source)}, or fix the name.`
  }
}

function packageName(source: string): string {
  const parts = source.split('/')
  return source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
}
