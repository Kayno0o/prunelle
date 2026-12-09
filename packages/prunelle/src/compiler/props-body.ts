// Warns on reactivity-breaking patterns in browser-reachable components: body props destructuring, mutated destructured props, store destructuring, and top-level `.value` snapshots rendered in JSX.

import type { Function as FunctionNode, JSXElement, JSXFragment, Node, Program } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import type { ReactiveImportCallees } from './signal-reads'
import { walk } from './ast'
import { collectMutatedNames, walkScoped } from './scope'
import { calleeName, collectPatternNames, containsJsx, EVENT_ATTR, jsxTagName, unwrapTsExpr } from './shared'
import { collectReactiveImportCallees } from './signal-reads'

function isFunction(node: Node | null | undefined): node is FunctionNode {
  return node !== null && node !== undefined && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')
}

// The functions a top-level statement declares: `function C`, `export default function`, `const C = () => ...`.
function declaredFunctions(stmt: Node): FunctionNode[] {
  const decl = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt
  if (decl === null || decl === undefined)
    return []
  if (isFunction(decl))
    return [decl]
  if (decl.type !== 'VariableDeclaration')
    return []
  const found: FunctionNode[] = []
  for (const d of decl.declarations) {
    const init = d.init === null ? undefined : unwrapTsExpr(d.init)
    if (isFunction(init))
      found.push(init)
  }
  return found
}

// A const set from a signal read at the top of a component body: `source` is the read, `init` the initializer's span.
interface Snapshot {
  source: string
  start: number
  init: { start: number, end: number }
}

interface ReactiveScope {
  signals: Set<string>
  fieldObjs: Map<string, ReadonlySet<string>>
  stores: Set<string>
}

function shadowNames(scope: ReactiveScope, names: Iterable<string>, snapshots?: Map<string, unknown>): void {
  for (const name of names) {
    scope.signals.delete(name)
    scope.fieldObjs.delete(name)
    scope.stores.delete(name)
    snapshots?.delete(name)
  }
}

function recordDeclaratorBinding(
  d: Extract<Node, { type: 'VariableDeclarator' }>,
  callees: ReactiveImportCallees,
  scope: ReactiveScope,
  snapshots?: Map<string, Snapshot>,
  isConst = false,
): void {
  const init = d.init === null ? undefined : unwrapTsExpr(d.init)
  if (d.id.type === 'Identifier') {
    const name = d.id.name
    shadowNames(scope, [name], snapshots)
    if (init === undefined)
      return
    if (init.type === 'CallExpression') {
      const callee = calleeName(init.callee)
      if (callees.storeCallees.has(callee)) {
        scope.stores.add(name)
        return
      }
      if (callees.signalCallees.has(callee))
        scope.signals.add(name)
      const fields = callees.signalFieldCallees.get(callee)
      if (fields !== undefined)
        scope.fieldObjs.set(name, fields)
      return
    }
    const source = isConst && snapshots !== undefined ? firstSignalRead(init, scope) : undefined
    if (source !== undefined)
      snapshots?.set(name, { source, start: d.start, init: { start: init.start, end: init.end } })
    return
  }
  const bound = new Set<string>()
  collectPatternNames(d.id, bound)
  shadowNames(scope, bound, snapshots)
  if (d.id.type === 'ObjectPattern' && init?.type === 'CallExpression') {
    const fields = callees.signalFieldCallees.get(calleeName(init.callee))
    if (fields === undefined)
      return
    for (const prop of d.id.properties) {
      if (prop.type !== 'Property' || prop.computed)
        continue
      const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined
      const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
      if (key !== undefined && fields.has(key) && target.type === 'Identifier')
        scope.signals.add(target.name)
    }
  }
}

// The first signal `.value` read `init` makes as it runs (`count.value * 2`, `` `${form.pending.value}` ``), leaving out a function or JSX, which read later and stay reactive.
function firstSignalRead(init: Node, scope: ReactiveScope): string | undefined {
  let found: string | undefined
  walk(init, (node) => {
    if (found !== undefined || node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'JSXElement' || node.type === 'JSXFragment')
      return false
    if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier' || node.property.name !== 'value')
      return undefined
    const obj = unwrapTsExpr(node.object)
    if (obj.type === 'Identifier' && scope.signals.has(obj.name))
      found = `${obj.name}.value`
    else if (obj.type === 'MemberExpression' && !obj.computed && obj.object.type === 'Identifier' && obj.property.type === 'Identifier' && scope.fieldObjs.get(obj.object.name)?.has(obj.property.name))
      found = `${obj.object.name}.${obj.property.name}.value`
    return undefined
  })
  return found
}

