// Element attribute, event, spread, ref, component callee, and raw-text compilation helpers for the DOM compiler.

import type { JSXElement, Node } from 'oxc-parser'
import type { LoopHoistContext } from './emit'
import type { ExprContext } from './expr-context'
import { URL_ATTRS } from '../attrs'
import { DELEGATED_EVENTS, SVG_CHILD_TAGS, tryHoistLoopEventHandler } from './emit'
import { isStaticPropExpr } from './props'
import { cleanJsxText, decodeHtmlEntities, DOM_PROPS, escapeRawText, escapeStaticAttr, escapeStaticText, EVENT_ATTR, filterMeaningfulChildren, isBlockedAttr, isStringBoolAttr, isUnsafeUrlAttr, jsxTagName, showsSpreadChildren, unwrapTsExpr } from './shared'
import { buildSpreadObjectExpr, formatStaticAttrValue, formatStaticStyleExpr, staticLiteralOrTemplate } from './ssr-helpers'
import type { SpreadEntry } from './ssr-helpers'

export { collectStaticStyleNames } from './emit'

const SIMPLE_CALLEE_RE = /^[A-Za-z_$][\w$.]*$/
const PURE_CALL_GLOBALS = new Set(['String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent'])
const PURE_UNARY_OPS = new Set(['!', '+', '-', '~', 'typeof', 'void'])
const ROW_SIGNAL_RE = /^_(?:r|i)\d+\.value$/
const ROW_VALUE_PROP_RE = /\.value\b/
const SIMPLE_PROP_RE = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/
const LEAF_DOM_OPS = ['setText', 'setClass', 'setHtmlClass', 'setAttr', 'setSafeAttr', 'setStyle'] as const
const DELEGATED_EVENT_OP_RE = /^_e\d+\.\$\$[a-z]+(?:Data)? = /

function collectMemberDepKeys(node: Extract<Node, { type: 'MemberExpression' }>, scopeRewrites: ReadonlyMap<string, string>, keys: Set<string>): boolean {
  const segments: { computed: boolean, name?: string, expr?: Node }[] = []
  let cur: Node = node
  while (cur.type === 'MemberExpression' || cur.type === 'ChainExpression') {
    if (cur.type === 'ChainExpression') {
      cur = unwrapTsExpr(cur.expression)
      continue
    }
    if (cur.computed)
      segments.push({ computed: true, expr: cur.property })
    else if (cur.property.type === 'Identifier')
      segments.push({ computed: false, name: cur.property.name })
    else
      return false
    cur = unwrapTsExpr(cur.object)
  }
  if (cur.type !== 'Identifier')
    return false
  segments.reverse()
  if (segments.some(s => s.computed && !collectLeafDepKeys(s.expr!, scopeRewrites, keys)))
    return false
  const rw = scopeRewrites.get(cur.name)
  if (rw !== undefined) {
    if (ROW_SIGNAL_RE.test(rw)) {
      keys.add(`row:${rw}`)
      return true
    }
    if (!SIMPLE_PROP_RE.test(rw) || segments.some(s => s.computed))
      return false
    keys.add(`rw:${rw}.${segments.map(s => s.name).join('.')}`)
    return true
  }
  if (!segments[0]!.computed && segments[0]!.name === 'value') {
    keys.add(`sig:${cur.name}`)
    return true
  }
  if (segments.some(s => s.computed))
    return false
  const path = segments.map(s => s.name!)
  keys.add(path[path.length - 1] === 'value' ? `sig:${cur.name}.${path.slice(0, -1).join('.')}` : `mem:${cur.name}.${path.join('.')}`)
  return true
}

