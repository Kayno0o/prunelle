// Static detection of event handlers and refs passed through JSX spread attributes (`{...props}`, `{...rest}`, `{...{ onClick }}`).

import type { Function as OxcFunction, Node, Program } from 'oxc-parser'
import type { BindingFacts, Interactivity } from './interactivity'
import type { CompilerWarning } from './mistakes'
import { walk } from './ast'
import { collectPatternNames, EVENT_ATTR, isComponentTag, jsxTagName, unwrapTsExpr } from './shared'

export interface BindingUnit {
  name: string
  node: Node
  /** The other names a destructuring declarator binds, sharing its facts (#450). */
  aliases?: string[] | undefined
  /** Enclosing top-level wrapper nodes (e.g. `ExportNamedDeclaration`, `VariableDeclaration`) to mark in `jsxNodes` when `node` contains JSX. */
  parents?: Node[] | undefined
}

// A module's body as top-level bindings, each with the node holding its code; module-level statements go under ''.
export function bindingUnits(program: Program): BindingUnit[] {
  const units: BindingUnit[] = []
  const add = (node: Node, outer?: Node): void => {
    if (node.type.startsWith('TS'))
      return
    if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id !== null) {
      units.push(outer !== undefined ? { name: node.id.name, node, parents: [outer] } : { name: node.id.name, node })
    }
    else if (node.type === 'VariableDeclaration') {
      const parents = outer !== undefined ? [outer, node] : [node]
      for (const d of node.declarations) {
        const names = new Set<string>()
        collectPatternNames(d.id, names)
        const [name = '', ...aliases] = names
        units.push({ name, node: d, aliases, parents })
      }
    }
    else {
      units.push(outer !== undefined ? { name: '', node, parents: [outer] } : { name: '', node })
    }
  }
  for (const stmt of program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration !== null)
        add(stmt.declaration, stmt)
    }
    else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = unwrapTsExpr(stmt.declaration)
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id !== null)
        add(decl, stmt)
      else if (decl.type !== 'Identifier')
        units.push({ name: 'default', node: decl, parents: decl !== stmt.declaration ? [stmt, stmt.declaration] : [stmt] })
    }
    else if (stmt.type !== 'ImportDeclaration') {
      add(stmt)
    }
  }
  return units
}

/** Collects `const` / variable initialisers declared inside `unitNode`, layered over top-level `topInits`. */
export function collectUnitInits(unitNode: Node, topInits: ReadonlyMap<string, Node>): ReadonlyMap<string, Node> {
  let merged: Map<string, Node> | undefined
  walk(unitNode, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init !== null) {
      merged ??= new Map(topInits)
      merged.set(node.id.name, node.init)
    }
  })
  return merged ?? topInits
}

function propKeyName(key: Node): string | undefined {
  if (key.type === 'Identifier')
    return key.name
  if (key.type === 'Literal' && typeof key.value === 'string')
    return key.value
  return undefined
}

function isInteractiveKey(name: string): boolean {
  return EVENT_ATTR.test(name) || name === 'ref'
}

function isOmittedHandlerValue(value: Node | null | undefined): boolean {
  if (value === null || value === undefined)
    return false
  if (value.type !== 'JSXExpressionContainer')
    return false
  if (value.expression.type === 'JSXEmptyExpression')
    return true
  const expr = unwrapTsExpr(value.expression)
  return (expr.type === 'Identifier' && expr.name === 'undefined')
    || (expr.type === 'Literal' && (expr.value === null || expr.value === false))
}

function isObjectAssignCall(node: Extract<Node, { type: 'CallExpression' }>): boolean {
  return node.callee.type === 'MemberExpression'
    && !node.callee.computed
    && node.callee.object.type === 'Identifier'
    && node.callee.object.name === 'Object'
    && node.callee.property.type === 'Identifier'
    && node.callee.property.name === 'assign'
}

