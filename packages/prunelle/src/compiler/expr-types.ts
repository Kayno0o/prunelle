// TypeScript type-annotation inspection helpers shared by expression analysis and cross-module type resolution.

import type { BlockStatement, CallExpression, Node, Program, Statement } from 'oxc-parser'
import { walk } from './ast'

const PRIMITIVE_TS_TYPES = new Set(['TSStringKeyword', 'TSNumberKeyword', 'TSBooleanKeyword', 'TSBigIntKeyword', 'TSSymbolKeyword', 'TSNullKeyword', 'TSUndefinedKeyword', 'TSVoidKeyword', 'TSNeverKeyword', 'TSLiteralType', 'TSTemplateLiteralType'])
const WRAPPER_OBJECT_TYPES = new Set(['Readonly', 'Partial', 'Required'])

export type PrimitiveKind = 'number' | 'string' | 'primitive'

export type ExternalValueDef =
  | { type: 'ExternalVarType', typeAnnotation: Node }
  | { type: 'ExternalFnReturn', returnType?: Node | undefined, safeString?: boolean | undefined }
  | { type: 'ExternalSignalKind', primKind?: PrimitiveKind | undefined, arrayElemKind?: PrimitiveKind | undefined, innerType?: Node | undefined }

export type LocalTypeDef = Extract<Node, { type: 'TSInterfaceDeclaration' | 'TSTypeAliasDeclaration' }> | ExternalValueDef
export type LocalTypeMap = ReadonlyMap<string, readonly LocalTypeDef[]>

export type ScopedBindingKind =
  | 'primitive'
  | 'number'
  | 'string'
  | 'safe-string'
  | 'prim-signal'
  | 'num-signal'
  | 'str-signal'
  | 'signal'
  | 'object'
  | 'array'
  | 'fn'
  | 'unknown'

export interface ScopedParamBinding {
  kind: ScopedBindingKind
  objInfo?: ObjectTypePrimitives | undefined
  arrayElemPrims?: ReadonlySet<string> | undefined
  arrayElemObjInfo?: ObjectTypePrimitives | undefined
  primArrayElemKind?: PrimitiveKind | undefined
  fnReturn?: 'number' | 'string' | 'safe-string' | 'primitive' | 'unknown' | undefined
  fnReturnObjInfo?: ObjectTypePrimitives | undefined
  hasJsx?: boolean | undefined
}

export interface FnParamScope {
  start: number
  end: number
  isFn?: boolean | undefined
  bindings: Map<string, ScopedParamBinding>
}

export function lookupFnScope(scopes: readonly FnParamScope[] | undefined, node: Node, name: string): ScopedParamBinding | undefined {
  if (scopes === undefined || scopes.length === 0)
    return undefined
  for (let i = 0; i < scopes.length; i++) {
    const s = scopes[i]!
    if (s.start <= node.start && node.end <= s.end) {
      const binding = s.bindings.get(name)
      if (binding !== undefined)
        return binding
    }
  }
  return undefined
}

export function findBindingScope(scopes: readonly FnParamScope[], node: Node, name: string): FnParamScope | undefined {
  for (let i = 0; i < scopes.length; i++) {
    const s = scopes[i]!
    if (s.start <= node.start && node.end <= s.end && s.bindings.has(name))
      return s
  }
  return undefined
}

export interface ObjectTypePrimitives {
  prims: Set<string>
  numPrims: Set<string>
  strPrims: Set<string>
  primSignals: Set<string>
  arrayProps: Set<string>
  arrayElemPrims: Map<string, Set<string>>
  arrayElemObjInfo: Map<string, ObjectTypePrimitives>
  primArrayElemKinds: Map<string, PrimitiveKind>
  nestedPrims: Map<string, Set<string>>
}

export function emptyObjPrims(prims?: ReadonlySet<string>): ObjectTypePrimitives {
  return {
    prims: prims !== undefined ? new Set(prims) : new Set(),
    numPrims: new Set(),
    strPrims: new Set(),
    primSignals: new Set(),
    arrayProps: new Set(),
    arrayElemPrims: new Map(),
    arrayElemObjInfo: new Map(),
    primArrayElemKinds: new Map(),
    nestedPrims: new Map(),
  }
}

const TS_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'ParenthesizedExpression'])
const MUTATING_ARRAY_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])

function unwrapExpr(node: Node): Node {
  let cur = node
  while (TS_WRAPPERS.has(cur.type))
    cur = (cur as { expression: Node }).expression
  return cur
}

