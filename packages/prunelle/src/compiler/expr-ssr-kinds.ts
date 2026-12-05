// Narrow SSR expression type classification (`number` / `safe-string` / `string` / known `Array`) and external value-type seeding for `expr-context`.

import type { CallExpression, MemberExpression, Node } from 'oxc-parser'
import type { ExprContext } from './expr-context'
import type { FnParamScope, LocalTypeMap, ObjectTypePrimitives, PrimitiveKind } from './expr-types'
import { walk } from './ast'
import { blockAlwaysReturns, emptyObjPrims, extractTypeLiteralPrimitives, inferArrayLiteralElemKind, inferLiteralPrimKind, isSignalCallExpr, lookupFnScope, primitiveTypeKind, unwrapArrayElementType, unwrapSignalTypeArg } from './expr-types'
import { collectMutatedNames } from './scope'
import { unwrapTsExpr } from './shared'

export { inferArrayLiteralElemKind, inferLiteralPrimKind } from './expr-types'
export type SsrExprKind = 'number' | 'safe-string' | 'string' | 'unknown'

const HTML_UNSAFE_RE = /[&<>"']/
const NUMERIC_BINARY_OPS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>'])
const NUMERIC_UNARY_OPS = new Set(['+', '-', '~'])
const BOOL_BINARY_OPS = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=', 'in', 'instanceof'])
const SAFE_STRING_METHODS = new Set(['toFixed', 'toPrecision', 'toExponential', 'toISOString'])
const STRING_METHODS = new Set(['toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd', 'join', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'substring', 'substr', 'charAt'])
const NUMERIC_METHODS = new Set(['charCodeAt', 'codePointAt', 'indexOf', 'lastIndexOf', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds'])

/** True when a non-async, non-generator function's return expression(s) are all proven `'safe-string'`. */
export function isSafeStringFunction(fn: Node, types?: LocalTypeMap, ctx?: ExprContext): boolean {
  if (fn.type !== 'FunctionDeclaration' && fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression')
    return false
  if (fn.async || (fn.type !== 'ArrowFunctionExpression' && fn.generator) || fn.body == null)
    return false
  const numParams = new Set<string>(ctx?.numberVars)
  const strParams = new Set<string>(ctx?.stringVars)
  const paramNames = new Set<string>()
  for (const p of fn.params) {
    const inner = p.type === 'AssignmentPattern' ? p.left : p
    if (inner.type === 'Identifier') {
      paramNames.add(inner.name)
      const k = primitiveTypeKind(inner.typeAnnotation?.typeAnnotation, types)
      if (k === 'number')
        numParams.add(inner.name)
      else
        numParams.delete(inner.name)
      if (k === 'string')
        strParams.add(inner.name)
      else
        strParams.delete(inner.name)
    }
  }
  if (paramNames.size > 0) {
    for (const mutated of collectMutatedNames(fn.body, paramNames)) {
      numParams.delete(mutated)
      strParams.delete(mutated)
    }
  }
  const fnCtx: ExprContext | undefined = ctx !== undefined
    ? { ...ctx, numberVars: numParams, stringVars: strParams }
    : numParams.size > 0 || strParams.size > 0
      ? ({
          primitiveVars: numParams, numberVars: numParams, stringVars: strParams, primitiveSignals: new Set(), numberSignals: new Set(),
          stringSignals: new Set(), knownSignals: new Set(), emptyInitSignals: new Set(), propsParams: new Set(), primitivePropKeys: new Map(),
          numberPropKeys: new Map(), stringPropKeys: new Map(), arrayVars: new Set(), arrayPropKeys: new Map(), primitiveReturnFns: new Set(),
          numberReturnFns: new Set(), stringReturnFns: new Set(), safeStringReturnFns: new Set(), jsxVars: new Set(), fnScopes: [],
        })
      : undefined
  if (fn.body.type !== 'BlockStatement')
    return exprSsrKind(fn.body, fnCtx) === 'safe-string'
  if (!blockAlwaysReturns(fn.body))
    return false
  let foundReturn = false
  let allSafe = true
  walk(fn.body, (child) => {
    if (!allSafe)
      return false
    if (child !== fn.body && (child.type === 'FunctionDeclaration' || child.type === 'FunctionExpression' || child.type === 'ArrowFunctionExpression'))
      return false
    if (child.type === 'ReturnStatement') {
      foundReturn = true
      if (child.argument === null || exprSsrKind(child.argument, fnCtx) !== 'safe-string') {
        allSafe = false
        return false
      }
    }
    return undefined
  })
  return foundReturn && allSafe
}

export interface SsrTypeMaps {
  numberVars: Set<string>
  stringVars: Set<string>
  numberSignals: Set<string>
  stringSignals: Set<string>
  numberPropKeys: Map<string, Set<string>>
  stringPropKeys: Map<string, Set<string>>
  arrayVars: Set<string>
  arrayPropKeys: Map<string, Set<string>>
  arrayElemObjInfo: Map<string, ObjectTypePrimitives>
  primArrayElemKinds: Map<string, PrimitiveKind>
  ambiguousPrimArrays: Set<string>
  propPrimArrayKinds: Map<string, Map<string, PrimitiveKind>>
  propObjArrayInfo: Map<string, Map<string, ObjectTypePrimitives>>
  primitiveReturnFns: Set<string>
  numberReturnFns: Set<string>
  stringReturnFns: Set<string>
  safeStringReturnFns: Set<string>
  nonPrimFns: Set<string>
  fnReturnObjInfo: Map<string, ObjectTypePrimitives>
  varObjCalls: Map<string, string>
}

export function createSsrTypeMaps(): SsrTypeMaps {
  return {
    numberVars: new Set(), stringVars: new Set(), numberSignals: new Set(), stringSignals: new Set(),
    numberPropKeys: new Map(), stringPropKeys: new Map(), arrayVars: new Set(), arrayPropKeys: new Map(),
    arrayElemObjInfo: new Map(), primArrayElemKinds: new Map(), ambiguousPrimArrays: new Set(),
    propPrimArrayKinds: new Map(), propObjArrayInfo: new Map(), primitiveReturnFns: new Set(),
    numberReturnFns: new Set(), stringReturnFns: new Set(), safeStringReturnFns: new Set(),
    nonPrimFns: new Set(), fnReturnObjInfo: new Map(), varObjCalls: new Map(),
  }
}

export function recordPrimArrayElemKind(name: string, kind: PrimitiveKind | undefined, extra: SsrTypeMaps): void {
  if (kind === undefined) {
    extra.ambiguousPrimArrays.add(name)
    extra.primArrayElemKinds.delete(name)
    return
  }
  if (extra.ambiguousPrimArrays.has(name))
    return
  const prev = extra.primArrayElemKinds.get(name)
  if (prev === undefined)
    extra.primArrayElemKinds.set(name, kind)
  else if (prev !== kind)
    extra.primArrayElemKinds.set(name, 'primitive')
}

export function recordFnReturnKind(name: string, kind: PrimitiveKind | undefined, extra: SsrTypeMaps): void {
  if (kind === undefined || extra.nonPrimFns.has(name)) {
    extra.nonPrimFns.add(name)
    extra.primitiveReturnFns.delete(name)
    extra.numberReturnFns.delete(name)
    extra.stringReturnFns.delete(name)
    extra.safeStringReturnFns.delete(name)
    return
  }
  extra.primitiveReturnFns.add(name)
  if (kind === 'number')
    extra.numberReturnFns.add(name)
  else if (kind === 'string')
    extra.stringReturnFns.add(name)
}

export function recordObjTypeProps(name: string, info: ObjectTypePrimitives, ambiguous: ReadonlySet<string>, extra: SsrTypeMaps): void {
  if (ambiguous.has(name))
    return
  if (info.numPrims.size > 0)
    extra.numberPropKeys.set(name, info.numPrims)
  if (info.strPrims.size > 0)
    extra.stringPropKeys.set(name, info.strPrims)
  if (info.arrayProps.size > 0)
    extra.arrayPropKeys.set(name, info.arrayProps)
  if (info.primArrayElemKinds.size > 0)
    extra.propPrimArrayKinds.set(name, info.primArrayElemKinds)
  if (info.arrayElemObjInfo.size > 0)
    extra.propObjArrayInfo.set(name, info.arrayElemObjInfo)
}

function recordSignalInnerType(
  name: string,
  inner: Node,
  types: LocalTypeMap,
  seen: ReadonlySet<string> | undefined,
  extra: SsrTypeMaps,
  onPrimSig: (n: string) => void,
  onArrayElemPrims: (n: string, prims: Set<string>) => void,
): void {
  const pk = primitiveTypeKind(inner, types, seen)
  if (pk !== undefined) {
    onPrimSig(name)
    if (pk === 'number')
      extra.numberSignals.add(name)
    else if (pk === 'string')
      extra.stringSignals.add(name)
    return
  }
  const arr = unwrapArrayElementType(inner, types, seen)
  if (arr !== undefined) {
    const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
    if (elemKind !== undefined) {
      recordPrimArrayElemKind(name, elemKind, extra)
    }
    else {
      const elemObj = extractTypeLiteralPrimitives(arr.elem, types, arr.seen)
      if (elemObj !== undefined) {
        extra.arrayElemObjInfo.set(name, elemObj)
        onArrayElemPrims(name, elemObj.prims)
      }
    }
  }
}

export function recordTypedVarAnnotation(
  name: string,
  ann: Node,
  types: LocalTypeMap,
  extra: SsrTypeMaps,
  onPrim: (n: string) => void,
  onPrimSig: (n: string) => void,
  onArrayElemPrims: (n: string, prims: Set<string>) => void,
  onObj: (n: string, obj: ObjectTypePrimitives) => void,
): void {
  const kind = primitiveTypeKind(ann, types)
  if (kind !== undefined) {
    onPrim(name)
    if (kind === 'number')
      extra.numberVars.add(name)
    else if (kind === 'string')
      extra.stringVars.add(name)
    return
  }
  const sig = unwrapSignalTypeArg(ann, types)
  if (sig !== undefined) {
    recordSignalInnerType(name, sig.node, types, sig.seen, extra, onPrimSig, onArrayElemPrims)
    return
  }
  const arr = unwrapArrayElementType(ann, types)
  if (arr !== undefined) {
    extra.arrayVars.add(name)
    const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
    if (elemKind !== undefined) {
      recordPrimArrayElemKind(name, elemKind, extra)
    }
    else {
      const elemObj = extractTypeLiteralPrimitives(arr.elem, types, arr.seen)
      if (elemObj !== undefined) {
        extra.arrayElemObjInfo.set(name, elemObj)
        onArrayElemPrims(name, elemObj.prims)
      }
    }
    return
  }
  const obj = extractTypeLiteralPrimitives(ann, types)
  if (obj !== undefined)
    onObj(name, obj)
}

export function applyExternalValueTypes(
  externalTypes: LocalTypeMap | undefined,
  types: LocalTypeMap,
  extra: SsrTypeMaps,
  onPrim: (n: string) => void,
  onPrimSig: (n: string) => void,
  onAnySig: (n: string) => void,
  onArrayElemPrims: (n: string, prims: Set<string>) => void,
  onObj: (n: string, obj: ObjectTypePrimitives) => void,
): void {
  if (externalTypes === undefined)
    return
  for (const [key, defs] of externalTypes) {
    if (!key.startsWith('val:') || defs.length === 0)
      continue
    const name = key.slice(4)
    const def = defs[0]!
    if (def.type === 'ExternalFnReturn') {
      if (def.safeString === true) {
        extra.safeStringReturnFns.add(name)
        extra.stringReturnFns.add(name)
        extra.primitiveReturnFns.add(name)
      }
      else if (def.returnType !== undefined) {
        const pk = primitiveTypeKind(def.returnType, types)
        if (pk !== undefined) {
          recordFnReturnKind(name, pk, extra)
        }
        else {
          const obj = extractTypeLiteralPrimitives(def.returnType, types)
          if (obj !== undefined)
            extra.fnReturnObjInfo.set(name, obj)
        }
      }
    }
    else if (def.type === 'ExternalVarType') {
      if (unwrapSignalTypeArg(def.typeAnnotation, types) !== undefined)
        onAnySig(name)
      recordTypedVarAnnotation(name, def.typeAnnotation, types, extra, onPrim, onPrimSig, onArrayElemPrims, onObj)
    }
    else if (def.type === 'ExternalSignalKind') {
      onAnySig(name)
      if (def.innerType !== undefined) {
        recordSignalInnerType(name, def.innerType, types, undefined, extra, onPrimSig, onArrayElemPrims)
      }
      else if (def.primKind !== undefined) {
        onPrimSig(name)
        if (def.primKind === 'number')
          extra.numberSignals.add(name)
        else if (def.primKind === 'string')
          extra.stringSignals.add(name)
      }
      else if (def.arrayElemKind !== undefined) {
        recordPrimArrayElemKind(name, def.arrayElemKind, extra)
      }
    }
  }
}

export function recordConstSsrInfo(
  node: Extract<Node, { type: 'VariableDeclaration' }>,
  types: LocalTypeMap,
  extra: SsrTypeMaps,
  localAliases: Map<string, string>,
  localArrowBodies: Map<string, Node>,
  localFnNodes: Map<string, Node>,
): void {
  if (node.kind !== 'const')
    return
  for (const d of node.declarations) {
    if (d.id.type !== 'Identifier' || d.init == null)
      continue
    const name = d.id.name
    const init = unwrapTsExpr(d.init)
    if (init.type === 'Identifier') {
      localAliases.set(name, init.name)
    }
    else if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && !init.async) {
      localFnNodes.set(name, init)
      if (init.returnType != null) {
        const pk = primitiveTypeKind(init.returnType.typeAnnotation, types)
        if (pk !== undefined)
          recordFnReturnKind(name, pk, extra)
        else {
          const obj = extractTypeLiteralPrimitives(init.returnType.typeAnnotation, types)
          if (obj !== undefined)
            extra.fnReturnObjInfo.set(name, obj)
        }
      }
      else if (init.body != null && init.body.type !== 'BlockStatement') {
        localArrowBodies.set(name, init.body)
      }
    }
    else if (init.type === 'ArrayExpression') {
      extra.arrayVars.add(name)
      const elemKind = inferArrayLiteralElemKind(init)
      if (elemKind !== undefined)
        recordPrimArrayElemKind(name, elemKind, extra)
    }
    else if (init.type === 'CallExpression') {
      const sig = isSignalCallExpr(init)
      if (sig !== undefined) {
        const tArgs = sig.call.typeArguments?.params
        if (tArgs?.length === 1) {
          recordSignalInnerType(name, tArgs[0]!, types, undefined, extra, () => {}, () => {})
        }
        else if (sig.kind === 'signal' && sig.call.arguments[0] != null && sig.call.arguments[0].type !== 'SpreadElement') {
          const pk = inferLiteralPrimKind(sig.call.arguments[0])
          if (pk === 'number')
            extra.numberSignals.add(name)
          else if (pk === 'string')
            extra.stringSignals.add(name)
          else {
            const ak = inferArrayLiteralElemKind(sig.call.arguments[0])
            if (ak !== undefined)
              recordPrimArrayElemKind(name, ak, extra)
          }
        }
      }
      else if (init.callee.type === 'Identifier') {
        extra.varObjCalls.set(name, init.callee.name)
      }
    }
    const ann = d.id.typeAnnotation?.typeAnnotation
    if (ann != null)
      recordTypedVarAnnotation(name, ann, types, extra, () => {}, () => {}, () => {}, () => {})
  }
}

export function propagateAliasesAndMaps(
  localAliases: ReadonlyMap<string, string>,
  mapItemTargets: ReadonlyMap<Node, { targetName: string, propName?: string, paramName: string }>,
  fnScopeMap: ReadonlyMap<Node, FnParamScope>,
  sortedScopes: readonly FnParamScope[],
  extra: SsrTypeMaps,
  nonPrimNames: Set<string>,
  primCandidates: Set<string>,
  arrayElemPrimKeys: Map<string, Set<string>>,
  ambiguousArrayObjects: Set<string>,
  registerArrPrims: (name: string, prims: Set<string>) => void,
  registerObj: (name: string, obj: ObjectTypePrimitives) => void,
  registerPrims: (name: string, prims: Set<string> | undefined) => void,
): void {
  for (const [varName, fnName] of extra.varObjCalls) {
    const obj = extra.fnReturnObjInfo.get(fnName)
    if (obj !== undefined)
      registerObj(varName, obj)
    else
      registerPrims(varName, undefined)
  }
  for (const [alias, src] of localAliases) {
    if (extra.arrayVars.has(src))
      extra.arrayVars.add(alias)
    const objInfo = extra.arrayElemObjInfo.get(src)
    if (objInfo !== undefined) {
      extra.arrayElemObjInfo.set(alias, objInfo)
      if (!ambiguousArrayObjects.has(alias))
        registerArrPrims(alias, objInfo.prims)
    }
    const pk = extra.primArrayElemKinds.get(src)
    if (pk !== undefined)
      recordPrimArrayElemKind(alias, pk, extra)
    if (extra.numberVars.has(src) && !nonPrimNames.has(alias))
      extra.numberVars.add(alias)
    if (extra.stringVars.has(src) && !nonPrimNames.has(alias))
      extra.stringVars.add(alias)
  }
  const setScopedElem = (cb: Node, paramName: string, elemKind?: PrimitiveKind, elemObj?: ObjectTypePrimitives, elemPrims?: ReadonlySet<string>): void => {
    const scope = fnScopeMap.get(cb)
    if (scope === undefined)
      return
    if (elemKind !== undefined)
      scope.bindings.set(paramName, { kind: elemKind })
    else if (elemObj !== undefined)
      scope.bindings.set(paramName, { kind: 'object', objInfo: elemObj })
    else if (elemPrims !== undefined)
      scope.bindings.set(paramName, { kind: 'object', objInfo: emptyObjPrims(elemPrims) })
  }
  const addElemKind = (paramName: string, kind: PrimitiveKind): void => {
    primCandidates.add(paramName)
    nonPrimNames.delete(paramName)
    if (kind === 'number') extra.numberVars.add(paramName)
    else if (kind === 'string') extra.stringVars.add(paramName)
  }
  for (const [cb, { targetName, propName, paramName }] of mapItemTargets) {
    const scopedTarget = lookupFnScope(sortedScopes, cb, targetName)
    if (propName !== undefined) {
      const elemKind = scopedTarget?.objInfo?.primArrayElemKinds.get(propName) ?? extra.propPrimArrayKinds.get(targetName)?.get(propName)
      if (elemKind !== undefined) {
        setScopedElem(cb, paramName, elemKind)
        addElemKind(paramName, elemKind)
        continue
      }
      const elemObj = scopedTarget?.objInfo?.arrayElemObjInfo.get(propName) ?? extra.propObjArrayInfo.get(targetName)?.get(propName)
      if (elemObj !== undefined) {
        setScopedElem(cb, paramName, undefined, elemObj)
        registerObj(paramName, elemObj)
      }
      else {
        registerPrims(paramName, undefined)
      }
      continue
    }
    const objInfo = scopedTarget?.arrayElemObjInfo ?? extra.arrayElemObjInfo.get(targetName)
    if (objInfo !== undefined) {
      setScopedElem(cb, paramName, undefined, objInfo)
      registerObj(paramName, objInfo)
      continue
    }
    const elemKind = scopedTarget?.primArrayElemKind ?? extra.primArrayElemKinds.get(targetName)
    if (elemKind !== undefined) {
      setScopedElem(cb, paramName, elemKind)
      addElemKind(paramName, elemKind)
      continue
    }
    const arrPrims = scopedTarget?.arrayElemPrims ?? arrayElemPrimKeys.get(targetName)
    setScopedElem(cb, paramName, undefined, undefined, arrPrims)
    registerPrims(paramName, arrPrims !== undefined ? new Set(arrPrims) : undefined)
  }
}

export function isDefinitelyArray(node: Node, ctx?: ExprContext): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'ArrayExpression')
    return true
  if (cur.type === 'Identifier') {
    const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.name)
    if (scoped !== undefined)
      return scoped.primArrayElemKind !== undefined || scoped.arrayElemObjInfo !== undefined || scoped.arrayElemPrims !== undefined
    return ctx?.arrayVars.has(cur.name) === true
  }
  if (cur.type === 'MemberExpression' && !cur.computed && cur.object.type === 'Identifier' && cur.property.type === 'Identifier') {
    const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
    if (scoped !== undefined)
      return scoped.objInfo?.arrayProps.has(cur.property.name) === true
    return ctx?.arrayPropKeys.get(cur.object.name)?.has(cur.property.name) === true
  }
  return false
}

