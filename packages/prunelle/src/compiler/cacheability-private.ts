// Private-read analysis for cached routes: tracks `ctx`/`props`/`request`/`headers` aliases,
// header inspections, and helper calls across same-file and local-module boundaries.

import type { ArrowFunctionExpression, Function as OxcFunction, Node, Program } from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import { visitorKeys } from 'oxc-parser'
import { walk } from './ast'
import { collectPatternNames, EVENT_ATTR, jsxTagName, resolvePrunelleTag, staticLiteral, unwrapTsExpr } from './shared'

export const PRIVATE_CTX_PROPS = new Set(['cookies', 'locals', 'consent', 'ip'])
export const PRIVATE_PAGE_PROPS = new Set(['locals', 'cookies', 'consent', 'ip'])
export const PRIVATE_SERVER_IMPORTS = new Set(['getActionError', 'currentRequest'])
const PRIVATE_HEADERS = new Set(['cookie', 'authorization'])
const BULK_HEADER_METHODS = new Set(['entries', 'values', 'keys', 'forEach', 'toJSON', 'getSetCookie'])
const PRIVATE_TAGS = new Set(['ConsentGate', 'ConsentBanner', 'ConsentPreferences'])
const CLIENT_CALLBACK_CALLEES = new Set(['onMount', 'effect', 'onCleanup', 'listen', 'every'])
const TS_EXPR_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSInstantiationExpression'])

export interface PrivateReadHit {
  what: string
  offset: number
}

export interface PrivateGraphView {
  readonly analyses: ReadonlyMap<string, ModuleAnalysis>
  localDeps(file: string): readonly string[]
  resolve?(from: string, specifier: string): string | undefined
}

type AliasKind = 'param' | 'request' | 'headers' | 'shadowed'
type ScopeMap = Map<string, AliasKind>

export function staticStringOrNumber(node: Node): { ok: true, value: string | number } | { ok: false, isLiteral: boolean } {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'TemplateLiteral' && inner.expressions.length === 0 && inner.quasis.length === 1)
    return { ok: true, value: inner.quasis[0]!.value.cooked ?? inner.quasis[0]!.value.raw }
  const lit = staticLiteral(inner)
  if (!lit.ok)
    return { ok: false, isLiteral: false }
  return typeof lit.value === 'string' || typeof lit.value === 'number'
    ? { ok: true, value: lit.value }
    : { ok: false, isLiteral: true }
}

export function propKeyName(prop: Node): string | undefined {
  if (prop.type !== 'Property')
    return undefined
  if (!prop.computed && prop.key.type === 'Identifier')
    return prop.key.name
  return prop.key.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : undefined
}

export function memberPropName(node: Extract<Node, { type: 'MemberExpression' }>): string | undefined {
  if (!node.computed && node.property.type === 'Identifier')
    return node.property.name
  return node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : undefined
}

function collectTopLevelFns(program: Program): { fns: Map<string, OxcFunction>, inits: Map<string, Node> } {
  const fns = new Map<string, OxcFunction>()
  const inits = new Map<string, Node>()
  const add = (node: Node): void => {
    if (node.type === 'FunctionDeclaration' && node.id !== null)
      fns.set(node.id.name, node)
    else if (node.type === 'VariableDeclaration')
      for (const d of node.declarations) if (d.id.type === 'Identifier' && d.init !== null) inits.set(d.id.name, d.init)
  }
  for (const stmt of program.body)
    add(stmt.type === 'ExportNamedDeclaration' && stmt.declaration !== null ? stmt.declaration : stmt)
  return { fns, inits }
}

function unwrapFn(node: Node | undefined, fns: ReadonlyMap<string, OxcFunction>, inits: ReadonlyMap<string, Node>, depth = 0): OxcFunction | ArrowFunctionExpression | undefined {
  if (node === undefined || depth > 4)
    return undefined
  const inner = unwrapTsExpr(node)
  if (inner.type === 'FunctionDeclaration' || inner.type === 'FunctionExpression' || inner.type === 'ArrowFunctionExpression')
    return inner
  return inner.type === 'Identifier' ? fns.get(inner.name) ?? unwrapFn(inits.get(inner.name), fns, inits, depth + 1) : undefined
}

