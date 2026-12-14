// The props a component renders as the `src` of an <img>, <iframe>, <script> or <source>, read from its JSX: the call sites hold the URL, so they are the ones reported (rgpd/third-party-url).

import type { ArrowFunctionExpression, Expression, Function as OxcFunction, JSXAttribute, Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { findAttr } from './compliance-rgaa'
import { SRC_TAGS } from './compliance-urls'
import { jsxTagName, unwrapTsExpr } from './shared'

export interface ForwardedSrc {
  /** Per top-level component, the props it hands straight to a `src` (`props.cover`, or a destructured `cover`). */
  components: Map<string, Set<string>>
  /** Per top-level component, the props it hands to a `src` only inside its own `<ConsentGate>`: they wait for consent, so a call site has nothing to report. */
  gated: Map<string, Set<string>>
  /** The `src` attributes that only pass a prop on: the call site holds the URL, not this file. */
  attrs: WeakSet<JSXAttribute>
}

interface PropsScope { object: string | undefined, named: Map<string, string> }

type FunctionLike = OxcFunction | ArrowFunctionExpression

function isFunctionLike(node: Node): node is FunctionLike {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
}

// How a component names its props: one identifier (`props.cover`) or a destructuring (`{ cover, label: l }`).
function propsScopeOf(fn: FunctionLike): PropsScope | undefined {
  const first = fn.params[0]
  if (first?.type === 'Identifier')
    return { object: first.name, named: new Map() }
  if (first?.type !== 'ObjectPattern')
    return undefined
  const named = new Map<string, string>()
  for (const prop of first.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.key.type !== 'Identifier')
      continue
    const local = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (local.type === 'Identifier')
      named.set(local.name, prop.key.name)
  }
  return { object: undefined, named }
}

// The props an expression gives as the URL, through `props.x`, a destructured name, `??`, `||` and `?:`.
function propsIn(expr: Expression, scope: PropsScope): string[] {
  const node = unwrapTsExpr(expr)
  if (node.type === 'Identifier') {
    const prop = scope.named.get(node.name)
    return prop === undefined ? [] : [prop]
  }
  if (node.type === 'MemberExpression')
    return !node.computed && node.object.type === 'Identifier' && node.object.name === scope.object && node.property.type === 'Identifier' ? [node.property.name] : []
  if (node.type === 'ConditionalExpression')
    return [...propsIn(node.consequent, scope), ...propsIn(node.alternate, scope)]
  if (node.type === 'LogicalExpression')
    return [...propsIn(node.left, scope), ...propsIn(node.right, scope)]
  return []
}

interface SrcScan { found: Set<string>, gated: Set<string>, attrs: WeakSet<JSXAttribute> }

function scanSrcAttrs(node: unknown, scope: PropsScope, scan: SrcScan, inGate: boolean): void {
  if (node === null || typeof node !== 'object')
    return
  if (Array.isArray(node)) {
    for (const item of node)
      scanSrcAttrs(item, scope, scan, inGate)
    return
  }
  const ast = node as Node
  if (typeof ast.type !== 'string')
    return
  let childGate = inGate
  if (ast.type === 'JSXElement') {
    const tag = jsxTagName(ast.openingElement.name)
    const category = tag === 'ConsentGate' ? findAttr(ast.openingElement.attributes, 'category')?.value : undefined
    childGate = inGate || (tag === 'ConsentGate' && !(category?.type === 'Literal' && category.value === 'essential'))
    const attr = SRC_TAGS.has(tag) ? findAttr(ast.openingElement.attributes, 'src') : undefined
    const value = attr?.value
    if (attr !== undefined && value?.type === 'JSXExpressionContainer' && value.expression.type !== 'JSXEmptyExpression') {
      const props = propsIn(value.expression, scope)
      for (const prop of props)
        (inGate ? scan.gated : scan.found).add(prop)
      if (props.length > 0)
        scan.attrs.add(attr)
    }
  }
  const rec = ast as unknown as Record<string, unknown>
  for (const key of visitorKeys[ast.type] ?? [])
    scanSrcAttrs(rec[key], scope, scan, childGate)
}

// The functions a module declares at its top level, by name: `function A`, `const A = () => ...`, `export default function`.
function* topLevelFunctions(program: Program): Generator<[string, FunctionLike]> {
  for (const stmt of program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt
    if (decl === null)
      continue
    if (decl.type === 'FunctionDeclaration') {
      yield [decl.id?.name ?? 'default', decl]
    }
    else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const init = d.init === null ? undefined : unwrapTsExpr(d.init)
        if (d.id.type === 'Identifier' && init !== undefined && isFunctionLike(init))
          yield [d.id.name, init]
      }
    }
  }
}

const cache = new WeakMap<Program, ForwardedSrc>()

/** Reads which props of each top-level component of a module end up as a `src`, one level deep: a prop handed on to another component is not followed. */
export function collectForwardedSrc(program: Program): ForwardedSrc {
  const known = cache.get(program)
  if (known !== undefined)
    return known
  const result: ForwardedSrc = { components: new Map(), gated: new Map(), attrs: new WeakSet() }
  for (const [name, fn] of topLevelFunctions(program)) {
    const scope = propsScopeOf(fn)
    const scan: SrcScan = { found: new Set(), gated: new Set(), attrs: result.attrs }
    if (scope !== undefined)
      scanSrcAttrs(fn.body, scope, scan, false)
    if (scan.found.size > 0)
      result.components.set(name, scan.found)
    if (scan.gated.size > 0)
      result.gated.set(name, scan.gated)
  }
  cache.set(program, result)
  return result
}
