// Lexical-scope AST walking shared by the DOM compiler: shadow-aware visitor, free-identifier rewrites and reference checks.

import type { ArrowFunctionExpression, BlockStatement, Function as OxcFunction, JSXElement, JSXFragment, Node, Program, Statement } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { walk } from './ast'
import { SourceEditor } from './patch'
import { collectPatternNames, containsJsx, isComponentTag, isJsxNode, jsxTagName, unwrapParens, unwrapTsExpr } from './shared'

const TS_EXPR_WRAPPERS = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
])

// Names whose every binding in the file is a `const` holding an array literal: only those can be looped once without tracking.
export function literalArrayConsts(program: Program): Set<string> {
  const literal = new Set<string>()
  const other = new Set<string>()
  const bindOther = (pattern: Node | null | undefined): void => {
    if (pattern !== null && pattern !== undefined)
      collectPatternNames(pattern, other)
  }
  walk(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        const init = decl.init !== null ? unwrapTsExpr(decl.init) : null
        if (node.kind === 'const' && decl.id.type === 'Identifier' && init?.type === 'ArrayExpression')
          literal.add(decl.id.name)
        else
          bindOther(decl.id)
      }
    }
    else if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      bindOther(node.local)
    }
    else if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      bindOther(node.id)
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      for (const param of node.params)
        bindOther(param)
    }
    else if (node.type === 'CatchClause') {
      bindOther(node.param)
    }
  })
  for (const name of other)
    literal.delete(name)
  return literal
}

export interface ScopedWalkCallbacks {
  shouldStop?: (() => boolean) | undefined
  onIdentifier?: ((node: Extract<Node, { type: 'Identifier' }>, shadowed: ReadonlySet<string>) => void) | undefined
  onWrite?: ((name: string, shadowed: ReadonlySet<string>) => void) | undefined
  onShorthandProperty?: ((node: Extract<Node, { type: 'Property' }>, shadowed: ReadonlySet<string>) => boolean) | undefined
  onJsx?: ((node: JSXElement | JSXFragment, shadowed: ReadonlySet<string>) => void) | undefined
  onFunction?: ((node: ArrowFunctionExpression | OxcFunction, shadowed: ReadonlySet<string>) => boolean) | undefined
}

interface ScopedWalkCtx {
  rootNode: Node
  callbacks: ScopedWalkCallbacks
}

function hasStatementBindings(stmts: readonly Statement[]): boolean {
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!
    if (stmt.type === 'VariableDeclaration')
      return true
    if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id !== null)
      return true
  }
  return false
}

function reportPatternWrites(ctx: ScopedWalkCtx, target: Node, shadowed: Set<string>): void {
  const onWrite = ctx.callbacks.onWrite
  if (onWrite === undefined)
    return
  const written = new Set<string>()
  collectPatternNames(target, written)
  for (const name of written) {
    if (!shadowed.has(name))
      onWrite(name, shadowed)
  }
}

function visitPatternDefaults(ctx: ScopedWalkCtx, pattern: Node | null | undefined, shadowed: Set<string>): void {
  if (pattern === null || pattern === undefined || ctx.callbacks.shouldStop?.())
    return
  switch (pattern.type) {
    case 'AssignmentPattern':
      visitPatternDefaults(ctx, pattern.left, shadowed)
      visitScopedNode(ctx, pattern.right, shadowed)
      return
    case 'RestElement':
      visitPatternDefaults(ctx, pattern.argument, shadowed)
      return
    case 'TSParameterProperty':
      visitPatternDefaults(ctx, pattern.parameter, shadowed)
      return
    case 'ArrayPattern':
      for (const el of pattern.elements)
        visitPatternDefaults(ctx, el, shadowed)
      return
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          visitPatternDefaults(ctx, prop.argument, shadowed)
        }
        else {
          if (prop.computed)
            visitScopedNode(ctx, prop.key, shadowed)
          visitPatternDefaults(ctx, prop.value, shadowed)
        }
      }
  }
}

function visitScopedVarDecls(ctx: ScopedWalkCtx, decl: Extract<Node, { type: 'VariableDeclaration' }>, shadowed: Set<string>): void {
  for (const d of decl.declarations) {
    visitScopedNode(ctx, d.init, shadowed)
    visitPatternDefaults(ctx, d.id, shadowed)
    collectPatternNames(d.id, shadowed)
  }
}

