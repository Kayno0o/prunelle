// Scope-aware SSR expression type classification (`number` / `safe-string` / `string` / known `Array`) and external value-type seeding for `expr-context`.

import type { CallExpression, MemberExpression, Node } from 'oxc-parser'
import type { ExprContext } from './expr-context'
import type { FnParamScope, LocalTypeMap, PrimitiveKind, ScopedParamBinding } from './expr-types'
import { walk } from './ast'
import { blockAlwaysReturns, emptyObjPrims, extractTypeLiteralPrimitives, lookupFnScope, primitiveTypeKind, unwrapArrayElementType, unwrapSignalTypeArg } from './expr-types'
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

export function signalKindFromPrim(pk: PrimitiveKind): 'num-signal' | 'str-signal' | 'prim-signal' {
  return pk === 'number' ? 'num-signal' : pk === 'string' ? 'str-signal' : 'prim-signal'
}

export function bindingFromSignalInner(inner: Node, types: LocalTypeMap, seen?: ReadonlySet<string>): ScopedParamBinding {
  const pk = primitiveTypeKind(inner, types, seen)
  if (pk !== undefined)
    return { kind: signalKindFromPrim(pk) }
  const arr = unwrapArrayElementType(inner, types, seen)
  if (arr !== undefined) {
    const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
    if (elemKind !== undefined)
      return { kind: 'signal', primArrayElemKind: elemKind }
    const elemObj = extractTypeLiteralPrimitives(arr.elem, types, arr.seen)
    if (elemObj !== undefined)
      return { kind: 'signal', arrayElemObjInfo: elemObj, arrayElemPrims: elemObj.prims }
  }
  return { kind: 'signal' }
}

export function bindingFromAnnotation(ann: Node | null | undefined, types: LocalTypeMap): ScopedParamBinding | undefined {
  if (ann == null)
    return undefined
  const pk = primitiveTypeKind(ann, types)
  if (pk !== undefined)
    return { kind: pk }
  const sig = unwrapSignalTypeArg(ann, types)
  if (sig !== undefined)
    return bindingFromSignalInner(sig.node, types, sig.seen)
  const arr = unwrapArrayElementType(ann, types)
  if (arr !== undefined) {
    const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
    if (elemKind !== undefined)
      return { kind: 'array', primArrayElemKind: elemKind }
    const elemObj = extractTypeLiteralPrimitives(arr.elem, types, arr.seen)
    return elemObj !== undefined
      ? { kind: 'array', arrayElemObjInfo: elemObj, arrayElemPrims: elemObj.prims }
      : { kind: 'array' }
  }
  const obj = extractTypeLiteralPrimitives(ann, types)
  return obj !== undefined ? { kind: 'object', objInfo: obj } : undefined
}

export function seedExternalBindings(
  externalTypes: LocalTypeMap | undefined,
  types: LocalTypeMap,
  rootScope: FnParamScope,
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
        rootScope.bindings.set(name, { kind: 'fn', fnReturn: 'safe-string' })
      }
      else if (def.returnType !== undefined) {
        const pk = primitiveTypeKind(def.returnType, types)
        if (pk !== undefined) {
          rootScope.bindings.set(name, { kind: 'fn', fnReturn: pk })
        }
        else {
          const obj = extractTypeLiteralPrimitives(def.returnType, types)
          if (obj !== undefined)
            rootScope.bindings.set(name, { kind: 'fn', fnReturnObjInfo: obj })
        }
      }
    }
    else if (def.type === 'ExternalVarType') {
      const b = bindingFromAnnotation(def.typeAnnotation, types)
      if (b !== undefined)
        rootScope.bindings.set(name, b)
    }
    else if (def.type === 'ExternalSignalKind') {
      if (def.innerType !== undefined)
        rootScope.bindings.set(name, bindingFromSignalInner(def.innerType, types))
      else if (def.primKind !== undefined)
        rootScope.bindings.set(name, { kind: signalKindFromPrim(def.primKind) })
      else if (def.arrayElemKind !== undefined)
        rootScope.bindings.set(name, { kind: 'signal', primArrayElemKind: def.arrayElemKind })
      else
        rootScope.bindings.set(name, { kind: 'signal' })
    }
  }
}

export interface ScopedMapTarget {
  targetName: string
  propName?: string | undefined
  paramName: string
}

export interface ScopedAlias {
  scope: FnParamScope
  name: string
  init: Node
}

export interface ScopedObjCall {
  scope: FnParamScope
  name: string
  callee: Node
  calleeName: string
}

