// Which top-level keys of `props.data` a page island reads, so the server sends only those.

import type { ArrowFunctionExpression, Function as OxcFunction, Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { collectPatternNames, unwrapTsExpr } from './shared'

const TS_EXPR_WRAPPERS = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
])

function staticPropKey(prop: Node): string | undefined {
  if (prop.type !== 'Property')
    return undefined
  if (!prop.computed && prop.key.type === 'Identifier')
    return prop.key.name
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string')
    return prop.key.value
  return undefined
}

function extractObjectPatternKeys(pat: Node): string[] | undefined {
  if (pat.type !== 'ObjectPattern')
    return undefined
  const keys: string[] = []
  for (const prop of pat.properties) {
    if (prop.type === 'RestElement')
      return undefined
    const k = staticPropKey(prop)
    if (k === undefined)
      return undefined
    keys.push(k)
  }
  return keys
}

function memberKeyName(node: Node): string | undefined {
  if (node.type !== 'MemberExpression')
    return undefined
  if (!node.computed && node.property.type === 'Identifier')
    return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string')
    return node.property.value
  return undefined
}

function unwrapParamPattern(param: Node): Node {
  return param.type === 'AssignmentPattern' ? param.left : param
}

function resolveDefaultFunction(
  program: Program,
  defaultLocal: string | undefined,
  localInits: ReadonlyMap<string, Node>,
): OxcFunction | ArrowFunctionExpression | undefined {
  const localFns = new Map<string, OxcFunction>()
  for (const stmt of program.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id !== null)
      localFns.set(stmt.id.name, stmt)
    else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'FunctionDeclaration' && stmt.declaration.id !== null)
      localFns.set(stmt.declaration.id.name, stmt.declaration)
  }

  const unwrapTarget = (node: Node | undefined, depth = 0): OxcFunction | ArrowFunctionExpression | undefined => {
    if (node === undefined || depth > 4)
      return undefined
    const inner = unwrapTsExpr(node)
    if (inner.type === 'FunctionDeclaration' || inner.type === 'FunctionExpression' || inner.type === 'ArrowFunctionExpression')
      return inner
    if (inner.type === 'Identifier')
      return localFns.get(inner.name) ?? unwrapTarget(localInits.get(inner.name), depth + 1)
    return undefined
  }

  for (const stmt of program.body) {
    if (stmt.type === 'ExportDefaultDeclaration')
      return unwrapTarget(stmt.declaration)
  }
  if (defaultLocal !== undefined)
    return localFns.get(defaultLocal) ?? unwrapTarget(localInits.get(defaultLocal))
  return undefined
}

type ParamTarget =
  | { kind: 'done', keys: string[] | undefined }
  | { kind: 'track', dataVar?: string | undefined, propsVar?: string | undefined }

function resolveDataParam(firstParam: Node): ParamTarget {
  if (firstParam.type === 'Identifier')
    return { kind: 'track', propsVar: firstParam.name }
  if (firstParam.type !== 'ObjectPattern')
    return { kind: 'done', keys: undefined }
  let dataProp: Node | undefined
  for (const prop of firstParam.properties) {
    if (prop.type === 'RestElement')
      return { kind: 'done', keys: undefined }
    const key = staticPropKey(prop)
    // A computed/non-static key in the props pattern might bind `data`, so bail out safely instead of stripping live keys.
    if (key === undefined)
      return { kind: 'done', keys: undefined }
    if (key === 'data')
      dataProp = prop
  }
  if (dataProp === undefined || dataProp.type !== 'Property')
    return { kind: 'done', keys: [] }
  const binding = unwrapParamPattern(dataProp.value)
  if (binding.type === 'ObjectPattern') {
    const nested = extractObjectPatternKeys(binding)
    return { kind: 'done', keys: nested === undefined ? undefined : [...new Set(nested)].sort() }
  }
  return binding.type === 'Identifier' ? { kind: 'track', dataVar: binding.name } : { kind: 'done', keys: undefined }
}

interface DataScanState {
  fn: OxcFunction | ArrowFunctionExpression
  dataVar: string | undefined
  propsVar: string | undefined
  keys: Set<string>
  escaped: boolean
  ancestors: Node[]
}

function isNonReferenceIdent(ast: Node, parent: Node | undefined): boolean {
  if (parent === undefined)
    return false
  return (parent.type === 'MemberExpression' && !parent.computed && parent.property === ast)
    || (parent.type === 'Property' && !parent.computed && parent.key === ast && !parent.shorthand)
    || (parent.type === 'VariableDeclarator' && parent.id === ast)
    || (parent.type === 'LabeledStatement' && parent.label === ast)
    || (parent.type === 'FunctionDeclaration' && parent.id === ast)
    || (parent.type === 'FunctionExpression' && parent.id === ast)
}

function recordDataAccess(holder: Node | undefined, target: Node, state: DataScanState): void {
  if (holder?.type === 'MemberExpression' && holder.object === target) {
    const k = memberKeyName(holder)
    if (k === undefined)
      state.escaped = true
    else
      state.keys.add(k)
  }
  else if (holder?.type === 'VariableDeclarator' && holder.init === target) {
    const nested = extractObjectPatternKeys(holder.id)
    if (nested === undefined)
      state.escaped = true
    else
      for (const k of nested) state.keys.add(k)
  }
  else {
    state.escaped = true
  }
}

