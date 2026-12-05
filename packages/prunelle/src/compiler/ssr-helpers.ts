// Helper utilities for the SSR compiler: string buffer builder, static attribute folding, component prop serialization, and `<select>`/`<option>` helpers.

import type { JSXAttributeItem, JSXChild, JSXElement, Node, Program } from 'oxc-parser'
import type { ExprContext } from './expr-context'
import { visitorKeys } from 'oxc-parser'
import { URL_ATTRS } from '../attrs'
import { styleText } from '../style'
import { exprSsrKind } from './expr-context'
import {
  cleanJsxText,
  decodeHtmlEntities,
  escapeStaticAttr,
  EVENT_ATTR,
  filterMeaningfulChildren,
  isBlockedAttr,
  isComponentTag,
  isStringBoolAttr,
  isUnsafeUrlAttr,
  jsxTagName,
  staticLiteral,
  unwrapTsExpr,
} from './shared'

export interface SsrSubtreeFlags {
  directAwaitNodes: WeakSet<Node>
  dynamicChildNodes: WeakSet<Node>
}

const AWAIT_BIT = 1
const DYNAMIC_BIT = 2

function isFunctionNode(type: string): boolean {
  return type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression'
}

/** Precomputes direct-await and dynamic-JSX-child subtree membership in a single O(N) bottom-up pass. */
export function precomputeSsrSubtreeFlags(program: Program): SsrSubtreeFlags {
  const directAwaitNodes = new WeakSet<Node>()
  const dynamicChildNodes = new WeakSet<Node>()

  const visit = (node: unknown): number => {
    if (node === null || typeof node !== 'object')
      return 0
    if (Array.isArray(node)) {
      let mask = 0
      for (let i = 0; i < node.length; i++)
        mask |= visit(node[i])
      return mask
    }
    const ast = node as Node
    const type = ast.type
    if (typeof type !== 'string')
      return 0

    let mask = 0
    if (type === 'AwaitExpression') {
      mask |= AWAIT_BIT
    }
    else if (
      (type === 'JSXExpressionContainer' && ast.expression.type !== 'JSXEmptyExpression')
      || (type === 'JSXElement' && isComponentTag(jsxTagName(ast.openingElement.name)))
    ) {
      mask |= DYNAMIC_BIT
    }

    const keys = visitorKeys[type]
    const rec = ast as unknown as Record<string, unknown>
    if (keys !== undefined) {
      for (let i = 0; i < keys.length; i++)
        mask |= visit(rec[keys[i]!])
    }
    else {
      for (const [k, v] of Object.entries(rec)) {
        if (k !== 'start' && k !== 'end' && k !== 'type')
          mask |= visit(v)
      }
    }

    if ((mask & AWAIT_BIT) !== 0)
      directAwaitNodes.add(ast)
    if ((mask & DYNAMIC_BIT) !== 0)
      dynamicChildNodes.add(ast)
    return isFunctionNode(type) ? (mask & ~AWAIT_BIT) : mask
  }

  visit(program)
  return { directAwaitNodes, dynamicChildNodes }
}

const TEMPLATE_CHUNK_RE = /[`\\$\r\n\u2028\u2029]/g

function escapeTemplateChunk(s: string): string {
  return s.replace(TEMPLATE_CHUNK_RE, (ch, idx: number) => {
    if (ch === '$')
      return s[idx + 1] === '{' ? '\\$' : '$'
    if (ch === '\n')
      return '\\n'
    if (ch === '\r')
      return '\\r'
    if (ch === '\u2028')
      return '\\u2028'
    if (ch === '\u2029')
      return '\\u2029'
    return `\\${ch}`
  })
}

export class StringParts {
  #parts: { static: boolean, value: string }[] = []

  pushStatic(str: string): void {
    if (str === '')
      return
    const last = this.#parts[this.#parts.length - 1]
    if (last !== undefined && last.static)
      last.value += str
    else
      this.#parts.push({ static: true, value: str })
  }

  pushExpr(code: string): void {
    this.#parts.push({ static: false, value: code })
  }

  isEmpty(): boolean {
    return this.#parts.length === 0
  }

  clear(): void {
    this.#parts.length = 0
  }

  toExpr(): string {
    const len = this.#parts.length
    if (len === 0)
      return '""'
    if (len === 1) {
      const only = this.#parts[0]!
      return only.static ? JSON.stringify(only.value) : `(${only.value})`
    }
    let out = '`'
    for (let i = 0; i < len; i++) {
      const p = this.#parts[i]!
      out += p.static ? escapeTemplateChunk(p.value) : `\${${p.value}}`
    }
    return `${out}\``
  }
}

