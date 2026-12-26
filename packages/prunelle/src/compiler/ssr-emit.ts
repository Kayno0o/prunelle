// SSR emitters: each turns one kind of JSX node into string parts or buffer statements, sharing the state of one `compileSsr` call through `SsrEnv`.

import type {
  JSXChild,
  JSXElement,
  JSXFragment,
  Node,
} from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { createDevSourceAttr } from './dev-source'
import type { ChildSlotKind, ExprContext, MapCallMatch } from './shared'
import type { IslandBinding } from './ssr'
import type { SelectValueBinding } from './ssr-helpers'
import type { PrunelleTagEmitter } from './ssr-prunelle-tags'
import { exprSsrKind, isDefinitelyArray } from './expr-context'
import { hydrateMistake } from './mistakes'
import { hasConditionalMapBranch } from './slots'
import {
  decodeHtmlEntities,
  escapeRawText,
  escapeStaticText,
  filterMeaningfulChildren,
  isComponentTag,
  isJsxNode,
  jsxTagName,
  matchJsxMapCall,
  planChildSlots,
  RAW_TEXT_ELEMENTS,
  resolvePrunelleTag,
  unwrapParens,
  VOID_ELEMENTS,
} from './shared'
import {
  childrenMayReadContext,
  findDynamicFormAction,
  inlineableBlockBody,
  serializeComponentProps,
  staticLiteralOrTemplate,
  StringParts,
} from './ssr-helpers'
import { emitSsrElementAttrs } from './ssr-element-attrs'
import { emitIsland } from './ssr-island'
import { emitCatch, emitHead, emitRegion, emitSuspense } from './ssr-prunelle-tags'

/** The state one `compileSsr` call shares across its emitters. */
export interface SsrEnv {
  filename: string
  preserveTypes?: boolean | undefined
  analysis: ModuleAnalysis
  islands: ReadonlyMap<string, IslandBinding> | undefined
  devSrc: ReturnType<typeof createDevSourceAttr>
  markersAt: (offset: number) => boolean
  jsxNodes: WeakSet<Node>
  exprContext: ExprContext
  directAwaitNodes: WeakSet<Node>
  dynamicChildNodes: WeakSet<Node>
  use: (name: string) => string
  nextId: () => number
  mark: (offset: number) => string
  compileSubExpression: (node: Node) => string
  activeSelectValue: SelectValueBinding | undefined
}

type Sink = [bufVar: string, parts: StringParts, flush: () => void, pushStmt: (stmt: string) => void, inLoop?: boolean]
type ActionOverride = { node: Node, ident: string }
type LoopSlot = Extract<ChildSlotKind, { kind: 'loop' }>

const FORM_CONTROL_TAGS = new Set(['input', 'select', 'textarea'])
const FORM_ATTR_BITS: Record<string, number> = {
  type: 1,
  required: 2,
  minlength: 4,
  maxlength: 8,
  min: 16,
  max: 32,
  step: 64,
  pattern: 128,
}

function emitFormControlAttrs(
  node: JSXElement,
  tag: 'input' | 'select' | 'textarea',
  parts: StringParts,
  use: (name: string) => string,
  compileSubExpression: (node: Node) => string,
): void {
  const attrs = node.openingElement.attributes
  if (attrs.some(a => a.type === 'JSXSpreadAttribute'))
    return
  let nameExpr: string | undefined
  let typeExpr: string | undefined
  let present = 0
  for (const attr of attrs) {
    if (attr.type !== 'JSXAttribute')
      continue
    const attrName = jsxTagName(attr.name).toLowerCase()
    const bit = FORM_ATTR_BITS[attrName]
    if (bit !== undefined)
      present |= bit
    if (attrName === 'name') {
      if (attr.value?.type === 'Literal' && typeof attr.value.value === 'string') {
        nameExpr = JSON.stringify(attr.value.value)
      }
      else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
        const lit = staticLiteralOrTemplate(attr.value.expression)
        nameExpr = lit.ok && typeof lit.value === 'string' ? JSON.stringify(lit.value) : compileSubExpression(attr.value.expression)
      }
    }
    else if (tag === 'input' && attrName === 'type') {
      if (attr.value?.type === 'Literal' && typeof attr.value.value === 'string') {
        typeExpr = JSON.stringify(attr.value.value.toLowerCase())
      }
      else if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
        const lit = staticLiteralOrTemplate(attr.value.expression)
        if (lit.ok && typeof lit.value === 'string')
          typeExpr = JSON.stringify(lit.value.toLowerCase())
      }
    }
  }
  if (nameExpr === undefined)
    return
  const typeArg = typeExpr !== undefined ? `, ${typeExpr}` : ''
  parts.pushExpr(`${use('ssrFormAttrs')}(${JSON.stringify(tag)}, ${nameExpr}, ${present}${typeArg})`)
}