export function inferLiteralPrimKind(node: Node): PrimitiveKind | undefined {
  const cur = unwrapExpr(node)
  if (cur.type === 'Literal')
    return typeof cur.value === 'number' ? 'number' : typeof cur.value === 'string' ? 'string' : typeof cur.value === 'boolean' ? 'primitive' : undefined
  if (cur.type === 'TemplateLiteral')
    return 'string'
  if (cur.type === 'UnaryExpression') {
    if ((cur.operator === '-' || cur.operator === '+') && cur.argument.type === 'Literal' && typeof cur.argument.value === 'number')
      return 'number'
    if (cur.operator === '!')
      return 'primitive'
  }
  return undefined
}

export function inferArrayLiteralElemKind(node: Node): PrimitiveKind | undefined {
  const cur = unwrapExpr(node)
  if (cur.type !== 'ArrayExpression' || cur.elements.length === 0)
    return undefined
  let kind: PrimitiveKind | undefined
  for (const el of cur.elements) {
    if (el === null || el.type === 'SpreadElement')
      return undefined
    const k = inferLiteralPrimKind(el)
    if (k === undefined)
      return undefined
    kind = kind === undefined ? k : (kind === k ? kind : 'primitive')
  }
  return kind
}

export function findEnclosingScope(scopes: readonly FnParamScope[], node: Node, fnOnly = false): FnParamScope | undefined {
  let best: FnParamScope | undefined
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i]!
    if (fnOnly && !s.isFn)
      continue
    if (s.start <= node.start && node.end <= s.end && (best === undefined || (s.end - s.start) < (best.end - best.start)))
      best = s
  }
  return best
}

export function shadowNamesInScope(names: Iterable<string>, scope: FnParamScope | undefined): void {
  if (scope === undefined)
    return
  for (const name of names)
    scope.bindings.set(name, { kind: 'unknown' })
}

function isSafeSignalValueParent(node: Node, parent: Node | undefined): boolean {
  if (parent === undefined)
    return false
  if (parent.type === 'MemberExpression')
    return parent.object === node
  return parent.type === 'UnaryExpression' || parent.type === 'BinaryExpression' || parent.type === 'LogicalExpression'
    || parent.type === 'ConditionalExpression' || parent.type === 'SpreadElement'
}

function isNamedMember(node: Node, objName: string, propName: string): boolean {
  return node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === objName
    && node.property.type === 'Identifier' && node.property.name === propName
}

function isUnsafeSignalCall(node: CallExpression, parent: Node | undefined, name: string): boolean {
  if (node.callee.type !== 'MemberExpression')
    return false
  if (isNamedMember(node.callee, name, 'peek'))
    return !isSafeSignalValueParent(node, parent)
  const obj = unwrapExpr(node.callee.object)
  const isValObj = isNamedMember(obj, name, 'value')
    || (obj.type === 'CallExpression' && isNamedMember(obj.callee, name, 'peek'))
  return isValObj && (node.callee.computed || (node.callee.property.type === 'Identifier' && MUTATING_ARRAY_METHODS.has(node.callee.property.name)))
}

function isDirectMutation(node: Node, name: string): boolean {
  return (node.type === 'AssignmentExpression' && rootIdentifierName(node.left) === name)
    || (node.type === 'UpdateExpression' && rootIdentifierName(node.argument) === name)
    || (node.type === 'UnaryExpression' && node.operator === 'delete' && rootIdentifierName(node.argument) === name)
}

export function isEmptySignalSyncSafe(name: string, decl: Node, fnBody: Node): boolean {
  let safe = true
  const visit = (node: Node | null | undefined, parent: Node | undefined): void => {
    if (!safe || node == null || node === decl)
      return
    if (node !== fnBody && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'))
      return
    if (node.type === 'Identifier' && node.name === name) {
      if (parent?.type === 'MemberExpression' && !parent.computed && parent.object === node && parent.property.type === 'Identifier' && (parent.property.name === 'value' || parent.property.name === 'peek'))
        return
      if (parent?.type === 'Property' && !parent.computed && parent.key === node && !parent.shorthand)
        return
      safe = false
      return
    }
    if (isDirectMutation(node, name) || (isNamedMember(node, name, 'value') && !isSafeSignalValueParent(node, parent)) || (node.type === 'CallExpression' && isUnsafeSignalCall(node, parent, name))) {
      safe = false
      return
    }
    const nextParent = TS_WRAPPERS.has(node.type) ? parent : node
    walk(node, (child) => {
      if (child === node)
        return undefined
      visit(child, nextParent)
      return false
    })
  }
  visit(fnBody, undefined)
  return safe
}

export function collectLocalTypes(program: Program, externalTypes?: LocalTypeMap): Map<string, LocalTypeDef[]> {
  const types = new Map<string, LocalTypeDef[]>()
  if (externalTypes !== undefined) {
    for (const [name, defs] of externalTypes)
      types.set(name, [...defs])
  }
  const localSeen = new Set<string>()
  for (const stmt of program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'TSInterfaceDeclaration' || decl?.type === 'TSTypeAliasDeclaration') {
      const name = decl.id.name
      if (!localSeen.has(name)) {
        localSeen.add(name)
        types.set(name, [decl])
      }
      else {
        types.get(name)!.push(decl)
      }
    }
  }
  return types
}