function collectModuleReactiveScope(program: Program, callees: ReactiveImportCallees): ReactiveScope {
  const scope: ReactiveScope = { signals: new Set(), fieldObjs: new Map(), stores: new Set() }
  for (const stmt of program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations)
        recordDeclaratorBinding(d, callees, scope)
    }
  }
  return scope
}

function collectPatternIdentifierStarts(pattern: Node, out: Map<string, number>): void {
  walk(pattern, (node) => {
    if (node.type === 'Identifier') {
      if (!out.has(node.name))
        out.set(node.name, node.start)
      return false
    }
    if (node.type === 'AssignmentPattern') {
      collectPatternIdentifierStarts(node.left, out)
      return false
    }
    if (node.type === 'Property') {
      collectPatternIdentifierStarts(node.value, out)
      return false
    }
    return undefined
  })
}

function scanJsxNodeReads(
  jsxNode: JSXElement | JSXFragment,
  outerShadowed: ReadonlySet<string>,
  snapshots: ReadonlyMap<string, Snapshot>,
  jsxNodes: WeakSet<Node>,
  found: Set<string>,
): void {
  const scanExpr = (expr: Node): void => {
    walkScoped(expr, {
      onIdentifier(id, innerShadowed) {
        const snap = snapshots.get(id.name)
        if (snap !== undefined && id.start > snap.start && !outerShadowed.has(id.name) && !innerShadowed.has(id.name))
          found.add(id.name)
      },
      onFunction(fn) {
        // Skip event/callback functions without JSX so `onClick={() => log(snap)}` never warns.
        return !containsJsx(fn.body, jsxNodes)
      },
      onJsx(nested, innerShadowed) {
        const combined = innerShadowed.size === 0 ? outerShadowed : new Set([...outerShadowed, ...innerShadowed])
        scanJsxNodeReads(nested, combined, snapshots, jsxNodes, found)
      },
    })
  }
  if (jsxNode.type === 'JSXElement') {
    for (const attr of jsxNode.openingElement.attributes) {
      if (attr.type === 'JSXSpreadAttribute') {
        scanExpr(attr.argument)
        continue
      }
      const attrName = jsxTagName(attr.name)
      if (EVENT_ATTR.test(attrName) || attrName === 'ref')
        continue
      if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
        scanExpr(attr.value.expression)
    }
  }
  for (const child of jsxNode.children) {
    if (child.type === 'JSXElement' || child.type === 'JSXFragment')
      scanJsxNodeReads(child, outerShadowed, snapshots, jsxNodes, found)
    else if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      scanExpr(child.expression)
  }
}

function findDirectJsxSnapshotReads(
  body: Extract<Node, { type: 'BlockStatement' }>,
  snapshots: ReadonlyMap<string, Snapshot>,
  jsxNodes: WeakSet<Node>,
): Set<string> {
  const found = new Set<string>()
  for (const stmt of body.body) {
    walkScoped(stmt, {
      onFunction(fn) {
        return !containsJsx(fn.body, jsxNodes)
      },
      onJsx(node, shadowed) {
        scanJsxNodeReads(node, shadowed, snapshots, jsxNodes, found)
      },
    })
  }
  return found
}

