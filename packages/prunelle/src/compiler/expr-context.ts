// File-level primitive/JSX expression analysis shared identically by SSR and DOM compilers for `setText` vs `insert` slot planning.

import type { CallExpression, Expression, Node, ObjectPattern, ParamPattern, Program } from 'oxc-parser'
import type { FnParamScope, LocalTypeMap, ObjectTypePrimitives } from './expr-types'
import { walk } from './ast'
import { applyExternalValueTypes, createSsrTypeMaps, isSafeStringFunction, propagateAliasesAndMaps, recordConstSsrInfo, recordFnReturnKind, recordObjTypeProps } from './expr-ssr-kinds'
import { collectLocalTypes, emptyObjPrims, extractArrayElementPrimitives, extractTypeLiteralPrimitives, findEnclosingScope, isEmptySignalSyncSafe, isKnownPrimitiveCall, isPrimitiveSignalTypeNode, isPrimitiveTypeNode, isSignalCallExpr, lookupFnScope, markAmbiguousPropObject, memberPropKey, PRIMITIVE_IDENTIFIERS, PRIMITIVE_PROPS, primitiveTypeKind, registerTypedParamKeys, rootIdentifierName, shadowNamesInScope, unwrapArrayElementType, unwrapSignalTypeArg } from './expr-types'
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
  numberVars: ReadonlySet<string>
  stringVars: ReadonlySet<string>
  primitiveSignals: ReadonlySet<string>
  numberSignals: ReadonlySet<string>
  stringSignals: ReadonlySet<string>
  knownSignals: ReadonlySet<string>
  emptyInitSignals: ReadonlySet<string>
  propsParams: ReadonlySet<string>
  primitivePropKeys: ReadonlyMap<string, ReadonlySet<string>>
  numberPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  stringPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  arrayVars: ReadonlySet<string>
  arrayPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  primitiveReturnFns: ReadonlySet<string>
  numberReturnFns: ReadonlySet<string>
  stringReturnFns: ReadonlySet<string>
  safeStringReturnFns: ReadonlySet<string>
  jsxVars: ReadonlySet<string>
  fnScopes: readonly FnParamScope[]
}

