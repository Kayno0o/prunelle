// TypeScript type-annotation inspection helpers shared by expression analysis and cross-module type resolution.

import type { Node, Program } from 'oxc-parser'

const PRIMITIVE_TS_TYPES = new Set(['TSStringKeyword', 'TSNumberKeyword', 'TSBooleanKeyword', 'TSBigIntKeyword', 'TSSymbolKeyword', 'TSNullKeyword', 'TSUndefinedKeyword', 'TSVoidKeyword', 'TSNeverKeyword', 'TSLiteralType', 'TSTemplateLiteralType'])
const WRAPPER_OBJECT_TYPES = new Set(['Readonly', 'Partial', 'Required'])

export type LocalTypeDef = Extract<Node, { type: 'TSInterfaceDeclaration' | 'TSTypeAliasDeclaration' }>
export type LocalTypeMap = ReadonlyMap<string, readonly LocalTypeDef[]>

export interface ObjectTypePrimitives {
  prims: Set<string>
  primSignals: Set<string>
  arrayElemPrims: Map<string, Set<string>>
  nestedPrims: Map<string, Set<string>>
}

const emptyObjPrims = (): ObjectTypePrimitives => ({ prims: new Set(), primSignals: new Set(), arrayElemPrims: new Map(), nestedPrims: new Map() })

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
  for (const tp of def.typeParameters?.params ?? [])
    next.add(tp.name.name)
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

export function isPrimitiveTypeNode(node: Node | null | undefined, types?: LocalTypeMap, seen?: ReadonlySet<string>): boolean {
  if (node == null)
    return false
  if (PRIMITIVE_TS_TYPES.has(node.type))
    return true
  if (node.type === 'TSParenthesizedType')
    return isPrimitiveTypeNode(node.typeAnnotation, types, seen)
  if (node.type === 'TSUnionType')
    return node.types.length > 0 && node.types.every(t => isPrimitiveTypeNode(t, types, seen))
  if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier') {
    const alias = resolveSingleAlias(node.typeName.name, types, seen)
    return alias !== undefined && isPrimitiveTypeNode(alias.node, types, alias.nextSeen)
  }
  return false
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
  for (const k of src.primSignals) target.primSignals.add(k)
  for (const [k, v] of src.arrayElemPrims) target.arrayElemPrims.set(k, v)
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
    out.primSignals.delete(key)
    out.arrayElemPrims.delete(key)
    out.nestedPrims.delete(key)
    if (m.typeAnnotation == null)
      continue
    const ann = m.typeAnnotation.typeAnnotation
    if (isPrimitiveTypeNode(ann, types, seen))
      out.prims.add(key)
    else if (isPrimitiveSignalTypeNode(ann, types, seen))
      out.primSignals.add(key)
    else {
      const elem = extractArrayElementPrimitives(ann, types, seen)
      if (elem !== undefined && elem.size > 0)
        out.arrayElemPrims.set(key, elem)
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
    else {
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
  if (typeNode == null)
    return undefined
  if (typeNode.type === 'TSParenthesizedType' || (typeNode.type === 'TSTypeOperator' && typeNode.operator === 'readonly'))
    return extractArrayElementPrimitives(typeNode.typeAnnotation, types, seen)
  if (typeNode.type === 'TSArrayType')
    return extractTypeLiteralPrimitives(typeNode.elementType, types, seen)?.prims
  if (typeNode.type === 'TSTypeReference' && typeNode.typeName.type === 'Identifier') {
    const name = typeNode.typeName.name
    const params = typeNode.typeArguments?.params
    if ((name === 'Array' || name === 'ReadonlyArray') && params?.length === 1)
      return extractTypeLiteralPrimitives(params[0], types, seen)?.prims
    const alias = resolveSingleAlias(name, types, seen)
    return alias !== undefined ? extractArrayElementPrimitives(alias.node, types, alias.nextSeen) : undefined
  }
  return undefined
}
