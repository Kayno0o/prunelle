// Scope-aware primitive/JSX expression analysis shared identically by SSR and DOM compilers for `setText` vs `insert` slot planning.

import type { CallExpression, Expression, Node, ObjectPattern, ParamPattern, Program } from 'oxc-parser'
import type { ScopedAlias, ScopedMapTarget, ScopedObjCall } from './expr-ssr-kinds'
import type { FnParamScope, LocalTypeMap, ScopedParamBinding } from './expr-types'
import { walk } from './ast'
import { bindingFromAnnotation, bindingFromSignalInner, exprSsrKind, isSafeStringFunction, propagateScopedBindings, seedExternalBindings, signalKindFromPrim } from './expr-ssr-kinds'
import { collectLocalTypes, emptyObjPrims, extractTypeLiteralPrimitives, findBindingScope, findEnclosingScope, inferArrayLiteralElemKind, inferLiteralPrimKind, isEmptySignalSyncSafe, isKnownPrimitiveCall, isPrimitiveTypeNode, isSignalCallExpr, lookupFnScope, memberPropKey, PRIMITIVE_IDENTIFIERS, PRIMITIVE_PROPS, primitiveTypeKind, rootIdentifierName } from './expr-types'
import { collectPatternNames, containsJsx, unwrapTsExpr } from './shared'
import { matchJsxMapCall } from './slots'

export { exprSsrKind, isDefinitelyArray } from './expr-ssr-kinds'
export type { SsrExprKind } from './expr-ssr-kinds'
export { collectLocalTypes, mayReturnNode } from './expr-types'
export type { LocalTypeDef, LocalTypeMap } from './expr-types'

function mapTargetKey(target: Node): { targetName: string, propName?: string } | undefined {
  const cur = unwrapTsExpr(target)
  if (cur.type === 'Identifier')
    return { targetName: cur.name }
  if (cur.type === 'MemberExpression' && !cur.computed && cur.object.type === 'Identifier' && cur.property.type === 'Identifier')
    return cur.property.name === 'value' ? { targetName: cur.object.name } : { targetName: cur.object.name, propName: cur.property.name }
  return undefined
}

export interface ExprContext {
  primitiveVars: ReadonlySet<string>
  emptyInitSignals: ReadonlySet<string>
  fnScopes: readonly FnParamScope[]
}

interface DeferredInit {
  scope: FnParamScope
  name: string
  init: Node
  isSignal: boolean
  signalKind?: 'signal' | 'computed'
}

interface ScopedFnEntry {
  scope: FnParamScope
  name: string
  node: Node
}

interface ScanState {
  types: LocalTypeMap
  jsxNodes: WeakSet<Node>
  rootScope: FnParamScope
  scopes: FnParamScope[]
  fnScopeMap: Map<Node, FnParamScope>
  fnBodyMap: Map<FnParamScope, Node>
  fnBodyNodes: WeakSet<Node>
  mapCallbacks: WeakSet<Node>
  mapItemTargets: Map<Node, ScopedMapTarget>
  aliases: ScopedAlias[]
  objCalls: ScopedObjCall[]
  deferredInits: DeferredInit[]
  localArrows: ScopedFnEntry[]
  localFns: ScopedFnEntry[]
  mutations: Extract<Node, { type: 'AssignmentExpression' }>[]
  emptyInitCandidates: { name: string, decl: Node, fnBody: Node }[]
  nonEmptyInitNames: Set<string>
}

function setDeclBinding(scope: FnParamScope, name: string, binding: ScopedParamBinding): void {
  const prev = scope.bindings.get(name)
  if (prev !== undefined)
    scope.bindings.set(name, { kind: 'unknown', hasJsx: prev.hasJsx || binding.hasJsx })
  else
    scope.bindings.set(name, binding)
}