function collectLeafDepKeys(rawNode: Node, scopeRewrites: ReadonlyMap<string, string>, keys: Set<string>): boolean {
  const node = unwrapTsExpr(rawNode)
  switch (node.type) {
    case 'Literal': return true
    case 'ChainExpression': return collectLeafDepKeys(node.expression, scopeRewrites, keys)
    case 'TemplateLiteral': return node.expressions.every(e => collectLeafDepKeys(e, scopeRewrites, keys))
    case 'UnaryExpression': return PURE_UNARY_OPS.has(node.operator) && collectLeafDepKeys(node.argument, scopeRewrites, keys)
    case 'BinaryExpression':
    case 'LogicalExpression': return collectLeafDepKeys(node.left, scopeRewrites, keys) && collectLeafDepKeys(node.right, scopeRewrites, keys)
    case 'ConditionalExpression': return collectLeafDepKeys(node.test, scopeRewrites, keys) && collectLeafDepKeys(node.consequent, scopeRewrites, keys) && collectLeafDepKeys(node.alternate, scopeRewrites, keys)
    case 'ObjectExpression': return node.properties.every(p => p.type === 'Property' && p.kind === 'init' && (!p.computed || collectLeafDepKeys(p.key, scopeRewrites, keys)) && collectLeafDepKeys(p.value, scopeRewrites, keys))
    case 'ArrayExpression': return node.elements.every(el => el === null || (el.type !== 'SpreadElement' && collectLeafDepKeys(el, scopeRewrites, keys)))
    case 'CallExpression': {
      const c = node.callee
      const isPure = (c.type === 'Identifier' && PURE_CALL_GLOBALS.has(c.name))
        || (c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier' && c.object.name === 'Math' && c.property.type === 'Identifier')
      return isPure && node.arguments.every(a => a.type !== 'SpreadElement' && collectLeafDepKeys(a, scopeRewrites, keys))
    }
    case 'Identifier': {
      const rw = scopeRewrites.get(node.name)
      if (rw === undefined)
        return true
      if (ROW_SIGNAL_RE.test(rw)) { keys.add(`row:${rw}`); return true }
      if (SIMPLE_PROP_RE.test(rw)) { keys.add(`rw:${rw}`); return true }
      return false
    }
    case 'MemberExpression': return collectMemberDepKeys(node, scopeRewrites, keys)
    default: return false
  }
}

/** Returns a canonical key when `rawNode` is a pure leaf expression subscribing to exactly one reactive root/path, or `undefined` when coalescing could break fine-grained updates or hide calls. */
export function extractLeafDepKey(rawNode: Node, scopeRewrites: ReadonlyMap<string, string>, isStyle = false): string | undefined {
  if (isStyle) {
    const root = unwrapTsExpr(rawNode)
    if (root.type === 'Identifier' || root.type === 'MemberExpression' || root.type === 'ChainExpression')
      return undefined
  }
  const keys = new Set<string>()
  if (!collectLeafDepKeys(rawNode, scopeRewrites, keys) || keys.size === 0)
    return undefined
  return keys.size === 1 ? keys.values().next().value : [...keys].sort().join('&')
}

/** Merges barrier-free leaf DOM effects sharing the exact same single reactive dependency key into one `__effect` placed at the last op of the group, and lowers row-only bindings directly to `__rowBind`. */
export function coalesceLeafEffects(
  ops: string[],
  depKeys: ReadonlyMap<number, string>,
  alias: (name: string) => string,
  rowSig?: string,
  freshVar?: (prefix?: string) => string,
): void {
  if (depKeys.size === 0 || (depKeys.size < 2 && rowSig === undefined))
    return
  const effPrefix = `${alias('effect')}(() => `
  const effSuffix = ');'
  const leafPrefixes = LEAF_DOM_OPS.map(name => `${alias(name)}(`)
  const isNonBarrier = (op: string): boolean => {
    if (op.startsWith('const _txt') || DELEGATED_EVENT_OP_RE.test(op))
      return true
    const body = op.startsWith(effPrefix) && op.endsWith(effSuffix) ? op.slice(effPrefix.length, -effSuffix.length) : op
    return leafPrefixes.some(p => body.startsWith(p))
  }
  const groups = new Map<string, number[]>()
  let merged = false
  const flush = (): void => {
    for (const indices of groups.values()) {
      if (indices.length < 2)
        continue
      const stmts = indices.map(idx => ops[idx]!.slice(effPrefix.length, -effSuffix.length))
      for (let j = 0; j < indices.length - 1; j++)
        ops[indices[j]!] = ''
      ops[indices[indices.length - 1]!] = `${effPrefix}{ ${stmts.join('; ')}; }${effSuffix}`
      merged = true
    }
    groups.clear()
  }
  if (depKeys.size >= 2) {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!
      if (!isNonBarrier(op)) {
        flush()
        continue
      }
      const key = depKeys.get(i)
      if (key !== undefined && op.startsWith(effPrefix) && op.endsWith(effSuffix)) {
        const list = groups.get(key)
        if (list === undefined)
          groups.set(key, [i])
        else
          list.push(i)
      }
    }
    flush()
  }
  if (rowSig !== undefined) {
    const rowKey = `row:${rowSig}.value`
    const rowVal = `${rowSig}.value`
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!
      if (op === '' || depKeys.get(i) !== rowKey || !op.startsWith(effPrefix) || !op.endsWith(effSuffix))
        continue
      const body = op.slice(effPrefix.length, -effSuffix.length)
      if (!body.includes(rowVal))
        continue
      const valVar = freshVar ? freshVar('_v') : '_v'
      const rewritten = body.replaceAll(rowVal, valVar)
      if (ROW_VALUE_PROP_RE.test(rewritten))
        continue
      ops[i] = `${rowSig}._b((${valVar}) => ${rewritten});`
    }
  }
  if (merged)
    ops.splice(0, ops.length, ...ops.filter(op => op !== ''))
}