function withTypeParams(seen: ReadonlySet<string> | undefined, name: string, def: LocalTypeDef): Set<string> {
  const next = new Set(seen)
  next.add(name)
  if (def.type === 'TSInterfaceDeclaration' || def.type === 'TSTypeAliasDeclaration') {
    for (const tp of def.typeParameters?.params ?? [])
      next.add(tp.name.name)
  }
  return next
}

function resolveSingleAlias(name: string, types: LocalTypeMap | undefined, seen: ReadonlySet<string> | undefined): { node: Node, nextSeen: Set<string> } | undefined {
  if (types === undefined || seen?.has(name))
    return undefined
  const defs = types.get(name)
  if (defs?.length !== 1 || defs[0]!.type !== 'TSTypeAliasDeclaration')
    return undefined
  return { node: defs[0]!.typeAnnotation, nextSeen: withTypeParams(seen, name, defs[0]!) }
}

export function primitiveTypeKind(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): PrimitiveKind | undefined {
  if (node == null)
    return undefined
  if (node.type === 'TSNumberKeyword')
    return 'number'
  if (node.type === 'TSStringKeyword' || node.type === 'TSTemplateLiteralType')
    return 'string'
  if (node.type === 'TSLiteralType') {
    const lit = node.literal
    if (lit.type === 'Literal')
      return typeof lit.value === 'number' ? 'number' : typeof lit.value === 'string' ? 'string' : 'primitive'
    if (lit.type === 'UnaryExpression' && lit.argument.type === 'Literal' && typeof lit.argument.value === 'number')
      return 'number'
    return 'primitive'
  }
  if (PRIMITIVE_TS_TYPES.has(node.type))
    return 'primitive'
  if (node.type === 'TSParenthesizedType')
    return primitiveTypeKind(node.typeAnnotation, types, seen)
  if (node.type === 'TSUnionType') {
    if (node.types.length === 0)
      return undefined
    let kind: PrimitiveKind | undefined
    for (const t of node.types) {
      const k = primitiveTypeKind(t, types, seen)
      if (k === undefined)
        return undefined
      kind = kind === undefined ? k : (kind === k ? kind : 'primitive')
    }
    return kind
  }
  if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier') {
    const alias = resolveSingleAlias(node.typeName.name, types, seen)
    return alias !== undefined ? primitiveTypeKind(alias.node, types, alias.nextSeen) : undefined
  }
  return undefined
}

export function isPrimitiveTypeNode(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): boolean {
  return primitiveTypeKind(node, types, seen) !== undefined
}

export function unwrapArrayElementType(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): { elem: Node, seen: ReadonlySet<string> | undefined } | undefined {
  if (node == null)
    return undefined
  if (node.type === 'TSParenthesizedType' || (node.type === 'TSTypeOperator' && node.operator === 'readonly'))
    return unwrapArrayElementType(node.typeAnnotation, types, seen)
  if (node.type === 'TSArrayType')
    return { elem: node.elementType, seen }
  if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier') {
    const name = node.typeName.name
    const params = node.typeArguments?.params
    if ((name === 'Array' || name === 'ReadonlyArray') && params?.length === 1)
      return { elem: params[0]!, seen }
    const alias = resolveSingleAlias(name, types, seen)
    return alias !== undefined ? unwrapArrayElementType(alias.node, types, alias.nextSeen) : undefined
  }
  return undefined
}

export function unwrapSignalTypeArg(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): { node: Node, seen: ReadonlySet<string> | undefined } | undefined {
  if (node == null)
    return undefined
  if (node.type === 'TSParenthesizedType')
    return unwrapSignalTypeArg(node.typeAnnotation, types, seen)
  if (node.type !== 'TSTypeReference' || node.typeName.type !== 'Identifier')
    return undefined
  const name = node.typeName.name
  if (name === 'Signal' || name === 'ReadonlySignal')
    return node.typeArguments?.params.length === 1 ? { node: node.typeArguments.params[0]!, seen } : undefined
  const alias = resolveSingleAlias(name, types, seen)
  return alias !== undefined ? unwrapSignalTypeArg(alias.node, types, alias.nextSeen) : undefined
}