function emitActionFormExpr(
  formAction: Node,
  isAsyncForm: boolean,
  nextId: () => number,
  use: (name: string) => string,
  compileSubExpression: (node: Node) => string,
  emitBody: (bufVar: string, parts: StringParts, flush: () => void, pushStmt: (stmt: string) => void, override: ActionOverride) => void,
): string {
  const faVar = `_fa${nextId()}`
  const innerBuf = `_o${nextId()}`
  const innerStmts: string[] = []
  const innerParts = new StringParts()
  const flushInner = () => flushStringParts(innerBuf, innerParts, innerStmts)
  emitBody(innerBuf, innerParts, flushInner, s => innerStmts.push(s), { node: formAction, ident: faVar })
  if (innerStmts.length > 0)
    flushInner()
  const body = innerStmts.length === 0 ? innerParts.toExpr() : `{ ${bufferBody(innerBuf, innerStmts)} }`
  return isAsyncForm
    ? `await ${use('ssrFormAsync')}(${compileSubExpression(formAction)}, async (${faVar}) => ${body})`
    : `${use('ssrForm')}(${compileSubExpression(formAction)}, (${faVar}) => ${body})`
}

// A buffer is an array joined once with one concatenated expression per flush: single-arg push avoids variadic Array.push overhead and cuts array elements ~3.5x while letting Array.join flatten shallow ropes in one pass.
function flushStringParts(bufVar: string, parts: StringParts, stmts: string[]): void {
  if (!parts.isEmpty()) {
    stmts.push(`${bufVar}.push(${parts.toExpr()});`)
    parts.clear()
  }
}

function flushIntoString(strVar: string, parts: StringParts, stmts: string[]): void {
  if (!parts.isEmpty()) {
    stmts.push(`${strVar} += ${parts.toExpr()};`)
    parts.clear()
  }
}

function bufferBody(bufVar: string, stmts: readonly string[], isTs = false): string {
  return `const ${bufVar}${isTs ? ': string[]' : ''} = []; ${stmts.join(' ')} return ${bufVar}.join("");`
}

function isSingleLoopChild(meaningful: readonly JSXChild[], jsxNodes: WeakSet<Node>): boolean {
  return meaningful.length === 1
    && meaningful[0]!.type === 'JSXExpressionContainer'
    && meaningful[0]!.expression.type !== 'JSXEmptyExpression'
    && matchJsxMapCall(meaningful[0]!.expression, jsxNodes) !== undefined
}

function compileLoopBranchToStringExpr(env: SsrEnv, match: MapCallMatch, emitMarkers: boolean): string {
  const bufVar = `_o${env.nextId()}`
  const stmts: string[] = []
  const parts = new StringParts()
  const flush = () => flushStringParts(bufVar, parts, stmts)
  if (emitMarkers)
    parts.pushStatic('<!--k[-->')
  emitLoopSlot(env, { kind: 'loop', match }, [bufVar, parts, flush, s => stmts.push(s), false])
  if (emitMarkers)
    parts.pushStatic('<!--k]-->')
  if (stmts.length === 0)
    return parts.toExpr()
  flush()
  return bufferExpr(bufVar, stmts, env.directAwaitNodes.has(match.call))
}

