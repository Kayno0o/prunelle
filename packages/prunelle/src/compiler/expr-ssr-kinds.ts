// Narrow SSR expression type classification (`number` / `string` / known `Array`) and external value-type seeding for `expr-context`.

import type { CallExpression, MemberExpression, Node } from 'oxc-parser'
import type { ExprContext } from './expr-context'
import type { LocalTypeMap, ObjectTypePrimitives, PrimitiveKind } from './expr-types'
import { extractTypeLiteralPrimitives, primitiveTypeKind, unwrapArrayElementType } from './expr-types'
import { unwrapTsExpr } from './shared'

const NUMERIC_BINARY_OPS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>'])
const NUMERIC_UNARY_OPS = new Set(['+', '-', '~'])
const STRING_METHODS = new Set(['toFixed', 'toPrecision', 'toExponential', 'toISOString', 'toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd', 'join', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'substring', 'substr', 'charAt'])
const NUMERIC_METHODS = new Set(['charCodeAt', 'codePointAt', 'indexOf', 'lastIndexOf', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds'])

export interface SsrTypeMaps {
  numberVars: Set<string>
  stringVars: Set<string>
  numberPropKeys: Map<string, Set<string>>
  stringPropKeys: Map<string, Set<string>>
  arrayVars: Set<string>
  arrayPropKeys: Map<string, Set<string>>
  arrayElemObjInfo: Map<string, ObjectTypePrimitives>
  primArrayElemKinds: Map<string, PrimitiveKind>
  propPrimArrayKinds: Map<string, Map<string, PrimitiveKind>>
  propObjArrayInfo: Map<string, Map<string, ObjectTypePrimitives>>
  primitiveReturnFns: Set<string>
  numberReturnFns: Set<string>
  stringReturnFns: Set<string>
  nonPrimFns: Set<string>
}

export function createSsrTypeMaps(): SsrTypeMaps {
  return {
    numberVars: new Set(),
    stringVars: new Set(),
    numberPropKeys: new Map(),
    stringPropKeys: new Map(),
    arrayVars: new Set(),
    arrayPropKeys: new Map(),
    arrayElemObjInfo: new Map(),
    primArrayElemKinds: new Map(),
    propPrimArrayKinds: new Map(),
    propObjArrayInfo: new Map(),
    primitiveReturnFns: new Set(),
    numberReturnFns: new Set(),
    stringReturnFns: new Set(),
    nonPrimFns: new Set(),
  }
}

export function recordFnReturnKind(name: string, kind: PrimitiveKind | undefined, extra: SsrTypeMaps): void {
  if (kind === undefined || extra.nonPrimFns.has(name)) {
    extra.nonPrimFns.add(name)
    extra.primitiveReturnFns.delete(name)
    extra.numberReturnFns.delete(name)
    extra.stringReturnFns.delete(name)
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

export function recordTypedVarAnnotation(
  name: string,
  ann: Node,
  types: LocalTypeMap,
  extra: SsrTypeMaps,
  onPrim: (n: string) => void,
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
  const arr = unwrapArrayElementType(ann, types)
  if (arr !== undefined) {
    extra.arrayVars.add(name)
    const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
    if (elemKind !== undefined) {
      extra.primArrayElemKinds.set(name, elemKind)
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
    if (def.type === 'ExternalFnReturn')
      recordFnReturnKind(name, primitiveTypeKind(def.returnType, types), extra)
    else if (def.type === 'ExternalVarType')
      recordTypedVarAnnotation(name, def.typeAnnotation, types, extra, onPrim, onArrayElemPrims, onObj)
  }
}

export function recordConstSsrInfo(
  node: Extract<Node, { type: 'VariableDeclaration' }>,
  types: LocalTypeMap,
  extra: SsrTypeMaps,
  localAliases: Map<string, string>,
  localArrowBodies: Map<string, Node>,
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
      if (init.returnType != null)
        recordFnReturnKind(name, primitiveTypeKind(init.returnType.typeAnnotation, types), extra)
      else if (init.body != null && init.body.type !== 'BlockStatement')
        localArrowBodies.set(name, init.body)
    }
    const ann = d.id.typeAnnotation?.typeAnnotation
    if (ann != null)
      recordTypedVarAnnotation(name, ann, types, extra, () => {}, () => {}, () => {})
  }
}

export function propagateAliasesAndMaps(
  localAliases: ReadonlyMap<string, string>,
  mapItemTargets: ReadonlyMap<Node, { targetName: string, propName?: string, paramName: string }>,
  extra: SsrTypeMaps,
  nonPrimNames: Set<string>,
  primCandidates: Set<string>,
  arrayElemPrimKeys: Map<string, Set<string>>,
  ambiguousArrayObjects: Set<string>,
  registerArrPrims: (name: string, prims: Set<string>) => void,
  registerObj: (name: string, obj: ObjectTypePrimitives) => void,
  registerPrims: (name: string, prims: Set<string> | undefined) => void,
): void {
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
      extra.primArrayElemKinds.set(alias, pk)
    if (extra.numberVars.has(src) && !nonPrimNames.has(alias))
      extra.numberVars.add(alias)
    if (extra.stringVars.has(src) && !nonPrimNames.has(alias))
      extra.stringVars.add(alias)
  }
  const addElemKind = (paramName: string, kind: PrimitiveKind): void => {
    primCandidates.add(paramName)
    nonPrimNames.delete(paramName)
    if (kind === 'number') extra.numberVars.add(paramName)
    else if (kind === 'string') extra.stringVars.add(paramName)
  }
  for (const { targetName, propName, paramName } of mapItemTargets.values()) {
    if (propName !== undefined)
      continue
    const objInfo = extra.arrayElemObjInfo.get(targetName)
    if (objInfo !== undefined)
      registerObj(paramName, objInfo)
    else if (extra.primArrayElemKinds.has(targetName))
      addElemKind(paramName, extra.primArrayElemKinds.get(targetName)!)
    else
      registerPrims(paramName, arrayElemPrimKeys.get(targetName))
  }
  for (const { targetName, propName, paramName } of mapItemTargets.values()) {
    if (propName === undefined)
      continue
    const elemKind = extra.propPrimArrayKinds.get(targetName)?.get(propName)
    if (elemKind !== undefined) {
      addElemKind(paramName, elemKind)
      continue
    }
    const elemObj = extra.propObjArrayInfo.get(targetName)?.get(propName)
    if (elemObj !== undefined)
      registerObj(paramName, elemObj)
    else
      registerPrims(paramName, undefined)
  }
}

export function isDefinitelyArray(node: Node, ctx?: ExprContext): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'ArrayExpression')
    return true
  if (cur.type === 'Identifier')
    return ctx?.arrayVars.has(cur.name) === true
  if (cur.type === 'MemberExpression' && !cur.computed && cur.object.type === 'Identifier' && cur.property.type === 'Identifier')
    return ctx?.arrayPropKeys.get(cur.object.name)?.has(cur.property.name) === true
  return false
}

