// Warns on a list key reading a row binding whose default is computed: the key evaluates that default on its own, apart from the row, on every update (#463).

import type { Node, Program } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { walk } from './ast'
import { staticLiteral } from './shared'

// The names a row pattern binds under a default that is not a literal, each with that default.
function collectComputedDefaults(pattern: Node | null | undefined, inherited: Node | undefined, out: Map<string, Node>): void {
  if (pattern === null || pattern === undefined)
    return
  switch (pattern.type) {
    case 'Identifier':
      if (inherited !== undefined)
        out.set(pattern.name, inherited)
      return
    case 'AssignmentPattern':
      collectComputedDefaults(pattern.left, staticLiteral(pattern.right).ok ? inherited : pattern.right, out)
      return
    case 'ObjectPattern':
      for (const prop of pattern.properties)
        collectComputedDefaults(prop.type === 'RestElement' ? prop.argument : prop.value, inherited, out)
      return
    case 'ArrayPattern':
      for (const el of pattern.elements)
        collectComputedDefaults(el, inherited, out)
      return
    case 'RestElement':
      collectComputedDefaults(pattern.argument, inherited, out)
  }
}

// The first name of `names` the expression reads, member property names left out.
function firstRead(expr: Node, names: Map<string, Node>): string | undefined {
  let found: string | undefined
  walk(expr, (node) => {
    if (found !== undefined)
      return false
    if (node.type === 'MemberExpression' && !node.computed) {
      found = firstRead(node.object, names)
      return false
    }
    if (node.type === 'Identifier' && names.has(node.name))
      found = node.name
    return true
  })
  return found
}

export function checkKeyDefaults(program: Program, code: string, filename: string, warnings: CompilerWarning[]): void {
  walk(program, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed || node.callee.property.type !== 'Identifier' || node.callee.property.name !== 'map')
      return
    const row = node.arguments[0]
    if (row?.type !== 'ArrowFunctionExpression' && row?.type !== 'FunctionExpression')
      return
    const defaults = new Map<string, Node>()
    collectComputedDefaults(row.params[0], undefined, defaults)
    if (defaults.size === 0)
      return
    walk(row.body, (inner) => {
      if (inner.type !== 'JSXAttribute' || inner.name.type !== 'JSXIdentifier' || inner.name.name !== 'key' || inner.value?.type !== 'JSXExpressionContainer' || inner.value.expression.type === 'JSXEmptyExpression')
        return
      const name = firstRead(inner.value.expression, defaults)
      if (name === undefined)
        return
      const fallback = defaults.get(name)!
      warnings.push({
        start: inner.start,
        message: `prunelle compiler: ${code.slice(inner.start, inner.end)} in ${filename} reads \`${name}\`, whose default \`${code.slice(fallback.start, fallback.end)}\` the key evaluates again on every update, apart from the row: key on a field of the item itself, such as key={item.id}.`,
      })
    })
  })
}