export function propagateScopedBindings(
  aliases: readonly ScopedAlias[],
  calls: readonly ScopedObjCall[],
  mapTargets: ReadonlyMap<Node, ScopedMapTarget>,
  fnScopeMap: ReadonlyMap<Node, FnParamScope>,
  sortedScopes: readonly FnParamScope[],
): void {
  for (const { scope, name, callee, calleeName } of calls) {
    const fnBind = lookupFnScope(sortedScopes, callee, calleeName)
    if (fnBind?.kind !== 'fn')
      continue
    const existing = scope.bindings.get(name)
    if (existing !== undefined && existing.kind !== 'unknown')
      continue
    if (fnBind.fnReturnObjInfo !== undefined)
      scope.bindings.set(name, { kind: 'object', objInfo: fnBind.fnReturnObjInfo })
    else if (fnBind.fnReturn !== undefined && fnBind.fnReturn !== 'unknown')
      scope.bindings.set(name, { kind: fnBind.fnReturn })
  }

  for (const { scope, name, init } of aliases) {
    const existing = scope.bindings.get(name)
    if (existing !== undefined && existing.kind !== 'unknown')
      continue
    if (init.type !== 'Identifier')
      continue
    const srcBind = lookupFnScope(sortedScopes, init, init.name)
    if (srcBind !== undefined && srcBind.kind !== 'unknown')
      scope.bindings.set(name, { ...srcBind })
  }

  for (const [cb, { targetName, propName, paramName }] of mapTargets) {
    const cbScope = fnScopeMap.get(cb)
    if (cbScope === undefined)
      continue
    const target = lookupFnScope(sortedScopes, cb, targetName)
    if (target === undefined)
      continue
    if (propName !== undefined) {
      const elemKind = target.objInfo?.primArrayElemKinds.get(propName)
      if (elemKind !== undefined) {
        cbScope.bindings.set(paramName, { kind: elemKind })
        continue
      }
      const elemObj = target.objInfo?.arrayElemObjInfo.get(propName)
      if (elemObj !== undefined) {
        cbScope.bindings.set(paramName, { kind: 'object', objInfo: elemObj })
        continue
      }
      const elemPrims = target.objInfo?.arrayElemPrims.get(propName)
      if (elemPrims !== undefined)
        cbScope.bindings.set(paramName, { kind: 'object', objInfo: emptyObjPrims(elemPrims) })
      continue
    }
    if (target.arrayElemObjInfo !== undefined) {
      cbScope.bindings.set(paramName, { kind: 'object', objInfo: target.arrayElemObjInfo })
    }
    else if (target.primArrayElemKind !== undefined) {
      cbScope.bindings.set(paramName, { kind: target.primArrayElemKind })
    }
    else if (target.arrayElemPrims !== undefined) {
      cbScope.bindings.set(paramName, { kind: 'object', objInfo: emptyObjPrims(target.arrayElemPrims) })
    }
  }
}

/** True when a non-async, non-generator function's return expression(s) are all proven `'safe-string'`. */
export function isSafeStringFunction(fn: Node, types?: LocalTypeMap, ctx?: ExprContext): boolean {
  if (fn.type !== 'FunctionDeclaration' && fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression')
    return false
  if (fn.async || (fn.type !== 'ArrowFunctionExpression' && fn.generator) || fn.body == null)
    return false
  let fnCtx = ctx
  if (fnCtx === undefined) {
    const bindings = new Map<string, ScopedParamBinding>()
    const paramNames = new Set<string>()
    for (const p of fn.params) {
      const inner = p.type === 'AssignmentPattern' ? p.left : p
      if (inner.type === 'Identifier') {
        paramNames.add(inner.name)
        const k = primitiveTypeKind(inner.typeAnnotation?.typeAnnotation, types)
        if (k !== undefined)
          bindings.set(inner.name, { kind: k })
      }
    }
    if (paramNames.size > 0) {
      for (const mutated of collectMutatedNames(fn.body, paramNames))
        bindings.set(mutated, { kind: 'unknown' })
    }
    fnCtx = bindings.size > 0
      ? { primitiveVars: new Set(), emptyInitSignals: new Set(), fnScopes: [{ start: fn.start, end: fn.end, isFn: true, bindings }] }
      : undefined
  }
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

export function isDefinitelyArray(node: Node, ctx?: ExprContext): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'ArrayExpression')
    return true
  if (cur.type === 'Identifier') {
    const b = lookupFnScope(ctx?.fnScopes, cur, cur.name)
    return b !== undefined && (b.kind === 'array' || b.primArrayElemKind !== undefined || b.arrayElemObjInfo !== undefined || b.arrayElemPrims !== undefined)
  }
  if (cur.type === 'MemberExpression' && !cur.computed && cur.object.type === 'Identifier' && cur.property.type === 'Identifier') {
    const b = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
    if (b === undefined)
      return false
    if (cur.property.name === 'value' && (b.kind === 'signal' || b.kind === 'prim-signal' || b.kind === 'num-signal' || b.kind === 'str-signal'))
      return b.primArrayElemKind !== undefined || b.arrayElemObjInfo !== undefined || b.arrayElemPrims !== undefined
    return b.objInfo?.arrayProps.has(cur.property.name) === true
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
    if (c.name === 'Number' || c.name === 'parseInt' || c.name === 'parseFloat')
      return 'number'
    if (c.name === 'String') {
      const a0 = cur.arguments[0]
      return a0 !== undefined && a0.type !== 'SpreadElement' && isSafeTemplateInterp(a0, ctx) ? 'safe-string' : 'string'
    }
    if (c.name === 'encodeURI' || c.name === 'encodeURIComponent')
      return 'string'
    const b = lookupFnScope(ctx?.fnScopes, c, c.name)
    if (b?.kind === 'fn') {
      if (b.fnReturn === 'number' || b.fnReturn === 'safe-string' || b.fnReturn === 'string')
        return b.fnReturn
    }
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
    const b = lookupFnScope(ctx?.fnScopes, cur, cur.object.name)
    if (b === undefined)
      return 'unknown'
    if (p === 'value') {
      if (b.kind === 'num-signal') return 'number'
      if (b.kind === 'str-signal') return 'string'
      return 'unknown'
    }
    if (b.objInfo?.numPrims.has(p) === true) return 'number'
    if (b.objInfo?.strPrims.has(p) === true) return 'string'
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
      const b = lookupFnScope(ctx?.fnScopes, cur, cur.name)
      if (b === undefined)
        return 'unknown'
      return b.kind === 'number' ? 'number' : b.kind === 'safe-string' ? 'safe-string' : b.kind === 'string' ? 'string' : 'unknown'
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