function recordObjectPatternTypes(pat: ObjectPattern, typeNode: Node | null | undefined, types: LocalTypeMap, scope: FnParamScope): void {
  const info = extractTypeLiteralPrimitives(typeNode, types)
  for (const prop of pat.properties) {
    if (prop.type === 'RestElement') {
      const names = new Set<string>()
      collectPatternNames(prop.argument, names)
      for (const n of names)
        scope.bindings.set(n, { kind: 'unknown' })
      continue
    }
    const key = !prop.computed ? memberPropKey(prop.key) : undefined
    const val = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (val.type === 'Identifier' && key !== undefined && info !== undefined) {
      if (info.prims.has(key)) {
        const k = info.numPrims.has(key) ? 'number' : info.strPrims.has(key) ? 'string' : 'primitive'
        scope.bindings.set(val.name, { kind: k })
        continue
      }
      if (info.primSignals.has(key)) {
        scope.bindings.set(val.name, { kind: 'prim-signal' })
        continue
      }
      const arrObj = info.arrayElemObjInfo.get(key)
      const arrPrims = info.arrayElemPrims.get(key)
      const primArrKind = info.primArrayElemKinds.get(key)
      const nestedPrims = info.nestedPrims.get(key)
      const isArr = info.arrayProps.has(key) || arrObj !== undefined || arrPrims !== undefined || primArrKind !== undefined
      scope.bindings.set(val.name, {
        kind: isArr ? 'array' : nestedPrims !== undefined ? 'object' : 'unknown',
        ...(arrObj !== undefined ? { arrayElemObjInfo: arrObj } : {}),
        ...(arrPrims !== undefined ? { arrayElemPrims: arrPrims } : {}),
        ...(primArrKind !== undefined ? { primArrayElemKind: primArrKind } : {}),
        ...(nestedPrims !== undefined ? { objInfo: emptyObjPrims(nestedPrims) } : {}),
      })
      continue
    }
    const names = new Set<string>()
    collectPatternNames(val, names)
    for (const n of names)
      scope.bindings.set(n, { kind: 'unknown' })
  }
}

function recordParam(param: ParamPattern, isMapItemParam: boolean, isMapIndexParam: boolean, types: LocalTypeMap, scope: FnParamScope): void {
  const inner = param.type === 'AssignmentPattern' ? param.left : param
  if (inner.type === 'ObjectPattern') {
    recordObjectPatternTypes(inner, inner.typeAnnotation?.typeAnnotation, types, scope)
    return
  }
  if (inner.type === 'Identifier') {
    if (isMapIndexParam) {
      scope.bindings.set(inner.name, { kind: 'number' })
      return
    }
    const ann = inner.typeAnnotation?.typeAnnotation
    const fromAnn = bindingFromAnnotation(ann, types)
    if (fromAnn !== undefined)
      scope.bindings.set(inner.name, fromAnn)
    else if (!isMapItemParam)
      scope.bindings.set(inner.name, { kind: 'unknown' })
    return
  }
  const names = new Set<string>()
  collectPatternNames(inner, names)
  for (const n of names)
    scope.bindings.set(n, { kind: 'unknown' })
}

function recordFnBinding(scope: FnParamScope, name: string, fnNode: Node, returnType: Node | null | undefined, types: LocalTypeMap, localFns: ScopedFnEntry[]): void {
  const binding: ScopedParamBinding = { kind: 'fn' }
  if (returnType != null) {
    const pk = primitiveTypeKind(returnType, types)
    if (pk !== undefined) {
      binding.fnReturn = pk
    }
    else {
      const obj = extractTypeLiteralPrimitives(returnType, types)
      if (obj !== undefined)
        binding.fnReturnObjInfo = obj
    }
  }
  setDeclBinding(scope, name, binding)
  localFns.push({ scope, name, node: fnNode })
}