function visitScopedStatements(ctx: ScopedWalkCtx, stmts: readonly Statement[], shadowed: Set<string>): void {
  if (!hasStatementBindings(stmts)) {
    for (let i = 0; i < stmts.length; i++)
      visitScopedNode(ctx, stmts[i], shadowed)
    return
  }
  const nextShadow = new Set(shadowed)
  for (const stmt of stmts) {
    if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id !== null)
      nextShadow.add(stmt.id.name)
  }
  for (const stmt of stmts) {
    if (stmt.type === 'VariableDeclaration')
      visitScopedVarDecls(ctx, stmt, nextShadow)
    else
      visitScopedNode(ctx, stmt, nextShadow)
  }
}

function visitScopedSwitch(ctx: ScopedWalkCtx, node: Extract<Node, { type: 'SwitchStatement' }>, shadowed: Set<string>): void {
  visitScopedNode(ctx, node.discriminant, shadowed)
  const hasBindings = node.cases.some(c => hasStatementBindings(c.consequent))
  const caseShadow = hasBindings ? new Set(shadowed) : shadowed
  if (hasBindings) {
    for (const c of node.cases) {
      for (const stmt of c.consequent) {
        if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id !== null)
          caseShadow.add(stmt.id.name)
      }
    }
  }
  for (const c of node.cases) {
    visitScopedNode(ctx, c.test, caseShadow)
    for (const stmt of c.consequent) {
      if (stmt.type === 'VariableDeclaration')
        visitScopedVarDecls(ctx, stmt, caseShadow)
      else
        visitScopedNode(ctx, stmt, caseShadow)
    }
  }
}

function visitScopedLoopOrCatch(ctx: ScopedWalkCtx, node: Node, shadowed: Set<string>): boolean {
  if (node.type === 'CatchClause') {
    if (node.param === null) {
      visitScopedNode(ctx, node.body, shadowed)
      return true
    }
    const next = new Set(shadowed)
    visitPatternDefaults(ctx, node.param, next)
    collectPatternNames(node.param, next)
    visitScopedNode(ctx, node.body, next)
    return true
  }
  if (node.type === 'ForStatement') {
    const hasVar = node.init?.type === 'VariableDeclaration'
    const next = hasVar ? new Set(shadowed) : shadowed
    if (node.init?.type === 'VariableDeclaration')
      visitScopedVarDecls(ctx, node.init, next)
    else
      visitScopedNode(ctx, node.init, next)
    visitScopedNode(ctx, node.test, next)
    visitScopedNode(ctx, node.update, next)
    visitScopedNode(ctx, node.body, next)
    return true
  }
  if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    visitScopedNode(ctx, node.right, shadowed)
    const hasVar = node.left.type === 'VariableDeclaration'
    const next = hasVar ? new Set(shadowed) : shadowed
    if (node.left.type === 'VariableDeclaration') {
      for (const d of node.left.declarations) {
        visitPatternDefaults(ctx, d.id, next)
        collectPatternNames(d.id, next)
      }
    }
    else {
      reportPatternWrites(ctx, node.left, next)
      visitScopedNode(ctx, node.left, next)
    }
    visitScopedNode(ctx, node.body, next)
    return true
  }
  return false
}

function visitChildValues(val: unknown, visitFn: (child: Node) => void): void {
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      const item = val[i]
      if (item !== null && typeof item === 'object' && 'type' in item)
        visitFn(item as Node)
    }
  }
  else if (val !== null && typeof val === 'object' && 'type' in val) {
    visitFn(val as Node)
  }
}

function visitScopedChildren(ctx: ScopedWalkCtx, node: Node, shadowed: Set<string>): void {
  const keys = visitorKeys[node.type]
  const rec = node as unknown as Record<string, unknown>
  const visitFn = (child: Node): void => visitScopedNode(ctx, child, shadowed)
  if (keys !== undefined) {
    for (let i = 0; i < keys.length; i++)
      visitChildValues(rec[keys[i]!], visitFn)
    return
  }
  for (const [key, val] of Object.entries(rec)) {
    if (key !== 'start' && key !== 'end' && key !== 'type')
      visitChildValues(val, visitFn)
  }
}