/** Finds the first `on*` event handler or `ref` statically present in a JSX spread expression. */
export function findSpreadInteractiveAttr(expr: Node, inits: ReadonlyMap<string, Node>, seen: Set<string> = new Set()): string | undefined {
  const cur = unwrapTsExpr(expr)
  if (cur.type === 'ObjectExpression') {
    for (const prop of cur.properties) {
      if (prop.type === 'Property' && !prop.computed) {
        const key = propKeyName(prop.key)
        if (key !== undefined && isInteractiveKey(key))
          return key
      }
      else if (prop.type === 'SpreadElement') {
        const found = findSpreadInteractiveAttr(prop.argument, inits, seen)
        if (found !== undefined)
          return found
      }
    }
    return undefined
  }
  if (cur.type === 'ConditionalExpression')
    return findSpreadInteractiveAttr(cur.consequent, inits, seen) ?? findSpreadInteractiveAttr(cur.alternate, inits, seen)
  if (cur.type === 'LogicalExpression')
    return cur.operator === '&&' ? findSpreadInteractiveAttr(cur.right, inits, seen) : findSpreadInteractiveAttr(cur.left, inits, seen) ?? findSpreadInteractiveAttr(cur.right, inits, seen)
  if (cur.type === 'CallExpression' && isObjectAssignCall(cur)) {
    for (const arg of cur.arguments) {
      const target = arg.type === 'SpreadElement' ? arg.argument : arg
      const found = findSpreadInteractiveAttr(target, inits, seen)
      if (found !== undefined)
        return found
    }
    return undefined
  }
  if (cur.type === 'Identifier' && !seen.has(cur.name)) {
    const init = inits.get(cur.name)
    if (init !== undefined) {
      seen.add(cur.name)
      return findSpreadInteractiveAttr(init, inits, seen)
    }
  }
  return undefined
}

function unwrapComponentFn(node: Node): OxcFunction | Extract<Node, { type: 'ArrowFunctionExpression' }> | undefined {
  const target = node.type === 'VariableDeclarator' ? (node.init === null ? undefined : unwrapTsExpr(node.init)) : unwrapTsExpr(node)
  if (target === undefined)
    return undefined
  if (target.type === 'FunctionDeclaration' || target.type === 'FunctionExpression' || target.type === 'ArrowFunctionExpression')
    return target
  return undefined
}

// The props variables of a component, and the names its parameter pattern takes out of its rest (`{ onDismiss, ...rest }` leaves `onDismiss` out of `rest`).
function collectPropVars(fn: OxcFunction | Extract<Node, { type: 'ArrowFunctionExpression' }>): { vars: Set<string>, excluded: Set<string> } {
  const vars = new Set<string>()
  const excluded = new Set<string>()
  const p0 = fn.params[0]
  if (p0 === undefined)
    return { vars, excluded }
  const pat = p0.type === 'AssignmentPattern' ? p0.left : p0
  if (pat.type === 'Identifier') {
    vars.add(pat.name)
  }
  else if (pat.type === 'ObjectPattern') {
    for (const prop of pat.properties) {
      if (prop.type === 'RestElement' && prop.argument.type === 'Identifier')
        vars.add(prop.argument.name)
      else if (prop.type === 'Property' && !prop.computed) {
        const key = propKeyName(prop.key)
        if (key !== undefined)
          excluded.add(key)
      }
    }
  }
  if (vars.size === 0 || fn.body === null)
    return { vars, excluded }
  walk(fn.body, (node) => {
    if (node.type !== 'VariableDeclarator' || node.init === null)
      return
    const init = unwrapTsExpr(node.init)
    const carriesProps = (init.type === 'Identifier' && vars.has(init.name))
      || (init.type === 'CallExpression' && init.arguments.some(a => a.type !== 'SpreadElement' && unwrapTsExpr(a).type === 'Identifier' && vars.has((unwrapTsExpr(a) as Extract<Node, { type: 'Identifier' }>).name)))
    if (!carriesProps)
      return
    if (node.id.type === 'Identifier') {
      vars.add(node.id.name)
    }
    else if (node.id.type === 'ObjectPattern') {
      for (const prop of node.id.properties) {
        if (prop.type === 'RestElement' && prop.argument.type === 'Identifier')
          vars.add(prop.argument.name)
      }
    }
  })
  return { vars, excluded }
}

function exprCarriesPropVar(expr: Node, propVars: ReadonlySet<string>): boolean {
  const cur = unwrapTsExpr(expr)
  if (cur.type === 'Identifier')
    return propVars.has(cur.name)
  if (cur.type === 'ObjectExpression')
    return cur.properties.some(p => p.type === 'SpreadElement' && exprCarriesPropVar(p.argument, propVars))
  if (cur.type === 'ConditionalExpression')
    return exprCarriesPropVar(cur.consequent, propVars) || exprCarriesPropVar(cur.alternate, propVars)
  if (cur.type === 'LogicalExpression')
    return exprCarriesPropVar(cur.left, propVars) || exprCarriesPropVar(cur.right, propVars)
  if (cur.type === 'CallExpression')
    return cur.arguments.some(a => exprCarriesPropVar(a.type === 'SpreadElement' ? a.argument : a, propVars))
  return false
}