function compileSsrExprAsString(
  env: SsrEnv,
  expr: Node,
  emitMarkers: boolean,
): string {
  const { exprContext, use, compileSubExpression } = env
  const node = unwrapParens(expr)
  if (isJsxNode(node))
    return compileJsxToStringExpr(env, node)
  const mapMatch = matchJsxMapCall(node, env.jsxNodes)
  if (mapMatch !== undefined)
    return compileLoopBranchToStringExpr(env, mapMatch, emitMarkers)
  if (node.type === 'LogicalExpression') {
    const right = unwrapParens(node.right)
    if (node.operator === '&&' && (isJsxNode(right) || hasConditionalMapBranch(right, env.jsxNodes))) {
      const rightStr = compileSsrExprAsString(env, right, emitMarkers)
      return isJsxNode(right) || matchJsxMapCall(right, env.jsxNodes) !== undefined
        ? `((${compileSubExpression(node.left)}) ? (${rightStr}) : "")`
        : `(() => { const _v = (${compileSubExpression(node.left)}); return _v ? (${rightStr}) : ${use('esc')}(_v); })()`
    }
    if ((node.operator === '||' || node.operator === '??') && hasConditionalMapBranch(right, env.jsxNodes)) {
      const rightStr = compileSsrExprAsString(env, right, emitMarkers)
      const cond = node.operator === '??' ? '_v != null' : '_v'
      return `(() => { const _v = (${compileSubExpression(node.left)}); return ${cond} ? ${use('esc')}(_v) : (${rightStr}); })()`
    }
  }
  if (node.type === 'ConditionalExpression') {
    const consNode = unwrapParens(node.consequent)
    const altNode = unwrapParens(node.alternate)
    if (isJsxNode(consNode) || isJsxNode(altNode) || hasConditionalMapBranch(consNode, env.jsxNodes) || hasConditionalMapBranch(altNode, env.jsxNodes))
      return `((${compileSubExpression(node.test)}) ? (${compileSsrExprAsString(env, consNode, emitMarkers)}) : (${compileSsrExprAsString(env, altNode, emitMarkers)}))`
  }
  const code = compileSubExpression(expr)
  const kind = exprSsrKind(expr, exprContext)
  if (kind === 'number' || kind === 'safe-string')
    return `"" + (${code})`
  if (kind === 'string')
    return `${use('escText')}(${code})`
  return `${use('esc')}(${code})`
}

function pushLeadNlStatic(parts: StringParts, text: string): void {
  parts.pushStatic(text.startsWith('\n') || text.startsWith('\r') ? `\n${text}` : text)
}

// The statements of a buffer wrapped as one expression, awaiting when the subtree has a direct `await`.
function bufferExpr(bufVar: string, stmts: readonly string[], hasAwait: boolean): string {
  return hasAwait
    ? `(await (async () => { ${bufferBody(bufVar, stmts)} })())`
    : `(() => { ${bufferBody(bufVar, stmts)} })()`
}

export function compileChildrenListToStringExpr(
  env: SsrEnv,
  children: readonly JSXChild[],
  slotMarkers = env.markersAt(children[0]?.start ?? 0),
  inFragment = false,
  rawTextTag?: 'style' | 'script',
  singleComponentChild = false,
): string {
  const bufVar = `_o${env.nextId()}`
  const stmts: string[] = []
  const parts = new StringParts()
  const flush = () => flushStringParts(bufVar, parts, stmts)
  emitChildrenIntoBuffer(env, children, bufVar, parts, flush, s => stmts.push(s), rawTextTag, slotMarkers, inFragment, false, singleComponentChild)
  if (stmts.length === 0)
    return parts.toExpr()
  flush()
  return bufferExpr(bufVar, stmts, children.some(c => env.directAwaitNodes.has(c)))
}

export function compileJsxToStringExpr(env: SsrEnv, node: JSXElement | JSXFragment): string {
  const bufVar = `_o${env.nextId()}`
  const stmts: string[] = []
  const parts = new StringParts()

  const flush = () => flushStringParts(bufVar, parts, stmts)

  emitIntoBuffer(env, node, bufVar, parts, flush, s => stmts.push(s))

  // If no inline `for` statements were emitted, stay a pure flat concatenation expression!
  if (stmts.length === 0)
    return parts.toExpr()

  flush()
  return bufferExpr(bufVar, stmts, env.directAwaitNodes.has(node))
}