function isSafeTemplateInterp(node: Node, ctx?: ExprContext): boolean {
  const cur = unwrapTsExpr(node)
  const k = exprSsrKind(cur, ctx)
  if (k === 'number' || k === 'safe-string')
    return true
  if (cur.type === 'Literal' && typeof cur.value === 'boolean')
    return true
  if (cur.type === 'UnaryExpression' && cur.operator === '!')
    return true
  if (cur.type === 'BinaryExpression' && BOOL_BINARY_OPS.has(cur.operator))
    return true
  return false
}

function callSsrKind(cur: CallExpression, ctx?: ExprContext): SsrExprKind {
  const c = cur.callee
  if (c.type === 'Identifier') {
    if (c.name === 'Number' || c.name === 'parseInt' || c.name === 'parseFloat' || ctx?.numberReturnFns.has(c.name) === true)
      return 'number'
    if (ctx?.safeStringReturnFns.has(c.name) === true)
      return 'safe-string'
    if (c.name === 'String') {
      const a0 = cur.arguments[0]
      return a0 !== undefined && a0.type !== 'SpreadElement' && isSafeTemplateInterp(a0, ctx) ? 'safe-string' : 'string'
    }
    if (c.name === 'encodeURI' || c.name === 'encodeURIComponent' || ctx?.stringReturnFns.has(c.name) === true)
      return 'string'
    return 'unknown'
  }
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
    const p = c.property.name
    if (c.object.type === 'Identifier' && (c.object.name === 'Math' || (c.object.name === 'Date' && p === 'now')))
      return 'number'
    if (SAFE_STRING_METHODS.has(p)) return 'safe-string'
    if (STRING_METHODS.has(p)) return 'string'
    if (NUMERIC_METHODS.has(p)) return 'number'
  }
  return 'unknown'
}