function isStaticNullish(node: Node): boolean {
  return (node.type === 'Identifier' && node.name === 'undefined')
    || (node.type === 'Literal' && node.value === null)
}

export function staticLiteralOrTemplate(node: Node): { ok: true, value: string | number | boolean | null } | { ok: false } {
  const n = unwrapTsExpr(node)
  if (n.type === 'TemplateLiteral' && n.expressions.length === 0 && n.quasis.length === 1) {
    const cooked = n.quasis[0]?.value.cooked
    if (typeof cooked === 'string')
      return { ok: true, value: cooked }
  }
  return staticLiteral(n)
}

export function formatStaticAttrValue(name: string, value: string | number | boolean | null, tag?: string): string {
  if (value === null || isBlockedAttr(name) || name === 'indeterminate')
    return ''
  if (name === 'checked' || name === 'selected' || name === 'muted')
    return value ? ` ${name}` : ''
  if ((name === 'value' || name === 'class') && typeof value === 'boolean')
    return ''
  if (typeof value === 'boolean') {
    if (isStringBoolAttr(name))
      return ` ${name}="${value ? 'true' : 'false'}"`
    return value ? ` ${name}` : ''
  }
  if (isUnsafeUrlAttr(name, value, tag)) {
    if (process.env.NODE_ENV !== 'production')
      console.warn(`prunelle: dropped unsafe URL on <${tag ?? 'element'} ${name}>.`)
    return ''
  }
  return ` ${name}="${escapeStaticAttr(String(value))}"`
}

export function staticStyleObject(node: Node): Record<string, string | number | boolean | null> | undefined {
  const n = unwrapTsExpr(node)
  if (n.type !== 'ObjectExpression')
    return undefined
  const obj: Record<string, string | number | boolean | null> = {}
  for (const prop of n.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init' || prop.computed)
      return undefined
    let key: string
    if (prop.key.type === 'Identifier')
      key = prop.key.name
    else if (prop.key.type === 'Literal' && (typeof prop.key.value === 'string' || typeof prop.key.value === 'number'))
      key = String(prop.key.value)
    else
      return undefined
    if (key === '__proto__')
      return undefined
    const lit = staticLiteralOrTemplate(prop.value)
    if (!lit.ok)
      return undefined
    obj[key] = lit.value
  }
  return obj
}

export function formatStaticStyleExpr(expr: Node): string | undefined {
  const unwrapped = unwrapTsExpr(expr)
  const lit = staticLiteralOrTemplate(unwrapped)
  if (lit.ok)
    return typeof lit.value === 'string' ? ` style="${escapeStaticAttr(lit.value)}"` : ''
  if (isStaticNullish(unwrapped))
    return ''
  const obj = staticStyleObject(unwrapped)
  if (obj !== undefined) {
    const css = styleText(obj)
    return css === '' ? '' : ` style="${escapeStaticAttr(css)}"`
  }
  return undefined
}

export function formatStaticAttrBranch(attrName: string, node: Node, tag?: string): string | undefined {
  if (isBlockedAttr(attrName))
    return '""'
  const unwrapped = unwrapTsExpr(node)
  if (isStaticNullish(unwrapped))
    return '""'
  const lit = staticLiteralOrTemplate(unwrapped)
  if (lit.ok)
    return JSON.stringify(formatStaticAttrValue(attrName, lit.value, tag))
  return undefined
}

