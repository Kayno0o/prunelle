// What server code may not render: props an island cannot receive, a handler or `$hydrate` on a component that is not an island, an async component outside <Suspense>. `prunelle build` and `prunelle check` both run these rules.

import type { Node } from 'oxc-parser'
import type { ModuleAnalysis } from '../compiler/analyze'
import type { IslandPlan, StaticTag } from './islands'
import { isInNodeModules } from './files'
import { visitorKeys } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { findSpreadInteractiveAttr } from '../compiler/spread-handlers'
import { statementKeptBy } from '../compiler/interactivity'
import { hydrateMistake } from '../compiler/mistakes'
import { collectPatternNames, isComponentTag, isJsxNode, jsxTagName, resolvePrunelleTag, unwrapTsExpr } from '../compiler/shared'

const SERIALIZABLE_NEW_CTORS = new Set(['Date', 'Map', 'Set', 'URL', 'RegExp'])

// Each name a scope binds, with its value when the code shows it: a declarator's init or a declared function.
type FnScope = Map<string, Node | undefined>

const FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'])

function bindFnStatements(scope: FnScope, statements: readonly Node[]): void {
  for (const stmt of statements) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier') {
          scope.set(d.id.name, d.init === null ? undefined : unwrapTsExpr(d.init))
        }
        else {
          const names = new Set<string>()
          collectPatternNames(d.id, names)
          for (const n of names)
            scope.set(n, undefined)
        }
      }
    }
    else if (decl?.type === 'FunctionDeclaration' && decl.id !== null) {
      scope.set(decl.id.name, decl)
    }
    else if (decl?.type === 'ClassDeclaration' && decl.id !== null) {
      scope.set(decl.id.name, undefined)
    }
    else if (decl?.type === 'ImportDeclaration') {
      for (const spec of decl.specifiers)
        scope.set(spec.local.name, undefined)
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
        scope.set(node.id.name, node)
      const names = new Set<string>()
      for (const param of node.params)
        collectPatternNames(param, names)
      for (const n of names)
        scope.set(n, undefined)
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
        scope.set(n, undefined)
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

const EVENT_PROP_RE = /^on[A-Z]/

const isFunctionNode = (expr: Node, isLocalFn: (name: string) => boolean): boolean =>
  expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression' || (expr.type === 'Identifier' && isLocalFn(expr.name))

function isFunctionValue(attr: Attribute, isLocalFn: (name: string) => boolean): boolean {
  if (attr.type !== 'JSXAttribute' || attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
    return false
  return isFunctionNode(unwrapTsExpr(attr.value.expression), isLocalFn)
}

// Where the first function sits inside an object or array literal, as `[0].onSelect`; `onlyEvents` counts only a function under a key named like an event handler.
function nestedFunction(expr: Node, isLocalFn: (name: string) => boolean, onlyEvents: boolean, path = ''): string | undefined {
  const entries: [string, Node][] = []
  if (expr.type === 'ArrayExpression') {
    for (const [i, element] of expr.elements.entries()) {
      if (element !== null && element.type !== 'SpreadElement')
        entries.push([`${path}[${i}]`, element])
    }
  }
  else if (expr.type === 'ObjectExpression') {
    for (const prop of expr.properties) {
      const key = prop.type !== 'Property' || prop.computed ? undefined : prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined
      if (key !== undefined && prop.type === 'Property')
        entries.push([`${path}.${key}`, prop.value])
    }
  }
  for (const [at, node] of entries) {
    const value = unwrapTsExpr(node)
    if (isFunctionNode(value, isLocalFn) && (!onlyEvents || EVENT_PROP_RE.test(at.slice(at.lastIndexOf('.') + 1))))
      return at
    const deeper = nestedFunction(value, isLocalFn, onlyEvents, at)
    if (deeper !== undefined)
      return deeper
  }
  return undefined
}

// What server code may not pass into an island: a function, JSX, or a `new` instance that does not serialize.
function islandPropProblems(attributes: readonly Attribute[], tag: string, command: string, isLocalFn: (name: string) => boolean): RenderProblem[] {
  const problems: RenderProblem[] = []
  for (const attr of attributes) {
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier' || attr.name.name === 'key' || attr.name.name === '$hydrate')
      continue
    if (attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
      continue
    const attrName = attr.name.name
    const expr = unwrapTsExpr(attr.value.expression)
    const nested = nestedFunction(expr, isLocalFn, false)
    if (isFunctionValue(attr, isLocalFn))
      problems.push({ offset: attr.start, message: `${command}: cannot pass function prop "${attrName}" from a server component into island <${tag}>. Define the handler inside the island or pass serializable data.` })
    else if (isJsxNode(expr))
      problems.push({ offset: attr.start, message: `${command}: cannot pass JSX in prop "${attrName}" from a server component into island <${tag}>; pass it as children, which render on the server, or build it inside the island.` })
    else if (expr.type === 'NewExpression' && expr.callee.type === 'Identifier' && !SERIALIZABLE_NEW_CTORS.has(expr.callee.name))
      problems.push({ offset: expr.start, message: `${command}: cannot pass non-serializable \`new ${expr.callee.name}()\` prop "${attrName}" into island <${tag}>.` })
    else if (nested !== undefined)
      problems.push({ offset: attr.start, message: `${command}: cannot pass the function at "${attrName}${nested}" from a server component into island <${tag}>: a function cannot reach the browser. Define it inside the island, or pass data the island turns into one.` })
  }
  return problems
}

// What server code may not do with a component that is not an island: hydrate it, hand it a handler it can never run, or render it async outside <Suspense>.
function staticTagProblems(element: Extract<Node, { type: 'JSXOpeningElement' }>, tag: string, found: StaticTag | undefined, suspended: boolean, rel: string, command: string, isLocalFn: (name: string) => boolean, inits: () => ReadonlyMap<string, Node>): RenderProblem[] {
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
    else if (found !== undefined && EVENT_PROP_RE.test(attrName) && isFunctionValue(attr, isLocalFn))
      problems.push({ offset: attr.start, message: `${command}: cannot pass event handler "${attrName}" to <${tag}>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <${tag}>, or render <${tag}> from an island.` })
    else if (found !== undefined && attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const nested = nestedFunction(unwrapTsExpr(attr.value.expression), isLocalFn, true)
      if (nested !== undefined)
        problems.push({ offset: attr.start, message: `${command}: cannot pass event handler "${attrName}${nested}" to <${tag}>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <${tag}>, or render <${tag}> from an island.` })
    }
  }
  if (found?.async === true && !suspended)
    problems.push({ offset: element.start, message: `${command}: async component <${tag}> must be the only child of <Suspense>, or the page fails at its first request: render it as <Suspense fallback={...}><${tag} /></Suspense>.` })
  return problems
}

/** A refused render: where it is in the file, and the message after the command prefix. */
export interface RenderProblem { offset: number, message: string }

/** What `file`'s server code renders wrong: props an island cannot receive, `$hydrate` or a handler on a component that is not an island, and an async component outside `<Suspense>`. `command` is `prunelle build` or `prunelle check`, which prefixes the messages. */
export function renderProblems(analysis: ModuleAnalysis, islands: Pick<IslandPlan, 'pageBindings' | 'staticTags'>, file: string, rel: string, command: string): RenderProblem[] {
  const islandTags = islands.pageBindings.get(file)
  const importedStatics = islands.staticTags.get(file)
  const problems: RenderProblem[] = []
  // JSX inside the module's own islands runs in the browser, where any prop is fine.
  const inIsland = (offset: number): boolean => analysis.islandSpans.some(([start, end]) => offset >= start && offset < end)
  const scopes: FnScope[] = []
  const isLocalFn = (name: string): boolean => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name))
        return FUNCTION_TYPES.has(scopes[i]!.get(name)?.type ?? '')
    }
    return false
  }
  // The value each name in scope starts with, an inner binding hiding an outer one.
  const initsInScope = (): ReadonlyMap<string, Node> => {
    const inits = new Map<string, Node>()
    for (const scope of scopes) {
      for (const [name, init] of scope) {
        if (init === undefined)
          inits.delete(name)
        else
          inits.set(name, init)
      }
    }
    return inits
  }
  // A component of this file, declared at the top level outside its islands.
  const localStatic = (tag: string): StaticTag | undefined => {
    const binding = analysis.bindings.find(b => b.name === tag)
    return binding !== undefined && isLocalFn(tag) && !inIsland(binding.start) ? { async: analysis.asyncLocals.has(tag) } : undefined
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
        problems.push(...islandPropProblems(node.attributes, tag, command, isLocalFn))
      else if (isComponentTag(tag))
        problems.push(...staticTagProblems(node, tag, importedStatics?.get(tag) ?? localStatic(tag), suspended.has(node.start), rel, command, isLocalFn, initsInScope))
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
