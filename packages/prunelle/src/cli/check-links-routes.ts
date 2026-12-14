// Plugin routes read from the source, for a `server(api)` hook the link check's probe cannot run to the end (a missing env var or service throws first).

import type { Node } from 'oxc-parser'
import type { ModuleAnalysis } from '../compiler/analyze'
import { isInNodeModules } from '../build/files'
import { isInside } from '../build/is-inside'
import { walk } from '../compiler/ast'
import { unwrapTsExpr } from '../compiler/shared'

function literalString(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined
  const inner = unwrapTsExpr(node)
  if (inner.type === 'Literal' && typeof inner.value === 'string') return inner.value
  if (inner.type === 'TemplateLiteral' && inner.expressions.length === 0 && inner.quasis.length === 1) return inner.quasis[0]!.value.cooked ?? inner.quasis[0]!.value.raw
  return undefined
}

/** The literal paths of `x.route('GET', '/path', ...)` and `x.ws('/path', ...)` calls in the app's own files. */
export function sourcePluginRoutes(root: string, analyses: ReadonlyMap<string, ModuleAnalysis>): string[] {
  const paths = new Set<string>()
  for (const [file, analysis] of analyses) {
    if (isInNodeModules(file) || !isInside(root, file)) continue
    walk(analysis.program, (node) => {
      if (node.type !== 'CallExpression') return
      const callee = unwrapTsExpr(node.callee)
      if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return
      const name = callee.property.name
      if (name !== 'route' && name !== 'ws') return
      const arg = node.arguments[name === 'route' ? 1 : 0]
      const path = arg === undefined || arg.type === 'SpreadElement' ? undefined : literalString(arg)
      if (path?.startsWith('/') === true && (name === 'ws' || literalString(node.arguments[0]) !== undefined)) paths.add(path)
    })
  }
  return [...paths]
}