export function serializeComponentProps(
  attrs: readonly JSXAttributeItem[],
  compileSubExpression: (node: Node) => string,
): {
  propEntries: string[]
  allStaticProps: boolean
  staticPropsObj: Record<string, unknown>
  hydrateExpr: string | undefined
  staticHydrate: string | undefined
} {
  const propEntries: string[] = []
  let allStaticProps = true
  const staticPropsObj: Record<string, unknown> = {}
  let hydrateExpr: string | undefined
  let staticHydrate: string | undefined

  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute') {
      allStaticProps = false
      propEntries.push(`...(${compileSubExpression(attr.argument)})`)
      continue
    }
    const name = jsxTagName(attr.name)
    if (name === 'key')
      continue
    if (name === '$hydrate') {
      if (attr.value?.type === 'Literal' && typeof attr.value.value === 'string') {
        staticHydrate = attr.value.value
        hydrateExpr = JSON.stringify(attr.value.value)
      }
      else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
        hydrateExpr = compileSubExpression(attr.value.expression)
      }
      continue
    }

    const propKey = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
    if (attr.value === null) {
      propEntries.push(`${propKey}: true`)
      staticPropsObj[name] = true
    }
    else if (attr.value.type === 'Literal') {
      propEntries.push(`${propKey}: ${JSON.stringify(attr.value.value)}`)
      staticPropsObj[name] = attr.value.value
    }
    else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const expr = attr.value.expression
      const lit = staticLiteral(expr)
      if (lit.ok)
        staticPropsObj[name] = lit.value
      else
        allStaticProps = false
      propEntries.push(`${propKey}: ${compileSubExpression(expr)}`)
    }
  }

  return { propEntries, allStaticProps, staticPropsObj, hydrateExpr, staticHydrate }
}

export interface SelectValueBinding {
  staticValue?: string | undefined
  expr?: string | undefined
  multiple: boolean | string
}

export function isSimpleValueExpr(node: Node): boolean {
  if (node.type === 'Identifier' || node.type === 'Literal')
    return true
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier')
    return isSimpleValueExpr(node.object)
  return false
}

/** Extracts the static text value of an `<option>` when it has no explicit `value` attribute. */
export function staticOptionText(children: readonly JSXChild[]): string | undefined {
  const meaningful = filterMeaningfulChildren(children)
  if (meaningful.length === 0)
    return ''
  let out = ''
  for (const c of meaningful) {
    if (c.type === 'JSXText')
      out += decodeHtmlEntities(cleanJsxText(c.value))
    else if (c.type === 'JSXExpressionContainer' && c.expression.type === 'Literal' && (typeof c.expression.value === 'string' || typeof c.expression.value === 'number'))
      out += String(c.expression.value)
    else
      return undefined
  }
  return out
}

export function formatOptionSelectedExpr(
  selectVal: SelectValueBinding,
  optVal: { staticValue?: string | undefined, expr?: string | undefined },
): { staticSelected?: boolean | undefined, expr?: string | undefined } {
  if (selectVal.staticValue !== undefined && optVal.staticValue !== undefined)
    return { staticSelected: selectVal.staticValue === optVal.staticValue }
  const sv = selectVal.staticValue !== undefined ? JSON.stringify(selectVal.staticValue) : selectVal.expr!
  const ov = optVal.staticValue !== undefined ? JSON.stringify(optVal.staticValue) : optVal.expr!
  const scalarEq = optVal.staticValue !== undefined
    ? `${sv} != null && typeof ${sv} !== "boolean" && String(${sv}) === ${ov}`
    : `${sv} != null && typeof ${sv} !== "boolean" && ${ov} != null && String(${sv}) === String(${ov})`
  if (selectVal.multiple !== false) {
    const isMulti = selectVal.multiple === true ? `Array.isArray(${sv})` : `(${selectVal.multiple} && Array.isArray(${sv}))`
    const cond = optVal.staticValue !== undefined
      ? `${isMulti} ? ${sv}.some((_x) => String(_x) === ${ov}) : (${scalarEq})`
      : `${ov} != null && (${isMulti} ? ${sv}.some((_x) => String(_x) === String(${ov})) : (${scalarEq}))`
    return { expr: `((${cond}) ? " selected" : "")` }
  }
  return { expr: `((${scalarEq}) ? " selected" : "")` }
}

export interface SsrElementAttrsContext {
  node: JSXElement
  tag: string
  parts: StringParts
  exprContext?: ExprContext | undefined
  activeSelectValue: SelectValueBinding | undefined
  flushParts: () => void
  pushStmt: (stmt: string) => void
  nextId: () => number
  use: (name: string) => string
  compileSubExpression: (node: Node) => string
}

export interface SsrElementAttrsResult {
  innerHtmlExpr: string | undefined
  textareaValue: { staticText?: string | undefined, expr?: string | undefined } | undefined
  nextSelectValue: SelectValueBinding | undefined
}