/** True when a DOM expression cannot subscribe to any signal, prop getter, or reactive store, so `__effect()` can be omitted. */
export function isStaticDomExpr(
  rawNode: Node,
  scopeRewrites: ReadonlyMap<string, string>,
  isStyle = false,
  staticStyleNames?: ReadonlySet<string>,
): boolean {
  if (!isStaticPropExpr(rawNode, scopeRewrites))
    return false
  if (!isStyle)
    return true
  const node = unwrapTsExpr(rawNode)
  if (node.type === 'Identifier')
    return staticStyleNames?.has(node.name) === true
  return true
}

function wrapDomOp(stmt: string, isStatic: boolean, use: (name: string) => string): string {
  return isStatic ? `${stmt};` : `${use('effect')}(() => ${stmt});`
}

function pushLeafDomOp(
  ops: string[],
  depKeys: Map<number, string> | undefined,
  stmt: string,
  expr: Node,
  scopeRewrites: ReadonlyMap<string, string>,
  use: (name: string) => string,
  isStyle = false,
  staticStyleNames?: ReadonlySet<string>,
): void {
  if (isStaticDomExpr(expr, scopeRewrites, isStyle, staticStyleNames)) {
    ops.push(`${stmt};`)
    return
  }
  const idx = ops.length
  ops.push(`${use('effect')}(() => ${stmt});`)
  if (depKeys !== undefined) {
    const key = extractLeafDepKey(expr, scopeRewrites, isStyle)
    if (key !== undefined)
      depKeys.set(idx, key)
  }
}

export function formatSetTextOp(
  targetVar: string,
  exprCode: string,
  expr: Node,
  scopeRewrites: ReadonlyMap<string, string>,
  use: (name: string) => string,
  _exprContext?: ExprContext,
  loopHoist?: LoopHoistContext,
): string {
  if (loopHoist !== undefined && (exprCode === loopHoist.keyExpr || exprCode === `(${loopHoist.keyExpr})`)) {
    loopHoist.keyUsed = true
    return `${use('setText')}(${targetVar}, ${loopHoist.keyVar});`
  }
  return wrapDomOp(`${use('setText')}(${targetVar}, ${exprCode})`, isStaticDomExpr(expr, scopeRewrites), use)
}

export function pushTextSlotOp(
  ops: string[],
  depKeys: Map<number, string>,
  targetVar: string,
  exprCode: string,
  expr: Node,
  scopeRewrites: ReadonlyMap<string, string>,
  use: (name: string) => string,
  _exprContext?: ExprContext,
  loopHoist?: LoopHoistContext,
): void {
  if (loopHoist !== undefined && exprCode === loopHoist.keyExpr) {
    loopHoist.keyUsed = true
    ops.push(`${use('setText')}(${targetVar}, ${loopHoist.keyVar});`)
    return
  }
  pushLeafDomOp(ops, depKeys, `${use('setText')}(${targetVar}, ${exprCode})`, expr, scopeRewrites, use)
}

/** Rewrites a JSX component tag's root identifier through `scopeRewrites` (`<Icon />` -> `__p.Icon`, `<ui.Icon />` -> `__p.ui.Icon`). */
export function resolveComponentCallee(tag: string, scopeRewrites: ReadonlyMap<string, string>): string {
  const dot = tag.indexOf('.')
  const root = dot === -1 ? tag : tag.slice(0, dot)
  const rewritten = scopeRewrites.get(root)
  if (rewritten === undefined)
    return tag
  const safeRoot = SIMPLE_CALLEE_RE.test(rewritten) ? rewritten : `(${rewritten})`
  return dot === -1 ? safeRoot : `${safeRoot}${tag.slice(dot)}`
}