export function findExportedFunction(program: Program, exportName: string): OxcFunction | ArrowFunctionExpression | undefined {
  const { fns, inits } = collectTopLevelFns(program)
  for (const stmt of program.body) {
    if (exportName === 'default' && stmt.type === 'ExportDefaultDeclaration')
      return unwrapFn(stmt.declaration, fns, inits)
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type')
      continue
    if (stmt.declaration?.type === 'FunctionDeclaration' && stmt.declaration.id?.name === exportName)
      return stmt.declaration
    if (stmt.declaration?.type === 'VariableDeclaration') {
      for (const d of stmt.declaration.declarations) {
        if (d.id.type === 'Identifier' && d.id.name === exportName)
          return unwrapFn(d.init ?? undefined, fns, inits)
      }
    }
    for (const spec of stmt.specifiers) {
      const exp = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value
      if (exp === exportName && stmt.source === null && spec.local.type === 'Identifier')
        return fns.get(spec.local.name) ?? unwrapFn(inits.get(spec.local.name), fns, inits)
    }
  }
  return undefined
}

const unwrapParam = (param: Node): Node => (param.type === 'AssignmentPattern' ? param.left : param)

function headerOwner(obj: Node): string {
  const inner = unwrapTsExpr(obj)
  return inner.type === 'MemberExpression' && inner.object.type === 'Identifier' && inner.object.name === 'ctx' ? 'ctx' : 'request'
}

// `request`, `req`, `ctx`, `ctx.request` or an alias the walk tracked: a `.headers` of anything else (a fetch `Response`, a local record) is not the visitor's.
function isRequestExpr(node: Node, lookupAlias: (name: string) => AliasKind | undefined): boolean {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'Identifier') {
    const kind = lookupAlias(inner.name)
    return kind === 'request' || kind === 'param' || (kind === undefined && (inner.name === 'request' || inner.name === 'req' || inner.name === 'ctx'))
  }
  return inner.type === 'MemberExpression' && memberPropName(inner) === 'request'
}

function isHeadersExpr(node: Node, lookupAlias: (name: string) => AliasKind | undefined, allowBareHeaders: boolean): boolean {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'Identifier') {
    const kind = lookupAlias(inner.name)
    return kind === 'headers' || (allowBareHeaders && kind === undefined && inner.name === 'headers')
  }
  return inner.type === 'MemberExpression' && memberPropName(inner) === 'headers' && isRequestExpr(inner.object, lookupAlias)
}

export function checkHeaderCall(
  node: Extract<Node, { type: 'CallExpression' }>,
  lookupAlias: (name: string) => AliasKind | undefined = () => undefined,
  allowBareHeaders = false,
): string | undefined {
  const callee = unwrapTsExpr(node.callee)
  if (callee.type !== 'MemberExpression' || !isHeadersExpr(callee.object, lookupAlias, allowBareHeaders))
    return undefined
  const method = memberPropName(callee)
  const owner = headerOwner(callee.object)
  if (method === 'get' || method === 'has') {
    const firstArg = node.arguments[0]
    if (firstArg === undefined || firstArg.type === 'SpreadElement')
      return `${owner}.headers.${method}(...)`
    const arg = staticStringOrNumber(firstArg)
    if (!arg.ok || typeof arg.value !== 'string')
      return `${owner}.headers.${method}(...)`
    const header = arg.value.toLowerCase()
    return PRIVATE_HEADERS.has(header) ? `${owner}.headers.${method}('${header}')` : undefined
  }
  return method !== undefined && BULK_HEADER_METHODS.has(method) ? `${owner}.headers.${method}()` : undefined
}

