// Shared JSX child classification and hydration marker planner used identically by SSR & DOM compilers.

import type {
  ArrowFunctionExpression,
  BlockStatement,
  CallExpression,
  ConditionalExpression,
  Expression,
  Function as OxcFunction,
  JSXChild,
  JSXElement,
  JSXExpressionContainer,
  JSXFragment,
  LogicalExpression,
  Node,
  ParamPattern,
} from 'oxc-parser'
import type { ExprContext } from './expr-context'
import { isNodeCapableExpr } from './expr-context'
import {
  blockReturnsJsx,
  cleanJsxText,
  filterMeaningfulChildren,
  isComponentTag,
  isJsxNode,
  jsxTagName,
  staticLiteral,
  unwrapParens,
} from './shared'

export type { ExprContext } from './expr-context'
export { createExprContext, isDefinitelyPrimitive, isNodeCapableExpr, mayReturnNode } from './expr-context'

export interface MapCallMatch {
  call: CallExpression
  target: Expression
  cb: ArrowFunctionExpression | OxcFunction
  body: JSXElement | JSXFragment | BlockStatement
  isJsxBody: boolean
  params: readonly ParamPattern[]
  optional?: boolean | undefined
}

/** Recognizes `arr.map(...)`, `(arr.map(...))`, and `arr?.map(...)` identically in SSR and DOM compilers. */
export function matchJsxMapCall(expr: Node, jsxNodes?: WeakSet<Node>): MapCallMatch | undefined {
  let cur = unwrapParens(expr)
  let optional = false
  if (cur.type === 'ChainExpression') {
    optional = true
    cur = unwrapParens(cur.expression)
  }
  if (
    cur.type !== 'CallExpression'
    || cur.optional
    || cur.callee.type !== 'MemberExpression'
    || cur.callee.computed
    || cur.callee.property.type !== 'Identifier'
    || cur.callee.property.name !== 'map'
    || cur.arguments.length !== 1
  ) {
    return undefined
  }
  const arg = cur.arguments[0]
  if (arg === undefined || (arg.type !== 'ArrowFunctionExpression' && arg.type !== 'FunctionExpression'))
    return undefined
  if (arg.async || arg.body === null)
    return undefined
  // 3rd `(item, idx, arr)` param or rest param cannot be mapped cleanly to `(item, idx)` loop signals.
  if (arg.params.length > 2 || arg.params.some(p => p.type === 'RestElement'))
    return undefined
  const body = unwrapParens(arg.body)
  if (isJsxNode(body))
    return { call: cur, target: cur.callee.object, cb: arg, body, isJsxBody: true, params: arg.params, optional: optional || undefined }
  if (body.type === 'BlockStatement' && blockReturnsJsx(body, jsxNodes))
    return { call: cur, target: cur.callee.object, cb: arg, body, isJsxBody: false, params: arg.params, optional: optional || undefined }
  return undefined
}

/** True when a conditional expression (`&&`, `||`, `??`, `?:`) has a result branch matching `matchJsxMapCall`. */
export function hasConditionalMapBranch(expr: Node, jsxNodes?: WeakSet<Node>): boolean {
  const node = unwrapParens(expr)
  if (matchJsxMapCall(node, jsxNodes) !== undefined)
    return true
  if (node.type === 'LogicalExpression')
    return hasConditionalMapBranch(node.right, jsxNodes)
  if (node.type === 'ConditionalExpression')
    return hasConditionalMapBranch(node.consequent, jsxNodes) || hasConditionalMapBranch(node.alternate, jsxNodes)
  return false
}

/** A conditional JSX child the DOM compiler renders through `branch()`: `&&`, `||`, `??` or `?:` with a branch that may render nodes (#564). `branch()` runs on `computed()`, so the client build keeps computed support wherever one occurs. */
export function compilesToBranch(expr: Node, jsxNodes: WeakSet<Node>, exprContext: ExprContext | undefined): boolean {
  const node = unwrapParens(expr)
  const mayRenderNodes = (branch: Expression): boolean => isNodeCapableExpr(branch, jsxNodes, exprContext)
  if (node.type === 'LogicalExpression')
    return mayRenderNodes(node.right)
  return node.type === 'ConditionalExpression' && (mayRenderNodes(node.consequent) || mayRenderNodes(node.alternate))
}