export interface ElementAttrCompileContext {
  el: JSXElement
  tag: string
  inSvg?: boolean | undefined
  elVar: string
  scopeRewrites: ReadonlyMap<string, string>
  staticStyleNames?: ReadonlySet<string> | undefined
  code?: string | undefined
  jsxNodes?: WeakSet<Node> | undefined
  loopHoist?: LoopHoistContext | undefined
  ops: string[]
  depKeys?: Map<number, string> | undefined
  postChildOps: string[]
  delegatedEvents: Set<string>
  use: (name: string) => string
  freshVar: (prefix?: string) => string
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string
}

function emitDomExprAttr(
  ctx: ElementAttrCompileContext,
  name: string,
  expr: Node,
  isSelect: boolean,
): string {
  const { tag, inSvg, elVar, scopeRewrites, staticStyleNames, ops, depKeys, postChildOps, use, compileExpression } = ctx

  if (name === 'style') {
    const staticStyle = formatStaticStyleExpr(expr)
    if (staticStyle !== undefined)
      return staticStyle
    const exprCode = compileExpression(expr, scopeRewrites)
    pushLeafDomOp(ops, depKeys, `${use('setStyle')}(${elVar}, ${exprCode})`, expr, scopeRewrites, use, true, staticStyleNames)
    return ''
  }

  const canFoldStaticAttr = name !== 'indeterminate' && !(name === 'value' && (tag === 'textarea' || tag === 'select'))
  if (canFoldStaticAttr) {
    const unwrapped = unwrapTsExpr(expr)
    const lit = staticLiteralOrTemplate(unwrapped)
    if (lit.ok)
      return formatStaticAttrValue(name, lit.value, tag)
    if (unwrapped.type === 'Identifier' && unwrapped.name === 'undefined' && !scopeRewrites.has('undefined'))
      return ''
  }

  const exprCode = compileExpression(expr, scopeRewrites)
  if (name === 'class') {
    const classHelper = inSvg || tag === 'svg' || SVG_CHILD_TAGS.has(tag) ? 'setClass' : 'setHtmlClass'
    pushLeafDomOp(ops, depKeys, `${use(classHelper)}(${elVar}, ${exprCode})`, expr, scopeRewrites, use)
  }
  else if (DOM_PROPS.has(name)) {
    const isSelectVal = isSelect && name === 'value'
    const targetOps = isSelectVal ? postChildOps : ops
    // Only a <select multiple> pulls in setSelectValues, so other pages ship none of it.
    const multiple = isSelectVal && ctx.el.openingElement.attributes.some(a => a.type === 'JSXAttribute' && jsxTagName(a.name) === 'multiple')
    const call = multiple ? `${use('setSelectValues')}(${elVar}, ${exprCode})` : `${use('setProp')}(${elVar}, ${JSON.stringify(name)}, ${exprCode})`
    pushLeafDomOp(targetOps, undefined, call, expr, scopeRewrites, use)
  }
  else {
    const attrHelper = URL_ATTRS.has(name.toLowerCase()) ? 'setAttr' : 'setSafeAttr'
    pushLeafDomOp(ops, depKeys, `${use(attrHelper)}(${elVar}, ${JSON.stringify(name)}, ${exprCode})`, expr, scopeRewrites, use)
  }
  return ''
}

function emitInnerHtmlOp(ctx: ElementAttrCompileContext, attr: Extract<Node, { type: 'JSXAttribute' }>, targetOps: string[]): void {
  const { elVar, scopeRewrites, use, compileExpression } = ctx
  if (attr.value?.type === 'Literal') {
    targetOps.push(`${use('setInnerHtml')}(${elVar}, ${JSON.stringify(String(attr.value.value))});`)
  }
  else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const expr = attr.value.expression
    targetOps.push(wrapDomOp(`${use('setInnerHtml')}(${elVar}, ${compileExpression(expr, scopeRewrites)})`, isStaticDomExpr(expr, scopeRewrites), use))
  }
}

