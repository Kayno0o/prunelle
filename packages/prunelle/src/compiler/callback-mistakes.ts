// Warns on creating signal/computed/effect inside computed() or JSX `.map()` callbacks, and on mutating `.value` inside computed().

import type { ArrowFunctionExpression, Function as OxcFunction, Node, Program } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { walk } from './ast'
import { calleeName, collectPatternNames, containsJsx, unwrapTsExpr } from './shared'

type CallbackFn = OxcFunction | ArrowFunctionExpression

interface CallbackCallees {
  computedCallees: Set<string>
  createCallees: Map<string, string>
}

function collectCallbackCallees(program: Program): CallbackCallees {
  const computedCallees = new Set<string>()
  const createCallees = new Map<string, string>()
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type')
      continue
    const src = stmt.source.value
    if (src !== 'prunelle' && src !== 'prunelle/reactivity')
      continue
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
        const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
        if (imported === 'computed')
          computedCallees.add(spec.local.name)
        if (imported === 'signal' || imported === 'computed' || imported === 'effect')
          createCallees.set(spec.local.name, imported)
      }
      else if (spec.type === 'ImportNamespaceSpecifier') {
        const ns = spec.local.name
        computedCallees.add(`${ns}.computed`)
        createCallees.set(`${ns}.signal`, 'signal')
        createCallees.set(`${ns}.computed`, 'computed')
        createCallees.set(`${ns}.effect`, 'effect')
      }
    }
  }
  return { computedCallees, createCallees }
}

function checkComputedBody(fn: CallbackFn, code: string, createCallees: ReadonlyMap<string, string>, filename: string, warnings: CompilerWarning[]): void {
  if (fn.body === null)
    return
  const locals = new Set<string>()
  for (const p of fn.params)
    collectPatternNames(p, locals)
  walk(fn.body, (node) => {
    if (node !== fn.body && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'))
      return false
    if (node.type === 'VariableDeclarator')
      collectPatternNames(node.id, locals)
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee)
      const kind = createCallees.get(name)
      if (kind !== undefined) {
        warnings.push({
          start: node.start,
          message: `prunelle compiler: ${name}() inside computed() in ${filename} creates a new ${kind} on every recalculation and leaks subscriptions: move it outside computed().`,
        })
      }
      return undefined
    }
    const target = node.type === 'AssignmentExpression'
      ? unwrapTsExpr(node.left)
      : node.type === 'UpdateExpression'
        ? unwrapTsExpr(node.argument)
        : undefined
    if (target?.type === 'MemberExpression' && !target.computed && target.property.type === 'Identifier' && target.property.name === 'value') {
      const rootObj = unwrapTsExpr(target.object)
      if (rootObj.type === 'Identifier' && locals.has(rootObj.name))
        return undefined
      warnings.push({
        start: node.start,
        message: `prunelle compiler: mutating \`${code.slice(target.start, target.end)}\` inside computed() in ${filename} causes side effects during derivation and can trigger infinite loops: keep computed() pure and move mutations into an effect() or event handler.`,
      })
    }
    return undefined
  })
}

function checkJsxMapCreates(cb: CallbackFn, createCallees: ReadonlyMap<string, string>, filename: string, warnings: CompilerWarning[]): void {
  if (cb.body === null)
    return
  walk(cb.body, (node) => {
    if (node !== cb.body && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'))
      return false
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee)
      const kind = createCallees.get(name)
      if (kind !== undefined) {
        warnings.push({
          start: node.start,
          message: `prunelle compiler: ${name}() inside .map() in ${filename} creates a new ${kind} per list item and can reset state or leak subscriptions when the list updates: move it into a child component for the row.`,
        })
      }
    }
    return undefined
  })
}

/** Warns on creating signal/computed/effect inside computed() or JSX `.map()` callbacks, and on mutating `.value` inside computed(). */
export function checkReactiveCallbacks(
  program: Program,
  code: string,
  jsxNodes: WeakSet<Node>,
  filename: string,
  warnings: CompilerWarning[],
): void {
  const { computedCallees, createCallees } = collectCallbackCallees(program)
  if (computedCallees.size === 0 && createCallees.size === 0)
    return
  walk(program, (node) => {
    if (node.type !== 'CallExpression')
      return
    const callee = calleeName(node.callee)
    if (computedCallees.has(callee)) {
      const fn = node.arguments[0]
      if (fn !== undefined && (fn.type === 'ArrowFunctionExpression' || fn.type === 'FunctionExpression'))
        checkComputedBody(fn, code, createCallees, filename, warnings)
      return
    }
    if (createCallees.size > 0 && node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier' && node.callee.property.name === 'map') {
      const cb = node.arguments[0]
      if (cb !== undefined && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') && containsJsx(cb.body, jsxNodes))
        checkJsxMapCreates(cb, createCallees, filename, warnings)
    }
  })
}