export function compileRootJsx(env: SsrEnv, node: JSXElement | JSXFragment): string {
  return `${env.use('raw')}(${compileJsxToStringExpr(env, node)})`
}

function compileExpressionAsString(env: SsrEnv, expr: Node, emitMarkers: boolean): string {
  return compileSsrExprAsString(env, expr, emitMarkers)
}

function compileComponentRaw(env: SsrEnv, node: JSXElement, tag: string): string {
  let out = ''
  emitComponent(env, node, tag, new StringParts(), (e) => { out = e })
  return out
}

// The body of an open element: raw inner HTML, a `<textarea>` value, a `<style>`/`<pre>` block, or its children.
function emitElementBody(
  env: SsrEnv,
  node: JSXElement,
  tag: string,
  attrs: ReturnType<typeof emitSsrElementAttrs>,
  emit: Sink,
): void {
  const { use } = env
  const [bufVar, parts, flushParts, pushStmt] = emit
  const { innerHtmlExpr, textareaValue, spreadChildren } = attrs
  const isTextarea = tag === 'textarea'
  const needsLeadNl = isTextarea || tag === 'pre'
  if (innerHtmlExpr !== undefined)
    parts.pushExpr(needsLeadNl ? `${use('ssrLeadNl')}(${innerHtmlExpr})` : innerHtmlExpr)
  else if (isTextarea && textareaValue !== undefined) {
    if (textareaValue.spreadVar !== undefined && filterMeaningfulChildren(node.children).length > 0) {
      const fallbackExpr = compileChildrenListToStringExpr(env, node.children, false, false)
      parts.pushExpr(`(${textareaValue.spreadVar} != null && "value" in ${textareaValue.spreadVar} ? ${use('ssrLeadNl')}(${use('esc')}(${textareaValue.expr})) : ${use('ssrLeadNl')}(${fallbackExpr}))`)
    }
    else if (textareaValue.staticText !== undefined) {
      pushLeadNlStatic(parts, escapeStaticText(textareaValue.staticText))
    }
    else if (textareaValue.expr !== undefined) {
      parts.pushExpr(`${use('ssrLeadNl')}(${use('esc')}(${textareaValue.expr}))`)
    }
  }
  else if (spreadChildren !== undefined)
    parts.pushExpr(needsLeadNl ? `${use('ssrLeadNl')}(${use('esc')}(${spreadChildren}))` : `${use('esc')}(${spreadChildren})`)
  else if (tag === 'style' || needsLeadNl) {
    const bodyExpr = tag === 'style'
      ? compileChildrenListToStringExpr(env, node.children, false, false, 'style')
      : compileChildrenListToStringExpr(env, node.children, isTextarea ? false : undefined)
    if (bodyExpr !== '""')
      parts.pushExpr(`${use(tag === 'style' ? 'ssrStyleBlock' : 'ssrLeadNl')}(${bodyExpr})`)
  }
  else
    emitChildrenIntoBuffer(env, node.children, bufVar, parts, flushParts, pushStmt, RAW_TEXT_ELEMENTS.has(tag) ? tag as 'style' | 'script' : undefined, tag === 'title' ? false : undefined, false, emit[4])
}