function emitRefOp(ctx: ElementAttrCompileContext, expr: Node, targetOps: string[]): void {
  const { elVar, scopeRewrites, compileExpression } = ctx
  const refCode = compileExpression(expr, scopeRewrites)
  const unwrapped = unwrapTsExpr(expr)
  if (unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression')
    targetOps.push(`(${refCode})(${elVar});`)
  else
    targetOps.push(`(${refCode})?.(${elVar});`)
}

function scanSpreadSpecialIndices(attrs: readonly JSXElement['openingElement']['attributes'][number][]): {
  lastSpreadIdx: number
  lastInnerHtmlIdx: number
  lastRefIdx: number
} {
  let lastSpreadIdx = -1
  let lastInnerHtmlIdx = -1
  let lastRefIdx = -1
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]!
    if (attr.type === 'JSXSpreadAttribute') {
      lastSpreadIdx = i
    }
    else {
      const rawName = jsxTagName(attr.name)
      if (rawName === 'innerHTML')
        lastInnerHtmlIdx = i
      else if (rawName === 'ref')
        lastRefIdx = i
    }
  }
  return { lastSpreadIdx, lastInnerHtmlIdx, lastRefIdx }
}

function collectSpreadRef(
  ctx: ElementAttrCompileContext,
  attr: Extract<Node, { type: 'JSXAttribute' }>,
  afterSpread: boolean,
  entries: SpreadEntry[],
  preSpreadOps: string[],
): Node | undefined {
  if (attr.value?.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
    return undefined
  const expr = attr.value.expression
  const unwrapped = unwrapTsExpr(expr)
  const isInlineFn = unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression'
  if (afterSpread && (isInlineFn || isStaticPropExpr(expr, ctx.scopeRewrites))) {
    entries.push({ code: 'ref: undefined' })
    return expr
  }
  if (isInlineFn) {
    const refVar = ctx.freshVar('_r')
    preSpreadOps.push(`const ${refVar} = ${ctx.compileExpression(expr, ctx.scopeRewrites)};`)
    entries.push({ code: `ref: ${refVar}` })
    return undefined
  }
  entries.push({ code: `ref: ${ctx.compileExpression(expr, ctx.scopeRewrites)}` })
  return undefined
}

function compileSpreadAttributes(ctx: ElementAttrCompileContext, isSelect: boolean): string {
  const { el, elVar, scopeRewrites, ops, postChildOps, use, freshVar, compileExpression } = ctx
  const attrs = el.openingElement.attributes
  const entries: SpreadEntry[] = []
  const preSpreadOps: string[] = []
  let soleSpreadExpr: string | undefined
  const { lastSpreadIdx, lastInnerHtmlIdx, lastRefIdx } = scanSpreadSpecialIndices(attrs)

  let innerHtmlAttr: Extract<Node, { type: 'JSXAttribute' }> | undefined
  let innerHtmlAfterSpread = false
  let postSpreadRef: Node | undefined

  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]!
    if (attr.type === 'JSXSpreadAttribute') {
      const argCode = compileExpression(attr.argument, scopeRewrites)
      if (attrs.length === 1)
        soleSpreadExpr = argCode
      entries.push({ code: `...(${argCode})`, isSpread: true })
      continue
    }
    const rawName = jsxTagName(attr.name)
    if (rawName === 'key' || rawName === '$hydrate')
      continue

    if (rawName === 'innerHTML') {
      if (i === lastInnerHtmlIdx) {
        innerHtmlAttr = attr
        innerHtmlAfterSpread = i > lastSpreadIdx
      }
      continue
    }

    if (rawName === 'ref') {
      if (i === lastRefIdx || lastRefIdx <= lastSpreadIdx)
        postSpreadRef = collectSpreadRef(ctx, attr, i > lastSpreadIdx, entries, preSpreadOps) ?? postSpreadRef
      continue
    }

    const name = rawName === 'className' ? 'class' : rawName === 'htmlFor' ? 'for' : rawName
    const isEvent = EVENT_ATTR.test(rawName)
    if (!isEvent && isBlockedAttr(name))
      continue

    const propName = isEvent ? rawName : name
    const propKey = /^[A-Za-z_$][\w$]*$/.test(propName) ? propName : JSON.stringify(propName)
    const aliasPair: readonly [string, string] | undefined = !isEvent && name === 'class' ? ['class', 'className'] : !isEvent && name === 'for' ? ['for', 'htmlFor'] : undefined
    if (attr.value === null)
      entries.push({ code: `${propKey}: true`, aliasPair })
    else if (attr.value.type === 'Literal')
      entries.push({ code: `${propKey}: ${JSON.stringify(attr.value.value)}`, aliasPair })
    else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
      entries.push({ code: `${propKey}: ${compileExpression(attr.value.expression, scopeRewrites)}`, aliasPair })
  }

  const targetOps = isSelect ? postChildOps : ops
  for (const op of preSpreadOps)
    targetOps.push(op)
  if (innerHtmlAttr !== undefined && !innerHtmlAfterSpread)
    emitInnerHtmlOp(ctx, innerHtmlAttr, targetOps)
  const spreader = use(showsSpreadChildren(ctx.tag, el) ? 'spreadChildren' : 'spread')
  if (soleSpreadExpr !== undefined)
    targetOps.push(`${spreader}(${elVar}, () => (${soleSpreadExpr}));`)
  else if (entries.length > 0)
    targetOps.push(`${spreader}(${elVar}, () => (${buildSpreadObjectExpr(entries, freshVar('_s'))}));`)
  if (innerHtmlAttr !== undefined && innerHtmlAfterSpread)
    emitInnerHtmlOp(ctx, innerHtmlAttr, targetOps)
  if (postSpreadRef !== undefined)
    emitRefOp(ctx, postSpreadRef, targetOps)
  return ''
}

