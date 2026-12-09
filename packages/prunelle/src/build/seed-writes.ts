// Tells whether the page could need seeds at all: only an app where some module writes state another module made, outside an event handler, ships the helper that carries it to the browser.

import type { ModuleAnalysis } from '../compiler/analyze'
import type { ModuleGraph } from './graph'
import { walk } from '../compiler/ast'
import { isInNodeModules } from './files'

const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear', 'assign'])
// What runs after the render: a handler, or the callback of one of these.
const LATER_CALLS = new Set(['onMount', 'effect', 'onCleanup', 'listen', 'every'])

type Loose = Record<string, any>

// `cart.lines[0].qty` is rooted at `cart`.
function rootName(node: Loose | null | undefined): string | undefined {
  let cur = node
  while (cur != null) {
    if (cur.type === 'Identifier')
      return cur.name
    if (cur.type === 'MemberExpression')
      cur = cur.object
    else if (cur.type === 'ChainExpression' || cur.type === 'ParenthesizedExpression')
      cur = cur.expression
    else if (cur.type === 'TSNonNullExpression' || cur.type === 'TSAsExpression')
      cur = cur.expression
    else
      return undefined
  }
  return undefined
}

/** True when the module writes, outside a handler, `onMount` or `effect`, state it imports or made at its top level; aliases and bare hand-overs count too, so a doubt answers true. */
function writesState(analysis: ModuleAnalysis, graph: Pick<ModuleGraph, 'analyses' | 'resolve'>): boolean {
  const roots = new Set<string>()
  for (const imp of analysis.imports) {
    const target = graph.analyses.get(graph.resolve(analysis.filename, imp.source) ?? '')
    if (target === undefined)
      continue
    // A barrel re-exports state under names its own file does not hold.
    for (const spec of imp.specifiers) {
      if (spec.imported === '*' || target.reexports.length > 0 || target.stateExports.includes(spec.imported))
        roots.add(spec.local)
    }
  }
  for (const stmt of analysis.program.body as Loose[]) {
    const decl = (stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt) as Loose | null
    for (const d of decl?.type === 'VariableDeclaration' ? decl.declarations as Loose[] : []) {
      if (d.id.type === 'Identifier' && d.init?.type === 'CallExpression' && (d.init.callee.name === 'signal' || d.init.callee.name === 'store'))
        roots.add(d.id.name)
    }
  }
  if (roots.size === 0)
    return false
  let found = false
  walk(analysis.program, (n) => {
    if (found)
      return false
    const node = n as unknown as Loose
    switch (node.type) {
      case 'JSXAttribute': {
        const name = node.name.type === 'JSXIdentifier' ? node.name.name as string : ''
        const value = node.value?.expression as Loose | undefined
        if (/^on[A-Z]/.test(name) && (value?.type === 'ArrowFunctionExpression' || value?.type === 'FunctionExpression'))
          return false
        return undefined
      }
      case 'CallExpression': {
        const callee = node.callee as Loose
        if (callee.type === 'Identifier' && LATER_CALLS.has(callee.name))
          return false
        const base = rootName(callee.type === 'MemberExpression' ? callee.object : undefined)
        if (callee.type === 'MemberExpression' && base !== undefined && roots.has(base) && MUTATORS.has(callee.property?.name))
          found = true
        if ((node.arguments as Loose[]).some(a => a.type === 'Identifier' && roots.has(a.name)))
          found = true
        return undefined
      }
      case 'AssignmentExpression':
        found = rootName(node.left) !== undefined && roots.has(rootName(node.left)!)
        return undefined
      case 'UpdateExpression':
        found = rootName(node.argument) !== undefined && roots.has(rootName(node.argument)!)
        return undefined
      case 'UnaryExpression':
        if (node.operator === 'delete')
          found = rootName(node.argument) !== undefined && roots.has(rootName(node.argument)!)
        return undefined
      case 'JSXExpressionContainer':
        if (node.expression.type === 'Identifier' && roots.has(node.expression.name))
          found = true
        return undefined
      case 'VariableDeclarator': {
        const root = rootName(node.init)
        if (node.id.type === 'Identifier' && root !== undefined && roots.has(root))
          roots.add(node.id.name)
        return undefined
      }
      default:
        return undefined
    }
  })
  return found
}

/** Whether a module of the app could write module-level state while an island renders on the server. */
export function writesModuleState(graph: Pick<ModuleGraph, 'analyses' | 'resolve'>): boolean {
  const files = [...graph.analyses].filter(([file]) => !isInNodeModules(file))
  if (!files.some(([, a]) => a.stateExports.length > 0))
    return false
  return files.some(([, a]) => writesState(a, graph))
}