function memberSsrKind(cur: MemberExpression, ctx?: ExprContext): SsrExprKind {
  if (cur.computed || cur.property.type !== 'Identifier')
    return 'unknown'
  const p = cur.property.name
  if (p === 'length') {
    if (isDefinitelyArray(cur.object, ctx))
      return 'number'
    const ok = exprSsrKind(cur.object, ctx)
    if (ok === 'string' || ok === 'safe-string')
      return 'number'
  }
  if (cur.object.type === 'Identifier') {
    const objName = cur.object.name
    if (p === 'value') {
      if (ctx?.numberSignals.has(objName) === true) return 'number'
      if (ctx?.stringSignals.has(objName) === true) return 'string'
    }
    const scoped = lookupFnScope(ctx?.fnScopes, cur, objName)
    if (scoped !== undefined) {
      if (scoped.objInfo?.numPrims.has(p) === true) return 'number'
      if (scoped.objInfo?.strPrims.has(p) === true) return 'string'
      return 'unknown'
    }
    if (ctx?.numberPropKeys.get(objName)?.has(p) === true) return 'number'
    if (ctx?.stringPropKeys.get(objName)?.has(p) === true) return 'string'
  }
  return 'unknown'
}

function binarySsrKind(cur: Extract<Node, { type: 'BinaryExpression' }>, ctx?: ExprContext): SsrExprKind {
  if (NUMERIC_BINARY_OPS.has(cur.operator))
    return 'number'
  if (cur.operator !== '+')
    return 'unknown'
  const l = exprSsrKind(cur.left, ctx)
  const r = exprSsrKind(cur.right, ctx)
  if (l === 'number' && r === 'number')
    return 'number'
  if ((l === 'safe-string' && (r === 'number' || r === 'safe-string')) || (r === 'safe-string' && (l === 'number' || l === 'safe-string')))
    return 'safe-string'
  return l === 'string' || r === 'string' || l === 'safe-string' || r === 'safe-string' ? 'string' : 'unknown'
}