/** Compiles an HTML/SVG element's attributes, returning the static attribute HTML fragment and pushing DOM ops. */
export function compileElementAttributes(ctx: ElementAttrCompileContext): string {
  const { el, tag, elVar, scopeRewrites, ops, postChildOps, delegatedEvents, use, freshVar, compileExpression } = ctx
  const attrs = el.openingElement.attributes
  const hasSpread = attrs.some(a => a.type === 'JSXSpreadAttribute')
  const isFormValueEl = tag === 'textarea' || tag === 'select'
  const isSelect = tag === 'select'

  if (hasSpread)
    return compileSpreadAttributes(ctx, isSelect)

  let html = ''
  let lastInnerHtml: Extract<Node, { type: 'JSXAttribute' }> | undefined
  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute')
      continue
    const rawName = jsxTagName(attr.name)
    if (rawName === 'key' || rawName === '$hydrate')
      continue

    if (rawName === 'ref') {
      if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
        emitRefOp(ctx, attr.value.expression, ops)
      continue
    }

    if (rawName === 'innerHTML') {
      lastInnerHtml = attr
      continue
    }

    const eventMatch = EVENT_ATTR.exec(rawName)
    if (eventMatch !== null) {
      if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
        const expr = attr.value.expression
        const eventName = eventMatch[1]!.toLowerCase()
        const handlerCode = compileExpression(expr, scopeRewrites)
        const isStaticHandler = isStaticPropExpr(expr, scopeRewrites)
        if (DELEGATED_EVENTS.has(eventName)) {
          delegatedEvents.add(eventName)
          if (ctx.loopHoist !== undefined && ctx.code !== undefined) {
            const hoisted = tryHoistLoopEventHandler({ expr, loopHoist: ctx.loopHoist, code: ctx.code, scopeRewrites, jsxNodes: ctx.jsxNodes, freshVar, compileExpression })
            if (hoisted !== undefined) {
              ops.push(hoisted.dataVar !== undefined ? `${elVar}.$$${eventName} = ${hoisted.handlerVar}; ${elVar}.$$${eventName}Data = ${hoisted.dataVar};` : `${elVar}.$$${eventName} = ${hoisted.handlerVar};`)
              continue
            }
          }
          if (isStaticHandler)
            ops.push(`${elVar}.$$${eventName} = ${handlerCode};`)
          else
            ops.push(`${use('effect')}(() => { ${elVar}.$$${eventName} = ${handlerCode}; });`)
        }
        else if (isStaticHandler) {
          ops.push(`${use('on')}(${elVar}, ${JSON.stringify(eventName)}, ${handlerCode});`)
        }
        else {
          const hVar = freshVar('_h')
          ops.push(`let ${hVar}; ${use('effect')}(() => { ${hVar} = ${handlerCode}; }); ${use('on')}(${elVar}, ${JSON.stringify(eventName)}, (_ev) => typeof ${hVar} === "function" && ${hVar}(_ev));`)
        }
      }
      continue
    }

    const name = rawName === 'className' ? 'class' : rawName === 'htmlFor' ? 'for' : rawName
    if (isBlockedAttr(name))
      continue

    if (attr.value === null) {
      html += isStringBoolAttr(name) ? ` ${name}="true"` : ` ${name}`
    }
    else if (attr.value.type === 'Literal') {
      // HTML ignores the `value` attribute on `<textarea>` and `<select>`, so set the DOM property instead (and after children for `<select>`).
      if (isFormValueEl && name === 'value') {
        const targetOps = isSelect ? postChildOps : ops
        targetOps.push(`${use('setProp')}(${elVar}, "value", ${JSON.stringify(String(attr.value.value))});`)
      }
      else if (!isUnsafeUrlAttr(name, attr.value.value, tag)) {
        html += ` ${name}="${escapeStaticAttr(String(attr.value.value))}"`
      }
      else if (process.env.NODE_ENV !== 'production') {
        console.warn(`prunelle: dropped unsafe URL on <${tag} ${name}>.`)
      }
    }
    else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      html += emitDomExprAttr(ctx, name, attr.value.expression, isSelect)
    }
  }
  if (lastInnerHtml !== undefined)
    emitInnerHtmlOp(ctx, lastInnerHtml, ops)
  return html
}