// The static components that put their props on a DOM element, each with the props its parameter pattern keeps out of the spread.
function findStaticPropSpreaders(units: readonly BindingUnit[], inIsland: (offset: number) => boolean): Map<string, ReadonlySet<string>> {
  const direct = new Map<string, ReadonlySet<string>>()
  const own = new Map<string, ReadonlySet<string>>()
  const forwardsTo = new Map<string, Set<string>>()
  const staticNames = new Set<string>()

  for (const unit of units) {
    if (unit.name === '' || inIsland(unit.node.start))
      continue
    const fn = unwrapComponentFn(unit.node)
    if (fn === undefined || fn.body === null)
      continue
    staticNames.add(unit.name)
    const { vars: propVars, excluded } = collectPropVars(fn)
    if (propVars.size === 0)
      continue
    own.set(unit.name, excluded)
    walk(fn.body, (node) => {
      if (node.type !== 'JSXOpeningElement')
        return
      const tag = jsxTagName(node.name)
      if (tag === '')
        return
      const spreadsProps = node.attributes.some(a => a.type === 'JSXSpreadAttribute' && exprCarriesPropVar(a.argument, propVars))
      if (!spreadsProps)
        return
      if (!isComponentTag(tag)) {
        direct.set(unit.name, excluded)
      }
      else if (!tag.includes('.')) {
        const set = forwardsTo.get(unit.name) ?? new Set<string>()
        set.add(tag)
        forwardsTo.set(unit.name, set)
      }
    })
  }

  for (let changed = true; changed;) {
    changed = false
    for (const [name, targets] of forwardsTo) {
      if (direct.has(name) || !staticNames.has(name))
        continue
      for (const target of targets) {
        const through = direct.get(target)
        if (through !== undefined) {
          direct.set(name, new Set([...own.get(name) ?? [], ...through]))
          changed = true
          break
        }
      }
    }
  }
  return direct
}

/** Warns when non-interactive code passes an `on*` handler or `ref` to a local static component that spreads props onto a DOM element. */
export function checkStaticSpreadHandlers(
  units: readonly BindingUnit[],
  topInits: ReadonlyMap<string, Node>,
  interactivity: Interactivity,
  filename: string,
  warnings: CompilerWarning[],
): void {
  const inIsland = (offset: number): boolean => interactivity.islandSpans.some(([start, end]) => offset >= start && offset < end)
  const spreaders = findStaticPropSpreaders(units, inIsland)
  if (spreaders.size === 0)
    return

  for (const unit of units) {
    if (inIsland(unit.node.start))
      continue
    const inits = collectUnitInits(unit.node, topInits)
    walk(unit.node, (node) => {
      if (node.type !== 'JSXOpeningElement')
        return
      const tag = jsxTagName(node.name)
      const excluded = spreaders.get(tag)
      if (excluded === undefined)
        return
      for (const attr of node.attributes) {
        if (attr.type === 'JSXAttribute' && attr.name.type === 'JSXIdentifier') {
          const name = attr.name.name
          if (isInteractiveKey(name) && !excluded.has(name) && !isOmittedHandlerValue(attr.value)) {
            warnings.push({
              start: attr.start,
              message: `prunelle compiler: "${name}" passed to <${tag}> in ${filename} will not bind because <${tag}> is static and its caller is not an island: move the handler inside <${tag}>, or render <${tag}> from an island.`,
            })
          }
        }
        else if (attr.type === 'JSXSpreadAttribute') {
          const found = findSpreadInteractiveAttr(attr.argument, inits)
          if (found !== undefined && !excluded.has(found)) {
            warnings.push({
              start: attr.start,
              message: `prunelle compiler: "${found}" spread into <${tag}> in ${filename} will not bind because <${tag}> is static and its caller is not an island: move the handler inside <${tag}>, or render <${tag}> from an island.`,
            })
          }
        }
      }
    })
  }
}

const STATIC_SPREAD_WARNING_RE = /will not bind because <([^>]+)> is static and its caller is not an island:/

/** Drops pre-promotion static spread-handler warnings whose caller or target component became an island after cross-file promotion. */
export function filterPromotedSpreadWarnings(
  warnings: readonly CompilerWarning[],
  promoted: Interactivity,
  bindings: readonly BindingFacts[],
): CompilerWarning[] {
  if (warnings.length === 0)
    return []
  const inIsland = (offset: number): boolean => promoted.islandSpans.some(([s, e]) => offset >= s && offset < e)
  return warnings.filter((w) => {
    const match = STATIC_SPREAD_WARNING_RE.exec(w.message)
    if (match === null)
      return true
    if (inIsland(w.start))
      return false
    const tag = match[1]!
    if (promoted.localIslands.has(tag))
      return false
    const targetBinding = bindings.find(b => b.name === tag)
    return targetBinding === undefined || !inIsland(targetBinding.start)
  })
}