export function isStaticBranch(node: Node): boolean {
  const n = unwrapParens(node)
  if (isJsxNode(n))
    return true
  if (n.type === 'Identifier' && n.name === 'undefined')
    return true
  return staticLiteral(n).ok
}

export type ChildSlotKind =
  | { kind: 'static-text', text: string, fromLiteral: boolean }
  | { kind: 'element', node: JSXElement }
  | { kind: 'component', node: JSXElement }
  | { kind: 'fragment', node: JSXFragment }
  | { kind: 'loop', match: MapCallMatch }
  | { kind: 'and-show', expr: LogicalExpression, right: Node, rightMap?: MapCallMatch | undefined }
  | { kind: 'ternary-show', expr: ConditionalExpression, cons: Node, alt: Node, consMap?: MapCallMatch | undefined, altMap?: MapCallMatch | undefined }
  | { kind: 'expr', container: JSXExpressionContainer, expr: Expression }

/**
 * Single shared child classifier for SSR & DOM codegen.
 * Both emitters derive exact hydration marker placement (`<!--k[-->...<!--k]-->` vs `<!---->`) from this classification.
 */
export function classifyJsxChild(child: JSXChild, jsxNodes?: WeakSet<Node>): ChildSlotKind | undefined {
  if (child.type === 'JSXText') {
    const text = cleanJsxText(child.value)
    return text === '' ? undefined : { kind: 'static-text', text, fromLiteral: false }
  }
  if (child.type === 'JSXFragment')
    return { kind: 'fragment', node: child }
  if (child.type === 'JSXElement') {
    const tag = jsxTagName(child.openingElement.name)
    return isComponentTag(tag)
      ? { kind: 'component', node: child }
      : { kind: 'element', node: child }
  }
  if (child.type === 'JSXExpressionContainer') {
    if (child.expression.type === 'JSXEmptyExpression')
      return undefined
    const expr = child.expression
    if (expr.type === 'Literal' && typeof expr.value === 'string') {
      return expr.value === ''
        ? undefined
        : { kind: 'static-text', text: expr.value, fromLiteral: true }
    }
    const mapMatch = matchJsxMapCall(expr, jsxNodes)
    if (mapMatch !== undefined)
      return { kind: 'loop', match: mapMatch }
    const unwrapped = unwrapParens(expr)
    if (unwrapped.type === 'LogicalExpression' && unwrapped.operator === '&&') {
      const right = unwrapParens(unwrapped.right)
      if (isJsxNode(right))
        return { kind: 'and-show', expr: unwrapped, right }
      const rightMap = matchJsxMapCall(right, jsxNodes)
      if (rightMap !== undefined)
        return { kind: 'and-show', expr: unwrapped, right, rightMap }
    }
    if (unwrapped.type === 'ConditionalExpression') {
      const cons = unwrapParens(unwrapped.consequent)
      const alt = unwrapParens(unwrapped.alternate)
      const consMap = matchJsxMapCall(cons, jsxNodes)
      const altMap = matchJsxMapCall(alt, jsxNodes)
      const consShow = isJsxNode(cons) || consMap !== undefined
      const altShow = isJsxNode(alt) || altMap !== undefined
      // Use `show()` when at least one branch is JSX or a keyed `.map()` and the other branch is JSX, `.map()`, or a static literal/nullish;
      // mixed dynamic text (`cond ? <span/> : count.value`) goes through `expr` (`insert`) so both branches stay reactive.
      if ((consShow && (altShow || isStaticBranch(alt))) || (altShow && (consShow || isStaticBranch(cons))))
        return { kind: 'ternary-show', expr: unwrapped, cons, alt, consMap, altMap }
    }
    return { kind: 'expr', container: child, expr }
  }
  return undefined
}

