// Lexical-scope snapshot, control-flow, and callback reactivity checks for component bodies and `.map()` JSX callbacks (#576, #586).

import type { JSXElement, JSXFragment, Node, Statement } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import type { ReactiveImportCallees } from './signal-reads'
import { walk } from './ast'
import { walkScoped } from './scope'
import { calleeName, collectPatternNames, containsJsx, EVENT_ATTR, jsxTagName, unwrapTsExpr } from './shared'

export interface ReactiveScope {
  signals: Set<string>
  fieldObjs: Map<string, ReadonlySet<string>>
  stores: Set<string>
  propsParam?: string | undefined
  destructuredProps?: Set<string> | undefined
}

export interface Snapshot {
  source: string
  start: number
  label: string
  fromProp: boolean
  inMap: boolean
}

interface ReactiveRead {
  source: string
  fromProp: boolean
}

interface ReadOptions {
  allowProps: boolean
  allowPropDirectAlias: boolean
  allowPropInCalls: boolean
}

export function cloneScope(scope: ReactiveScope): ReactiveScope {
  return {
    signals: new Set(scope.signals),
    fieldObjs: new Map(scope.fieldObjs),
    stores: new Set(scope.stores),
    propsParam: scope.propsParam,
    destructuredProps: scope.destructuredProps === undefined ? undefined : new Set(scope.destructuredProps),
  }
}

export function shadowNames(scope: ReactiveScope, names: Iterable<string>, snapshots?: Map<string, Snapshot>): void {
  for (const name of names) {
    scope.signals.delete(name)
    scope.fieldObjs.delete(name)
    scope.stores.delete(name)
    if (scope.propsParam === name)
      scope.propsParam = undefined
    scope.destructuredProps?.delete(name)
    snapshots?.delete(name)
  }
}

function isCallFallback(expr: Node): boolean {
  const inner = unwrapTsExpr(expr)
  if (inner.type !== 'LogicalExpression' || (inner.operator !== '??' && inner.operator !== '||'))
    return false
  const right = unwrapTsExpr(inner.right)
  if (right.type === 'CallExpression')
    return true
  return isCallFallback(right)
}

function isSkippedReactiveCall(node: Extract<Node, { type: 'CallExpression' }>, callees: ReactiveImportCallees): boolean {
  const name = calleeName(node.callee)
  return name === 'snapshot' || name.endsWith('.snapshot')
    || callees.signalCallees.has(name) || callees.storeCallees.has(name)
}

function directSignalOrStoreRead(
  node: Node,
  scope: ReactiveScope,
  snapshots: ReadonlyMap<string, Snapshot> | undefined,
  inCallArg: boolean,
  opts: ReadOptions,
): ReactiveRead | undefined {
  if (node.type === 'MemberExpression') {
    const obj = unwrapTsExpr(node.object)
    if (!node.computed && node.property.type === 'Identifier' && node.property.name === 'value') {
      if (obj.type === 'Identifier' && scope.signals.has(obj.name))
        return { source: `${obj.name}.value`, fromProp: false }
      if (obj.type === 'MemberExpression' && !obj.computed && obj.object.type === 'Identifier' && obj.property.type === 'Identifier') {
        if (scope.fieldObjs.get(obj.object.name)?.has(obj.property.name))
          return { source: `${obj.object.name}.${obj.property.name}.value`, fromProp: false }
        if (scope.propsParam !== undefined && obj.object.name === scope.propsParam)
          return { source: `${obj.object.name}.${obj.property.name}.value`, fromProp: false }
      }
    }
    if (obj.type === 'Identifier' && scope.stores.has(obj.name)) {
      const prop = !node.computed && node.property.type === 'Identifier' ? `.${node.property.name}` : '[...]'
      return { source: `${obj.name}${prop}`, fromProp: false }
    }
    if (opts.allowProps && (!inCallArg || opts.allowPropInCalls) && !node.computed && obj.type === 'Identifier' && scope.propsParam !== undefined && obj.name === scope.propsParam && node.property.type === 'Identifier')
      return { source: `${obj.name}.${node.property.name}`, fromProp: true }
    return undefined
  }
  if (node.type === 'Identifier') {
    const snap = snapshots?.get(node.name)
    if (snap !== undefined && (!snap.fromProp || !inCallArg || opts.allowPropInCalls))
      return { source: snap.source, fromProp: snap.fromProp }
    if (opts.allowProps && (!inCallArg || opts.allowPropInCalls) && scope.destructuredProps?.has(node.name))
      return { source: node.name, fromProp: true }
  }
  return undefined
}

