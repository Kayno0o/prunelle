// TypeScript type-annotation inspection helpers shared by expression analysis and cross-module type resolution.

import type { Node, Program } from 'oxc-parser'

const PRIMITIVE_TS_TYPES = new Set(['TSStringKeyword', 'TSNumberKeyword', 'TSBooleanKeyword', 'TSBigIntKeyword', 'TSSymbolKeyword', 'TSNullKeyword', 'TSUndefinedKeyword', 'TSVoidKeyword', 'TSNeverKeyword', 'TSLiteralType', 'TSTemplateLiteralType'])
const WRAPPER_OBJECT_TYPES = new Set(['Readonly', 'Partial', 'Required'])

export type PrimitiveKind = 'number' | 'string' | 'primitive'

export type ExternalValueDef =
  | { type: 'ExternalVarType', typeAnnotation: Node }
  | { type: 'ExternalFnReturn', returnType: Node }

export type LocalTypeDef = Extract<Node, { type: 'TSInterfaceDeclaration' | 'TSTypeAliasDeclaration' }> | ExternalValueDef
export type LocalTypeMap = ReadonlyMap<string, readonly LocalTypeDef[]>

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

const emptyObjPrims = (): ObjectTypePrimitives => ({
  prims: new Set(),
  numPrims: new Set(),
  strPrims: new Set(),
  primSignals: new Set(),
  arrayProps: new Set(),
  arrayElemPrims: new Map(),
  arrayElemObjInfo: new Map(),
  primArrayElemKinds: new Map(),
  nestedPrims: new Map(),
})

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