// Emits JSX directly into a string accumulator variable `_out` (zero closures on nested `.map()` loops!)
export function emitIntoBuffer(env: SsrEnv, node: JSXElement | JSXFragment, bufVar: string, parts: StringParts, flushParts: () => void, pushStmt: (stmt: string) => void, actionOverride?: ActionOverride, inLoop = false): void {
  const { use, nextId, markersAt, compileSubExpression } = env
  if (node.type === 'JSXFragment') {
    emitChildrenIntoBuffer(env, node.children, bufVar, parts, flushParts, pushStmt, undefined, markersAt(node.start), true, inLoop)
    return
  }

  const tag = jsxTagName(node.openingElement.name)
  if (isComponentTag(tag)) {
    emitComponent(env, node, tag, parts)
    return
  }

  if (tag === 'form' && actionOverride === undefined) {
    const formAction = findDynamicFormAction(node)
    if (formAction !== undefined) {
      parts.pushExpr(emitActionFormExpr(formAction, env.directAwaitNodes.has(node), nextId, use, compileSubExpression, (b, p, f, ps, ov) => emitIntoBuffer(env, node, b, p, f, ps, ov)))
      return
    }
  }

  parts.pushStatic(`<${tag}${env.devSrc(node, tag)}`)
  const compileAttrExpr = actionOverride !== undefined ? (n: Node) => (n === actionOverride.node ? actionOverride.ident : compileSubExpression(n)) : compileSubExpression
  const attrs = emitSsrElementAttrs({ node, tag, parts, exprContext: env.exprContext, activeSelectValue: env.activeSelectValue, flushParts, pushStmt, nextId, use, compileSubExpression: compileAttrExpr })
  if (FORM_CONTROL_TAGS.has(tag))
    emitFormControlAttrs(node, tag as 'input' | 'select' | 'textarea', parts, use, compileSubExpression)
  parts.pushStatic('>')
  if (VOID_ELEMENTS.has(tag))
    return

  const prevSelectValue = env.activeSelectValue
  if (tag === 'select')
    env.activeSelectValue = attrs.nextSelectValue

  try {
    emitElementBody(env, node, tag, attrs, [bufVar, parts, flushParts, pushStmt, inLoop])
  }
  finally {
    env.activeSelectValue = prevSelectValue
  }
  if (actionOverride === undefined)
    parts.pushStatic(`</${tag}>`)
}

// A `.map()` with a JSX (or inlineable block) body: an inline `for` over the array when its params are plain, else `ssrLoop`/`esc`.
// Nested loops accumulate into one local string per outer row so inner iterations avoid pushing thousands of small slices into the outer array.
function emitLoopSlot(env: SsrEnv, slot: LoopSlot, emit: Sink): void {
  const { use, nextId, compileSubExpression } = env
  const [bufVar, parts, flushParts, pushStmt, inLoop] = emit
  const { match } = slot
  const itemParam = match.params[0]?.type === 'Identifier' ? match.params[0].name : undefined
  const idxParam = match.params[1]?.type === 'Identifier' ? match.params[1].name : undefined
  const block = !match.isJsxBody && match.body.type === 'BlockStatement' ? inlineableBlockBody(match.cb, match.body) : undefined
  const loopJsx = match.isJsxBody ? match.body as JSXElement | JSXFragment : block?.jsx

  if (loopJsx !== undefined && itemParam !== undefined && match.params.length <= 2 && (match.params.length < 2 || idxParam !== undefined)) {
    flushParts()
    const n = nextId()
    const arrVar = `_a${n}`
    const idxVar = idxParam ?? `_i${n}`
    const prefixCode = block !== undefined && block.prefix.length > 0
      ? `${block.prefix.map(s => `${compileSubExpression(s)};`).join(' ')} `
      : ''
    let bodyCode: string
    if (inLoop === true) {
      const innerStmts: string[] = []
      const innerParts = new StringParts()
      const flushInner = () => flushIntoString(bufVar, innerParts, innerStmts)
      emitIntoBuffer(env, loopJsx, bufVar, innerParts, flushInner, s => innerStmts.push(s), undefined, true)
      flushInner()
      bodyCode = innerStmts.join(' ')
    }
    else {
      const strVar = `_s${n}`
      const innerStmts: string[] = []
      const innerParts = new StringParts()
      let initializedStr = false
      const flushInner = (): void => {
        if (innerParts.isEmpty())
          return
        innerStmts.push(initializedStr ? `${strVar} += ${innerParts.toExpr()};` : `let ${strVar} = ${innerParts.toExpr()};`)
        initializedStr = true
        innerParts.clear()
      }
      const pushInnerStmt = (stmt: string): void => {
        if (!initializedStr) {
          initializedStr = true
          innerStmts.push(`let ${strVar} = "";`)
        }
        innerStmts.push(stmt)
      }
      emitIntoBuffer(env, loopJsx, strVar, innerParts, flushInner, pushInnerStmt, undefined, true)
      if (innerStmts.length === 0) {
        bodyCode = innerParts.isEmpty() ? '' : `${bufVar}.push(${innerParts.toExpr()});`
      }
      else {
        flushInner()
        innerStmts.push(`${bufVar}.push(${strVar});`)
        bodyCode = innerStmts.join(' ')
      }
    }

    const target = compileSubExpression(match.target)
    const isTs = env.preserveTypes === true
    const arrExpr = isDefinitelyArray(match.target, env.exprContext) ? target : `${use('ssrList')}(${target})`
    pushStmt(
      `const ${arrVar} = ${arrExpr}; if (${arrVar}) for (let ${idxVar} = 0; ${idxVar} < ${arrVar}.length; ${idxVar}++) { const ${itemParam} = ${arrVar}[${idxVar}]${isTs ? '!' : ''}; ${prefixCode}${bodyCode} }`,
    )
  }
  else if (match.isJsxBody) {
    const target = compileSubExpression(match.target)
    const params = match.params.map(p => compileSubExpression(p)).join(', ')
    parts.pushExpr(`${use('ssrLoop')}(${target}, (${params}) => ${compileJsxToStringExpr(env, match.body as JSXElement | JSXFragment)})`)
  }
  else {
    parts.pushExpr(`${use('esc')}(${compileSubExpression(match.call)})`)
  }
}