function resolveDeferredInits(
  deferredInits: readonly { name: string, init: Node, isSignal: boolean, signalKind?: 'signal' | 'computed' }[],
  primCandidates: Set<string>,
  sigCandidates: Set<string>,
  nonPrimNames: ReadonlySet<string>,
  nonSigNames: ReadonlySet<string>,
  ctx: ExprContext,
): void {
  for (let pass = 0; pass < 2; pass++) {
    for (const item of deferredInits) {
      if (item.isSignal) {
        if (nonSigNames.has(item.name))
          continue
        const call = item.init as CallExpression
        const arg = call.arguments[0]
        if (item.signalKind === 'signal' && arg !== undefined && arg.type !== 'SpreadElement' && isDefinitelyPrimitive(arg, ctx)) {
          sigCandidates.add(item.name)
        }
        else if (item.signalKind === 'computed' && arg !== undefined && (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression')) {
          if (arg.body !== null && arg.body.type !== 'BlockStatement' && isDefinitelyPrimitive(arg.body, ctx))
            sigCandidates.add(item.name)
        }
      }
      else if (!nonPrimNames.has(item.name) && isDefinitelyPrimitive(item.init, ctx)) {
        primCandidates.add(item.name)
      }
    }
  }
}

interface ParamTypeState {
  types: LocalTypeMap
  primCandidates: Set<string>
  nonPrimNames: Set<string>
  sigCandidates: Set<string>
  nonSigNames: Set<string>
  anySigCandidates: Set<string>
  nonAnySigNames: Set<string>
  propsParams: Set<string>
  primitivePropKeys: Map<string, Set<string>>
  ambiguousPropObjects: Set<string>
  arrayElemPrimKeys: Map<string, Set<string>>
  ambiguousArrayObjects: Set<string>
  emptyInitCandidates: { name: string, decl: Node, fnBody: Node }[]
  nonEmptyInitNames: Set<string>
  markNonPrim: (pat: Node | null | undefined) => void
  markNonAnySig: (pat: Node | null | undefined) => void
}

function shadowPatternInScope(pat: Node | null | undefined, scope: FnParamScope | undefined): void {
  if (pat == null || scope === undefined)
    return
  const names = new Set<string>()
  collectPatternNames(pat, names)
  shadowNamesInScope(names, scope)
}

function markPatternUnknownObjects(pat: Node | null | undefined, state: ParamTypeState): void {
  if (pat === null || pat === undefined)
    return
  const names = new Set<string>()
  collectPatternNames(pat, names)
  for (const name of names) {
    markAmbiguousPropObject(name, state.primitivePropKeys, state.ambiguousPropObjects)
    markAmbiguousPropObject(name, state.arrayElemPrimKeys, state.ambiguousArrayObjects)
  }
}

function recordObjectPatternTypes(pat: ObjectPattern, typeNode: Node | null | undefined, state: ParamTypeState, scope: FnParamScope): void {
  const info = extractTypeLiteralPrimitives(typeNode, state.types)
  for (const prop of pat.properties) {
    if (prop.type === 'RestElement') {
      state.markNonPrim(prop.argument)
      state.markNonAnySig(prop.argument)
      markPatternUnknownObjects(prop.argument, state)
      shadowPatternInScope(prop.argument, scope)
      continue
    }
    const key = !prop.computed ? memberPropKey(prop.key) : undefined
    const val = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (val.type === 'Identifier' && key !== undefined && info !== undefined) {
      if (info.prims.has(key)) {
        const k = info.numPrims.has(key) ? 'number' : info.strPrims.has(key) ? 'string' : 'primitive'
        scope.bindings.set(val.name, { kind: k })
        state.primCandidates.add(val.name)
        state.nonSigNames.add(val.name)
        state.nonAnySigNames.add(val.name)
        markPatternUnknownObjects(val, state)
        continue
      }
      if (info.primSignals.has(key)) {
        scope.bindings.set(val.name, { kind: 'prim-signal' })
        state.sigCandidates.add(val.name)
        state.anySigCandidates.add(val.name)
        state.nonPrimNames.add(val.name)
        markPatternUnknownObjects(val, state)
        continue
      }
      const arrObj = info.arrayElemObjInfo.get(key)
      const arrPrims = info.arrayElemPrims.get(key)
      const primArrKind = info.primArrayElemKinds.get(key)
      const nestedPrims = info.nestedPrims.get(key)
      scope.bindings.set(val.name, {
        kind: arrObj !== undefined || arrPrims !== undefined || primArrKind !== undefined || nestedPrims !== undefined ? 'object' : 'unknown',
        ...(arrObj !== undefined ? { arrayElemObjInfo: arrObj } : {}),
        ...(arrPrims !== undefined ? { arrayElemPrims: arrPrims } : {}),
        ...(primArrKind !== undefined ? { primArrayElemKind: primArrKind } : {}),
        ...(nestedPrims !== undefined ? { objInfo: emptyObjPrims(nestedPrims) } : {}),
      })
      registerTypedParamKeys(val.name, arrPrims, state.arrayElemPrimKeys, state.ambiguousArrayObjects)
      registerTypedParamKeys(val.name, nestedPrims, state.primitivePropKeys, state.ambiguousPropObjects)
      state.markNonPrim(val)
      state.markNonAnySig(val)
      continue
    }
    state.markNonPrim(val)
    state.markNonAnySig(val)
    markPatternUnknownObjects(val, state)
    const names = new Set<string>()
    collectPatternNames(val, names)
    for (const n of names)
      scope.bindings.set(n, { kind: 'unknown' })
  }
}

function recordParam(param: ParamPattern, isComponentFirstParam: boolean, isMapItemParam: boolean, isMapIndexParam: boolean, state: ParamTypeState, scope: FnParamScope): void {
  const inner = param.type === 'AssignmentPattern' ? param.left : param
  if (inner.type === 'ObjectPattern') {
    recordObjectPatternTypes(inner, inner.typeAnnotation?.typeAnnotation, state, scope)
    return
  }
  if (inner.type === 'Identifier') {
    const ann = inner.typeAnnotation?.typeAnnotation
    const pk = isMapIndexParam ? 'number' : primitiveTypeKind(ann, state.types)
    if (pk !== undefined) {
      scope.bindings.set(inner.name, { kind: pk })
      state.primCandidates.add(inner.name)
      state.nonSigNames.add(inner.name)
      state.nonAnySigNames.add(inner.name)
      markPatternUnknownObjects(inner, state)
      return
    }
    if (isPrimitiveSignalTypeNode(ann, state.types)) {
      scope.bindings.set(inner.name, { kind: 'prim-signal' })
      state.sigCandidates.add(inner.name)
      state.anySigCandidates.add(inner.name)
      state.nonPrimNames.add(inner.name)
      markPatternUnknownObjects(inner, state)
      return
    }
    if (isComponentFirstParam)
      state.propsParams.add(inner.name)
    const info = extractTypeLiteralPrimitives(ann, state.types)
    const arr = unwrapArrayElementType(ann, state.types)
    const arrElemKind = arr !== undefined ? primitiveTypeKind(arr.elem, state.types, arr.seen) : undefined
    const arrElemObj = arr !== undefined && arrElemKind === undefined ? extractTypeLiteralPrimitives(arr.elem, state.types, arr.seen) : undefined
    if (info !== undefined) {
      scope.bindings.set(inner.name, { kind: 'object', objInfo: info })
    }
    else if (arr !== undefined) {
      scope.bindings.set(inner.name, { kind: 'object', primArrayElemKind: arrElemKind, arrayElemObjInfo: arrElemObj, arrayElemPrims: arrElemObj?.prims })
    }
    else if (!isMapItemParam) {
      scope.bindings.set(inner.name, { kind: 'unknown' })
    }
    if (info !== undefined || !isMapItemParam)
      registerTypedParamKeys(inner.name, info?.prims, state.primitivePropKeys, state.ambiguousPropObjects)
    registerTypedParamKeys(inner.name, extractArrayElementPrimitives(ann, state.types), state.arrayElemPrimKeys, state.ambiguousArrayObjects)
    state.markNonPrim(inner)
    if (unwrapSignalTypeArg(ann, state.types) === undefined)
      state.markNonAnySig(inner)
    else
      state.anySigCandidates.add(inner.name)
    return
  }
  state.markNonPrim(inner)
  state.markNonAnySig(inner)
  markPatternUnknownObjects(inner, state)
  const names = new Set<string>()
  collectPatternNames(inner, names)
  for (const n of names)
    scope.bindings.set(n, { kind: 'unknown' })
}

type DeferredInit = { name: string, init: Node, isSignal: boolean, signalKind?: 'signal' | 'computed' }

function recordVarDeclaration(
  node: Extract<Node, { type: 'VariableDeclaration' }>,
  state: ParamTypeState,
  jsxNodes: WeakSet<Node>,
  jsxVars: Set<string>,
  deferredInits: DeferredInit[],
  enclosingFnBody: Node | undefined,
): void {
  for (const d of node.declarations) {
    if (d.init !== null && containsJsx(d.init, jsxNodes))
      collectPatternNames(d.id, jsxVars)
    if (d.id.type !== 'Identifier') {
      markPatternUnknownObjects(d.id, state)
      state.markNonPrim(d.id)
      state.markNonAnySig(d.id)
      continue
    }
    const name = d.id.name
    const ann = d.id.typeAnnotation?.typeAnnotation
    const unwrappedInit = d.init !== null ? unwrapTsExpr(d.init) : null
    if (!(node.kind === 'const' && unwrappedInit !== null && unwrappedInit.type === 'CallExpression' && unwrappedInit.callee.type === 'Identifier'))
      markAmbiguousPropObject(name, state.primitivePropKeys, state.ambiguousPropObjects)
    const sig = node.kind === 'const' && d.init !== null ? isSignalCallExpr(d.init) : undefined
    const tArgs = sig?.call.typeArguments?.params
    const sigAnn = unwrapSignalTypeArg(ann, state.types)
    const arrNode = sigAnn !== undefined ? sigAnn.node : ann ?? (tArgs?.length === 1 ? tArgs[0] : undefined)
    registerTypedParamKeys(name, extractArrayElementPrimitives(arrNode, state.types, sigAnn?.seen), state.arrayElemPrimKeys, state.ambiguousArrayObjects)
    if (sig !== undefined || sigAnn !== undefined)
      state.anySigCandidates.add(name)
    else
      state.nonAnySigNames.add(name)
    const sigArg = sig?.kind === 'signal' && sig.call.arguments[0] != null && sig.call.arguments[0].type !== 'SpreadElement' ? unwrapTsExpr(sig.call.arguments[0]) : undefined
    if (enclosingFnBody !== undefined && sig?.kind === 'signal' && sigArg?.type === 'ArrayExpression' && sigArg.elements.length === 0)
      state.emptyInitCandidates.push({ name, decl: d, fnBody: enclosingFnBody })
    else
      state.nonEmptyInitNames.add(name)
    if (isPrimitiveTypeNode(ann, state.types)) {
      state.primCandidates.add(name)
      state.nonSigNames.add(name)
    }
    else if (sigAnn !== undefined && isPrimitiveTypeNode(sigAnn.node, state.types, sigAnn.seen)) {
      state.sigCandidates.add(name)
      state.nonPrimNames.add(name)
    }
    else if (node.kind === 'const' && d.init !== null) {
      if (sig !== undefined) {
        state.nonPrimNames.add(name)
        if (ann === undefined && (tArgs === undefined || tArgs.length === 0))
          deferredInits.push({ name, init: sig.call, isSignal: true, signalKind: sig.kind })
        else if (ann === undefined && tArgs?.length === 1 && isPrimitiveTypeNode(tArgs[0], state.types))
          state.sigCandidates.add(name)
        else
          state.nonSigNames.add(name)
      }
      else {
        deferredInits.push({ name, init: d.init, isSignal: false })
        state.nonSigNames.add(name)
      }
    }
    else {
      state.markNonPrim(d.id)
    }
  }
}

/**
 * File-level static primitive/JSX binding analysis shared identically by SSR and DOM compilers
 * so `planChildSlots` chooses matching `setText` vs `insert` slots and markers on both targets.
 */
function recordAssignment(
  node: Extract<Node, { type: 'AssignmentExpression' }>,
  jsxNodes: WeakSet<Node>,
  jsxVars: Set<string>,
  nonPrimNames: Set<string>,
  nonSigNames: Set<string>,
  nonAnySigNames: Set<string>,
  extra: ReturnType<typeof createSsrTypeMaps>,
  fnScopes: readonly FnParamScope[],
): void {
  if (containsJsx(node.right, jsxNodes)) {
    const targetRoot = rootIdentifierName(node.left)
    if (targetRoot !== undefined)
      jsxVars.add(targetRoot)
  }
  if (node.left.type === 'MemberExpression' && !node.left.computed && node.left.object.type === 'Identifier' && node.left.property.type === 'Identifier') {
    if (node.left.property.name === 'value') {
      if (!isDefinitelyPrimitive(node.right, undefined)) {
        nonSigNames.add(node.left.object.name)
        extra.numberSignals.delete(node.left.object.name)
        extra.stringSignals.delete(node.left.object.name)
      }
      return
    }
    const objScope = findEnclosingScope(fnScopes, node)
    const objBind = objScope?.bindings.get(node.left.object.name)
    if (objBind !== undefined && objBind.kind === 'object')
      objScope!.bindings.set(node.left.object.name, { kind: 'unknown' })
    return
  }
  const names = new Set<string>()
  collectPatternNames(node.left, names)
  for (const n of names) {
    if (!isDefinitelyPrimitive(node.right, undefined))
      nonPrimNames.add(n)
    nonSigNames.add(n)
    nonAnySigNames.add(n)
    extra.numberVars.delete(n)
    extra.stringVars.delete(n)
    extra.arrayVars.delete(n)
    for (let i = fnScopes.length - 1; i >= 0; i--) {
      const s = fnScopes[i]!
      if (s.start <= node.start && node.end <= s.end && s.bindings.has(n)) {
        s.bindings.set(n, { kind: 'unknown' })
        break
      }
    }
  }
}

function scanProgramBindings(
  program: Program,
  jsxNodes: WeakSet<Node>,
  externalTypes: LocalTypeMap | undefined,
  paramState: ParamTypeState,
  extra: ReturnType<typeof createSsrTypeMaps>,
  jsxVars: Set<string>,
  deferredInits: DeferredInit[],
) {
  const mapCallbacks = new WeakSet<Node>()
  const mapItemTargets = new Map<Node, { targetName: string, propName?: string, paramName: string }>()
  const localAliases = new Map<string, string>()
  const localArrowBodies = new Map<string, Node>()
  const localFnNodes = new Map<string, Node>()
  const fnScopeMap = new Map<Node, FnParamScope>()
  const fnBodyMap = new Map<FnParamScope, Node>()
  const fnScopes: FnParamScope[] = []
  walk(program, (node) => {
    const mapMatch = matchJsxMapCall(node, jsxNodes)
    if (mapMatch !== undefined) {
      mapCallbacks.add(mapMatch.cb)
      const target = mapTargetKey(mapMatch.target)
      const first = mapMatch.params[0]
      const paramName = first?.type === 'Identifier' && first.typeAnnotation == null ? first.name : undefined
      if (target !== undefined && paramName !== undefined)
        mapItemTargets.set(mapMatch.cb, { ...target, paramName })
    }
  })
  walk(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      const enc = findEnclosingScope(fnScopes, node)
      recordVarDeclaration(node, paramState, jsxNodes, jsxVars, deferredInits, enc !== undefined ? fnBodyMap.get(enc) : undefined)
      recordConstSsrInfo(node, paramState.types, extra, localAliases, localArrowBodies, localFnNodes)
      for (const d of node.declarations) shadowPatternInScope(d.id, enc)
      return
    }
    if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      if (externalTypes?.has(`val:${node.local.name}`) !== true) {
        paramState.markNonPrim(node.local)
        paramState.markNonAnySig(node.local)
        markPatternUnknownObjects(node.local, paramState)
      }
      return
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      shadowPatternInScope(node.id, findEnclosingScope(fnScopes, node))
      paramState.markNonPrim(node.id)
      paramState.markNonAnySig(node.id)
      markPatternUnknownObjects(node.id, paramState)
      if (node.type === 'FunctionDeclaration' && node.id != null && !node.async) {
        localFnNodes.set(node.id.name, node)
        if (node.returnType != null) {
          const pk = primitiveTypeKind(node.returnType.typeAnnotation, paramState.types)
          if (pk !== undefined) recordFnReturnKind(node.id.name, pk, extra)
          else {
            const obj = extractTypeLiteralPrimitives(node.returnType.typeAnnotation, paramState.types)
            if (obj !== undefined) extra.fnReturnObjInfo.set(node.id.name, obj)
          }
        }
      }
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const scope: FnParamScope = { start: node.start, end: node.end, bindings: new Map() }
      fnScopeMap.set(node, scope)
      if (node.body !== null) fnBodyMap.set(scope, node.body)
      fnScopes.push(scope)
      const isMapCb = mapCallbacks.has(node)
      const isMapItemCb = mapItemTargets.has(node)
      const isComponent = !isMapCb && node.body !== null && containsJsx(node.body, jsxNodes)
      for (let i = 0; i < node.params.length; i++)
        recordParam(node.params[i]!, isComponent && i === 0, isMapItemCb && i === 0, isMapCb && i === 1, paramState, scope)
      return
    }
    if (node.type === 'CatchClause') {
      shadowPatternInScope(node.param, findEnclosingScope(fnScopes, node))
      paramState.markNonPrim(node.param)
      paramState.markNonAnySig(node.param)
      markPatternUnknownObjects(node.param, paramState)
      return
    }
    if (node.type === 'AssignmentExpression')
      recordAssignment(node, jsxNodes, jsxVars, paramState.nonPrimNames, paramState.nonSigNames, paramState.nonAnySigNames, extra, fnScopes)
  })
  return { mapItemTargets, localAliases, localArrowBodies, localFnNodes, fnScopeMap, sortedScopes: fnScopes.slice().sort((a, b) => (a.end - a.start) - (b.end - b.start)) }
}