function bindingFromSignalInit(
  sig: NonNullable<ReturnType<typeof isSignalCallExpr>>,
  sigArg: Node | undefined,
  targetScope: FnParamScope,
  name: string,
  state: ScanState,
): ScopedParamBinding {
  const tArgs = sig.call.typeArguments?.params
  if (tArgs?.length === 1)
    return bindingFromSignalInner(tArgs[0]!, state.types)
  if (sig.kind === 'signal' && sigArg !== undefined) {
    const pk = inferLiteralPrimKind(sigArg)
    if (pk !== undefined)
      return { kind: signalKindFromPrim(pk) }
    const ak = inferArrayLiteralElemKind(sigArg)
    if (ak !== undefined)
      return { kind: 'signal', primArrayElemKind: ak }
    state.deferredInits.push({ scope: targetScope, name, init: sig.call, isSignal: true, signalKind: 'signal' })
    return { kind: 'signal' }
  }
  state.deferredInits.push({ scope: targetScope, name, init: sig.call, isSignal: true, signalKind: sig.kind })
  return { kind: 'signal' }
}

function recordVarDeclaration(node: Extract<Node, { type: 'VariableDeclaration' }>, state: ScanState): void {
  const targetScope = findEnclosingScope(state.scopes, node, node.kind === 'var') ?? state.rootScope
  const enclosingFn = findEnclosingScope(state.scopes, node, true)
  const enclosingFnBody = enclosingFn !== undefined ? state.fnBodyMap.get(enclosingFn) : undefined

  for (const d of node.declarations) {
    const hasJsx = d.init !== null && containsJsx(d.init, state.jsxNodes)
    if (d.id.type !== 'Identifier') {
      const names = new Set<string>()
      collectPatternNames(d.id, names)
      for (const n of names) {
        setDeclBinding(targetScope, n, { kind: 'unknown', ...(hasJsx ? { hasJsx: true } : {}) })
        state.nonEmptyInitNames.add(n)
      }
      continue
    }
    const name = d.id.name
    const sig = node.kind === 'const' && d.init !== null ? isSignalCallExpr(d.init) : undefined
    const sigArg = sig?.kind === 'signal' && sig.call.arguments[0] != null && sig.call.arguments[0].type !== 'SpreadElement'
      ? unwrapTsExpr(sig.call.arguments[0])
      : undefined
    if (enclosingFnBody !== undefined && sig?.kind === 'signal' && sigArg?.type === 'ArrayExpression' && sigArg.elements.length === 0)
      state.emptyInitCandidates.push({ name, decl: d, fnBody: enclosingFnBody })
    else
      state.nonEmptyInitNames.add(name)

    const fromAnn = bindingFromAnnotation(d.id.typeAnnotation?.typeAnnotation, state.types)
    if (fromAnn !== undefined) {
      if (hasJsx) fromAnn.hasJsx = true
      setDeclBinding(targetScope, name, fromAnn)
      continue
    }
    if (node.kind !== 'const' || d.init === null) {
      setDeclBinding(targetScope, name, { kind: 'unknown', ...(hasJsx ? { hasJsx: true } : {}) })
      continue
    }
    const init = unwrapTsExpr(d.init)
    if (sig !== undefined) {
      const b = bindingFromSignalInit(sig, sigArg, targetScope, name, state)
      if (hasJsx) b.hasJsx = true
      setDeclBinding(targetScope, name, b)
      continue
    }
    if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && !init.async) {
      recordFnBinding(targetScope, name, init, init.returnType?.typeAnnotation, state.types, state.localFns)
      if (init.returnType == null && init.body != null && init.body.type !== 'BlockStatement')
        state.localArrows.push({ scope: targetScope, name, node: init.body })
      continue
    }
    if (init.type === 'ArrayExpression') {
      const elemKind = inferArrayLiteralElemKind(init)
      setDeclBinding(targetScope, name, { kind: 'array', ...(elemKind !== undefined ? { primArrayElemKind: elemKind } : {}), ...(hasJsx ? { hasJsx: true } : {}) })
      continue
    }
    setDeclBinding(targetScope, name, { kind: 'unknown', ...(hasJsx ? { hasJsx: true } : {}) })
    if (init.type === 'Identifier')
      state.aliases.push({ scope: targetScope, name, init })
    else if (init.type === 'CallExpression' && init.callee.type === 'Identifier')
      state.objCalls.push({ scope: targetScope, name, callee: init.callee, calleeName: init.callee.name })
    state.deferredInits.push({ scope: targetScope, name, init: d.init, isSignal: false })
  }
}