// A child of a `<style>`/`<script>` element: a plain template literal stays static, any other expression goes through `ssrRawText`. False when the child is no expression.
function emitRawTextChild(env: SsrEnv, child: JSXChild, rawTextTag: 'style' | 'script', parts: StringParts): boolean {
  if (child.type !== 'JSXExpressionContainer' || child.expression.type === 'JSXEmptyExpression')
    return false
  const expr = child.expression
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const cooked = expr.quasis[0]?.value.cooked
    if (typeof cooked === 'string') {
      parts.pushStatic(escapeRawText(cooked, rawTextTag))
      return true
    }
  }
  parts.pushExpr(`${env.use('ssrRawText')}(${JSON.stringify(rawTextTag)}, ${env.compileSubExpression(expr)})`)
  return true
}

// A dynamic slot that is neither an element nor a static text: components, fragments, loops, `&&` and ternary shows, plain expressions.
function emitDynamicSlot(env: SsrEnv, slot: Exclude<ChildSlotKind, { kind: 'static-text' | 'element' }>, emit: Sink, slotMarkers: boolean): void {
  const { use, compileSubExpression } = env
  const [bufVar, parts, flushParts, pushStmt, inLoop] = emit
  if (slot.kind === 'component' || slot.kind === 'fragment') {
    emitIntoBuffer(env, slot.node, bufVar, parts, flushParts, pushStmt, undefined, inLoop)
  }
  else if (slot.kind === 'loop') {
    emitLoopSlot(env, slot, emit)
  }
  else if (slot.kind === 'and-show') {
    const left = compileSubExpression(slot.expr.left)
    const right = slot.rightMap !== undefined
      ? compileLoopBranchToStringExpr(env, slot.rightMap, slotMarkers)
      : compileJsxToStringExpr(env, slot.right as JSXElement | JSXFragment)
    parts.pushExpr(`((${left}) ? (${right}) : "")`)
  }
  else if (slot.kind === 'ternary-show') {
    const test = compileSubExpression(slot.expr.test)
    const cons = slot.consMap !== undefined ? compileLoopBranchToStringExpr(env, slot.consMap, slotMarkers) : compileExpressionAsString(env, slot.cons, slotMarkers)
    const alt = slot.altMap !== undefined ? compileLoopBranchToStringExpr(env, slot.altMap, slotMarkers) : compileExpressionAsString(env, slot.alt, slotMarkers)
    parts.pushExpr(`((${test}) ? (${cons}) : (${alt}))`)
  }
  else if (hasConditionalMapBranch(slot.expr, env.jsxNodes)) {
    parts.pushExpr(compileExpressionAsString(env, slot.expr, slotMarkers))
  }
  else {
    const code = compileSubExpression(slot.expr)
    const kind = exprSsrKind(slot.expr, env.exprContext)
    if (kind === 'number' || kind === 'safe-string')
      parts.pushExpr(parts.isEmpty() ? `"" + (${code})` : `(${code})`)
    else if (kind === 'string')
      parts.pushExpr(`${use('escText')}(${code})`)
    else
      parts.pushExpr(`${use('esc')}(${code})`)
  }
}