/** First reactive read (`sig.value`, `state.prop`, chained snapshot, or browser prop) made eagerly while `expr` evaluates. */
export function firstReactiveRead(
  expr: Node,
  scope: ReactiveScope,
  callees: ReactiveImportCallees,
  snapshots?: ReadonlyMap<string, Snapshot>,
  opts: ReadOptions = { allowProps: false, allowPropDirectAlias: false, allowPropInCalls: false },
): ReactiveRead | undefined {
  const root = unwrapTsExpr(expr)
  if (!opts.allowPropDirectAlias && isCallFallback(root))
    opts = { ...opts, allowProps: false }
  let found: ReactiveRead | undefined
  const visit = (node: Node, inCallArg: boolean): void => {
    if (found !== undefined)
      return
    const cur = unwrapTsExpr(node)
    if (cur.type === 'ArrowFunctionExpression' || cur.type === 'FunctionExpression' || cur.type === 'FunctionDeclaration' || cur.type === 'JSXElement' || cur.type === 'JSXFragment')
      return
    if (cur.type === 'CallExpression' && isSkippedReactiveCall(cur, callees))
      return
    if (!opts.allowPropDirectAlias && cur === root) {
      if (cur.type === 'Identifier' && scope.destructuredProps?.has(cur.name))
        return
      if (cur.type === 'MemberExpression' && !cur.computed && unwrapTsExpr(cur.object).type === 'Identifier' && (unwrapTsExpr(cur.object) as Extract<Node, { type: 'Identifier' }>).name === scope.propsParam)
        return
    }
    const hit = directSignalOrStoreRead(cur, scope, snapshots, inCallArg, opts)
    if (hit !== undefined) {
      found = hit
      return
    }
    if (cur.type === 'CallExpression') {
      visit(cur.callee, inCallArg)
      for (const arg of cur.arguments)
        visit(arg.type === 'SpreadElement' ? arg.argument : arg, true)
      return
    }
    if (cur.type === 'MemberExpression') {
      visit(cur.object, inCallArg)
      if (cur.computed)
        visit(cur.property, inCallArg)
      return
    }
    walk(cur, (child) => {
      if (child === cur)
        return undefined
      visit(child, inCallArg)
      return false
    })
  }
  visit(root, false)
  return found
}

function recordDeclarator(
  d: Extract<Node, { type: 'VariableDeclarator' }>,
  kind: string,
  code: string,
  callees: ReactiveImportCallees,
  scope: ReactiveScope,
  snapshots: Map<string, Snapshot>,
  localLets: Map<string, { start: number, kind: string }>,
  opts: { allowProps: boolean, inMap: boolean },
  skipStoreDestructure: boolean,
): void {
  const init = d.init === null ? undefined : unwrapTsExpr(d.init)
  const bound = new Set<string>()
  collectPatternNames(d.id, bound)
  shadowNames(scope, bound, snapshots)
  for (const n of bound) {
    if (kind === 'let')
      localLets.set(n, { start: d.start, kind })
    else
      localLets.delete(n)
  }
  if (init === undefined)
    return
  if (d.id.type === 'Identifier' && init.type === 'CallExpression') {
    const callee = calleeName(init.callee)
    if (callees.storeCallees.has(callee)) {
      scope.stores.add(d.id.name)
      return
    }
    if (callees.signalCallees.has(callee)) {
      scope.signals.add(d.id.name)
      return
    }
    const fields = callees.signalFieldCallees.get(callee)
    if (fields !== undefined) {
      scope.fieldObjs.set(d.id.name, fields)
      return
    }
  }
  if (d.id.type === 'ObjectPattern' && init.type === 'CallExpression') {
    const fields = callees.signalFieldCallees.get(calleeName(init.callee))
    if (fields !== undefined) {
      for (const prop of d.id.properties) {
        if (prop.type !== 'Property' || prop.computed)
          continue
        const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined
        const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
        if (key !== undefined && fields.has(key) && target.type === 'Identifier')
          scope.signals.add(target.name)
      }
      return
    }
  }
  if (skipStoreDestructure)
    return
  const read = firstReactiveRead(init, scope, callees, snapshots, {
    allowProps: opts.allowProps,
    allowPropDirectAlias: false,
    allowPropInCalls: false,
  })
  if (read === undefined)
    return
  const snap: Snapshot = {
    source: read.source,
    start: d.start,
    label: `${kind} ${code.slice(d.start, d.end)}`,
    fromProp: read.fromProp,
    inMap: opts.inMap,
  }
  for (const name of bound)
    snapshots.set(name, snap)
}