function applyMutations(
  mutations: readonly Extract<Node, { type: 'AssignmentExpression' }>[],
  sortedScopes: readonly FnParamScope[],
  jsxNodes: WeakSet<Node>,
  ctx: ExprContext,
  mutatedBindings: Map<FnParamScope, Set<string>>,
): void {
  const markMutated = (scope: FnParamScope, name: string): void => {
    let set = mutatedBindings.get(scope)
    if (set === undefined) {
      set = new Set()
      mutatedBindings.set(scope, set)
    }
    set.add(name)
  }

  for (const node of mutations) {
    const rhsJsx = containsJsx(node.right, jsxNodes)
    if (rhsJsx) {
      const root = rootIdentifierName(node.left)
      if (root !== undefined) {
        const s = findBindingScope(sortedScopes, node.left, root)
        const b = s?.bindings.get(root)
        if (b !== undefined)
          b.hasJsx = true
      }
    }
    if (node.left.type === 'MemberExpression' && !node.left.computed && node.left.object.type === 'Identifier' && node.left.property.type === 'Identifier') {
      const objName = node.left.object.name
      const s = findBindingScope(sortedScopes, node.left.object, objName)
      const b = s?.bindings.get(objName)
      if (b === undefined)
        continue
      if (node.left.property.name === 'value') {
        const rhsKind = exprSsrKind(node.right, ctx)
        const rhsPrim = isDefinitelyPrimitive(node.right, ctx)
        if (b.kind === 'num-signal' && rhsKind !== 'number')
          b.kind = rhsPrim ? 'prim-signal' : 'signal'
        else if (b.kind === 'str-signal' && rhsKind !== 'string' && rhsKind !== 'safe-string')
          b.kind = rhsPrim ? 'prim-signal' : 'signal'
        else if (b.kind === 'prim-signal' && !rhsPrim)
          b.kind = 'signal'
        if (!rhsPrim)
          markMutated(s!, objName)
        continue
      }
      if (b.kind === 'object')
        s!.bindings.set(objName, { kind: 'unknown', hasJsx: b.hasJsx })
      continue
    }
    const names = new Set<string>()
    collectPatternNames(node.left, names)
    for (const n of names) {
      const s = findBindingScope(sortedScopes, node.left, n)
      if (s === undefined)
        continue
      const prev = s.bindings.get(n)
      markMutated(s, n)
      s.bindings.set(n, { kind: 'unknown', ...(prev?.hasJsx || rhsJsx ? { hasJsx: true } : {}) })
    }
  }
}

