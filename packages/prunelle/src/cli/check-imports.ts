// Finds an import no file or package answers, so check names it before build stops on it.

import { dirname } from 'node:path'
import { assertNoForeignImport } from '../compiler/foreign-imports'
import { collectMistakes } from '../compiler/mistakes'

const SKIPPED = /^(?:prunelle(?:\/|$)|@kayjs\/|~icons\/|virtual:)/

function isRefusedForeignImport(file: string, source: string, specifiers: readonly { imported: string }[]): boolean {
  return specifiers.some(s => collectMistakes(() => assertNoForeignImport(source, s.imported, file)).error !== undefined)
}

/** The problem with an import specifier Bun's resolver finds nothing for, or undefined when it resolves or prunelle resolves it itself. */
export function unresolvedImport(file: string, rel: string, source: string, specifiers: readonly { imported: string }[] = []): string | undefined {
  if (SKIPPED.test(source) || isRefusedForeignImport(file, source, specifiers))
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

// What `@prunellejs/images` exported from `.` before 0.12 and now exports from `/plugin`: the entry an island imports holds no server code.
const IMAGES_PLUGIN_NAMES = new Set(['images', 'optimizeImageFile', 'createMarkdownImageResolver', 'shareCard', 'configureShareCard', 'ImagesPluginOptions', 'OptimizeImageFileOptions', 'MarkdownImageResolverOptions', 'ShareCardDefaults', 'ShareCardInput'])

/** The warning for an import of a name that moved to another entry of its package, with the import to write, or undefined. */
export function movedImportWarning(source: string, specifiers: readonly { imported: string }[]): string | undefined {
  if (source !== '@prunellejs/images')
    return undefined
  const moved = specifiers.map(s => s.imported).filter(name => IMAGES_PLUGIN_NAMES.has(name))
  if (moved.length === 0)
    return undefined
  return `prunelle check: ${moved.join(', ')} moved out of @prunellejs/images in 0.12 so an island can import <Picture> from it: write import { ${moved.join(', ')} } from '@prunellejs/images/plugin'.`
}

function packageName(source: string): string {
  const parts = source.split('/')
  return source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
}