function callSsrKind(cur: CallExpression, ctx?: ExprContext): 'number' | 'string' | 'unknown' {
  const c = cur.callee
  if (c.type === 'Identifier') {
    if (c.name === 'Number' || c.name === 'parseInt' || c.name === 'parseFloat' || ctx?.numberReturnFns.has(c.name) === true)
      return 'number'
    if (c.name === 'String' || c.name === 'encodeURI' || c.name === 'encodeURIComponent' || ctx?.stringReturnFns.has(c.name) === true)
      return 'string'
    return 'unknown'
  }
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
    const p = c.property.name
    if (c.object.type === 'Identifier' && (c.object.name === 'Math' || (c.object.name === 'Date' && p === 'now')))
      return 'number'
    if (STRING_METHODS.has(p)) return 'string'
    if (NUMERIC_METHODS.has(p)) return 'number'
  }
  return 'unknown'
}

function memberSsrKind(cur: MemberExpression, ctx?: ExprContext): 'number' | 'string' | 'unknown' {
  if (cur.computed || cur.property.type !== 'Identifier')
    return 'unknown'
  const p = cur.property.name
  if (p === 'length' && (isDefinitelyArray(cur.object, ctx) || exprSsrKind(cur.object, ctx) === 'string'))
    return 'number'
  if (cur.object.type === 'Identifier') {
    if (ctx?.numberPropKeys.get(cur.object.name)?.has(p) === true) return 'number'
    if (ctx?.stringPropKeys.get(cur.object.name)?.has(p) === true) return 'string'
  }
  return 'unknown'
}

/** Narrow SSR type classification: `'number'` skips HTML escaping, `'string'` calls `Bun.escapeHTML` directly. */
export function exprSsrKind(node: Node, ctx?: ExprContext): 'number' | 'string' | 'unknown' {
  const cur = unwrapTsExpr(node)
  switch (cur.type) {
    case 'Literal':
      return typeof cur.value === 'number' ? 'number' : typeof cur.value === 'string' ? 'string' : 'unknown'
    case 'TemplateLiteral':
      return 'string'
    case 'UpdateExpression':
      return 'number'
    case 'UnaryExpression':
      return cur.operator === 'typeof' ? 'string' : NUMERIC_UNARY_OPS.has(cur.operator) ? 'number' : 'unknown'
    case 'BinaryExpression': {
      if (NUMERIC_BINARY_OPS.has(cur.operator))
        return 'number'
      if (cur.operator === '+') {
        const l = exprSsrKind(cur.left, ctx)
        const r = exprSsrKind(cur.right, ctx)
        return l === 'string' || r === 'string' ? 'string' : l === 'number' && r === 'number' ? 'number' : 'unknown'
      }
      return 'unknown'
    }
    case 'Identifier':
      return ctx?.numberVars.has(cur.name) === true ? 'number' : ctx?.stringVars.has(cur.name) === true ? 'string' : 'unknown'
    case 'CallExpression':
      return callSsrKind(cur, ctx)
    case 'MemberExpression':
      return memberSsrKind(cur, ctx)
    case 'ConditionalExpression': {
      const c = exprSsrKind(cur.consequent, ctx)
      return c !== 'unknown' && c === exprSsrKind(cur.alternate, ctx) ? c : 'unknown'
    }
    default:
      return 'unknown'
  }
}