function resolveDeferredInits(
  deferredInits: readonly DeferredInit[],
  mutatedBindings: ReadonlyMap<FnParamScope, ReadonlySet<string>>,
  ctx: ExprContext,
): void {
  const inferExprKind = (node: Node): 'number' | 'string' | 'safe-string' | 'primitive' | undefined => {
    const k = exprSsrKind(node, ctx)
    if (k === 'number' || k === 'string' || k === 'safe-string')
      return k
    return isDefinitelyPrimitive(node, ctx) ? 'primitive' : undefined
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const item of deferredInits) {
      if (mutatedBindings.get(item.scope)?.has(item.name))
        continue
      const cur = item.scope.bindings.get(item.name)
      if (cur === undefined)
        continue
      if (item.isSignal) {
        if (cur.kind !== 'signal')
          continue
        const call = item.init as CallExpression
        const arg = call.arguments[0]
        let expr: Node | undefined
        if (item.signalKind === 'signal' && arg !== undefined && arg.type !== 'SpreadElement')
          expr = arg
        else if (item.signalKind === 'computed' && arg !== undefined && (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') && arg.body !== null && arg.body.type !== 'BlockStatement')
          expr = arg.body
        if (expr !== undefined) {
          const k = inferExprKind(expr)
          if (k !== undefined)
            cur.kind = k === 'number' ? 'num-signal' : k === 'string' || k === 'safe-string' ? 'str-signal' : 'prim-signal'
        }
      }
      else if (cur.kind === 'unknown') {
        const k = inferExprKind(item.init)
        if (k !== undefined)
          cur.kind = k
      }
    }
  }
}

function scanProgramBindings(program: Program, jsxNodes: WeakSet<Node>, externalTypes: LocalTypeMap | undefined): ScanState {
  const types = collectLocalTypes(program, externalTypes)
  const rootScope: FnParamScope = { start: program.start, end: program.end, isFn: true, bindings: new Map() }
  seedExternalBindings(externalTypes, types, rootScope)

  const state: ScanState = {
    types,
    jsxNodes,
    rootScope,
    scopes: [rootScope],
    fnScopeMap: new Map(),
    fnBodyMap: new Map(),
    fnBodyNodes: new WeakSet(),
    mapCallbacks: new WeakSet(),
    mapItemTargets: new Map(),
    aliases: [],
    objCalls: [],
    deferredInits: [],
    localArrows: [],
    localFns: [],
    mutations: [],
    emptyInitCandidates: [],
    nonEmptyInitNames: new Set(),
  }

  walk(program, (node) => {
    const mapMatch = matchJsxMapCall(node, jsxNodes)
    if (mapMatch !== undefined) {
      state.mapCallbacks.add(mapMatch.cb)
      const target = mapTargetKey(mapMatch.target)
      const first = mapMatch.params[0]
      const paramName = first?.type === 'Identifier' && first.typeAnnotation == null ? first.name : undefined
      if (target !== undefined && paramName !== undefined)
        state.mapItemTargets.set(mapMatch.cb, { ...target, paramName })
    }
  })

  walk(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      recordVarDeclaration(node, state)
      return
    }
    if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      if (!rootScope.bindings.has(node.local.name))
        rootScope.bindings.set(node.local.name, { kind: 'unknown' })
      state.nonEmptyInitNames.add(node.local.name)
      return
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      if (node.id != null) {
        const enc = findEnclosingScope(state.scopes, node, node.type === 'FunctionDeclaration') ?? rootScope
        if (node.type === 'FunctionDeclaration' && !node.async)
          recordFnBinding(enc, node.id.name, node, node.returnType?.typeAnnotation, state.types, state.localFns)
        else
          setDeclBinding(enc, node.id.name, { kind: 'unknown' })
        state.nonEmptyInitNames.add(node.id.name)
      }
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const scope: FnParamScope = { start: node.start, end: node.end, isFn: true, bindings: new Map() }
      state.fnScopeMap.set(node, scope)
      if (node.body !== null) {
        state.fnBodyMap.set(scope, node.body)
        if (node.body.type === 'BlockStatement')
          state.fnBodyNodes.add(node.body)
      }
      state.scopes.push(scope)
      const isMapCb = state.mapCallbacks.has(node)
      const isMapItemCb = state.mapItemTargets.has(node)
      for (let i = 0; i < node.params.length; i++)
        recordParam(node.params[i]!, isMapItemCb && i === 0, isMapCb && i === 1, state.types, scope)
      return
    }
    if ((node.type === 'BlockStatement' && !state.fnBodyNodes.has(node)) || node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      state.scopes.push({ start: node.start, end: node.end, isFn: false, bindings: new Map() })
      return
    }
    if (node.type === 'CatchClause') {
      const scope: FnParamScope = { start: node.start, end: node.end, isFn: false, bindings: new Map() }
      if (node.param != null) {
        const names = new Set<string>()
        collectPatternNames(node.param, names)
        for (const n of names) {
          scope.bindings.set(n, { kind: 'unknown' })
          state.nonEmptyInitNames.add(n)
        }
      }
      state.scopes.push(scope)
      return
    }
    if (node.type === 'AssignmentExpression')
      state.mutations.push(node)
  })
  return state
}