function visitScopedFunction(
  ctx: ScopedWalkCtx,
  node: ArrowFunctionExpression | OxcFunction,
  shadowed: Set<string>,
): void {
  if (node !== ctx.rootNode && ctx.callbacks.onFunction?.(node, shadowed) === true)
    return
  const hasName = node.type !== 'ArrowFunctionExpression' && node.id !== null
  if (!hasName && node.params.length === 0) {
    visitScopedNode(ctx, node.body, shadowed)
    return
  }
  const nextShadow = new Set(shadowed)
  if (hasName)
    nextShadow.add(node.id!.name)
  for (const p of node.params) {
    visitPatternDefaults(ctx, p, nextShadow)
    collectPatternNames(p, nextShadow)
  }
  visitScopedNode(ctx, node.body, nextShadow)
}

function visitScopedSpecialExpr(ctx: ScopedWalkCtx, node: Node, shadowed: Set<string>): boolean {
  switch (node.type) {
    case 'Identifier':
      if (!shadowed.has(node.name))
        ctx.callbacks.onIdentifier?.(node, shadowed)
      return true
    case 'MemberExpression':
      visitScopedNode(ctx, node.object, shadowed)
      if (node.computed)
        visitScopedNode(ctx, node.property, shadowed)
      return true
    case 'MetaProperty':
    case 'BreakStatement':
    case 'ContinueStatement':
      return true
    case 'LabeledStatement':
      visitScopedNode(ctx, node.body, shadowed)
      return true
    case 'Property':
      if (node.computed)
        visitScopedNode(ctx, node.key, shadowed)
      if (node.shorthand && node.value.type === 'Identifier' && ctx.callbacks.onShorthandProperty?.(node, shadowed) === true)
        return true
      visitScopedNode(ctx, node.value, shadowed)
      return true
    case 'MethodDefinition':
    case 'PropertyDefinition':
      if (node.computed)
        visitScopedNode(ctx, node.key, shadowed)
      visitScopedNode(ctx, node.value, shadowed)
      return true
    case 'AssignmentExpression':
      reportPatternWrites(ctx, node.left, shadowed)
      visitScopedNode(ctx, node.left, shadowed)
      visitScopedNode(ctx, node.right, shadowed)
      return true
    case 'UpdateExpression':
      if (ctx.callbacks.onWrite !== undefined && node.argument.type === 'Identifier' && !shadowed.has(node.argument.name))
        ctx.callbacks.onWrite(node.argument.name, shadowed)
      visitScopedNode(ctx, node.argument, shadowed)
      return true
    default:
      return false
  }
}

function visitScopedNode(ctx: ScopedWalkCtx, node: Node | null | undefined, shadowed: Set<string>): void {
  if (node === null || node === undefined || ctx.callbacks.shouldStop?.())
    return
  if (ctx.callbacks.onJsx !== undefined && isJsxNode(node)) {
    ctx.callbacks.onJsx(node, shadowed)
    return
  }
  if (visitScopedSpecialExpr(ctx, node, shadowed) || visitScopedLoopOrCatch(ctx, node, shadowed))
    return

  switch (node.type) {
    case 'ClassDeclaration':
    case 'ClassExpression': {
      const next = node.id !== null ? new Set(shadowed).add(node.id.name) : shadowed
      visitScopedNode(ctx, node.superClass, shadowed)
      visitScopedNode(ctx, node.body, next)
      return
    }
    case 'SwitchStatement':
      visitScopedSwitch(ctx, node, shadowed)
      return
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'FunctionDeclaration':
      visitScopedFunction(ctx, node, shadowed)
      return
    case 'BlockStatement':
      visitScopedStatements(ctx, node.body, shadowed)
      return
    case 'VariableDeclaration':
      visitScopedVarDecls(ctx, node, new Set(shadowed))
      return
    case 'VariableDeclarator':
      visitScopedNode(ctx, node.init, shadowed)
      visitPatternDefaults(ctx, node.id, shadowed)
      return
    default:
      if (node.type.startsWith('TS')) {
        if (TS_EXPR_WRAPPERS.has(node.type))
          visitScopedNode(ctx, (node as { expression?: Node }).expression, shadowed)
        return
      }
      visitScopedChildren(ctx, node, shadowed)
  }
}

/** Single lexical-scope AST visitor shared by `referencesAny`, `collectMutatedNames`, and `rewriteFreeIdentifiers` (respects `for...of`, `switch`, `catch (e)`, class members, labels, and TS nodes). */
export function walkScoped(rootNode: Node, callbacks: ScopedWalkCallbacks): void {
  visitScopedNode({ rootNode, callbacks }, rootNode, new Set())
}

const LOOP_OR_FN_ANCESTORS = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
])