function condSsrKind(cur: Extract<Node, { type: 'ConditionalExpression' }>, ctx?: ExprContext): SsrExprKind {
  const c = exprSsrKind(cur.consequent, ctx)
  const a = exprSsrKind(cur.alternate, ctx)
  if (c === a)
    return c
  if ((c === 'number' || c === 'safe-string') && (a === 'number' || a === 'safe-string'))
    return 'safe-string'
  return (c === 'string' || c === 'safe-string') && (a === 'string' || a === 'safe-string') ? 'string' : 'unknown'
}

/** Narrow SSR type classification: `'number'` & `'safe-string'` skip HTML escaping, `'string'` calls `escText`/`escStr`. */
export function exprSsrKind(node: Node, ctx?: ExprContext): SsrExprKind {
  const cur = unwrapTsExpr(node)
  switch (cur.type) {
    case 'Literal':
      return typeof cur.value === 'number' ? 'number' : typeof cur.value === 'string' ? (HTML_UNSAFE_RE.test(cur.value) ? 'string' : 'safe-string') : 'unknown'
    case 'TemplateLiteral':
      return cur.quasis.every(q => q.value.cooked != null && !HTML_UNSAFE_RE.test(q.value.cooked)) && cur.expressions.every(e => isSafeTemplateInterp(e, ctx)) ? 'safe-string' : 'string'
    case 'UpdateExpression':
      return 'number'
    case 'UnaryExpression':
      return cur.operator === 'typeof' ? 'safe-string' : NUMERIC_UNARY_OPS.has(cur.operator) ? 'number' : 'unknown'
    case 'BinaryExpression':
      return binarySsrKind(cur, ctx)
    case 'Identifier': {
      const scoped = lookupFnScope(ctx?.fnScopes, cur, cur.name)
      if (scoped !== undefined)
        return scoped.kind === 'number' ? 'number' : scoped.kind === 'string' ? 'string' : 'unknown'
      return ctx?.numberVars.has(cur.name) === true ? 'number' : ctx?.stringVars.has(cur.name) === true ? 'string' : 'unknown'
    }
    case 'CallExpression':
      return callSsrKind(cur, ctx)
    case 'MemberExpression':
      return memberSsrKind(cur, ctx)
    case 'ConditionalExpression':
      return condSsrKind(cur, ctx)
    default:
      return 'unknown'
  }
}