export function isPrimitiveSignalTypeNode(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): boolean {
  const inner = unwrapSignalTypeArg(node, types, seen)
  return inner !== undefined && isPrimitiveTypeNode(inner.node, types, inner.seen)
}

export function memberPropKey(node: Node): string | undefined {
  if (node.type === 'Identifier')
    return node.name
  if (node.type === 'Literal' && (typeof node.value === 'string' || typeof node.value === 'number'))
    return String(node.value)
  return undefined
}

function mergeObjectTypePrimitives(target: ObjectTypePrimitives, src: ObjectTypePrimitives): void {
  for (const k of src.prims) target.prims.add(k)
  for (const k of src.numPrims) target.numPrims.add(k)
  for (const k of src.strPrims) target.strPrims.add(k)
  for (const k of src.primSignals) target.primSignals.add(k)
  for (const k of src.arrayProps) target.arrayProps.add(k)
  for (const [k, v] of src.arrayElemPrims) target.arrayElemPrims.set(k, v)
  for (const [k, v] of src.arrayElemObjInfo) target.arrayElemObjInfo.set(k, v)
  for (const [k, v] of src.primArrayElemKinds) target.primArrayElemKinds.set(k, v)
  for (const [k, v] of src.nestedPrims) target.nestedPrims.set(k, v)
}

function collectMembersPrimitives(members: readonly Node[], out: ObjectTypePrimitives, types?: LocalTypeMap, seen?: ReadonlySet<string>): void {
  for (const m of members) {
    if (m.type !== 'TSPropertySignature' || m.computed)
      continue
    const key = memberPropKey(m.key)
    if (key === undefined)
      continue
    out.prims.delete(key)
    out.numPrims.delete(key)
    out.strPrims.delete(key)
    out.primSignals.delete(key)
    out.arrayProps.delete(key)
    out.arrayElemPrims.delete(key)
    out.arrayElemObjInfo.delete(key)
    out.primArrayElemKinds.delete(key)
    out.nestedPrims.delete(key)
    if (m.typeAnnotation == null)
      continue
    const ann = m.typeAnnotation.typeAnnotation
    const kind = primitiveTypeKind(ann, types, seen)
    if (kind !== undefined) {
      out.prims.add(key)
      if (!m.optional) {
        if (kind === 'number')
          out.numPrims.add(key)
        else if (kind === 'string')
          out.strPrims.add(key)
      }
    }
    else if (isPrimitiveSignalTypeNode(ann, types, seen)) {
      out.primSignals.add(key)
    }
    else {
      const arr = unwrapArrayElementType(ann, types, seen)
      if (arr !== undefined) {
        out.arrayProps.add(key)
        const elemKind = primitiveTypeKind(arr.elem, types, arr.seen)
        if (elemKind !== undefined) {
          out.primArrayElemKinds.set(key, elemKind)
        }
        else {
          const elemObj = extractTypeLiteralPrimitives(arr.elem, types, arr.seen)
          if (elemObj !== undefined) {
            out.arrayElemObjInfo.set(key, elemObj)
            if (elemObj.prims.size > 0)
              out.arrayElemPrims.set(key, elemObj.prims)
          }
        }
      }
      else {
        const nested = extractTypeLiteralPrimitives(ann, types, seen)
        if (nested !== undefined && nested.prims.size > 0)
          out.nestedPrims.set(key, nested.prims)
      }
    }
  }
}

function resolveLocalObjectType(name: string, types: LocalTypeMap, seen?: ReadonlySet<string>): ObjectTypePrimitives | undefined {
  const defs = seen?.has(name) ? undefined : types.get(name)
  if (defs === undefined)
    return undefined
  const out = emptyObjPrims()
  let resolved = false
  for (const def of defs) {
    const nextSeen = withTypeParams(seen, name, def)
    if (def.type === 'TSInterfaceDeclaration') {
      resolved = true
      for (const ext of def.extends) {
        const base = ext.expression.type === 'Identifier' ? resolveLocalObjectType(ext.expression.name, types, nextSeen) : undefined
        if (base !== undefined)
          mergeObjectTypePrimitives(out, base)
      }
      collectMembersPrimitives(def.body.body, out, types, nextSeen)
    }
    else if (def.type === 'TSTypeAliasDeclaration') {
      const aliased = extractTypeLiteralPrimitives(def.typeAnnotation, types, nextSeen)
      if (aliased !== undefined) {
        resolved = true
        mergeObjectTypePrimitives(out, aliased)
      }
    }
  }
  return resolved ? out : undefined
}