function collectAlwaysPrimitiveNames(scopes: readonly FnParamScope[]): Set<string> {
  const prims = new Set<string>()
  const nonPrims = new Set<string>()
  for (const s of scopes) {
    for (const [name, b] of s.bindings) {
      if (b.kind === 'primitive' || b.kind === 'number' || b.kind === 'string' || b.kind === 'safe-string')
        prims.add(name)
      else
        nonPrims.add(name)
    }
  }
  for (const name of nonPrims)
    prims.delete(name)
  return prims
}

export function createExprContext(program: Program, jsxNodes: WeakSet<Node>, externalTypes?: LocalTypeMap): ExprContext {
  const state = scanProgramBindings(program, jsxNodes, externalTypes)
  const sortedScopes = state.scopes.slice().sort((a, b) => (a.end - a.start) - (b.end - b.start))

  propagateScopedBindings(state.aliases, state.objCalls, state.mapItemTargets, state.fnScopeMap, sortedScopes)

  const emptyInitSignals = new Set<string>()
  for (const cand of state.emptyInitCandidates) {
    if (!state.nonEmptyInitNames.has(cand.name) && isEmptySignalSyncSafe(cand.name, cand.decl, cand.fnBody))
      emptyInitSignals.add(cand.name)
  }

  const ctx: ExprContext = {
    primitiveVars: new Set(),
    emptyInitSignals,
    fnScopes: sortedScopes,
  }

  const mutatedBindings = new Map<FnParamScope, Set<string>>()
  applyMutations(state.mutations, sortedScopes, jsxNodes, ctx, mutatedBindings)
  resolveDeferredInits(state.deferredInits, mutatedBindings, ctx)
  applyMutations(state.mutations, sortedScopes, jsxNodes, ctx, mutatedBindings)

  for (const { scope, name, node } of state.localArrows) {
    const b = scope.bindings.get(name)
    if (b?.kind === 'fn' && b.fnReturn === undefined && !containsJsx(node, jsxNodes)) {
      const k = exprSsrKind(node, ctx)
      if (k !== 'unknown')
        b.fnReturn = k
      else if (isDefinitelyPrimitive(node, ctx))
        b.fnReturn = 'primitive'
    }
  }
  for (const { scope, name, node } of state.localFns) {
    const b = scope.bindings.get(name)
    if (b?.kind === 'fn' && isSafeStringFunction(node, state.types, ctx))
      b.fnReturn = 'safe-string'
  }

  return {
    primitiveVars: collectAlwaysPrimitiveNames(sortedScopes),
    emptyInitSignals,
    fnScopes: sortedScopes,
  }
}

function isPrimitiveMemberExpr(cur: Extract<Node, { type: 'MemberExpression' }>, ctx?: ExprContext): boolean {
  if (cur.computed || cur.property.type !== 'Identifier')
    return false
  const prop = cur.property.name
  if (PRIMITIVE_PROPS.has(prop))
    return true
  if (prop === 'children')
    return false
  if (prop === 'value') {
    if (cur.object.type !== 'Identifier')
      return false
    const b = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
    return b !== undefined && (b.kind === 'prim-signal' || b.kind === 'num-signal' || b.kind === 'str-signal')
  }
  const root = rootIdentifierName(cur.object)
  if (root !== undefined && lookupFnScope(ctx?.fnScopes, cur, root)?.hasJsx === true)
    return false
  if (cur.object.type !== 'Identifier')
    return false
  return lookupFnScope(ctx?.fnScopes, cur, cur.object.name)?.objInfo?.prims.has(prop) === true
}