export function createExprContext(program: Program, jsxNodes: WeakSet<Node>, externalTypes?: LocalTypeMap): ExprContext {
  const primCandidates = new Set<string>()
  const nonPrimNames = new Set<string>()
  const sigCandidates = new Set<string>()
  const nonSigNames = new Set<string>()
  const anySigCandidates = new Set<string>()
  const nonAnySigNames = new Set<string>()
  const propsParams = new Set<string>()
  const primitivePropKeys = new Map<string, Set<string>>()
  const ambiguousPropObjects = new Set<string>()
  const arrayElemPrimKeys = new Map<string, Set<string>>()
  const ambiguousArrayObjects = new Set<string>()
  const emptyInitCandidates: { name: string, decl: Node, fnBody: Node }[] = []
  const nonEmptyInitNames = new Set<string>()
  const jsxVars = new Set<string>()
  const deferredInits: DeferredInit[] = []
  const extra = createSsrTypeMaps()
  const markNonPrim = (pat: Node | null | undefined): void => {
    if (pat != null) { collectPatternNames(pat, nonPrimNames); collectPatternNames(pat, nonSigNames) }
  }
  const markNonAnySig = (pat: Node | null | undefined): void => {
    if (pat != null) collectPatternNames(pat, nonAnySigNames)
  }
  const paramState: ParamTypeState = {
    types: collectLocalTypes(program, externalTypes), primCandidates, nonPrimNames, sigCandidates, nonSigNames,
    anySigCandidates, nonAnySigNames, propsParams, primitivePropKeys, ambiguousPropObjects, arrayElemPrimKeys,
    ambiguousArrayObjects, emptyInitCandidates, nonEmptyInitNames, markNonPrim, markNonAnySig,
  }
  const registerObj = (name: string, info: ObjectTypePrimitives): void => {
    registerTypedParamKeys(name, info.prims, primitivePropKeys, ambiguousPropObjects)
    recordObjTypeProps(name, info, ambiguousPropObjects, extra)
  }
  applyExternalValueTypes(
    externalTypes, paramState.types, extra,
    n => primCandidates.add(n), (n) => { sigCandidates.add(n); nonPrimNames.add(n) }, n => anySigCandidates.add(n),
    (n, prims) => registerTypedParamKeys(n, prims, arrayElemPrimKeys, ambiguousArrayObjects), registerObj,
  )
  const { mapItemTargets, localAliases, localArrowBodies, localFnNodes, fnScopeMap, sortedScopes } = scanProgramBindings(program, jsxNodes, externalTypes, paramState, extra, jsxVars, deferredInits)
  propagateAliasesAndMaps(
    localAliases, mapItemTargets, fnScopeMap, sortedScopes, extra, nonPrimNames, primCandidates, arrayElemPrimKeys, ambiguousArrayObjects,
    (n, prims) => registerTypedParamKeys(n, prims, arrayElemPrimKeys, ambiguousArrayObjects), registerObj,
    (n, prims) => registerTypedParamKeys(n, prims, primitivePropKeys, ambiguousPropObjects),
  )
  const emptyInitSignals = new Set<string>()
  for (const cand of emptyInitCandidates) {
    if (!nonEmptyInitNames.has(cand.name) && isEmptySignalSyncSafe(cand.name, cand.decl, cand.fnBody))
      emptyInitSignals.add(cand.name)
  }
  const pruneNonPrim = (): void => {
    for (const n of nonPrimNames) { primCandidates.delete(n); extra.numberVars.delete(n); extra.stringVars.delete(n) }
    for (const n of nonSigNames) { sigCandidates.delete(n); extra.numberSignals.delete(n); extra.stringSignals.delete(n) }
    for (const n of nonAnySigNames) anySigCandidates.delete(n)
  }
  pruneNonPrim()
  const ctx: ExprContext = {
    primitiveVars: primCandidates, numberVars: extra.numberVars, stringVars: extra.stringVars,
    primitiveSignals: sigCandidates, numberSignals: extra.numberSignals, stringSignals: extra.stringSignals,
    knownSignals: anySigCandidates, emptyInitSignals, propsParams, primitivePropKeys,
    numberPropKeys: extra.numberPropKeys, stringPropKeys: extra.stringPropKeys,
    arrayVars: extra.arrayVars, arrayPropKeys: extra.arrayPropKeys,
    primitiveReturnFns: extra.primitiveReturnFns, numberReturnFns: extra.numberReturnFns,
    stringReturnFns: extra.stringReturnFns, safeStringReturnFns: extra.safeStringReturnFns,
    jsxVars, fnScopes: sortedScopes,
  }
  resolveDeferredInits(deferredInits, primCandidates, sigCandidates, nonPrimNames, nonSigNames, ctx)
  for (const [fnName, body] of localArrowBodies) {
    if (!extra.nonPrimFns.has(fnName) && !containsJsx(body, jsxNodes) && isDefinitelyPrimitive(body, ctx))
      extra.primitiveReturnFns.add(fnName)
  }
  for (const [fnName, fnNode] of localFnNodes) {
    if (!extra.nonPrimFns.has(fnName) && isSafeStringFunction(fnNode, paramState.types, ctx)) {
      extra.safeStringReturnFns.add(fnName)
      extra.stringReturnFns.add(fnName)
      extra.primitiveReturnFns.add(fnName)
    }
  }
  pruneNonPrim()
  return ctx
}