function calleeLabel(node: Node): string {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'Identifier')
    return inner.name
  if (inner.type === 'MemberExpression') {
    const prop = memberPropName(inner)
    if (prop !== undefined)
      return `${calleeLabel(inner.object)}.${prop}`
  }
  return 'helper'
}

function blockScopeNames(block: Extract<Node, { type: 'BlockStatement' }>): Set<string> {
  const scope = new Set<string>()
  for (const stmt of block.body) {
    if (stmt.type === 'VariableDeclaration')
      for (const d of stmt.declarations) collectPatternNames(d.id, scope)
    else if (stmt.type === 'FunctionDeclaration' && stmt.id !== null)
      scope.add(stmt.id.name)
  }
  return scope
}

export interface WalkTrackedOptions {
  fn: OxcFunction | ArrowFunctionExpression
  paramIndex?: number | undefined
  initialKind?: 'param' | 'request' | undefined
  trackedProps: ReadonlySet<string>
  prefix: string
  checkHeaders: boolean
  checkEscapes?: boolean | undefined
  file?: string | undefined
  analysis?: ModuleAnalysis | undefined
  graph?: PrivateGraphView | undefined
  visitedCalls?: Set<string> | undefined
  onHit: (hit: PrivateReadHit) => void
}

interface ResolvedCallee {
  file: string | undefined
  analysis: ModuleAnalysis | undefined
  fn: OxcFunction | ArrowFunctionExpression
  name: string
}

interface WalkState {
  opts: WalkTrackedOptions
  checkEscapes: boolean
  visitedCalls: Set<string>
  scopes: ScopeMap[]
  topFns: { fns: Map<string, OxcFunction>, inits: Map<string, Node> }
  checkedHeaderMembers: WeakSet<Node>
}

function lookupAlias(scopes: readonly ScopeMap[], name: string): AliasKind | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const kind = scopes[i]!.get(name)
    if (kind !== undefined)
      return kind === 'shadowed' ? undefined : kind
  }
  return undefined
}

function resolveImportedFn(
  file: string | undefined,
  analysis: ModuleAnalysis | undefined,
  graph: PrivateGraphView | undefined,
  source: string,
  exportName: string,
  displayName: string,
): ResolvedCallee | undefined {
  if (file === undefined || analysis === undefined || graph?.resolve === undefined)
    return undefined
  const targetFile = graph.resolve(file, source)
  const targetAnalysis = targetFile === undefined ? undefined : graph.analyses.get(targetFile)
  if (targetAnalysis === undefined)
    return undefined
  const targetFn = findExportedFunction(targetAnalysis.program, exportName)
  return targetFn === undefined ? undefined : { file: targetFile, analysis: targetAnalysis, fn: targetFn, name: displayName }
}

function resolveLocalCallee(calleeNode: Node, state: WalkState): ResolvedCallee | undefined {
  const { file, analysis, graph } = state.opts
  const isShadowed = (name: string): boolean => state.scopes.some(s => s.has(name))
  const callee = unwrapTsExpr(calleeNode)
  if (callee.type === 'Identifier' && !isShadowed(callee.name)) {
    const sameFile = unwrapFn(callee, state.topFns.fns, state.topFns.inits)
    if (sameFile !== undefined)
      return { file, analysis, fn: sameFile, name: callee.name }
    for (const imp of analysis?.imports ?? []) {
      const spec = imp.specifiers.find(s => s.local === callee.name && s.imported !== '*')
      if (spec !== undefined)
        return resolveImportedFn(file, analysis, graph, imp.source, spec.imported, callee.name)
    }
    return undefined
  }
  if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && !isShadowed(callee.object.name)) {
    const nsName = callee.object.name
    const prop = memberPropName(callee)
    if (prop === undefined)
      return undefined
    for (const imp of analysis?.imports ?? []) {
      if (imp.specifiers.some(s => s.local === nsName && s.imported === '*'))
        return resolveImportedFn(file, analysis, graph, imp.source, prop, `${nsName}.${prop}`)
    }
  }
  return undefined
}