export function extractTypeLiteralPrimitives(typeNode: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): ObjectTypePrimitives | undefined {
  if (typeNode == null)
    return undefined
  if (typeNode.type === 'TSParenthesizedType' || (typeNode.type === 'TSTypeOperator' && typeNode.operator === 'readonly'))
    return extractTypeLiteralPrimitives(typeNode.typeAnnotation, types, seen)
  if (typeNode.type === 'TSTypeLiteral' || typeNode.type === 'TSInterfaceBody') {
    const out = emptyObjPrims()
    collectMembersPrimitives(typeNode.type === 'TSTypeLiteral' ? typeNode.members : typeNode.body, out, types, seen)
    return out
  }
  if (typeNode.type === 'TSIntersectionType') {
    const out = emptyObjPrims()
    let resolved = false
    for (const part of typeNode.types) {
      const info = extractTypeLiteralPrimitives(part, types, seen)
      if (info !== undefined) {
        resolved = true
        mergeObjectTypePrimitives(out, info)
      }
    }
    return resolved ? out : undefined
  }
  if (typeNode.type === 'TSTypeReference' && typeNode.typeName.type === 'Identifier') {
    const name = typeNode.typeName.name
    if (WRAPPER_OBJECT_TYPES.has(name) && typeNode.typeArguments?.params.length === 1)
      return extractTypeLiteralPrimitives(typeNode.typeArguments.params[0], types, seen)
    return types !== undefined ? resolveLocalObjectType(name, types, seen) : undefined
  }
  return undefined
}

export function extractArrayElementPrimitives(typeNode: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): Set<string> | undefined {
  const arr = unwrapArrayElementType(typeNode, types, seen)
  return arr !== undefined ? extractTypeLiteralPrimitives(arr.elem, types, arr.seen)?.prims : undefined
}

export const PRIMITIVE_GLOBALS = new Set(['String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent'])
export const PRIMITIVE_METHODS = new Set(['toString', 'toFixed', 'toPrecision', 'toExponential', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'toISOString', 'toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd', 'join', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'substring', 'substr', 'charAt', 'charCodeAt', 'codePointAt', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds'])
export const PRIMITIVE_PROPS = new Set(['length', 'byteLength'])
export const PRIMITIVE_IDENTIFIERS = new Set(['undefined', 'NaN', 'Infinity'])

export function isKnownPrimitiveCall(node: CallExpression): boolean {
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

export function rootIdentifierName(node: Node): string | undefined {
  let cur = unwrapExpr(node)
  while (cur.type === 'MemberExpression' || cur.type === 'ChainExpression')
    cur = unwrapExpr(cur.type === 'ChainExpression' ? cur.expression : cur.object)
  return cur.type === 'Identifier' ? cur.name : undefined
}

export function mayReturnNode(node: Node): boolean {
  const cur = unwrapExpr(node)
  if (cur.type === 'CallExpression')
    return !isKnownPrimitiveCall(cur)
  if (cur.type === 'LogicalExpression')
    return mayReturnNode(cur.left) || mayReturnNode(cur.right)
  if (cur.type === 'ConditionalExpression')
    return mayReturnNode(cur.consequent) || mayReturnNode(cur.alternate)
  return false
}

export function markAmbiguousPropObject(name: string, map: Map<string, Set<string>>, ambiguous: Set<string>): void {
  map.delete(name)
  ambiguous.add(name)
}

export function registerTypedParamKeys(name: string, keys: Set<string> | undefined, map: Map<string, Set<string>>, ambiguous: Set<string>): void {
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

export function isSignalCallExpr(node: Node): { kind: 'signal' | 'computed', call: CallExpression } | undefined {
  const cur = unwrapExpr(node)
  if (cur.type !== 'CallExpression')
    return undefined
  const c = cur.callee
  const name = c.type === 'Identifier'
    ? c.name
    : c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier'
      ? c.property.name
      : ''
  return name === 'signal' || name === 'computed' ? { kind: name, call: cur } : undefined
}

function stmtAlwaysReturns(stmt: Statement): boolean {
  if (stmt.type === 'ReturnStatement')
    return true
  if (stmt.type === 'BlockStatement')
    return blockAlwaysReturns(stmt)
  if (stmt.type === 'IfStatement')
    return stmt.alternate !== null && stmtAlwaysReturns(stmt.consequent) && stmtAlwaysReturns(stmt.alternate)
  return false
}

export function blockAlwaysReturns(block: BlockStatement): boolean {
  for (let i = block.body.length - 1; i >= 0; i--) {
    if (stmtAlwaysReturns(block.body[i]!))
      return true
  }
  return false
}