function isLazySlotContext(node: Node, ancestors: readonly Node[]): boolean {
  let slotIdx = -1
  let child: Node = node
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const p = ancestors[i]!
    if (p.type === 'ParenthesizedExpression') {
      child = p
      continue
    }
    if (p.type === 'LogicalExpression') {
      if (p.right !== child)
        return false
      child = p
      continue
    }
    if (p.type === 'ConditionalExpression') {
      if (p.test === child)
        return false
      child = p
      continue
    }
    if (p.type === 'JSXExpressionContainer') {
      const holder = ancestors[i - 1]
      if (holder === undefined || (holder.type !== 'JSXElement' && holder.type !== 'JSXFragment'))
        return false
      if (holder.type === 'JSXElement' && isComponentTag(jsxTagName(holder.openingElement.name)))
        return false
      slotIdx = i - 1
      break
    }
    return false
  }
  if (slotIdx < 0)
    return false
  for (let i = slotIdx - 1; i >= 0; i--) {
    if (LOOP_OR_FN_ANCESTORS.has(ancestors[i]!.type))
      return false
  }
  return true
}

function isNonRefIdentifier(node: Node, parent: Node | undefined): boolean {
  if (parent === undefined)
    return false
  return (parent.type === 'MemberExpression' && !parent.computed && parent.property === node)
    || (parent.type === 'Property' && !parent.computed && parent.key === node && !parent.shorthand)
    || (parent.type === 'LabeledStatement' && parent.label === node)
}

function visitLazyScopeNode(
  node: BlockStatement | ArrowFunctionExpression | OxcFunction,
  shadowed: Set<string>,
  ancestors: Node[],
  visit: (n: Node | null | undefined, s: Set<string>) => void,
): void {
  if (node.type !== 'BlockStatement') {
    const fnName = node.type !== 'ArrowFunctionExpression' && node.id !== null ? node.id.name : undefined
    const next = fnName !== undefined || node.params.length > 0 ? new Set(shadowed) : shadowed
    if (fnName !== undefined)
      next.add(fnName)
    for (const p of node.params)
      collectPatternNames(p, next)
    ancestors.push(node)
    visit(node.body, next)
    ancestors.pop()
    return
  }
  const hasBindings = hasStatementBindings(node.body)
  const next = hasBindings ? new Set(shadowed) : shadowed
  if (hasBindings) {
    for (const s of node.body) {
      if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id !== null)
        next.add(s.id.name)
    }
  }
  ancestors.push(node)
  for (const s of node.body) {
    if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        visit(d.init, next)
        collectPatternNames(d.id, next)
      }
    }
    else {
      visit(s, next)
    }
  }
  ancestors.pop()
}

/** Returns true if every free reference to `name` in `stmts` sits directly in an element/fragment JSX child slot (never a component prop or test position), and at most one of them runs per call: a single use, or one use per `return` (#527). Deferring `const name = <jsx>` to `() => <jsx>` is then observationally equivalent and preserves hydration order. */
export function isSafeLazyJsxRef(name: string, stmts: readonly Node[]): boolean {
  let safe = true
  let uses = 0
  const returns = new Set<Node>()
  const ancestors: Node[] = []
  const visit = (node: Node | null | undefined, shadowed: Set<string>): void => {
    if (!safe || node === null || node === undefined)
      return
    if (node.type === 'Identifier') {
      if (node.name !== name || shadowed.has(name) || isNonRefIdentifier(node, ancestors[ancestors.length - 1]))
        return
      uses++
      if (!isLazySlotContext(node, ancestors))
        safe = false
      const ret = ancestors.findLast(a => a.type === 'ReturnStatement')
      if (ret !== undefined)
        returns.add(ret)
      return
    }
    if (node.type === 'BlockStatement' || node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration') {
      visitLazyScopeNode(node, shadowed, ancestors, visit)
      return
    }
    if (node.type.startsWith('TS') && !TS_EXPR_WRAPPERS.has(node.type))
      return
    ancestors.push(node)
    const keys = visitorKeys[node.type]
    if (keys !== undefined) {
      const rec = node as unknown as Record<string, unknown>
      for (let i = 0; i < keys.length; i++)
        visitChildValues(rec[keys[i]!], child => visit(child, shadowed))
    }
    ancestors.pop()
  }
  const topShadow = new Set<string>()
  for (const s of stmts) {
    if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        visit(d.init, topShadow)
        collectPatternNames(d.id, topShadow)
      }
    }
    else {
      visit(s, topShadow)
    }
  }
  return safe && (uses === 1 || returns.size === uses)
}