function emitSsrExprAttr(
  ctx: SsrElementAttrsContext,
  name: string,
  expr: Node,
  isOption: boolean,
): { staticValue?: string | undefined, expr?: string | undefined } | undefined {
  const { tag, parts, activeSelectValue, flushParts, pushStmt, nextId, use, compileSubExpression } = ctx

  if (name === 'style') {
    const staticStyle = formatStaticStyleExpr(expr)
    if (staticStyle !== undefined)
      parts.pushStatic(staticStyle)
    else
      parts.pushExpr(`${use('ssrStyle')}(${compileSubExpression(expr)})`)
    return undefined
  }

  const unwrapped = unwrapTsExpr(expr)
  const lit = staticLiteralOrTemplate(unwrapped)
  if (lit.ok) {
    parts.pushStatic(formatStaticAttrValue(name, lit.value, tag))
    if (isOption && name === 'value' && (typeof lit.value === 'string' || typeof lit.value === 'number'))
      return { staticValue: String(lit.value) }
    return undefined
  }
  if (isStaticNullish(unwrapped))
    return undefined

  if (isOption && name === 'value' && activeSelectValue !== undefined) {
    const exprCode = compileSubExpression(expr)
    if (isSimpleValueExpr(expr)) {
      parts.pushExpr(`${use('ssrAttr')}("value", ${exprCode})`)
      return { expr: exprCode }
    }
    const ovVar = `_ov${nextId()}`
    flushParts()
    pushStmt(`const ${ovVar} = ${exprCode};`)
    parts.pushExpr(`${use('ssrAttr')}("value", ${ovVar})`)
    return { expr: ovVar }
  }

  if (expr.type === 'ConditionalExpression') {
    const cons = formatStaticAttrBranch(name, expr.consequent, tag)
    const alt = formatStaticAttrBranch(name, expr.alternate, tag)
    if (cons !== undefined && alt !== undefined) {
      parts.pushExpr(`${compileSubExpression(expr.test)} ? ${cons} : ${alt}`)
      return undefined
    }
  }

  const exprCode = compileSubExpression(expr)
  if (URL_ATTRS.has(name.toLowerCase())) {
    parts.pushExpr(`${use('ssrAttr')}(${JSON.stringify(name)}, ${exprCode}, ${JSON.stringify(tag)})`)
  }
  else if (name === 'checked' || name === 'selected' || name === 'muted' || name === 'indeterminate' || isStringBoolAttr(name)) {
    parts.pushExpr(`${use('ssrAttr')}(${JSON.stringify(name)}, ${exprCode})`)
  }
  else {
    const kind = exprSsrKind(expr, ctx.exprContext)
    if (kind === 'number' || kind === 'safe-string') {
      parts.pushStatic(` ${name}="`)
      parts.pushExpr(`(${exprCode})`)
      parts.pushStatic('"')
    }
    else if (name === 'class' || name === 'value') {
      parts.pushExpr(`${use('ssrStrAttr')}(${JSON.stringify(name)}, ${exprCode})`)
    }
    else {
      parts.pushExpr(`${use('ssrSafeAttr')}(${JSON.stringify(name)}, ${exprCode})`)
    }
  }
  return undefined
}

function emitSsrSpreadAttrs(
  ctx: SsrElementAttrsContext,
  attrs: readonly JSXAttributeItem[],
  spreadEntries: readonly string[],
  selectIsMultiple: boolean,
): Pick<SsrElementAttrsResult, 'textareaValue' | 'nextSelectValue'> {
  const { tag, parts, flushParts, pushStmt, nextId, use, compileSubExpression } = ctx
  if (spreadEntries.length === 0)
    return { textareaValue: undefined, nextSelectValue: undefined }
  const soleSpread = spreadEntries.length === 1 && attrs.length === 1
    ? compileSubExpression((attrs[0] as Extract<JSXAttributeItem, { type: 'JSXSpreadAttribute' }>).argument)
    : undefined
  const propsExpr = soleSpread ?? `{ ${spreadEntries.join(', ')} }`
  if (tag === 'textarea' || tag === 'select') {
    const spVar = `_sp${nextId()}`
    flushParts()
    pushStmt(`const ${spVar} = ${propsExpr};`)
    parts.pushExpr(`${use('ssrSpread')}(${spVar}, ${JSON.stringify(tag)})`)
    if (tag === 'textarea')
      return { textareaValue: { expr: `${spVar}?.value` }, nextSelectValue: undefined }
    return { textareaValue: undefined, nextSelectValue: { expr: `${spVar}?.value`, multiple: selectIsMultiple || `${spVar}?.multiple` } }
  }
  parts.pushExpr(`${use('ssrSpread')}(${propsExpr}, ${JSON.stringify(tag)})`)
  return { textareaValue: undefined, nextSelectValue: undefined }
}