function checkComponentBody(
  fn: FunctionNode,
  code: string,
  callees: ReactiveImportCallees,
  moduleScope: ReactiveScope,
  jsxNodes: WeakSet<Node>,
  filename: string,
  warnings: CompilerWarning[],
  isBrowser: boolean,
): void {
  if (fn.body === null || !containsJsx(fn.body, jsxNodes))
    return
  const rawParam = fn.params[0]
  const param = rawParam?.type === 'AssignmentPattern' ? rawParam.left : rawParam

  if (isBrowser && param?.type === 'ObjectPattern') {
    const propNames = new Set<string>()
    collectPatternNames(param, propNames)
    const mutated = collectMutatedNames(fn.body, propNames)
    if (mutated.size > 0) {
      const starts = new Map<string, number>()
      collectPatternIdentifierStarts(param, starts)
      for (const name of mutated) {
        warnings.push({
          start: starts.get(name) ?? param.start,
          message: `prunelle compiler: reassigning destructured prop \`${name}\` in ${filename} copies it once at mount and breaks reactivity: keep props read-only, or copy into a local \`signal(${name})\` or \`let\` variable.`,
        })
      }
    }
  }

  if (fn.body.type !== 'BlockStatement')
    return

  const propsParamName = isBrowser && param?.type === 'Identifier' ? param.name : undefined
  const scope: ReactiveScope = {
    signals: new Set(moduleScope.signals),
    fieldObjs: new Map(moduleScope.fieldObjs),
    stores: new Set(moduleScope.stores),
  }
  const paramNames = new Set<string>()
  for (const p of fn.params)
    collectPatternNames(p, paramNames)
  shadowNames(scope, paramNames)

  const snapshots = new Map<string, Snapshot>()

  for (const inner of fn.body.body) {
    if ((inner.type === 'FunctionDeclaration' || inner.type === 'ClassDeclaration') && inner.id !== null) {
      shadowNames(scope, [inner.id.name], snapshots)
      continue
    }
    if (inner.type !== 'VariableDeclaration')
      continue
    for (const d of inner.declarations) {
      const init = d.init === null ? undefined : unwrapTsExpr(d.init)
      if (propsParamName !== undefined && d.id.type === 'ObjectPattern' && init?.type === 'Identifier' && init.name === propsParamName) {
        warnings.push({
          start: d.start,
          message: `prunelle compiler: \`${inner.kind} ${code.slice(d.start, d.end)}\` in ${filename} reads the props once, so a change to them never reaches this component: destructure in the parameter list, (${code.slice(d.id.start, d.id.end)}), which stays reactive, or read props.<name> where it is used.`,
        })
      }
      else if ((d.id.type === 'ObjectPattern' || d.id.type === 'ArrayPattern') && init?.type === 'Identifier' && scope.stores.has(init.name)) {
        warnings.push({
          start: d.start,
          message: `prunelle compiler: \`${inner.kind} ${code.slice(d.start, d.end)}\` in ${filename} reads store properties once at mount, so updates never reach it: read \`${init.name}.<prop>\` where it is used, or use \`snapshot(${init.name})\` if a one-time copy is intended.`,
        })
      }
      recordDeclaratorBinding(d, callees, scope, snapshots, inner.kind === 'const')
    }
  }

  if (snapshots.size > 0) {
    const jsxUsed = findDirectJsxSnapshotReads(fn.body, snapshots, jsxNodes)
    for (const [name, snap] of snapshots) {
      if (jsxUsed.has(name)) {
        warnings.push({
          start: snap.start,
          message: `prunelle compiler: \`const ${name} = ${code.slice(snap.init.start, snap.init.end)}\` in ${filename} snapshots \`${snap.source}\` once at mount and never updates in JSX: read \`${snap.source}\` directly in JSX, or wrap it in \`computed(() => ...)\`.`,
        })
      }
    }
  }
}

/** Warns on reactivity-breaking patterns in browser-reachable components: body props destructuring, mutated destructured props, store destructuring, and top-level `.value` snapshots in JSX. */
export function checkBodyPropsDestructure(
  program: Program,
  code: string,
  browserSpans: readonly [number, number][],
  jsxNodes: WeakSet<Node>,
  filename: string,
  warnings: CompilerWarning[],
): void {
  const callees = collectReactiveImportCallees(program)
  const hasReactiveHooks = callees.signalCallees.size > 0 || callees.signalFieldCallees.size > 0 || callees.storeCallees.size > 0
  if (browserSpans.length === 0 && !hasReactiveHooks)
    return
  const moduleScope = collectModuleReactiveScope(program, callees)
  for (const stmt of program.body) {
    for (const fn of declaredFunctions(stmt)) {
      const isBrowser = browserSpans.some(([s, e]) => fn.start >= s && fn.end <= e)
      if (isBrowser || hasReactiveHooks)
        checkComponentBody(fn, code, callees, moduleScope, jsxNodes, filename, warnings, isBrowser)
    }
  }
}
