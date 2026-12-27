// SSR of an HTML or SVG element's opening attributes: spreads, `<textarea value>`, `<select value>` and the `<option>` it selects.

import type { JSXAttributeItem, JSXElement, Node } from 'oxc-parser'
import type { ExprContext } from './expr-context'
import type { SelectValueBinding, SpreadEntry, StringParts } from './ssr-helpers'
import { URL_ATTRS } from '../attrs'
import { exprSsrKind } from './expr-context'
import { EVENT_ATTR, filterMeaningfulChildren, isBlockedAttr, isStringBoolAttr, jsxTagName, showsSpreadChildren, unwrapTsExpr } from './shared'
import { buildSpreadObjectExpr, formatOptionSelectedExpr, formatStaticAttrBranch, formatStaticAttrValue, formatStaticStyleExpr, isSimpleValueExpr, isStaticNullish, staticLiteralOrTemplate, staticOptionText } from './ssr-helpers'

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
  textareaValue: { staticText?: string | undefined, expr?: string | undefined, spreadVar?: string | undefined } | undefined
  nextSelectValue: SelectValueBinding | undefined
  /** The `children` of the element's spreads, for an element with none in JSX. */
  spreadChildren?: string | undefined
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
  spreadEntries: readonly SpreadEntry[],
  selectIsMultiple: boolean,
): Pick<SsrElementAttrsResult, 'textareaValue' | 'nextSelectValue' | 'spreadChildren'> {
  const { tag, parts, flushParts, pushStmt, nextId, use, compileSubExpression } = ctx
  if (spreadEntries.length === 0)
    return { textareaValue: undefined, nextSelectValue: undefined }
  const soleSpread = spreadEntries.length === 1 && attrs.length === 1
    ? compileSubExpression((attrs[0] as Extract<JSXAttributeItem, { type: 'JSXSpreadAttribute' }>).argument)
    : undefined
  const propsExpr = soleSpread ?? buildSpreadObjectExpr(spreadEntries, `_sa${nextId()}`)
  const showsChildren = showsSpreadChildren(tag, ctx.node)
  if (tag === 'textarea' || tag === 'select' || showsChildren) {
    const spVar = `_sp${nextId()}`
    flushParts()
    pushStmt(`const ${spVar} = ${propsExpr};`)
    parts.pushExpr(`${use('ssrSpread')}(${spVar}, ${JSON.stringify(tag)})`)
    if (showsChildren)
      return { textareaValue: undefined, nextSelectValue: undefined, spreadChildren: `(${spVar} != null && "children" in ${spVar} ? ${spVar}.children : undefined)` }
    if (tag === 'textarea')
      return { textareaValue: { expr: `(${spVar} != null && "value" in ${spVar} ? ${spVar}.value : undefined)`, spreadVar: spVar }, nextSelectValue: undefined }
    return { textareaValue: undefined, nextSelectValue: { expr: `(${spVar} != null && "value" in ${spVar} ? ${spVar}.value : undefined)`, multiple: selectIsMultiple || `(${spVar} != null && "multiple" in ${spVar} ? ${spVar}.multiple : undefined)` } }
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
  spreadEntries: SpreadEntry[]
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
  const aliasPair: readonly [string, string] | undefined = name === 'class' ? ['class', 'className'] : name === 'for' ? ['for', 'htmlFor'] : undefined
  if (attr.value === null) {
    state.spreadEntries.push({ code: `${propKey}: true`, aliasPair })
  }
  else if (attr.value.type === 'Literal') {
    if (isOption && name === 'value')
      state.optionValue = { staticValue: String(attr.value.value) }
    state.spreadEntries.push({ code: `${propKey}: ${JSON.stringify(attr.value.value)}`, aliasPair })
  }
  else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const exprCode = compileSubExpression(attr.value.expression)
    if (isOption && name === 'value' && activeSelectValue !== undefined) {
      if (isSimpleValueExpr(attr.value.expression)) {
        state.optionValue = { expr: exprCode }
        state.spreadEntries.push({ code: `${propKey}: ${exprCode}`, aliasPair })
      }
      else {
        const ovVar = `_ov${nextId()}`
        flushParts()
        pushStmt(`const ${ovVar} = ${exprCode};`)
        state.optionValue = { expr: ovVar }
        state.spreadEntries.push({ code: `${propKey}: ${ovVar}`, aliasPair })
      }
    }
    else {
      state.spreadEntries.push({ code: `${propKey}: ${exprCode}`, aliasPair })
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
      state.spreadEntries.push({ code: `...(${compileSubExpression(attr.argument)})`, isSpread: true })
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

  let spreadChildren: string | undefined
  if (hasSpread)
    ({ textareaValue: state.textareaValue, nextSelectValue: state.nextSelectValue, spreadChildren } = emitSsrSpreadAttrs(ctx, attrs, state.spreadEntries, selectIsMultiple))

  if (isOption && activeSelectValue !== undefined && !state.optionHasExplicitSelected)
    emitOptionSelected(ctx, activeSelectValue, state.optionValue)

  return { innerHtmlExpr: state.innerHtmlExpr, textareaValue: state.textareaValue, nextSelectValue: state.nextSelectValue, spreadChildren }
}
