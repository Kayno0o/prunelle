// Warns on a list key reading a row binding whose default is computed (#463), or keying a reactive list on the array index parameter.

import type { ArrowFunctionExpression, Function as OxcFunction, Node, Program } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { walk } from './ast'
import { literalArrayConsts, referencesAny } from './scope'
import { collectPatternNames, staticLiteral, unwrapTsExpr } from './shared'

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

function readsValueMember(expr: Node): boolean {
  let found = false
  walk(expr, (node) => {
    if (found)
      return false
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && node.property.name === 'value') {
      found = true
      return false
    }
    return undefined
  })
  return found
}

function checkIndexKey(
  node: Extract<Node, { type: 'CallExpression' }>,
  row: ArrowFunctionExpression | OxcFunction,
  idxName: string,
  literalArrays: ReadonlySet<string>,
  browserSpans: readonly [number, number][],
  hasReactiveHooks: boolean,
  code: string,
  filename: string,
  warnings: CompilerWarning[],
): void {
  const target = unwrapTsExpr((node.callee as Extract<Node, { type: 'MemberExpression' }>).object)
  if (target.type === 'ArrayExpression' || (target.type === 'Identifier' && literalArrays.has(target.name)))
    return
  const inBrowser = hasReactiveHooks || browserSpans.some(([s, e]) => node.start >= s && node.end <= e) || readsValueMember(target)
  if (!inBrowser)
    return
  const idxSet = new Set([idxName])
  const itemNames = new Set<string>()
  if (row.params[0] !== undefined)
    collectPatternNames(row.params[0], itemNames)
  if (row.body === null)
    return
  walk(row.body, (inner) => {
    if (inner !== row.body && (inner.type === 'ArrowFunctionExpression' || inner.type === 'FunctionExpression' || inner.type === 'FunctionDeclaration'))
      return false
    if (inner.type !== 'JSXAttribute' || inner.name.type !== 'JSXIdentifier' || inner.name.name !== 'key' || inner.value?.type !== 'JSXExpressionContainer' || inner.value.expression.type === 'JSXEmptyExpression')
      return undefined
    const expr = inner.value.expression
    if (referencesAny(expr, idxSet) && !referencesAny(expr, itemNames)) {
      warnings.push({
        start: inner.start,
        message: `prunelle compiler: ${code.slice(inner.start, inner.end)} in ${filename} keys a reactive list on the array index \`${idxName}\`, which breaks DOM identity and focus when items change: key on a stable item ID, such as key={item.id}.`,
      })
    }
    return undefined
  })
}

export function checkKeyDefaults(
  program: Program,
  code: string,
  filename: string,
  warnings: CompilerWarning[],
  browserSpans: readonly [number, number][] = [],
  hasReactiveHooks = false,
): void {
  let literalArrays: Set<string> | undefined
  walk(program, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed || node.callee.property.type !== 'Identifier' || node.callee.property.name !== 'map')
      return
    const row = node.arguments[0]
    if (row?.type !== 'ArrowFunctionExpression' && row?.type !== 'FunctionExpression')
      return
    const defaults = new Map<string, Node>()
    collectComputedDefaults(row.params[0], undefined, defaults)
    if (defaults.size > 0) {
      if (row.body === null)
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
    }
    if (row.params[1]?.type === 'Identifier') {
      literalArrays ??= literalArrayConsts(program)
      checkIndexKey(node, row, row.params[1].name, literalArrays, browserSpans, hasReactiveHooks, code, filename, warnings)
    }
  })
}
