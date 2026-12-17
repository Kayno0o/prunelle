// What server code may not render: props an island cannot receive, a handler/ref or `$hydrate` on a component that is not an island, an async component outside <Suspense>. `prunelle build` and `prunelle check` both run these rules.

import type { Node } from 'oxc-parser'
import type { ModuleAnalysis } from '../compiler/analyze'
import type { IslandPlan, StaticTag } from './islands'
import { visitorKeys } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { statementKeptBy } from '../compiler/interactivity'
import { hydrateMistake } from '../compiler/mistakes'
import { collectPatternNames, isComponentTag, isJsxNode, jsxTagName, resolvePrunelleTag, unwrapTsExpr } from '../compiler/shared'
import { findSpreadInteractiveAttr } from '../compiler/spread-handlers'
import { isInNodeModules } from './files'

const SERIALIZABLE_NEW_CTORS = new Set(['Date', 'Map', 'Set', 'URL', 'RegExp'])
const FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'])
const EVENT_PROP_RE = /^on[A-Z]/

type BindingKind = 'fn' | 'param' | 'import' | 'local'
interface ScopeBinding { kind: BindingKind, init?: Node | undefined }
type FnScope = Map<string, ScopeBinding>

function bindFnStatements(scope: FnScope, statements: readonly Node[]): void {
  for (const stmt of statements) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier') {
          const init = d.init === null ? undefined : unwrapTsExpr(d.init)
          scope.set(d.id.name, { kind: init !== undefined && FUNCTION_TYPES.has(init.type) ? 'fn' : 'local', init })
        }
        else {
          const names = new Set<string>()
          collectPatternNames(d.id, names)
          for (const n of names)
            scope.set(n, { kind: 'local' })
        }
      }
    }
    else if (decl?.type === 'FunctionDeclaration' && decl.id !== null) {
      scope.set(decl.id.name, { kind: 'fn', init: decl })
    }
    else if (decl?.type === 'ClassDeclaration' && decl.id !== null) {
      scope.set(decl.id.name, { kind: 'local' })
    }
    else if (decl?.type === 'ImportDeclaration') {
      if (decl.importKind === 'type')
        continue
      for (const spec of decl.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.importKind === 'type')
          continue
        scope.set(spec.local.name, { kind: 'import' })
      }
    }
  }
}

function fnScopeOf(node: Node): FnScope | undefined {
  const scope: FnScope = new Map()
  switch (node.type) {
    case 'Program':
    case 'BlockStatement':
    case 'StaticBlock':
      bindFnStatements(scope, node.body)
      return scope
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      if (node.type === 'FunctionExpression' && node.id !== null)
        scope.set(node.id.name, { kind: 'fn', init: node })
      const names = new Set<string>()
      for (const param of node.params)
        collectPatternNames(param, names)
      for (const n of names)
        scope.set(n, { kind: 'param' })
      return scope
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const head = node.type === 'ForStatement' ? node.init : node.left
      if (head?.type === 'VariableDeclaration')
        bindFnStatements(scope, [head])
      return scope
    }
    case 'CatchClause': {
      const names = new Set<string>()
      collectPatternNames(node.param, names)
      for (const n of names)
        scope.set(n, { kind: 'local' })
      return scope
    }
    case 'SwitchStatement':
      for (const c of node.cases)
        bindFnStatements(scope, c.consequent)
      return scope
    default:
      return undefined
  }
}

type Attribute = Extract<Node, { type: 'JSXOpeningElement' }>['attributes'][number]
type LookupBinding = (name: string) => ScopeBinding | undefined

const isFunctionNode = (expr: Node, isLocalFn: (name: string) => boolean): boolean =>
  expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression' || (expr.type === 'Identifier' && isLocalFn(expr.name))