export function isDefinitelyPrimitive(node: Node, ctx?: ExprContext): boolean {
  if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression' || node.type === 'TSTypeAssertion')
    return isPrimitiveTypeNode(node.typeAnnotation) || isDefinitelyPrimitive(node.expression, ctx)
  const cur = unwrapTsExpr(node)
  switch (cur.type) {
    case 'Literal':
    case 'TemplateLiteral':
    case 'BinaryExpression':
    case 'UnaryExpression':
    case 'UpdateExpression':
      return true
    case 'Identifier': {
      if (PRIMITIVE_IDENTIFIERS.has(cur.name))
        return true
      const b = lookupFnScope(ctx?.fnScopes, cur, cur.name)
      return b !== undefined && (b.kind === 'primitive' || b.kind === 'number' || b.kind === 'string' || b.kind === 'safe-string')
    }
    case 'CallExpression': {
      if (isKnownPrimitiveCall(cur))
        return true
      if (cur.callee.type !== 'Identifier')
        return false
      const b = lookupFnScope(ctx?.fnScopes, cur.callee, cur.callee.name)
      return b?.kind === 'fn' && (b.fnReturn === 'primitive' || b.fnReturn === 'number' || b.fnReturn === 'string' || b.fnReturn === 'safe-string')
    }
    case 'LogicalExpression':
      return cur.operator === '&&' ? isDefinitelyPrimitive(cur.right, ctx) : isDefinitelyPrimitive(cur.left, ctx) && isDefinitelyPrimitive(cur.right, ctx)
    case 'ConditionalExpression':
      return isDefinitelyPrimitive(cur.consequent, ctx) && isDefinitelyPrimitive(cur.alternate, ctx)
    case 'SequenceExpression':
      return cur.expressions.length > 0 && isDefinitelyPrimitive(cur.expressions[cur.expressions.length - 1]!, ctx)
    case 'ChainExpression':
      return isDefinitelyPrimitive(cur.expression, ctx)
    case 'MemberExpression':
      return isPrimitiveMemberExpr(cur, ctx)
    default:
      return false
  }
}

/** Shared SSR/DOM check for whether a dynamic expression slot may produce DOM nodes/fragments (requiring balanced `<!--k[-->...<!--k]-->` markers). */
export function isNodeCapableExpr(expr: Expression, jsxNodes?: WeakSet<Node>, exprContext?: ExprContext): boolean {
  if (containsJsx(expr, jsxNodes))
    return true
  return !isDefinitelyPrimitive(expr, exprContext)
}

const exprContextCache = new WeakMap<Program, ExprContext>()
const externalExprContextCache = new WeakMap<Program, WeakMap<LocalTypeMap, ExprContext>>()

/** Lazily computes and caches `ExprContext` on `analysis` (and by `program` + `externalTypes`) so SSR and DOM compilation never build it twice. */
export function getExprContext(
  analysis: { program: Program, jsxNodes: WeakSet<Node>, exprContext?: ExprContext | undefined },
  externalTypes?: LocalTypeMap,
): ExprContext {
  if (externalTypes !== undefined && externalTypes.size > 0) {
    let byExt = externalExprContextCache.get(analysis.program)
    if (byExt === undefined) {
      byExt = new WeakMap()
      externalExprContextCache.set(analysis.program, byExt)
    }
    let ctx = byExt.get(externalTypes)
    if (ctx === undefined) {
      ctx = createExprContext(analysis.program, analysis.jsxNodes, externalTypes)
      byExt.set(externalTypes, ctx)
    }
    return ctx
  }
  if (analysis.exprContext !== undefined)
    return analysis.exprContext
  let ctx = exprContextCache.get(analysis.program)
  if (ctx === undefined) {
    ctx = createExprContext(analysis.program, analysis.jsxNodes)
    exprContextCache.set(analysis.program, ctx)
  }
  analysis.exprContext = ctx
  return ctx
}