function bindHeadersFromPattern(pattern: Extract<Node, { type: 'ObjectPattern' }>, scope: ScopeMap): void {
  for (const prop of pattern.properties) {
    if (prop.type === 'Property' && propKeyName(prop) === 'headers') {
      const hv = unwrapParam(prop.value)
      if (hv.type === 'Identifier')
        scope.set(hv.name, 'headers')
    }
  }
}

function bindObjectPattern(
  pattern: Extract<Node, { type: 'ObjectPattern' }>,
  trackedProps: ReadonlySet<string>,
  prefix: string,
  checkHeaders: boolean,
  scope: ScopeMap,
  onHit: (hit: PrivateReadHit) => void,
): void {
  for (const prop of pattern.properties) {
    if (prop.type === 'RestElement') {
      if (prop.argument.type === 'Identifier')
        scope.set(prop.argument.name, 'param')
      continue
    }
    const key = propKeyName(prop)
    if (key !== undefined && trackedProps.has(key))
      onHit({ what: `${prefix}${key}`, offset: prop.start })
    if (!checkHeaders || key !== 'request')
      continue
    const val = unwrapParam(prop.value)
    if (val.type === 'Identifier')
      scope.set(val.name, 'request')
    else if (val.type === 'ObjectPattern')
      bindHeadersFromPattern(val, scope)
  }
}

function exprAliasKind(node: Node, lookup: (name: string) => AliasKind | undefined, checkHeaders: boolean): AliasKind | undefined {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'Identifier')
    return lookup(inner.name)
  if (inner.type === 'MemberExpression' && checkHeaders) {
    const key = memberPropName(inner)
    const obj = unwrapTsExpr(inner.object)
    if (key === 'request' && obj.type === 'Identifier' && lookup(obj.name) === 'param')
      return 'request'
    if (key === 'headers' && isRequestExpr(obj, lookup))
      return 'headers'
  }
  return undefined
}

function followOrFlagCall(state: WalkState, calleeNode: Node, argIdx: number, argKind: 'param' | 'request', callOffset: number): void {
  const { opts, visitedCalls } = state
  const targetLabel = argKind === 'request' ? 'request' : (opts.prefix === 'ctx.' ? 'ctx' : 'props')
  const resolved = resolveLocalCallee(calleeNode, state)
  if (resolved === undefined) {
    opts.onHit({ what: `${targetLabel} via ${calleeLabel(calleeNode)}()`, offset: callOffset })
    return
  }
  if (resolved.fn.params.length <= argIdx)
    return
  if (resolved.fn.params.slice(0, argIdx + 1).some(p => p.type === 'RestElement')) {
    opts.onHit({ what: `${targetLabel} via ${calleeLabel(calleeNode)}()`, offset: callOffset })
    return
  }
  const callKey = `${resolved.file ?? ''}:${resolved.fn.start}:${argIdx}:${argKind}`
  if (visitedCalls.has(callKey))
    return
  visitedCalls.add(callKey)
  walkTrackedFunction({
    fn: resolved.fn,
    paramIndex: argIdx,
    initialKind: argKind,
    trackedProps: opts.trackedProps,
    prefix: argKind === 'param' ? opts.prefix : '',
    checkHeaders: true,
    checkEscapes: true,
    file: resolved.file,
    analysis: resolved.analysis,
    graph: opts.graph,
    visitedCalls,
    onHit: hit => opts.onHit({ what: `${hit.what} (via ${resolved.name}())`, offset: callOffset }),
  })
}

function inspectCallArgs(state: WalkState, calleeNode: Node, args: readonly Node[], callOffset: number): void {
  const lookup = (name: string): AliasKind | undefined => lookupAlias(state.scopes, name)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const expr = arg.type === 'SpreadElement' ? unwrapTsExpr(arg.argument) : unwrapTsExpr(arg)
    if (state.opts.checkHeaders && isHeadersExpr(expr, lookup, true)) {
      state.opts.onHit({ what: `${headerOwner(expr)}.headers`, offset: arg.start })
      continue
    }
    if (!state.checkEscapes)
      continue
    const kind = exprAliasKind(expr, lookup, state.opts.checkHeaders)
    if (kind === 'param' || kind === 'request')
      followOrFlagCall(state, calleeNode, i, kind, callOffset)
  }
}

