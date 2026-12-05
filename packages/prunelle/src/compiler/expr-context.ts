// File-level primitive/JSX expression analysis shared identically by SSR and DOM compilers for `setText` vs `insert` slot planning.

import type { CallExpression, Expression, Node, ObjectPattern, ParamPattern, Program } from 'oxc-parser'
import type { LocalTypeMap, ObjectTypePrimitives } from './expr-types'
import { walk } from './ast'
import { applyExternalValueTypes, createSsrTypeMaps, propagateAliasesAndMaps, recordConstSsrInfo, recordFnReturnKind, recordObjTypeProps } from './expr-ssr-kinds'
import { collectLocalTypes, extractArrayElementPrimitives, extractTypeLiteralPrimitives, isPrimitiveSignalTypeNode, isPrimitiveTypeNode, memberPropKey, primitiveTypeKind, unwrapSignalTypeArg } from './expr-types'
import { collectPatternNames, containsJsx, unwrapTsExpr } from './shared'
import { matchJsxMapCall } from './slots'

export { exprSsrKind, isDefinitelyArray } from './expr-ssr-kinds'
export { collectLocalTypes } from './expr-types'
export type { LocalTypeDef, LocalTypeMap } from './expr-types'

const PRIMITIVE_GLOBALS = new Set(['String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent'])
const PRIMITIVE_METHODS = new Set(['toString', 'toFixed', 'toPrecision', 'toExponential', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'toISOString', 'toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd', 'join', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'substring', 'substr', 'charAt', 'charCodeAt', 'codePointAt', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds'])
const PRIMITIVE_PROPS = new Set(['length', 'size', 'byteLength'])
const PRIMITIVE_IDENTIFIERS = new Set(['undefined', 'NaN', 'Infinity'])

function isKnownPrimitiveCall(node: CallExpression): boolean {
  const callee = node.callee
  if (callee.type === 'Identifier' && PRIMITIVE_GLOBALS.has(callee.name))
    return true
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    const prop = callee.property.name
    if (callee.object.type === 'Identifier') {
      const obj = callee.object.name
      if (obj === 'Math' || (obj === 'JSON' && prop === 'stringify') || (obj === 'Date' && prop === 'now'))
        return true
    }
    if (PRIMITIVE_METHODS.has(prop))
      return true
  }
  return false
}

function mapTargetKey(target: Node): { targetName: string, propName?: string } | undefined {
  const cur = unwrapTsExpr(target)
  if (cur.type === 'Identifier')
    return { targetName: cur.name }
  if (cur.type === 'MemberExpression' && !cur.computed && cur.object.type === 'Identifier' && cur.property.type === 'Identifier')
    return cur.property.name === 'value' ? { targetName: cur.object.name } : { targetName: cur.object.name, propName: cur.property.name }
  return undefined
}

function markAmbiguousPropObject(name: string, map: Map<string, Set<string>>, ambiguous: Set<string>): void {
  map.delete(name)
  ambiguous.add(name)
}

function registerTypedParamKeys(name: string, keys: Set<string> | undefined, map: Map<string, Set<string>>, ambiguous: Set<string>): void {
  if (keys === undefined || keys.size === 0) {
    markAmbiguousPropObject(name, map, ambiguous)
    return
  }
  if (ambiguous.has(name))
    return
  const prev = map.get(name)
  if (prev === undefined) {
    map.set(name, keys)
    return
  }
  const shared = new Set<string>([...prev].filter(k => keys.has(k)))
  if (shared.size > 0)
    map.set(name, shared)
  else
    markAmbiguousPropObject(name, map, ambiguous)
}

function rootIdentifierName(node: Node): string | undefined {
  let cur = unwrapTsExpr(node)
  while (cur.type === 'MemberExpression' || cur.type === 'ChainExpression')
    cur = unwrapTsExpr(cur.type === 'ChainExpression' ? cur.expression : cur.object)
  return cur.type === 'Identifier' ? cur.name : undefined
}

export interface ExprContext {
  primitiveVars: ReadonlySet<string>
  numberVars: ReadonlySet<string>
  stringVars: ReadonlySet<string>
  primitiveSignals: ReadonlySet<string>
  propsParams: ReadonlySet<string>
  primitivePropKeys: ReadonlyMap<string, ReadonlySet<string>>
  numberPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  stringPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  arrayVars: ReadonlySet<string>
  arrayPropKeys: ReadonlyMap<string, ReadonlySet<string>>
  primitiveReturnFns: ReadonlySet<string>
  numberReturnFns: ReadonlySet<string>
  stringReturnFns: ReadonlySet<string>
  jsxVars: ReadonlySet<string>
}

function isSignalCall(node: Node): { kind: 'signal' | 'computed', call: CallExpression } | undefined {
  const cur = unwrapTsExpr(node)
  if (cur.type !== 'CallExpression')
    return undefined
  const c = cur.callee
  const name = c.type === 'Identifier'
    ? c.name
    : c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier'
      ? c.property.name
      : ''
  if (name === 'signal' || name === 'computed')
    return { kind: name, call: cur }
  return undefined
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
  propsParams: Set<string>
  primitivePropKeys: Map<string, Set<string>>
  ambiguousPropObjects: Set<string>
  arrayElemPrimKeys: Map<string, Set<string>>
  ambiguousArrayObjects: Set<string>
  markNonPrim: (pat: Node | null | undefined) => void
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

function recordObjectPatternTypes(pat: ObjectPattern, typeNode: Node | null | undefined, state: ParamTypeState): void {
  const info = extractTypeLiteralPrimitives(typeNode, state.types)
  for (const prop of pat.properties) {
    if (prop.type === 'RestElement') {
      state.markNonPrim(prop.argument)
      markPatternUnknownObjects(prop.argument, state)
      continue
    }
    const key = !prop.computed ? memberPropKey(prop.key) : undefined
    const val = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (val.type === 'Identifier' && key !== undefined && info !== undefined) {
      if (info.prims.has(key)) {
        state.primCandidates.add(val.name)
        state.nonSigNames.add(val.name)
        markPatternUnknownObjects(val, state)
        continue
      }
      if (info.primSignals.has(key)) {
        state.sigCandidates.add(val.name)
        state.nonPrimNames.add(val.name)
        markPatternUnknownObjects(val, state)
        continue
      }
      registerTypedParamKeys(val.name, info.arrayElemPrims.get(key), state.arrayElemPrimKeys, state.ambiguousArrayObjects)
      registerTypedParamKeys(val.name, info.nestedPrims.get(key), state.primitivePropKeys, state.ambiguousPropObjects)
      state.markNonPrim(val)
      continue
    }
    state.markNonPrim(val)
    markPatternUnknownObjects(val, state)
  }
}

function recordParam(param: ParamPattern, isComponentFirstParam: boolean, isMapItemParam: boolean, isMapIndexParam: boolean, state: ParamTypeState): void {
  const inner = param.type === 'AssignmentPattern' ? param.left : param
  if (inner.type === 'ObjectPattern') {
    recordObjectPatternTypes(inner, inner.typeAnnotation?.typeAnnotation, state)
    return
  }
  if (inner.type === 'Identifier') {
    const ann = inner.typeAnnotation?.typeAnnotation
    if (isMapIndexParam || isPrimitiveTypeNode(ann, state.types)) {
      state.primCandidates.add(inner.name)
      state.nonSigNames.add(inner.name)
      markPatternUnknownObjects(inner, state)
      return
    }
    if (isPrimitiveSignalTypeNode(ann, state.types)) {
      state.sigCandidates.add(inner.name)
      state.nonPrimNames.add(inner.name)
      markPatternUnknownObjects(inner, state)
      return
    }
    if (isComponentFirstParam)
      state.propsParams.add(inner.name)
    const info = extractTypeLiteralPrimitives(ann, state.types)
    if (info !== undefined || !isMapItemParam)
      registerTypedParamKeys(inner.name, info?.prims, state.primitivePropKeys, state.ambiguousPropObjects)
    registerTypedParamKeys(inner.name, extractArrayElementPrimitives(ann, state.types), state.arrayElemPrimKeys, state.ambiguousArrayObjects)
    state.markNonPrim(inner)
    return
  }
  state.markNonPrim(inner)
  markPatternUnknownObjects(inner, state)
}

type DeferredInit = { name: string, init: Node, isSignal: boolean, signalKind?: 'signal' | 'computed' }

function recordVarDeclaration(
  node: Extract<Node, { type: 'VariableDeclaration' }>,
  state: ParamTypeState,
  jsxNodes: WeakSet<Node>,
  jsxVars: Set<string>,
  deferredInits: DeferredInit[],
): void {
  for (const d of node.declarations) {
    if (d.init !== null && containsJsx(d.init, jsxNodes))
      collectPatternNames(d.id, jsxVars)
    if (d.id.type !== 'Identifier') {
      markPatternUnknownObjects(d.id, state)
      state.markNonPrim(d.id)
      continue
    }
    const name = d.id.name
    const ann = d.id.typeAnnotation?.typeAnnotation
    markAmbiguousPropObject(name, state.primitivePropKeys, state.ambiguousPropObjects)
    const sig = node.kind === 'const' && d.init !== null ? isSignalCall(d.init) : undefined
    const tArgs = sig?.call.typeArguments?.params
    const sigAnn = unwrapSignalTypeArg(ann, state.types)
    const arrNode = sigAnn !== undefined ? sigAnn.node : ann ?? (tArgs?.length === 1 ? tArgs[0] : undefined)
    registerTypedParamKeys(name, extractArrayElementPrimitives(arrNode, state.types, sigAnn?.seen), state.arrayElemPrimKeys, state.ambiguousArrayObjects)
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
  extra: ReturnType<typeof createSsrTypeMaps>,
): void {
  if (containsJsx(node.right, jsxNodes)) {
    const targetRoot = rootIdentifierName(node.left)
    if (targetRoot !== undefined)
      jsxVars.add(targetRoot)
  }
  if (node.left.type === 'MemberExpression' && !node.left.computed && node.left.object.type === 'Identifier' && node.left.property.type === 'Identifier' && node.left.property.name === 'value') {
    if (!isDefinitelyPrimitive(node.right, undefined))
      nonSigNames.add(node.left.object.name)
    return
  }
  const names = new Set<string>()
  collectPatternNames(node.left, names)
  for (const n of names) {
    if (!isDefinitelyPrimitive(node.right, undefined))
      nonPrimNames.add(n)
    nonSigNames.add(n)
    extra.numberVars.delete(n)
    extra.stringVars.delete(n)
    extra.arrayVars.delete(n)
  }
}

export function createExprContext(program: Program, jsxNodes: WeakSet<Node>, externalTypes?: LocalTypeMap): ExprContext {
  const primCandidates = new Set<string>()
  const nonPrimNames = new Set<string>()
  const sigCandidates = new Set<string>()
  const nonSigNames = new Set<string>()
  const propsParams = new Set<string>()
  const primitivePropKeys = new Map<string, Set<string>>()
  const ambiguousPropObjects = new Set<string>()
  const arrayElemPrimKeys = new Map<string, Set<string>>()
  const ambiguousArrayObjects = new Set<string>()
  const jsxVars = new Set<string>()
  const deferredInits: DeferredInit[] = []
  const extra = createSsrTypeMaps()
  const markNonPrim = (pat: Node | null | undefined): void => {
    if (pat != null) {
      collectPatternNames(pat, nonPrimNames)
      collectPatternNames(pat, nonSigNames)
    }
  }
  const paramState: ParamTypeState = {
    types: collectLocalTypes(program, externalTypes), primCandidates, nonPrimNames, sigCandidates, nonSigNames,
    propsParams, primitivePropKeys, ambiguousPropObjects, arrayElemPrimKeys, ambiguousArrayObjects, markNonPrim,
  }
  const registerObj = (name: string, info: ObjectTypePrimitives): void => {
    registerTypedParamKeys(name, info.prims, primitivePropKeys, ambiguousPropObjects)
    recordObjTypeProps(name, info, ambiguousPropObjects, extra)
  }
  applyExternalValueTypes(
    externalTypes,
    paramState.types,
    extra,
    n => primCandidates.add(n),
    (n, prims) => registerTypedParamKeys(n, prims, arrayElemPrimKeys, ambiguousArrayObjects),
    registerObj,
  )
  const mapCallbacks = new WeakSet<Node>()
  const mapItemTargets = new Map<Node, { targetName: string, propName?: string, paramName: string }>()
  const localAliases = new Map<string, string>()
  const localArrowBodies = new Map<string, Node>()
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
      recordVarDeclaration(node, paramState, jsxNodes, jsxVars, deferredInits)
      recordConstSsrInfo(node, paramState.types, extra, localAliases, localArrowBodies)
      return
    }
    if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      if (externalTypes?.has(`val:${node.local.name}`) !== true) {
        markNonPrim(node.local)
        markPatternUnknownObjects(node.local, paramState)
      }
      return
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      markNonPrim(node.id)
      markPatternUnknownObjects(node.id, paramState)
      if (node.type === 'FunctionDeclaration' && node.id != null && !node.async && node.returnType != null)
        recordFnReturnKind(node.id.name, primitiveTypeKind(node.returnType.typeAnnotation, paramState.types), extra)
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const isMapCb = mapCallbacks.has(node)
      const isMapItemCb = mapItemTargets.has(node)
      const isComponent = !isMapCb && node.body !== null && containsJsx(node.body, jsxNodes)
      for (let i = 0; i < node.params.length; i++)
        recordParam(node.params[i]!, isComponent && i === 0, isMapItemCb && i === 0, isMapCb && i === 1, paramState)
      return
    }
    if (node.type === 'CatchClause') {
      markNonPrim(node.param)
      markPatternUnknownObjects(node.param, paramState)
      return
    }
    if (node.type === 'AssignmentExpression')
      recordAssignment(node, jsxNodes, jsxVars, nonPrimNames, nonSigNames, extra)
  })
  propagateAliasesAndMaps(
    localAliases,
    mapItemTargets,
    extra,
    nonPrimNames,
    primCandidates,
    arrayElemPrimKeys,
    ambiguousArrayObjects,
    (n, prims) => registerTypedParamKeys(n, prims, arrayElemPrimKeys, ambiguousArrayObjects),
    registerObj,
    (n, prims) => registerTypedParamKeys(n, prims, primitivePropKeys, ambiguousPropObjects),
  )
  const pruneNonPrim = (): void => {
    for (const n of nonPrimNames) {
      primCandidates.delete(n)
      extra.numberVars.delete(n)
      extra.stringVars.delete(n)
    }
    for (const n of nonSigNames) sigCandidates.delete(n)
  }
  pruneNonPrim()
  const ctx: ExprContext = {
    primitiveVars: primCandidates,
    numberVars: extra.numberVars,
    stringVars: extra.stringVars,
    primitiveSignals: sigCandidates,
    propsParams,
    primitivePropKeys,
    numberPropKeys: extra.numberPropKeys,
    stringPropKeys: extra.stringPropKeys,
    arrayVars: extra.arrayVars,
    arrayPropKeys: extra.arrayPropKeys,
    primitiveReturnFns: extra.primitiveReturnFns,
    numberReturnFns: extra.numberReturnFns,
    stringReturnFns: extra.stringReturnFns,
    jsxVars,
  }
  resolveDeferredInits(deferredInits, primCandidates, sigCandidates, nonPrimNames, nonSigNames, ctx)
  for (const [fnName, body] of localArrowBodies) {
    if (!extra.nonPrimFns.has(fnName) && !containsJsx(body, jsxNodes) && isDefinitelyPrimitive(body, ctx))
      extra.primitiveReturnFns.add(fnName)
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
    case 'Identifier':
      return PRIMITIVE_IDENTIFIERS.has(cur.name) || ctx?.primitiveVars.has(cur.name) === true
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
        if (prop === 'value')
          return cur.object.type === 'Identifier' && ctx?.primitiveSignals.has(cur.object.name) === true
        const root = rootIdentifierName(cur.object)
        if (root !== undefined && ctx?.jsxVars.has(root) === true)
          return false
        if (cur.object.type === 'Identifier' && ctx?.primitivePropKeys.get(cur.object.name)?.has(prop) === true)
          return true
        return false
      }
      return false
    }
    default:
      return false
  }
}

export function mayReturnNode(node: Node): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'CallExpression')
    return !isKnownPrimitiveCall(cur)
  if (cur.type === 'LogicalExpression')
    return mayReturnNode(cur.left) || mayReturnNode(cur.right)
  if (cur.type === 'ConditionalExpression')
    return mayReturnNode(cur.consequent) || mayReturnNode(cur.alternate)
  return false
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