function emitChildrenIntoBuffer(
  env: SsrEnv,
  children: readonly JSXChild[],
  bufVar: string,
  parts: StringParts,
  flushParts: () => void,
  pushStmt: (stmt: string) => void,
  rawTextTag?: 'style' | 'script',
  slotMarkers = env.markersAt(children[0]?.start ?? 0),
  inFragment = false,
  inLoop = false,
  singleComponentChild = false,
): void {
  const planned = planChildSlots(children, { jsxNodes: env.jsxNodes, exprContext: env.exprContext, emitMarkers: slotMarkers, inFragment, singleComponentChild })

  for (const { child, slot, open, close } of planned) {
    if (slot.kind === 'static-text') {
      if (rawTextTag !== undefined)
        parts.pushStatic(escapeRawText(slot.text, rawTextTag))
      else
        parts.pushStatic(escapeStaticText(slot.fromLiteral ? slot.text : decodeHtmlEntities(slot.text)))
      continue
    }

    if (rawTextTag !== undefined && emitRawTextChild(env, child, rawTextTag, parts))
      continue

    if (slot.kind === 'element') {
      emitIntoBuffer(env, slot.node, bufVar, parts, flushParts, pushStmt, undefined, inLoop)
      continue
    }

    if (open !== '')
      parts.pushStatic(open)
    emitDynamicSlot(env, slot, [bufVar, parts, flushParts, pushStmt, inLoop], slotMarkers)
    if (close !== '')
      parts.pushStatic(close)
  }
}

function tryEmitPrunelleTag(
  env: SsrEnv,
  node: JSXElement,
  tag: string,
  propEntries: string[],
  parts: StringParts,
  onRaw?: (expr: string) => void,
): boolean {
  const prunelleTag = resolvePrunelleTag(tag, env.analysis.imports)
  if (prunelleTag !== 'Suspense' && prunelleTag !== 'Catch' && prunelleTag !== 'Head' && (prunelleTag !== 'Region' || node.children.some(c => env.directAwaitNodes.has(c))))
    return false
  const prunelleTags: PrunelleTagEmitter = {
    use: env.use,
    compileSubExpression: env.compileSubExpression,
    compileChildren: (children, slotMarkers, inFragment) => compileChildrenListToStringExpr(env, children, slotMarkers, inFragment),
    compileJsx: n => compileJsxToStringExpr(env, n),
    compileComponentRaw: (n, t) => compileComponentRaw(env, n, t),
    markersAt: env.markersAt,
    directAwaitNodes: env.directAwaitNodes,
    jsxNodes: env.jsxNodes,
  }
  if (prunelleTag === 'Suspense') {
    emitSuspense(prunelleTags, node, tag, propEntries, parts, onRaw)
    return true
  }
  if (prunelleTag === 'Catch') {
    emitCatch(prunelleTags, node, tag, propEntries, parts, onRaw)
    return true
  }
  if (prunelleTag === 'Region') {
    emitRegion(prunelleTags, node, propEntries, parts, onRaw)
    return true
  }
  return emitHead(prunelleTags, node, parts, onRaw)
}