function hasDirectReturn(node: Node): boolean {
  let found = false
  walk(node, (child) => {
    if (found)
      return false
    if (child.type === 'ArrowFunctionExpression' || child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration')
      return false
    if (child.type === 'ReturnStatement') {
      found = true
      return false
    }
    return undefined
  })
  return found
}

function collectDirectAssignedNames(node: Node, out: Map<string, number>): void {
  walk(node, (child) => {
    if (child.type === 'ArrowFunctionExpression' || child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration')
      return false
    if (child.type === 'AssignmentExpression') {
      const names = new Set<string>()
      collectPatternNames(child.left, names)
      for (const name of names) {
        if (!out.has(name))
          out.set(name, child.start)
      }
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

function findDirectJsxReads(stmts: readonly Statement[], snapshots: ReadonlyMap<string, Snapshot>, jsxNodes: WeakSet<Node>): Set<string> {
  const found = new Set<string>()
  for (const stmt of stmts) {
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

export interface BodyAnalysisContext {
  code: string
  callees: ReactiveImportCallees
  jsxNodes: WeakSet<Node>
  filename: string
  warnings: CompilerWarning[]
  isBrowser: boolean
  inMap: boolean
  propsParamName: string | undefined
}

function isUndefinedComparison(expr: Node): boolean {
  const cur = unwrapTsExpr(expr)
  if (cur.type !== 'BinaryExpression' || (cur.operator !== '===' && cur.operator !== '!==' && cur.operator !== '==' && cur.operator !== '!='))
    return false
  const isUndefOrNull = (n: Node): boolean => {
    const u = unwrapTsExpr(n)
    return (u.type === 'Identifier' && u.name === 'undefined') || (u.type === 'Literal' && u.value === null)
  }
  return isUndefOrNull(cur.left) || isUndefOrNull(cur.right)
}

function directReturnsOnlyJsx(node: Node, jsxNodes: WeakSet<Node>): boolean {
  let hasReturn = false
  let allJsx = true
  walk(node, (child) => {
    if (!allJsx)
      return false
    if (child.type === 'ArrowFunctionExpression' || child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration')
      return false
    if (child.type === 'ReturnStatement') {
      hasReturn = true
      if (child.argument === null || !containsJsx(child.argument, jsxNodes))
        allJsx = false
      return false
    }
    return undefined
  })
  return hasReturn && allJsx
}

function checkBranchControlFlow(
  node: Extract<Node, { type: 'IfStatement' | 'SwitchStatement' }>,
  testExpr: Node,
  ctx: BodyAnalysisContext,
  scope: ReactiveScope,
  snapshots: Map<string, Snapshot>,
  localLets: ReadonlyMap<string, { start: number, kind: string }>,
): void {
  const read = firstReactiveRead(testExpr, scope, ctx.callees, snapshots, {
    allowProps: ctx.isBrowser,
    allowPropDirectAlias: true,
    allowPropInCalls: false,
  })
  if (read === undefined)
    return
  const when = ctx.inMap ? 'once per item' : 'once at mount'
  if (hasDirectReturn(node)) {
    // A polymorphic element choice (`if (props.href !== undefined) return <a ... />`) picks a root tag rather than gating visibility.
    if (read.fromProp && node.type === 'IfStatement' && isUndefinedComparison(testExpr) && directReturnsOnlyJsx(node, ctx.jsxNodes))
      return
    const kw = node.type === 'IfStatement' ? 'if' : 'switch'
    const head = `${kw} (${ctx.code.slice(testExpr.start, testExpr.end)})`
    const fix = node.type === 'IfStatement'
      ? 'move the branch into JSX (`{cond && ...}` or a ternary)'
      : 'move the branch into JSX or a helper called inside JSX'
    ctx.warnings.push({
      start: node.start,
      message: `prunelle compiler: \`${head}\` in ${ctx.filename} evaluates \`${read.source}\` ${when} and never updates: ${fix}.`,
    })
    return
  }
  const assigned = new Map<string, number>()
  collectDirectAssignedNames(node, assigned)
  for (const [name, offset] of assigned) {
    if (!localLets.has(name) || snapshots.has(name))
      continue
    const kw = node.type === 'IfStatement' ? 'if' : 'switch'
    snapshots.set(name, {
      source: read.source,
      start: offset,
      label: `${kw} (${ctx.code.slice(testExpr.start, testExpr.end)})`,
      fromProp: read.fromProp,
      inMap: ctx.inMap,
    })
  }
}

function walkBlockStatements(
  stmts: readonly Statement[],
  ctx: BodyAnalysisContext,
  scope: ReactiveScope,
  snapshots: Map<string, Snapshot>,
  localLets: Map<string, { start: number, kind: string }>,
  checkTopLevelDestructure: boolean,
): void {
  for (const stmt of stmts) {
    if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id !== null) {
      shadowNames(scope, [stmt.id.name], snapshots)
      continue
    }
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        const init = d.init === null ? undefined : unwrapTsExpr(d.init)
        let isStoreDestructure = false
        if (checkTopLevelDestructure && ctx.propsParamName !== undefined && d.id.type === 'ObjectPattern' && init?.type === 'Identifier' && init.name === ctx.propsParamName) {
          ctx.warnings.push({
            start: d.start,
            message: `prunelle compiler: \`${stmt.kind} ${ctx.code.slice(d.start, d.end)}\` in ${ctx.filename} reads the props once, so a change to them never reaches this component: destructure in the parameter list, (${ctx.code.slice(d.id.start, d.id.end)}), which stays reactive, or read props.<name> where it is used.`,
          })
          isStoreDestructure = true
        }
        else if ((d.id.type === 'ObjectPattern' || d.id.type === 'ArrayPattern') && init?.type === 'Identifier' && scope.stores.has(init.name)) {
          ctx.warnings.push({
            start: d.start,
            message: `prunelle compiler: \`${stmt.kind} ${ctx.code.slice(d.start, d.end)}\` in ${ctx.filename} reads store properties once at mount, so updates never reach it: read \`${init.name}.<prop>\` where it is used, or use \`snapshot(${init.name})\` if a one-time copy is intended.`,
          })
          isStoreDestructure = true
        }
        recordDeclarator(d, stmt.kind, ctx.code, ctx.callees, scope, snapshots, localLets, { allowProps: ctx.isBrowser, inMap: ctx.inMap }, isStoreDestructure)
      }
      continue
    }
    if (stmt.type === 'IfStatement') {
      checkBranchControlFlow(stmt, stmt.test, ctx, scope, snapshots, localLets)
      continue
    }
    if (stmt.type === 'SwitchStatement') {
      checkBranchControlFlow(stmt, stmt.discriminant, ctx, scope, snapshots, localLets)
      continue
    }
    if (stmt.type === 'BlockStatement') {
      const innerScope = cloneScope(scope)
      const innerSnapshots = new Map(snapshots)
      const innerLets = new Map(localLets)
      walkBlockStatements(stmt.body, ctx, innerScope, innerSnapshots, innerLets, false)
      continue
    }
    if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression' && stmt.expression.left.type === 'Identifier') {
      const name = stmt.expression.left.name
      if (localLets.has(name) && !snapshots.has(name)) {
        const read = firstReactiveRead(stmt.expression.right, scope, ctx.callees, snapshots, {
          allowProps: ctx.isBrowser,
          allowPropDirectAlias: false,
          allowPropInCalls: false,
        })
        if (read !== undefined) {
          snapshots.set(name, {
            source: read.source,
            start: stmt.expression.start,
            label: ctx.code.slice(stmt.expression.start, stmt.expression.end),
            fromProp: read.fromProp,
            inMap: ctx.inMap,
          })
        }
      }
    }
  }
}

/** Analyzes a component body or `.map()` callback block for body props/store destructuring, control-flow snapshots, and stale bindings read in JSX. */
export function analyzeBlockSnapshots(
  stmts: readonly Statement[],
  ctx: BodyAnalysisContext,
  scope: ReactiveScope,
  checkTopLevelDestructure: boolean,
): void {
  const snapshots = new Map<string, Snapshot>()
  const localLets = new Map<string, { start: number, kind: string }>()
  walkBlockStatements(stmts, ctx, scope, snapshots, localLets, checkTopLevelDestructure)
  if (snapshots.size === 0)
    return
  const jsxUsed = findDirectJsxReads(stmts, snapshots, ctx.jsxNodes)
  const emitted = new Set<number>()
  for (const [name, snap] of snapshots) {
    if (!jsxUsed.has(name) || emitted.has(snap.start))
      continue
    emitted.add(snap.start)
    const when = snap.inMap ? 'once per item' : 'once at mount'
    ctx.warnings.push({
      start: snap.start,
      message: `prunelle compiler: \`${snap.label}\` in ${ctx.filename} snapshots \`${snap.source}\` ${when} and never updates in JSX: read \`${snap.source}\` directly in JSX, or wrap it in \`computed(() => ...)\`.`,
    })
  }
}

const SKIP_MAP_PARENT_CALLEES = new Set(['computed', 'effect', 'onMount', 'onCleanup'])

function isReactiveWrapperCall(node: Node, callees: ReactiveImportCallees): boolean {
  if (node.type !== 'CallExpression')
    return false
  const name = calleeName(node.callee)
  if (SKIP_MAP_PARENT_CALLEES.has(name) || callees.signalCallees.has(name))
    return true
  const dot = name.indexOf('.')
  return dot > 0 && SKIP_MAP_PARENT_CALLEES.has(name.slice(dot + 1))
}

/** Checks block-bodied `.map()` JSX callbacks inside `root` for stale reactive snapshots (#576). */
export function checkMapCallbackSnapshots(
  root: Node,
  ctx: Omit<BodyAnalysisContext, 'inMap' | 'propsParamName'>,
  scope: ReactiveScope,
): void {
  walk(root, (node) => {
    if (node !== root && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'))
      return false
    if (node.type === 'JSXAttribute' && node.name.type === 'JSXIdentifier' && (EVENT_ATTR.test(node.name.name) || node.name.name === 'ref'))
      return false
    if (isReactiveWrapperCall(node, ctx.callees))
      return false
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed || node.callee.property.type !== 'Identifier' || node.callee.property.name !== 'map')
      return undefined
    const cb = node.arguments[0]
    if (cb === undefined || (cb.type !== 'ArrowFunctionExpression' && cb.type !== 'FunctionExpression'))
      return undefined
    if (cb.body === null || cb.body.type !== 'BlockStatement' || !containsJsx(cb.body, ctx.jsxNodes))
      return undefined
    const innerScope = cloneScope(scope)
    const paramNames = new Set<string>()
    for (const p of cb.params)
      collectPatternNames(p, paramNames)
    shadowNames(innerScope, paramNames)
    analyzeBlockSnapshots(cb.body.body, { ...ctx, inMap: true, propsParamName: undefined }, innerScope, false)
    checkMapCallbackSnapshots(cb.body, ctx, innerScope)
    return false
  })
}