/** Returns true if `rootNode` contains any free identifier reference to a name in `names`. */
export function referencesAny(rootNode: Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0)
    return false
  let found = false
  walkScoped(rootNode, {
    shouldStop: () => found,
    onIdentifier(node) {
      if (names.has(node.name))
        found = true
    },
  })
  return found
}

/** Returns the subset of `candidates` that are freely assigned, updated, or targeted by `for...in`/`for...of` inside `rootNode`. */
export function collectMutatedNames(rootNode: Node | null | undefined, candidates: ReadonlySet<string>): Set<string> {
  const mutated = new Set<string>()
  if (rootNode === null || rootNode === undefined || candidates.size === 0)
    return mutated
  walkScoped(rootNode, {
    onWrite(name) {
      if (candidates.has(name))
        mutated.add(name)
    },
  })
  return mutated
}

/** Rewrites free identifier reads inside an AST node while respecting lexical scopes, class/object keys, labels, and nested JSX/components. */
export function rewriteFreeIdentifiers(
  source: string,
  rootNode: Node,
  replacements: ReadonlyMap<string, string>,
  jsxNodes: WeakSet<Node>,
  onJsx?: (node: JSXElement | JSXFragment, rewrites: ReadonlyMap<string, string>) => string,
  onFunction?: (fn: ArrowFunctionExpression | OxcFunction, rewrites: ReadonlyMap<string, string>) => string | undefined,
): string {
  if (replacements.size === 0 && (onJsx === undefined || !containsJsx(rootNode, jsxNodes)))
    return source.slice(rootNode.start, rootNode.end)

  const offset = rootNode.start
  const editor = new SourceEditor(source.slice(rootNode.start, rootNode.end))
  const activeMap = (shadowed: ReadonlySet<string>): ReadonlyMap<string, string> =>
    shadowed.size === 0 ? replacements : new Map([...replacements].filter(([k]) => !shadowed.has(k)))

  walkScoped(rootNode, {
    onJsx: onJsx === undefined
      ? undefined
      : (node, shadowed) => {
          editor.replace(node.start - offset, node.end - offset, onJsx(node, activeMap(shadowed)))
        },
    onIdentifier(node) {
      const rep = replacements.get(node.name)
      if (rep !== undefined)
        editor.replace(node.start - offset, node.end - offset, rep)
    },
    onShorthandProperty(node, shadowed) {
      if (node.value.type !== 'Identifier')
        return false
      const name = node.value.name
      if (!shadowed.has(name) && replacements.has(name)) {
        editor.replace(node.start - offset, node.end - offset, `${name}: ${replacements.get(name)}`)
        return true
      }
      return false
    },
    onFunction: onFunction === undefined
      ? undefined
      : (node, shadowed) => {
          const compiled = onFunction(node, activeMap(shadowed))
          if (compiled !== undefined) {
            editor.replace(node.start - offset, node.end - offset, compiled)
            return true
          }
          return false
        },
  })
  return editor.toString()
}

export function extractKeyExpr(jsxEl: Node): Node | undefined {
  if (jsxEl.type !== 'JSXElement')
    return undefined
  for (const attr of jsxEl.openingElement.attributes) {
    if (attr.type === 'JSXAttribute' && attr.name.type === 'JSXIdentifier' && attr.name.name === 'key') {
      if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
        return attr.value.expression
      if (attr.value?.type === 'Literal')
        return attr.value
    }
  }
  return undefined
}

export function extractBlockKeyExpr(block: BlockStatement): Node | undefined {
  const blockLocals = new Set<string>()
  for (const stmt of block.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations)
        collectPatternNames(d.id, blockLocals)
    }
    else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id !== null) {
      blockLocals.add(stmt.id.name)
    }
  }
  let found: Node | undefined
  walk(block, (child) => {
    if (found !== undefined)
      return false
    if (child.type === 'ArrowFunctionExpression' || child.type === 'FunctionExpression' || child.type === 'FunctionDeclaration')
      return false
    if (child.type === 'ReturnStatement' && child.argument !== null) {
      const arg = unwrapParens(child.argument)
      const k = extractKeyExpr(arg)
      // Only hoist key expressions that don't depend on block-local variables.
      if (k !== undefined && !referencesAny(k, blockLocals)) {
        found = k
        return false
      }
    }
    return undefined
  })
  return found
}