/**
 * Compiles raw-text (`<style>`, `<script>`) and RCDATA (`<textarea>`, `<title>`) children without comment markers
 * (HTML parsers treat `<!---->` inside raw-text/RCDATA as literal text).
 * Static text folds directly into the template; dynamic interpolation updates `el.value` / `el.textContent` directly.
 */
export function compileRawTextChildren(
  el: JSXElement,
  rawTextTag: 'style' | 'script' | 'textarea' | 'title',
  elVar: string,
  scopeRewrites: ReadonlyMap<string, string>,
  ops: string[],
  use: (name: string) => string,
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string,
): string {
  const isRcdata = rawTextTag === 'textarea' || rawTextTag === 'title'
  // `<textarea value="...">fallback</textarea>`: explicit `value` prop takes precedence over children (matching SSR).
  if (rawTextTag === 'textarea' && el.openingElement.attributes.some(a => a.type === 'JSXAttribute' && jsxTagName(a.name) === 'value'))
    return ''

  const meaningful = filterMeaningfulChildren(el.children)
  if (meaningful.length === 0)
    return ''

  const chunks: ({ static: true, text: string, fromLiteral?: boolean } | { static: false, expr: string })[] = []
  let hasDynamic = false
  let allStaticExprs = true

  for (const child of meaningful) {
    if (child.type === 'JSXText') {
      const text = cleanJsxText(child.value)
      if (text !== '')
        chunks.push({ static: true, text, fromLiteral: false })
      continue
    }
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression') {
      const expr = child.expression
      if (expr.type === 'Literal' && typeof expr.value === 'string') {
        if (expr.value !== '')
          chunks.push({ static: true, text: expr.value, fromLiteral: true })
        continue
      }
      if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
        const cooked = expr.quasis[0]?.value.cooked
        if (typeof cooked === 'string') {
          if (cooked !== '')
            chunks.push({ static: true, text: cooked, fromLiteral: true })
          continue
        }
      }
      hasDynamic = true
      if (!isStaticDomExpr(expr, scopeRewrites))
        allStaticExprs = false
      chunks.push({ static: false, expr: compileExpression(expr, scopeRewrites) })
    }
  }

  if (!hasDynamic) {
    let staticHtml = ''
    for (const c of chunks) {
      if (c.static) {
        staticHtml += isRcdata
          ? escapeStaticText(c.fromLiteral ? c.text : decodeHtmlEntities(c.text))
          : escapeRawText(c.text, rawTextTag)
      }
    }
    return staticHtml
  }

  const parts = chunks.map((c) => {
    if (c.static)
      return JSON.stringify(isRcdata && !c.fromLiteral ? decodeHtmlEntities(c.text) : c.text)
    return `((_v) => _v == null || typeof _v === "boolean" ? "" : String(_v))(${c.expr})`
  })
  const combined = parts.length === 1 ? parts[0]! : parts.join(' + ')
  const prop = rawTextTag === 'textarea' ? 'value' : 'textContent'
  const updateBody = `{ const _s = ${combined}; if (${elVar}.${prop} !== _s) ${elVar}.${prop} = _s; }`
  ops.push(allStaticExprs ? updateBody : `${use('effect')}(() => ${updateBody});`)
  return ''
}