type OptionValue = { staticValue?: string | undefined, expr?: string | undefined }
type ElementAttr = Extract<JSXAttributeItem, { type: 'JSXAttribute' }>

// What one pass over an element's attributes collects besides the static markup it pushes.
interface ElementAttrState {
  innerHtmlExpr: string | undefined
  textareaValue: SsrElementAttrsResult['textareaValue']
  nextSelectValue: SelectValueBinding | undefined
  optionValue: OptionValue | undefined
  optionHasExplicitSelected: boolean
  spreadEntries: string[]
}

function readInnerHtml(ctx: SsrElementAttrsContext, attr: ElementAttr, state: ElementAttrState): void {
  if (attr.value?.type === 'Literal') {
    state.innerHtmlExpr = JSON.stringify(String(attr.value.value))
  }
  else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const lit = staticLiteralOrTemplate(attr.value.expression)
    if (lit.ok)
      state.innerHtmlExpr = lit.value === null || lit.value === false ? '""' : JSON.stringify(String(lit.value))
    else
      state.innerHtmlExpr = `${ctx.use('ssrRaw')}(${ctx.compileSubExpression(attr.value.expression)})`
  }
}

function readTextareaValue(ctx: SsrElementAttrsContext, attr: ElementAttr, state: ElementAttrState): void {
  if (attr.value?.type === 'Literal') {
    state.textareaValue = { staticText: String(attr.value.value) }
  }
  else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const lit = staticLiteralOrTemplate(attr.value.expression)
    if (lit.ok)
      state.textareaValue = { staticText: lit.value === null || typeof lit.value === 'boolean' ? '' : String(lit.value) }
    else
      state.textareaValue = { expr: ctx.compileSubExpression(attr.value.expression) }
  }
}

function readSelectValue(ctx: SsrElementAttrsContext, attr: ElementAttr, selectIsMultiple: boolean, state: ElementAttrState): void {
  if (attr.value?.type === 'Literal') {
    state.nextSelectValue = { staticValue: String(attr.value.value), multiple: selectIsMultiple }
  }
  else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const lit = staticLiteralOrTemplate(attr.value.expression)
    if (lit.ok) {
      if (lit.value !== null && typeof lit.value !== 'boolean')
        state.nextSelectValue = { staticValue: String(lit.value), multiple: selectIsMultiple }
    }
    else {
      const svVar = `_sv${ctx.nextId()}`
      ctx.flushParts()
      ctx.pushStmt(`const ${svVar} = ${ctx.compileSubExpression(attr.value.expression)};`)
      state.nextSelectValue = { expr: svVar, multiple: selectIsMultiple }
    }
  }
}

// An attribute of an element with a spread: it becomes an entry of the props object the spread helper renders.
function collectSpreadEntry(ctx: SsrElementAttrsContext, attr: ElementAttr, name: string, isOption: boolean, state: ElementAttrState): void {
  const { activeSelectValue, flushParts, pushStmt, nextId, compileSubExpression } = ctx
  const propKey = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
  if (attr.value === null) {
    state.spreadEntries.push(`${propKey}: true`)
  }
  else if (attr.value.type === 'Literal') {
    if (isOption && name === 'value')
      state.optionValue = { staticValue: String(attr.value.value) }
    state.spreadEntries.push(`${propKey}: ${JSON.stringify(attr.value.value)}`)
  }
  else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const exprCode = compileSubExpression(attr.value.expression)
    if (isOption && name === 'value' && activeSelectValue !== undefined) {
      if (isSimpleValueExpr(attr.value.expression)) {
        state.optionValue = { expr: exprCode }
        state.spreadEntries.push(`${propKey}: ${exprCode}`)
      }
      else {
        const ovVar = `_ov${nextId()}`
        flushParts()
        pushStmt(`const ${ovVar} = ${exprCode};`)
        state.optionValue = { expr: ovVar }
        state.spreadEntries.push(`${propKey}: ${ovVar}`)
      }
    }
    else {
      state.spreadEntries.push(`${propKey}: ${exprCode}`)
    }
  }
}