export function isDefinitelyPrimitive(node: Node, ctx?: ExprContext): boolean {
  if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression' || node.type === 'TSTypeAssertion') {
    if (isPrimitiveTypeNode(node.typeAnnotation))
      return true
    return isDefinitelyPrimitive(node.expression, ctx)
  }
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
      const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.name)
      if (scoped !== undefined)
        return scoped.kind === 'primitive' || scoped.kind === 'number' || scoped.kind === 'string'
      return ctx?.primitiveVars.has(cur.name) === true
    }
    case 'CallExpression':
      return isKnownPrimitiveCall(cur) || (cur.callee.type === 'Identifier' && ctx?.primitiveReturnFns.has(cur.callee.name) === true)
    case 'LogicalExpression':
      if (cur.operator === '&&')
        return isDefinitelyPrimitive(cur.right, ctx)
      return isDefinitelyPrimitive(cur.left, ctx) && isDefinitelyPrimitive(cur.right, ctx)
    case 'ConditionalExpression':
      return isDefinitelyPrimitive(cur.consequent, ctx) && isDefinitelyPrimitive(cur.alternate, ctx)
    case 'SequenceExpression':
      return cur.expressions.length > 0 && isDefinitelyPrimitive(cur.expressions[cur.expressions.length - 1]!, ctx)
    case 'ChainExpression':
      return isDefinitelyPrimitive(cur.expression, ctx)
    case 'MemberExpression': {
      if (!cur.computed && cur.property.type === 'Identifier') {
        const prop = cur.property.name
        if (PRIMITIVE_PROPS.has(prop))
          return true
        if (prop === 'children')
          return false
        if (prop === 'value') {
          if (cur.object.type !== 'Identifier')
            return false
          const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
          if (scoped !== undefined)
            return scoped.kind === 'prim-signal'
          return ctx?.primitiveSignals.has(cur.object.name) === true
        }
        const root = rootIdentifierName(cur.object)
        if (root !== undefined && ctx?.jsxVars.has(root) === true)
          return false
        if (cur.object.type === 'Identifier') {
          const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
          if (scoped !== undefined)
            return scoped.objInfo?.prims.has(prop) === true
          return ctx?.primitivePropKeys.get(cur.object.name)?.has(prop) === true
        }
        return false
      }
      return false
    }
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