function isFunctionValue(attr: Attribute, isLocalFn: (name: string) => boolean): boolean {
  if (attr.type !== 'JSXAttribute' || attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
    return false
  return isFunctionNode(unwrapTsExpr(attr.value.expression), isLocalFn)
}

function isOmittedOrLiteral(expr: Node): boolean {
  const cur = unwrapTsExpr(expr)
  return cur.type === 'Literal' || cur.type === 'TemplateLiteral' || cur.type === 'ArrayExpression' || cur.type === 'ObjectExpression'
    || (cur.type === 'Identifier' && cur.name === 'undefined')
}

function memberRoot(expr: Extract<Node, { type: 'MemberExpression' }>): Node {
  let cur: Node = unwrapTsExpr(expr.object)
  while (cur.type === 'MemberExpression')
    cur = unwrapTsExpr(cur.object)
  return cur
}

function readsParam(expr: Node, lookup: LookupBinding): boolean {
  let found = false
  walk(expr, (node) => {
    if (found)
      return false
    if (node.type === 'Identifier' && lookup(node.name)?.kind === 'param') {
      found = true
      return false
    }
    return undefined
  })
  return found
}

// Whether an expression passed to `on*` or `ref` on a static component is a non-forwarded handler/ref (inline, local fn, imported fn, or non-param member expression).
function isStaticHandlerExpr(expr: Node, lookup: LookupBinding, seen: Set<string> = new Set()): boolean {
  const cur = unwrapTsExpr(expr)
  if (isOmittedOrLiteral(cur))
    return false
  if (cur.type === 'ArrowFunctionExpression' || cur.type === 'FunctionExpression')
    return true
  if (cur.type === 'ConditionalExpression')
    return isStaticHandlerExpr(cur.consequent, lookup, seen) || isStaticHandlerExpr(cur.alternate, lookup, seen)
  if (cur.type === 'LogicalExpression')
    return cur.operator === '&&' ? isStaticHandlerExpr(cur.right, lookup, seen) : isStaticHandlerExpr(cur.left, lookup, seen) || isStaticHandlerExpr(cur.right, lookup, seen)
  if (cur.type === 'Identifier') {
    const b = lookup(cur.name)
    if (b === undefined || b.kind === 'param')
      return false
    if (b.kind === 'fn' || b.kind === 'import')
      return true
    if (b.init === undefined || seen.has(cur.name) || readsParam(b.init, lookup))
      return false
    seen.add(cur.name)
    const ok = !isOmittedOrLiteral(b.init) && (isStaticHandlerExpr(b.init, lookup, seen) || b.init.type === 'CallExpression')
    seen.delete(cur.name)
    return ok
  }
  if (cur.type === 'MemberExpression') {
    const root = memberRoot(cur)
    if (root.type === 'ObjectExpression')
      return true
    if (root.type !== 'Identifier')
      return false
    const b = lookup(root.name)
    if (b === undefined || b.kind === 'param')
      return false
    return b.kind === 'import' || b.init === undefined || !readsParam(b.init, lookup)
  }
  return false
}

function isStaticHandlerAttr(attr: Attribute, lookup: LookupBinding): boolean {
  if (attr.type !== 'JSXAttribute' || attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
    return false
  return isStaticHandlerExpr(attr.value.expression, lookup)
}

type NestedUnserializable
  = | { kind: 'function', path: string }
    | { kind: 'jsx', path: string }
    | { kind: 'new', path: string, ctor: string }

function collectNestedEntries(expr: Node, path: string): [string, Node][] {
  const entries: [string, Node][] = []
  if (expr.type === 'ArrayExpression') {
    for (const [i, element] of expr.elements.entries()) {
      if (element !== null)
        entries.push([`${path}[${i}]`, element.type === 'SpreadElement' ? element.argument : element])
    }
  }
  else if (expr.type === 'ObjectExpression') {
    for (const prop of expr.properties) {
      if (prop.type === 'SpreadElement') {
        entries.push([path, prop.argument])
        continue
      }
      const key = prop.computed ? undefined : prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined
      if (key !== undefined)
        entries.push([`${path}.${key}`, prop.value])
    }
  }
  return entries
}

// Where the first function, JSX node, or non-serializable `new` instance sits inside an object/array prop; `onlyEvents` counts only a function under an event-named key.
function nestedUnserializable(
  expr: Node,
  isLocalFn: (name: string) => boolean,
  onlyEvents: boolean,
  inits?: ReadonlyMap<string, Node>,
  path = '',
  seen: Set<string> = new Set(),
): NestedUnserializable | undefined {
  const cur = unwrapTsExpr(expr)
  if (cur.type === 'Identifier' && inits !== undefined && !seen.has(cur.name)) {
    const init = inits.get(cur.name)
    if (init !== undefined) {
      seen.add(cur.name)
      const hit = nestedUnserializable(init, isLocalFn, onlyEvents, inits, path, seen)
      seen.delete(cur.name)
      return hit
    }
  }
  if (cur.type === 'ConditionalExpression')
    return nestedUnserializable(cur.consequent, isLocalFn, onlyEvents, inits, path, seen) ?? nestedUnserializable(cur.alternate, isLocalFn, onlyEvents, inits, path, seen)
  if (cur.type === 'LogicalExpression')
    return cur.operator === '&&'
      ? nestedUnserializable(cur.right, isLocalFn, onlyEvents, inits, path, seen)
      : nestedUnserializable(cur.left, isLocalFn, onlyEvents, inits, path, seen) ?? nestedUnserializable(cur.right, isLocalFn, onlyEvents, inits, path, seen)
  for (const [at, node] of collectNestedEntries(cur, path)) {
    const value = unwrapTsExpr(node)
    if (isFunctionNode(value, isLocalFn) && (!onlyEvents || EVENT_PROP_RE.test(at.slice(at.lastIndexOf('.') + 1))))
      return { kind: 'function', path: at }
    if (!onlyEvents && isJsxNode(value))
      return { kind: 'jsx', path: at }
    if (!onlyEvents && value.type === 'NewExpression' && value.callee.type === 'Identifier' && !SERIALIZABLE_NEW_CTORS.has(value.callee.name))
      return { kind: 'new', path: at, ctor: value.callee.name }
    const deeper = nestedUnserializable(value, isLocalFn, onlyEvents, inits, at, seen)
    if (deeper !== undefined)
      return deeper
  }
  return undefined
}

// What server code may not pass into an island: a function, JSX, or a `new` instance that does not serialize.
function islandPropProblems(attributes: readonly Attribute[], tag: string, command: string, isLocalFn: (name: string) => boolean, inits: () => ReadonlyMap<string, Node>): RenderProblem[] {
  const problems: RenderProblem[] = []
  let cachedInits: ReadonlyMap<string, Node> | undefined
  const getInits = (): ReadonlyMap<string, Node> => cachedInits ??= inits()
  for (const attr of attributes) {
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier' || attr.name.name === 'key' || attr.name.name === '$hydrate')
      continue
    if (attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
      continue
    const attrName = attr.name.name
    const expr = unwrapTsExpr(attr.value.expression)
    if (isFunctionValue(attr, isLocalFn)) {
      problems.push({ offset: attr.start, message: `${command}: cannot pass function prop "${attrName}" from a server component into island <${tag}>. Define the handler inside the island or pass serializable data.` })
      continue
    }
    if (isJsxNode(expr)) {
      problems.push({ offset: attr.start, message: `${command}: cannot pass JSX in prop "${attrName}" from a server component into island <${tag}>; pass it as children, which render on the server, or build it inside the island.` })
      continue
    }
    if (expr.type === 'NewExpression' && expr.callee.type === 'Identifier' && !SERIALIZABLE_NEW_CTORS.has(expr.callee.name)) {
      problems.push({ offset: expr.start, message: `${command}: cannot pass non-serializable \`new ${expr.callee.name}()\` prop "${attrName}" into island <${tag}>.` })
      continue
    }
    const nested = nestedUnserializable(expr, isLocalFn, false, expr.type === 'Identifier' ? getInits() : undefined)
    if (nested?.kind === 'function')
      problems.push({ offset: attr.start, message: `${command}: cannot pass the function at "${attrName}${nested.path}" from a server component into island <${tag}>: a function cannot reach the browser. Define it inside the island, or pass data the island turns into one.` })
    else if (nested?.kind === 'jsx')
      problems.push({ offset: attr.start, message: `${command}: cannot pass JSX at "${attrName}${nested.path}" from a server component into island <${tag}>; pass it as children, which render on the server, or build it inside the island.` })
    else if (nested?.kind === 'new')
      problems.push({ offset: attr.start, message: `${command}: cannot pass non-serializable \`new ${nested.ctor}()\` at "${attrName}${nested.path}" into island <${tag}>.` })
  }
  return problems
}

// What server code may not do with a component that is not an island: hydrate it, hand it a handler/ref it can never run, or render it async outside <Suspense>.
function staticTagProblems(element: Extract<Node, { type: 'JSXOpeningElement' }>, tag: string, found: StaticTag | undefined, suspended: boolean, rel: string, command: string, isLocalFn: (name: string) => boolean, lookup: LookupBinding, inits: () => ReadonlyMap<string, Node>): RenderProblem[] {
  const problems: RenderProblem[] = []
  for (const attr of element.attributes) {
    if (attr.type === 'JSXSpreadAttribute' && found !== undefined) {
      const spread = findSpreadInteractiveAttr(attr.argument, inits())
      const what = spread === 'ref' ? 'ref' : 'handler'
      if (spread !== undefined)
        problems.push({ offset: attr.start, message: `${command}: cannot spread ${what === 'ref' ? 'a ref' : `event handler "${spread}"`} into <${tag}>, which is not an island: the server renders it as HTML, so the ${what} never runs. Write the ${what} inside <${tag}>, or render <${tag}> from an island.` })
    }
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier')
      continue
    const attrName = attr.name.name
    if (attrName === '$hydrate')
      problems.push({ offset: attr.start, message: hydrateMistake(tag, rel, true).message })
    else if (found !== undefined && attrName === 'ref' && isStaticHandlerAttr(attr, lookup))
      problems.push({ offset: attr.start, message: `${command}: cannot pass a ref to <${tag}>, which is not an island: the server renders it as HTML, so the ref never runs. Write the ref inside <${tag}>, or render <${tag}> from an island.` })
    else if (found !== undefined && EVENT_PROP_RE.test(attrName) && isStaticHandlerAttr(attr, lookup))
      problems.push({ offset: attr.start, message: `${command}: cannot pass event handler "${attrName}" to <${tag}>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <${tag}>, or render <${tag}> from an island.` })
    else if (found !== undefined && attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const nested = nestedUnserializable(unwrapTsExpr(attr.value.expression), isLocalFn, true)
      if (nested !== undefined)
        problems.push({ offset: attr.start, message: `${command}: cannot pass event handler "${attrName}${nested.path}" to <${tag}>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <${tag}>, or render <${tag}> from an island.` })
    }
  }
  if (found?.async === true && !suspended)
    problems.push({ offset: element.start, message: `${command}: async component <${tag}> must be the only child of <Suspense>, or the page fails at its first request: render it as <Suspense fallback={...}><${tag} /></Suspense>.` })
  return problems
}

/** A refused render: where it is in the file, and the message after the command prefix. */
export interface RenderProblem { offset: number, message: string }

/** What `file`'s server code renders wrong: props an island cannot receive, `$hydrate` or a handler/ref on a component that is not an island, and an async component outside `<Suspense>`. `command` is `prunelle build` or `prunelle check`, which prefixes the messages. */
export function renderProblems(analysis: ModuleAnalysis, islands: Pick<IslandPlan, 'pageBindings' | 'staticTags'>, file: string, rel: string, command: string): RenderProblem[] {
  const islandTags = islands.pageBindings.get(file)
  const importedStatics = islands.staticTags.get(file)
  const problems: RenderProblem[] = []
  // JSX inside the module's own islands runs in the browser, where any prop is fine.
  const inIsland = (offset: number): boolean => analysis.islandSpans.some(([start, end]) => offset >= start && offset < end)
  const scopes: FnScope[] = []
  const lookupBinding: LookupBinding = (name: string): ScopeBinding | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const found = scopes[i]!.get(name)
      if (found !== undefined)
        return found
    }
    return undefined
  }
  const isLocalFn = (name: string): boolean => lookupBinding(name)?.kind === 'fn'
  const initsInScope = (): ReadonlyMap<string, Node> => {
    const inits = new Map<string, Node>()
    for (const scope of scopes) {
      for (const [name, binding] of scope) {
        if (binding.init === undefined)
          inits.delete(name)
        else
          inits.set(name, binding.init)
      }
    }
    return inits
  }
  // A component of this file declared at the top level outside its islands, or a dynamic local JSX tag (`const Tag = ...`).
  const localOrDynamicStatic = (tag: string): StaticTag | undefined => {
    const binding = analysis.bindings.find(b => b.name === tag)
    if (binding !== undefined && isLocalFn(tag) && !inIsland(binding.start))
      return { async: analysis.asyncLocals.has(tag) }
    if (!tag.includes('.') && lookupBinding(tag)?.kind === 'local')
      return { async: false }
    return undefined
  }
  // Opening elements that are the only element child of a <Suspense>, where an async component may render.
  const suspended = new Set<number>()
  const visit = (node: Node): boolean | void => {
    if (node.type === 'JSXElement' && resolvePrunelleTag(jsxTagName(node.openingElement.name), analysis.imports) === 'Suspense') {
      const children = node.children.filter(child => child.type !== 'JSXText' || child.value.trim() !== '')
      if (children.length === 1 && children[0]!.type === 'JSXElement')
        suspended.add(children[0]!.openingElement.start)
    }
    if (node.type === 'JSXOpeningElement' && !inIsland(node.start)) {
      const tag = jsxTagName(node.name)
      if (islandTags?.has(tag) === true)
        problems.push(...islandPropProblems(node.attributes, tag, command, isLocalFn, initsInScope))
      else if (isComponentTag(tag))
        problems.push(...staticTagProblems(node, tag, importedStatics?.get(tag) ?? localOrDynamicStatic(tag), suspended.has(node.start), rel, command, isLocalFn, lookupBinding, initsInScope))
    }
    const scope = fnScopeOf(node)
    if (scope === undefined)
      return
    scopes.push(scope)
    for (const key of visitorKeys[node.type] ?? [])
      walk((node as unknown as Record<string, unknown>)[key], visit)
    scopes.pop()
    return false
  }
  walk(analysis.program, visit)
  return problems
}

/** Whether the browser loads the code at `offset` of `file`: the module ships for an island, whole or for the top-level bindings its islands keep. */
export function browserLoadsAt(analysis: ModuleAnalysis, islands: Pick<IslandPlan, 'clientFiles' | 'clientKeep'>, file: string, offset: number): boolean {
  if (!islands.clientFiles.has(file))
    return false
  const keep = islands.clientKeep.get(file)
  return keep === undefined || analysis.bindings.some(b => offset >= b.start && offset < b.end && (b.name === '' ? statementKeptBy(b, keep) : keep.has(b.name)))
}

/** Offsets of the `process.env.NODE_ENV` reads of `file` the server runs: island code is left out, since its bundle inlines the value (#3681). */
export function serverNodeEnvReads(analysis: ModuleAnalysis, islands: Pick<IslandPlan, 'clientFiles' | 'clientKeep'>, file: string): number[] {
  if (analysis.nodeEnvReads.length === 0 || isInNodeModules(file))
    return []
  return analysis.nodeEnvReads.filter(offset => !browserLoadsAt(analysis, islands, file, offset))
}

export function nodeEnvWarning(rel: string): string {
  return `prunelle compiler: process.env.NODE_ENV read in ${rel}: prunelle build does not set it, so a page it prerenders renders it unset; call nodeEnv() from prunelle/server, which returns the mode of the build or the server.`
}