function inspectDeclarator(ast: Extract<Node, { type: 'VariableDeclarator' }>, state: WalkState): void {
  if (ast.init === null)
    return
  const { opts, scopes } = state
  const kind = exprAliasKind(ast.init, name => lookupAlias(scopes, name), opts.checkHeaders)
  if (kind === undefined || kind === 'shadowed')
    return
  const top = scopes[scopes.length - 1]!
  if (ast.id.type === 'Identifier')
    top.set(ast.id.name, kind)
  else if (ast.id.type === 'ObjectPattern' && kind === 'param')
    bindObjectPattern(ast.id, opts.trackedProps, opts.prefix, opts.checkHeaders, top, opts.onHit)
  else if (ast.id.type === 'ObjectPattern' && kind === 'request' && opts.checkHeaders)
    bindHeadersFromPattern(ast.id, top)
}

function inspectMemberAccess(ast: Extract<Node, { type: 'MemberExpression' }>, state: WalkState): void {
  const { opts, scopes, checkEscapes, checkedHeaderMembers } = state
  const lookup = (name: string): AliasKind | undefined => lookupAlias(scopes, name)
  const obj = unwrapTsExpr(ast.object)
  const objKind = obj.type === 'Identifier' ? lookup(obj.name) : undefined
  if (objKind === 'param') {
    const key = memberPropName(ast)
    if (key !== undefined && opts.trackedProps.has(key))
      opts.onHit({ what: `${opts.prefix}${key}`, offset: ast.start })
    else if (checkEscapes && ast.computed && key === undefined)
      opts.onHit({ what: `${opts.prefix}[...]`, offset: ast.start })
    return
  }
  if (!opts.checkHeaders || checkedHeaderMembers.has(ast) || !isHeadersExpr(obj, lookup, true))
    return
  const key = memberPropName(ast)
  if (key !== undefined && PRIVATE_HEADERS.has(key.toLowerCase()))
    opts.onHit({ what: `${headerOwner(obj)}.headers['${key.toLowerCase()}']`, offset: ast.start })
  else if (ast.computed && key === undefined)
    opts.onHit({ what: `${headerOwner(obj)}.headers[...]`, offset: ast.start })
}

function inspectCallNode(ast: Extract<Node, { type: 'CallExpression' }>, state: WalkState): void {
  const { opts, scopes, checkedHeaderMembers } = state
  if (opts.checkHeaders) {
    const lookup = (name: string): AliasKind | undefined => lookupAlias(scopes, name)
    const callee = unwrapTsExpr(ast.callee)
    if (callee.type === 'MemberExpression' && isHeadersExpr(callee.object, lookup, true)) {
      checkedHeaderMembers.add(callee)
      const headerHit = checkHeaderCall(ast, lookup, true)
      if (headerHit !== undefined)
        opts.onHit({ what: headerHit, offset: ast.start })
    }
  }
  inspectCallArgs(state, ast.callee, ast.arguments, ast.start)
}