export type HydrationMarker = 'none' | 'text-open' | 'text' | 'range-open' | 'range'

export interface PlannedChildSlot {
  child: JSXChild
  slot: ChildSlotKind
  marker: HydrationMarker
  open: string
  close: string
  nodeCapable: boolean
}

export interface PlanChildSlotsOptions {
  jsxNodes?: WeakSet<Node> | undefined
  exprContext?: ExprContext | undefined
  emitMarkers?: boolean | undefined
  inFragment?: boolean | undefined
  /** True when planning a component's sole child expression (rendered via `branch()`, not `show()`, so no extra outer range wraps it). */
  singleComponentChild?: boolean | undefined
}

const MARKER_DELIMITERS: Record<HydrationMarker, readonly [open: string, close: string]> = {
  'none': ['', ''],
  'text-open': ['<!---->', ''],
  'text': ['<!---->', '<!---->'],
  'range-open': ['<!--k[-->', ''],
  'range': ['<!--k[-->', '<!--k]-->'],
}

function showsMultiNode(slot: ChildSlotKind): boolean {
  if (slot.kind === 'and-show')
    return slot.right.type === 'JSXFragment' || slot.rightMap !== undefined
  return slot.kind === 'ternary-show'
    && (slot.cons.type === 'JSXFragment' || slot.alt.type === 'JSXFragment' || slot.consMap !== undefined || slot.altMap !== undefined)
}

/**
 * Single hydration-marker planner shared by SSR and DOM compilers.
 * Computes each child slot's marker shape once so SSR markup and DOM hydration walks stay in lockstep.
 */
export function planChildSlots(children: readonly JSXChild[], options: PlanChildSlotsOptions = {}): PlannedChildSlot[] {
  const { jsxNodes, exprContext, emitMarkers = true, inFragment = false, singleComponentChild = false } = options
  const rawSlots: { child: JSXChild, slot: ChildSlotKind }[] = []
  for (const child of filterMeaningfulChildren(children)) {
    const slot = classifyJsxChild(child, jsxNodes)
    if (slot !== undefined)
      rawSlots.push({ child, slot })
  }

  const hasSiblings = rawSlots.length > 1
  // A fragment may sit inside another range, so its dynamic slots are bracketed even alone and always closed, for the markers to balance (#3596).
  const bracketed = emitMarkers && (hasSiblings || inFragment)
  const planned: PlannedChildSlot[] = []
  let hadVariableRange = false

  for (let i = 0; i < rawSlots.length; i++) {
    const { child, slot } = rawSlots[i]!
    const isLast = i === rawSlots.length - 1
    let marker: HydrationMarker = 'none'
    let nodeCapable = false

    switch (slot.kind) {
      case 'static-text':
      case 'element':
        break
      case 'component':
      case 'fragment':
        if (emitMarkers && hasSiblings)
          marker = !isLast || inFragment ? 'range' : 'range-open'
        hadVariableRange = true
        break
      case 'loop':
        if (emitMarkers && (inFragment || !isLast || hadVariableRange))
          marker = 'range'
        hadVariableRange = true
        break
      case 'and-show':
      case 'ternary-show':
        // A fragment or loop branch renders several nodes, so alone inside an element it still needs its range (#577);
        // a component's sole conditional child renders via `branch()` into its consumer's slot, so no extra outer range wraps it (#574).
        if (bracketed || (emitMarkers && !singleComponentChild && showsMultiNode(slot)))
          marker = 'range'
        hadVariableRange = true
        break
      case 'expr':
        nodeCapable = isNodeCapableExpr(slot.expr, jsxNodes, exprContext)
        if (nodeCapable) {
          if (bracketed)
            marker = !isLast || inFragment ? 'range' : 'range-open'
          hadVariableRange = true
        }
        else if (bracketed) {
          marker = !isLast || inFragment ? 'text' : 'text-open'
        }
        break
    }

    const [open, close] = MARKER_DELIMITERS[marker]
    planned.push({ child, slot, marker, open, close, nodeCapable })
  }

  return planned
}