export function emitComponent(env: SsrEnv, node: JSXElement, tag: string, parts: StringParts, onRaw?: (expr: string) => void): void {
  const { use, nextId, markersAt, jsxNodes, directAwaitNodes, islands } = env
  const { propEntries, allStaticProps, staticPropsObj, hydrateExpr, staticHydrate } = serializeComponentProps(node.openingElement.attributes, env.compileSubExpression)
  const childNodes = node.children
  const meaningfulChildren = filterMeaningfulChildren(childNodes)
  const hasChildren = meaningfulChildren.length > 0
  // The call sits on the line of its tag, so a component that throws names that line in the caller's frame.
  const call = `${env.mark(node.start)}${tag}`

  if (tryEmitPrunelleTag(env, node, tag, propEntries, parts, onRaw))
    return
  const prunelleTag = resolvePrunelleTag(tag, env.analysis.imports)

  const islandInfo = islands?.get(tag)
  if (islandInfo === undefined && islands !== undefined && hydrateExpr !== undefined)
    throw hydrateMistake(tag, env.filename, true)

  const childrenHaveAwait = hasChildren && childNodes.some(c => directAwaitNodes.has(c))
  const childMarkers = islandInfo === undefined && markersAt(node.start)
  const onlyComp = onRaw !== undefined && islandInfo === undefined && meaningfulChildren.length === 1 && meaningfulChildren[0]!.type === 'JSXElement' && isComponentTag(jsxTagName(meaningfulChildren[0]!.openingElement.name)) ? meaningfulChildren[0]! : undefined
  const childInFrag = childMarkers && (meaningfulChildren.length > 1 || isSingleLoopChild(meaningfulChildren, jsxNodes) || tag === 'Fragment')
  const singleCompChild = childMarkers && meaningfulChildren.length === 1 && !childInFrag && tag !== 'Fragment'
  const childExpr = onlyComp !== undefined
    ? compileComponentRaw(env, onlyComp, jsxTagName(onlyComp.openingElement.name))
    : hasChildren ? compileChildrenListToStringExpr(env, childNodes, childMarkers, childInFrag, undefined, singleCompChild) : '""'

  if (islandInfo !== undefined) {
    const target = onRaw !== undefined ? new StringParts() : parts
    emitIsland({ use, nextId, markersAt, preserveTypes: env.preserveTypes }, { island: islandInfo, tag, call, start: node.start, propEntries, allStaticProps, staticPropsObj, hydrateExpr, staticHydrate, hasChildren, childExpr, childrenHaveAwait }, target)
    if (onRaw !== undefined)
      onRaw(`${use('raw')}(${target.toExpr()})`)
    return
  }

  const emitOut = (expr: string): void => {
    if (onRaw !== undefined)
      onRaw(expr)
    else
      parts.pushExpr(`${use('ssrChild')}(${expr})`)
  }
  const childrenHaveDynamic = hasChildren && childNodes.some(c => env.dynamicChildNodes.has(c))
  const wrappedChild = onlyComp !== undefined
    ? childExpr
    : childrenHaveDynamic
      ? `${use('ssrRawChild')}(${childExpr})`
      : childExpr === '""' ? 'null' : `${use('raw')}(${childExpr})`

  // Lazy memoized getter for non-async children that may read context (components or calls), so Providers run before their children without breaking TS narrowing on plain HTML/property children.
  if (childrenHaveDynamic && !childrenHaveAwait && prunelleTag !== 'Head' && childrenMayReadContext(childNodes)) {
    const cVar = `_c${nextId()}`
    const fVar = `_f${nextId()}`
    const isTs = env.preserveTypes === true
    const propsWithGetter = [...propEntries, `get children() { return ${cVar} === undefined ? (${cVar} = ${fVar}()) : ${cVar} }`].join(', ')
    emitOut(`${call}((() => { const ${fVar} = () => ${wrappedChild}; let ${cVar}${isTs ? `: ReturnType<typeof ${fVar}> | undefined` : ''}; return { ${propsWithGetter} }; })())`)
    return
  }

  if (hasChildren)
    propEntries.push(`children: ${wrappedChild}`)

  emitOut(propEntries.length > 0 ? `${call}({ ${propEntries.join(', ')} })` : env.preserveTypes === true ? `${use('ssrCall')}(${call})` : `${call}({})`)
}