function inspectTrackedNode(ast: Node, state: WalkState): void {
  const { opts, scopes, checkEscapes } = state
  const lookup = (name: string): AliasKind | undefined => lookupAlias(scopes, name)
  if (ast.type === 'VariableDeclarator')
    return inspectDeclarator(ast, state)
  if (ast.type === 'AssignmentExpression' && ast.left.type === 'Identifier') {
    const kind = exprAliasKind(ast.right, lookup, opts.checkHeaders)
    if (kind !== undefined && kind !== 'shadowed')
      scopes[scopes.length - 1]!.set(ast.left.name, kind)
    return
  }
  if (ast.type === 'CallExpression')
    return inspectCallNode(ast, state)
  if (ast.type === 'NewExpression')
    return inspectCallArgs(state, ast.callee, ast.arguments, ast.start)
  if (ast.type === 'MemberExpression')
    return inspectMemberAccess(ast, state)
  if (ast.type === 'SpreadElement') {
    if (opts.checkHeaders && isHeadersExpr(ast.argument, lookup, true))
      opts.onHit({ what: `${headerOwner(ast.argument)}.headers`, offset: ast.start })
    else if (checkEscapes && exprAliasKind(ast.argument, lookup, opts.checkHeaders) === 'param')
      opts.onHit({ what: `${opts.prefix === 'ctx.' ? 'ctx' : 'props'} spread`, offset: ast.start })
  }
  else if (ast.type === 'JSXSpreadAttribute' && checkEscapes && exprAliasKind(ast.argument, lookup, opts.checkHeaders) === 'param') {
    opts.onHit({ what: `${opts.prefix === 'ctx.' ? 'ctx' : 'props'} spread`, offset: ast.start })
  }
  else if (ast.type === 'ForOfStatement' && opts.checkHeaders && isHeadersExpr(ast.right, lookup, true)) {
    opts.onHit({ what: `${headerOwner(ast.right)}.headers`, offset: ast.right.start })
  }
}

export function walkTrackedFunction(options: WalkTrackedOptions): void {
  const { fn, trackedProps, checkHeaders, analysis, onHit } = options
  const paramIndex = options.paramIndex ?? 0
  const initialKind = options.initialKind ?? 'param'
  if (fn.body === null || fn.params.length <= paramIndex)
    return
  const rawParam = fn.params[paramIndex]!
  if (rawParam.type === 'RestElement')
    return
  const param = unwrapParam(rawParam)
  const rootScope: ScopeMap = new Map()
  if (param.type === 'Identifier')
    rootScope.set(param.name, initialKind)
  else if (param.type === 'ObjectPattern' && initialKind === 'param')
    bindObjectPattern(param, trackedProps, '', checkHeaders, rootScope, onHit)
  else if (param.type === 'ObjectPattern')
    bindHeadersFromPattern(param, rootScope)

  const state: WalkState = {
    opts: options,
    checkEscapes: options.checkEscapes === true,
    visitedCalls: options.visitedCalls ?? new Set(),
    scopes: [rootScope],
    topFns: analysis !== undefined ? collectTopLevelFns(analysis.program) : { fns: new Map(), inits: new Map() },
    checkedHeaderMembers: new WeakSet(),
  }

  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object')
      return
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i])
      return
    }
    const ast = node as Node
    if (typeof ast.type !== 'string')
      return
    if (ast.type.startsWith('TS')) {
      if (TS_EXPR_WRAPPERS.has(ast.type)) visit((ast as { expression?: unknown }).expression)
      return
    }
    if (ast !== fn && (ast.type === 'FunctionDeclaration' || ast.type === 'FunctionExpression' || ast.type === 'ArrowFunctionExpression')) {
      const inner = ast as OxcFunction | ArrowFunctionExpression
      const scope: ScopeMap = new Map()
      if (inner.type !== 'ArrowFunctionExpression' && inner.id !== null) scope.set(inner.id.name, 'shadowed')
      const names = new Set<string>()
      for (const p of inner.params) collectPatternNames(p, names)
      for (const name of names) scope.set(name, 'shadowed')
      state.scopes.push(scope)
      if (inner.body !== null) visit(inner.body)
      state.scopes.pop()
      return
    }
    if (ast.type === 'BlockStatement' && ast !== fn.body) {
      const scope: ScopeMap = new Map()
      for (const name of blockScopeNames(ast)) scope.set(name, 'shadowed')
      state.scopes.push(scope)
      for (const stmt of ast.body) visit(stmt)
      state.scopes.pop()
      return
    }
    inspectTrackedNode(ast, state)
    const keys = visitorKeys[ast.type]
    if (keys === undefined)
      return
    const rec = ast as unknown as Record<string, unknown>
    for (let i = 0; i < keys.length; i++) {
      const val = rec[keys[i]!]
      if (val !== null && typeof val === 'object') visit(val)
    }
  }
  visit(fn.body)
}