function checkIdentifierDataRef(ast: Extract<Node, { type: 'Identifier' }>, state: DataScanState): void {
  const { ancestors, dataVar, propsVar } = state
  const parent = ancestors[ancestors.length - 1]
  if (isNonReferenceIdent(ast, parent))
    return
  if (dataVar !== undefined && ast.name === dataVar) {
    recordDataAccess(parent, ast, state)
    return
  }
  if (propsVar === undefined || ast.name !== propsVar)
    return
  if (parent?.type !== 'MemberExpression' || parent.object !== ast) {
    state.escaped = true
    return
  }
  const propName = memberKeyName(parent)
  if (propName === undefined) {
    state.escaped = true
    return
  }
  if (propName !== 'data')
    return
  const grand = ancestors[ancestors.length - 2]
  const holder = grand?.type === 'ChainExpression' ? ancestors[ancestors.length - 3] : grand
  const target = grand?.type === 'ChainExpression' ? grand : parent
  recordDataAccess(holder, target, state)
}

function walkDataPatternDefaults(pattern: Node | null | undefined, state: DataScanState): void {
  if (state.escaped || pattern === null || pattern === undefined)
    return
  switch (pattern.type) {
    case 'AssignmentPattern':
      walkDataPatternDefaults(pattern.left, state)
      walkDataNode(pattern.right, state)
      return
    case 'RestElement':
      walkDataPatternDefaults(pattern.argument, state)
      return
    case 'TSParameterProperty':
      walkDataPatternDefaults(pattern.parameter, state)
      return
    case 'ArrayPattern':
      for (const el of pattern.elements)
        walkDataPatternDefaults(el, state)
      return
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          walkDataPatternDefaults(prop.argument, state)
        }
        else {
          if (prop.computed)
            walkDataNode(prop.key, state)
          walkDataPatternDefaults(prop.value, state)
        }
      }
  }
}

function walkInnerFunction(innerFn: OxcFunction | ArrowFunctionExpression, state: DataScanState): void {
  const shadowed = new Set<string>()
  if (innerFn.type !== 'ArrowFunctionExpression' && innerFn.id !== null)
    shadowed.add(innerFn.id.name)
  const shadowsTarget = (): boolean =>
    (state.dataVar !== undefined && shadowed.has(state.dataVar))
    || (state.propsVar !== undefined && shadowed.has(state.propsVar))
  if (shadowsTarget())
    return
  for (const p of innerFn.params) {
    walkDataPatternDefaults(p, state)
    collectPatternNames(p, shadowed)
    if (shadowsTarget())
      return
  }
  if (innerFn.body !== null)
    walkDataNode(innerFn.body, state)
}

function walkDataNode(node: unknown, state: DataScanState): void {
  if (state.escaped || node === null || typeof node !== 'object')
    return
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++)
      walkDataNode(node[i], state)
    return
  }
  const ast = node as Node
  const type = ast.type
  if (typeof type !== 'string')
    return
  if (type.startsWith('TS')) {
    if (TS_EXPR_WRAPPERS.has(type))
      walkDataNode((ast as { expression?: unknown }).expression, state)
    return
  }
  if (ast !== state.fn && (type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression')) {
    walkInnerFunction(ast as OxcFunction | ArrowFunctionExpression, state)
    return
  }
  if (type === 'Identifier')
    checkIdentifierDataRef(ast, state)

  state.ancestors.push(ast)
  const childKeys = visitorKeys[type]
  if (childKeys !== undefined) {
    const rec = ast as unknown as Record<string, unknown>
    for (let i = 0; i < childKeys.length; i++) {
      const val = rec[childKeys[i]!]
      if (val !== null && typeof val === 'object')
        walkDataNode(val, state)
    }
  }
  state.ancestors.pop()
}

/** Statically bounds which top-level keys of `props.data` a page island reads; returns `undefined` if `data` escapes. */
export function analyzeDefaultDataKeys(
  program: Program,
  defaultLocal: string | undefined,
  localInits: ReadonlyMap<string, Node>,
): string[] | undefined {
  const fn = resolveDefaultFunction(program, defaultLocal, localInits)
  if (fn === undefined || fn.body === null)
    return undefined
  if (fn.params.length === 0)
    return []

  const target = resolveDataParam(unwrapParamPattern(fn.params[0]!))
  if (target.kind === 'done')
    return target.keys

  const state: DataScanState = {
    fn,
    dataVar: target.dataVar,
    propsVar: target.propsVar,
    keys: new Set<string>(),
    escaped: false,
    ancestors: [],
  }
  // Walk outer parameter defaults (e.g. `function Page({ data, title = data.title })`) before the body.
  for (const p of fn.params)
    walkDataPatternDefaults(p, state)
  walkDataNode(fn.body, state)
  return state.escaped ? undefined : [...state.keys].sort()
}
