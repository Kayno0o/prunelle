// `prunelle check` rules on the route cache: a tag `invalidateCache()` drops that no route declares.

import { parseSync } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { formatDiagnostic, unwrapTsExpr } from '../compiler/shared'

/** One warning per `invalidateCache({ tag })` naming a tag outside `declared`, the tags of every route's `export const cache`. */
export function unknownCacheTagWarnings(files: readonly string[], read: (file: string) => string, locate: (file: string, offset: number) => string, declared: ReadonlySet<string>): string[] {
  const warnings: string[] = []
  for (const file of files) {
    const code = read(file)
    if (!code.includes('invalidateCache'))
      continue
    const parsed = parseSync(file, code, { lang: file.endsWith('.tsx') || file.endsWith('.jsx') ? 'tsx' : 'ts', sourceType: 'module' })
    const names = new Set<string>()
    for (const stmt of parsed.program.body) {
      if (stmt.type !== 'ImportDeclaration' || stmt.source.value !== 'prunelle/server')
        continue
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportSpecifier' && (spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value) === 'invalidateCache')
          names.add(spec.local.name)
      }
    }
    if (names.size === 0)
      continue
    walk(parsed.program, (node) => {
      if (node.type !== 'CallExpression')
        return
      const callee = unwrapTsExpr(node.callee)
      if (callee.type !== 'Identifier' || !names.has(callee.name))
        return
      for (const arg of node.arguments) {
        const tag = arg.type === 'ObjectExpression' ? staticTag(arg) : undefined
        if (tag !== undefined && !declared.has(tag))
          warnings.push(formatDiagnostic(locate(file, arg.start), `[cache/unknown-tag] invalidateCache() drops the tag "${tag}", which no route declares, so it drops nothing: add it to the \`tags\` of a route's \`export const cache\`, or fix its name.`, 'warning'))
      }
    })
  }
  return warnings
}

function staticTag(object: Extract<ReturnType<typeof unwrapTsExpr>, { type: 'ObjectExpression' }>): string | undefined {
  for (const prop of object.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.key.type !== 'Identifier' || prop.key.name !== 'tag')
      continue
    const value = unwrapTsExpr(prop.value)
    if (value.type === 'Literal' && typeof value.value === 'string')
      return value.value
  }
  return undefined
}