export function findModulePrivateHits(
  analysis: ModuleAnalysis,
  includeLoad: boolean,
  isPageOrLayout = true,
  file?: string,
  graph?: PrivateGraphView,
): PrivateReadHit[] {
  const hits: PrivateReadHit[] = []
  const seenOffsets = new Set<number>()
  const push = (hit: PrivateReadHit): void => {
    if (!seenOffsets.has(hit.offset)) {
      seenOffsets.add(hit.offset)
      hits.push(hit)
    }
  }
  const persistedLocals = new Set<string>()
  const prunelleNamespaces = new Set<string>()
  for (const imp of analysis.imports) {
    if (imp.source === 'prunelle/server') {
      for (const spec of imp.specifiers) {
        if (PRIVATE_SERVER_IMPORTS.has(spec.imported))
          push({ what: `${spec.imported}()`, offset: imp.start })
      }
    }
    else if (imp.source === 'prunelle' || imp.source === 'prunelle/reactivity') {
      for (const spec of imp.specifiers) {
        if (spec.imported === 'persisted')
          persistedLocals.add(spec.local)
        else if (spec.imported === '*')
          prunelleNamespaces.add(spec.local)
      }
    }
  }
  const isPersistedCookieCall = (node: Extract<Node, { type: 'CallExpression' }>): boolean => {
    const callee = unwrapTsExpr(node.callee)
    if (callee.type !== 'MemberExpression' || memberPropName(callee) !== 'cookie')
      return false
    const obj = unwrapTsExpr(callee.object)
    if (obj.type === 'Identifier')
      return persistedLocals.has(obj.name)
    return obj.type === 'MemberExpression' && memberPropName(obj) === 'persisted' && obj.object.type === 'Identifier' && prunelleNamespaces.has(obj.object.name)
  }
  walk(analysis.program, (node) => {
    if (!isPageOrLayout && node.type === 'JSXAttribute' && node.name.type === 'JSXIdentifier' && EVENT_ATTR.test(node.name.name))
      return false
    if (!isPageOrLayout && node.type === 'CallExpression' && node.callee.type === 'Identifier' && CLIENT_CALLBACK_CALLEES.has(node.callee.name))
      return false
    if (node.type === 'JSXOpeningElement') {
      const tag = resolvePrunelleTag(jsxTagName(node.name), analysis.imports)
      if (tag !== undefined && PRIVATE_TAGS.has(tag))
        push({ what: `<${tag}>`, offset: node.start })
    }
    else if (node.type === 'CallExpression') {
      if ((persistedLocals.size > 0 || prunelleNamespaces.size > 0) && isPersistedCookieCall(node))
        push({ what: 'persisted.cookie()', offset: node.start })
      if (!isPageOrLayout) {
        const headerCall = checkHeaderCall(node)
        if (headerCall !== undefined)
          push({ what: headerCall, offset: node.start })
      }
    }
    return undefined
  })
  if (includeLoad) {
    const loadFn = findExportedFunction(analysis.program, 'load')
    if (loadFn !== undefined)
      walkTrackedFunction({ fn: loadFn, trackedProps: PRIVATE_CTX_PROPS, prefix: 'ctx.', checkHeaders: true, checkEscapes: true, file, analysis, graph, onHit: push })
  }
  if (isPageOrLayout) {
    const defaultFn = findExportedFunction(analysis.program, 'default')
    if (defaultFn !== undefined)
      walkTrackedFunction({ fn: defaultFn, trackedProps: PRIVATE_PAGE_PROPS, prefix: '', checkHeaders: true, checkEscapes: true, file, analysis, graph, onHit: push })
  }
  return hits
}