function emitPlainAttr(ctx: SsrElementAttrsContext, attr: ElementAttr, name: string, isOption: boolean, state: ElementAttrState): void {
  const { tag, parts } = ctx
  if (attr.value === null) {
    parts.pushStatic(isStringBoolAttr(name) ? ` ${name}="true"` : ` ${name}`)
  }
  else if (attr.value.type === 'Literal') {
    if (isOption && name === 'value')
      state.optionValue = { staticValue: String(attr.value.value) }
    parts.pushStatic(formatStaticAttrValue(name, String(attr.value.value), tag))
  }
  else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const opt = emitSsrExprAttr(ctx, name, attr.value.expression, isOption)
    if (opt !== undefined)
      state.optionValue = opt
  }
}

// An `<option>` inside a `<select value>` is marked selected from its value, or from its text when it has none.
function emitOptionSelected(ctx: SsrElementAttrsContext, selectValue: SelectValueBinding, optionValue: OptionValue | undefined): void {
  const { node, parts, compileSubExpression } = ctx
  let value = optionValue
  if (value === undefined) {
    const textVal = staticOptionText(node.children)
    if (textVal !== undefined) {
      value = { staticValue: textVal }
    }
    else {
      const meaningful = filterMeaningfulChildren(node.children)
      if (
        meaningful.length === 1
        && meaningful[0]!.type === 'JSXExpressionContainer'
        && meaningful[0]!.expression.type !== 'JSXEmptyExpression'
        && isSimpleValueExpr(meaningful[0]!.expression)
      ) {
        value = { expr: compileSubExpression(meaningful[0]!.expression) }
      }
    }
  }
  if (value !== undefined) {
    const sel = formatOptionSelectedExpr(selectValue, value)
    if (sel.staticSelected === true)
      parts.pushStatic(' selected')
    else if (sel.expr !== undefined)
      parts.pushExpr(sel.expr)
  }
}

/** Emits an HTML/SVG element's SSR opening attributes, handling spreads, `<textarea value>`, and `<select value>`/`<option>`. */
export function emitSsrElementAttrs(ctx: SsrElementAttrsContext): SsrElementAttrsResult {
  const { node, tag, activeSelectValue, compileSubExpression } = ctx
  const attrs = node.openingElement.attributes
  const hasSpread = attrs.some(a => a.type === 'JSXSpreadAttribute')
  const isTextarea = tag === 'textarea'
  const isSelect = tag === 'select'
  const isOption = tag === 'option'
  const selectIsMultiple = isSelect && attrs.some(a => a.type === 'JSXAttribute' && jsxTagName(a.name) === 'multiple')
  const state: ElementAttrState = {
    innerHtmlExpr: undefined,
    textareaValue: undefined,
    nextSelectValue: undefined,
    optionValue: undefined,
    optionHasExplicitSelected: false,
    spreadEntries: [],
  }

  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute') {
      state.spreadEntries.push(`...(${compileSubExpression(attr.argument)})`)
      continue
    }
    const rawName = jsxTagName(attr.name)
    if (rawName === 'key' || rawName === 'ref' || rawName === '$hydrate' || EVENT_ATTR.test(rawName))
      continue
    if (rawName === 'innerHTML') {
      readInnerHtml(ctx, attr, state)
      continue
    }

    const name = rawName === 'className' ? 'class' : rawName === 'htmlFor' ? 'for' : rawName
    if (isBlockedAttr(name))
      continue

    if (!hasSpread && isTextarea && name === 'value') {
      readTextareaValue(ctx, attr, state)
      continue
    }

    if (!hasSpread && isSelect && name === 'value') {
      readSelectValue(ctx, attr, selectIsMultiple, state)
      continue
    }

    if (isOption && name === 'selected')
      state.optionHasExplicitSelected = true

    if (hasSpread)
      collectSpreadEntry(ctx, attr, name, isOption, state)
    else
      emitPlainAttr(ctx, attr, name, isOption, state)
  }

  if (hasSpread)
    ({ textareaValue: state.textareaValue, nextSelectValue: state.nextSelectValue } = emitSsrSpreadAttrs(ctx, attrs, state.spreadEntries, selectIsMultiple))

  if (isOption && activeSelectValue !== undefined && !state.optionHasExplicitSelected)
    emitOptionSelected(ctx, activeSelectValue, state.optionValue)

  return { innerHtmlExpr: state.innerHtmlExpr, textareaValue: state.textareaValue, nextSelectValue: state.nextSelectValue }
}
