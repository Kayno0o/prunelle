// Prunelle Client DOM compiler: compiles TSX to hoisted template() clones, child-path walks,
// delegated events, compiler-safe destructured props, reactive spreads, and shared balanced hydration markers.

import type {
  ArrowFunctionExpression,
  BlockStatement,
  Function as OxcFunction,
  JSXChild,
  JSXElement,
  JSXFragment,
  Node,
} from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { WalkItem } from './emit'
import type { ExprContext, HydrationMarker, MapCallMatch } from './shared'

import { analyzeModule, getExprContext, loadDeclarations, parseTsx } from './analyze'
import { walk } from './ast'
import { createDevSourceAttr } from './dev-source'
import { coalesceLeafEffects, collectStaticStyleNames, compileElementAttributes, compileRawTextChildren, formatSetTextOp, pushTextSlotOp, resolveComponentCallee } from './dom-attrs'
import { emitWalkStatements, moduleHeader, runtimeAlias, SVG_CHILD_TAGS } from './emit'
import { SourceEditor } from './patch'
import { compileParamList, createPropCompiler, isStaticPropExpr, withoutBindings } from './props'
import { extractBlockKeyExpr, extractKeyExpr, literalArrayConsts, rewriteFreeIdentifiers } from './scope'
import {
  cleanJsxText,
  containsJsx,
  decodeHtmlEntities,
  escapeStaticText,
  filterMeaningfulChildren,
  isComponentTag,
  isJsxNode,
  jsxTagName,
  matchJsxMapCall,
  planChildSlots,
  RAW_TEXT_ELEMENTS,
  resolvePrunelleTag,
  VOID_ELEMENTS,
} from './shared'

export interface CompileDomOptions {
  analysis?: ModuleAnalysis | undefined
  /** Project root for dev-only `data-pru-src="file:line:col"` attributes; omit in production. */
  devSourceRoot?: string | undefined
}

export interface CompileDomResult {
  code: string
  analysis: ModuleAnalysis
}

const SUB_VAR_RE = /__SUB_\d+/g

interface DomCompilerCtx {
  code: string
  analysis: ModuleAnalysis
  jsxNodes: WeakSet<Node>
  exprContext: ExprContext
  staticArrays: ReadonlySet<string>
  staticStyleNames: ReadonlySet<string>
  devSrc: (el: JSXElement, tag: string) => string
  templates: { name: string, html: string, isSvg?: boolean }[]
  delegatedEvents: Set<string>
  svgDepth: number
  alias: (name: string) => string
  use: (name: string) => string
  freshVar: (prefix?: string) => string
  nextVarId: () => number
  compileExpression: (node: Node, scopeRewrites: ReadonlyMap<string, string>) => string
  compileLoopRow: ReturnType<typeof createPropCompiler>['compileLoopRow']
  withPrelude: ReturnType<typeof createPropCompiler>['withPrelude']
}

interface ElementTreeState {
  ops: string[]
  depKeys: Map<number, string>
  walkPlan: WalkItem[]
  childRefs: Map<string, string>
  textSlotsByParent: Map<string, Set<number>>
  rangeSlotsByParent: Map<string, Set<number>>
  varAliases: Map<string, string>
}

function addSlot(map: Map<string, Set<number>>, parentVar: string, idx: number): void {
  let s = map.get(parentVar)
  if (s === undefined) {
    s = new Set()
    map.set(parentVar, s)
  }
  s.add(idx)
}

function remapSlotMap(map: Map<string, Set<number>>, aliases: ReadonlyMap<string, string>): void {
  if (map.size === 0)
    return
  const moved: [string, string, Set<number>][] = []
  for (const [k, v] of map) {
    const target = aliases.get(k)
    if (target !== undefined)
      moved.push([k, target, v])
  }
  for (const [from, to, v] of moved) {
    map.delete(from)
    map.set(to, v)
  }
}

function resolveElementAliases(tree: ElementTreeState): void {
  const { varAliases, walkPlan, ops, textSlotsByParent, rangeSlotsByParent } = tree
  if (varAliases.size === 0)
    return
  for (let i = 0; i < walkPlan.length; i++) {
    const item = walkPlan[i]!
    const mapped = varAliases.get(item.parentVar)
    if (mapped !== undefined)
      item.parentVar = mapped
  }
  remapSlotMap(textSlotsByParent, varAliases)
  remapSlotMap(rangeSlotsByParent, varAliases)
  const replaceFn = (match: string): string => varAliases.get(match) ?? match
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.includes('__SUB_'))
      ops[i] = op.replace(SUB_VAR_RE, replaceFn)
  }
}

function requestTreeChild(ctx: DomCompilerCtx, tree: ElementTreeState, parentVar: string, index: number): string {
  const key = `${parentVar}:${index}`
  const existing = tree.childRefs.get(key)
  if (existing !== undefined)
    return existing
  const v = ctx.freshVar('_e')
  tree.childRefs.set(key, v)
  tree.walkPlan.push({ parentVar, index, varName: v })
  return v
}

function compileComponentCall(ctx: DomCompilerCtx, node: JSXElement, scopeRewrites: ReadonlyMap<string, string>): string {
  const tag = jsxTagName(node.openingElement.name)
  // `Catch` itself stays server-side, so the `prunelle` an island imports does not pull the DOM runtime into every client build.
  const callee = resolvePrunelleTag(tag, ctx.analysis.imports) === 'Catch' ? ctx.use('catchBoundary') : resolveComponentCallee(tag, scopeRewrites)
  const attrs = node.openingElement.attributes
  const hasSpread = attrs.some(a => a.type === 'JSXSpreadAttribute')
  const segments: string[] = []
  let currentObj: string[] = []

  const flushObj = () => {
    if (currentObj.length > 0) {
      segments.push(`{ ${currentObj.join(', ')} }`)
      currentObj = []
    }
  }

  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute') {
      flushObj()
      segments.push(`(${ctx.compileExpression(attr.argument, scopeRewrites)})`)
      continue
    }
    const name = jsxTagName(attr.name)
    if (name === 'key' || name === '$hydrate')
      continue

    const propKey = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
    if (attr.value === null) {
      currentObj.push(`${propKey}: true`)
    }
    else if (attr.value.type === 'Literal') {
      currentObj.push(`${propKey}: ${JSON.stringify(attr.value.value)}`)
    }
    else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const expr = attr.value.expression
      const exprCode = ctx.compileExpression(expr, scopeRewrites)
      // Reactive getter for dynamic expressions; plain property for identifiers, constant literals/collections, and inline functions.
      if (isStaticPropExpr(expr, scopeRewrites))
        currentObj.push(`${propKey}: ${exprCode}`)
      else
        currentObj.push(`get ${propKey}() { return ${exprCode} }`)
    }
  }

  const meaningful = filterMeaningfulChildren(node.children)
  if (meaningful.length === 1) {
    const child = meaningful[0]!
    if (child.type === 'JSXText')
      currentObj.push(`children: ${JSON.stringify(decodeHtmlEntities(cleanJsxText(child.value)))}`)
    else if (isJsxNode(child))
      currentObj.push(`get children() { return ${compileRootJsx(ctx, child, scopeRewrites)} }`)
    else if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      currentObj.push(`get children() { return ${matchJsxMapCall(child.expression, ctx.jsxNodes) !== undefined ? compileFragmentChildren(ctx, node.children, scopeRewrites) : ctx.compileExpression(child.expression, scopeRewrites)} }`)
  }
  else if (meaningful.length > 1) {
    currentObj.push(`get children() { return ${compileFragmentChildren(ctx, node.children, scopeRewrites)} }`)
  }

  flushObj()

  if (!hasSpread)
    return `${callee}(${segments[0] ?? '{}'})`
  if (segments.length === 1)
    return `${callee}(${segments[0]!})`
  return `${callee}(${ctx.use('mergeProps')}(${segments.join(', ')}))`
}

/** Compiles a `.map()` JSX loop into either `__eachStatic` or keyed `__loop`, reusable for both element children and fragments. */
function compileLoopCall(
  ctx: DomCompilerCtx,
  match: MapCallMatch,
  scopeRewrites: ReadonlyMap<string, string>,
  skipArg = '',
): { isStatic: boolean, call: (p: string, a: string) => string } {
  const eachCode = ctx.compileExpression(match.target, scopeRewrites)
  const params = match.params
  const firstParam = params[0]
  const secondParam = params[1]
  const idxParam = secondParam?.type === 'Identifier'
    ? secondParam.name
    : secondParam?.type === 'AssignmentPattern' && secondParam.left.type === 'Identifier'
      ? secondParam.left.name
      : undefined

  // Fast path: a const array literal (e.g. `NAV.map(...)`) renders once through `eachStatic`.
  const isStaticArr = match.target.type === 'Identifier' && ctx.staticArrays.has(match.target.name) && !scopeRewrites.has(match.target.name)
  if (isStaticArr) {
    const rawParams = compileParamList(ctx.code, params, scopeRewrites, ctx.compileExpression)
    const shadowed = withoutBindings(scopeRewrites, params)
    const rowBody = match.isJsxBody ? compileRootJsx(ctx, match.body as JSXElement | JSXFragment, shadowed) : ctx.compileExpression(match.body, shadowed)
    return {
      isStatic: true,
      call: (p, a) => `${ctx.use('eachStatic')}(${p}, ${a}, ${eachCode}, (${rawParams}) => ${rowBody}${skipArg})`,
    }
  }

  const keyAst = match.isJsxBody ? extractKeyExpr(match.body) : extractBlockKeyExpr(match.body as BlockStatement)
  const rowSig = ctx.freshVar('_r')
  const idxSig = idxParam !== undefined ? ctx.freshVar('_i') : undefined
  const keyRewrites = withoutBindings(scopeRewrites, params)
  const { keyFn, rowRewrites, prelude } = ctx.compileLoopRow({ firstParam, idxParam, keyAst, rowSig, scopeRewrites, keyRewrites })
  if (idxParam !== undefined && idxSig !== undefined)
    rowRewrites.set(idxParam, `${idxSig}.value`)

  const rawRowBody = match.isJsxBody ? compileRootJsx(ctx, match.body as JSXElement | JSXFragment, rowRewrites) : ctx.compileExpression(match.body, rowRewrites)
  const rowBody = staticKeyInserts(ctx, ctx.withPrelude(rawRowBody, match.body, prelude))
  const rowParams = idxSig !== undefined ? `${rowSig}, ${idxSig}` : rowSig
  return {
    isStatic: false,
    call: (p, a) => `${ctx.use('loop')}(${p}, ${a}, () => ${eachCode}, ${keyFn}, (${rowParams}) => ${rowBody}${skipArg})`,
  }
}

// The key rewrite leaves `insert(el, () => _k0, ...)` where a child reads only the hoisted key: a bare name tracks nothing, so it is inserted once.
function staticKeyInserts(ctx: DomCompilerCtx, rowBody: string): string {
  const insertName = ctx.alias('insert')
  if (!rowBody.includes(`${insertName}(`))
    return rowBody
  return rowBody.replace(new RegExp(`\\b${insertName}\\((\\w+), \\(\\) => ([A-Za-z_$][\\w$]*), `, 'g'), (_, el: string, name: string) => `${ctx.use('insertStatic')}(${el}, ${name}, `)
}

function emitTextSlotOp(
  ctx: DomCompilerCtx,
  tree: ElementTreeState,
  elVar: string,
  domIndex: number,
  marker: HydrationMarker,
  open: string,
  close: string,
  exprCode: string,
  expr: Node,
  scopeRewrites: ReadonlyMap<string, string>,
): { html: string, nextIndex: number } {
  const txtVar = ctx.freshVar('_txt')
  let html: string
  let nextIndex: number
  if (marker === 'none') {
    html = ' '
    nextIndex = domIndex + 1
    tree.ops.push(`const ${txtVar} = ${ctx.use('firstText')}(${elVar});`)
  }
  else {
    const markerVar = requestTreeChild(ctx, tree, elVar, domIndex)
    if (marker === 'text') {
      html = `${open} ${close}`
      addSlot(tree.textSlotsByParent, elVar, domIndex + 1)
      nextIndex = domIndex + 3
    }
    else {
      html = `${open} `
      nextIndex = domIndex + 2
    }
    tree.ops.push(`const ${txtVar} = ${ctx.use('textAfter')}(${markerVar});`)
  }
  pushTextSlotOp(tree.ops, tree.depKeys, txtVar, exprCode, expr, scopeRewrites, ctx.use)
  return { html, nextIndex }
}

function buildElementHtml(
  ctx: DomCompilerCtx,
  tree: ElementTreeState,
  el: JSXElement,
  elVar: string,
  scopeRewrites: ReadonlyMap<string, string>,
): string {
  const tag = jsxTagName(el.openingElement.name)
  const rawTextTag = RAW_TEXT_ELEMENTS.has(tag) ? tag as 'style' | 'script' : undefined
  const postChildOps: string[] = []
  const attrHtml = compileElementAttributes({
    el, tag, elVar, scopeRewrites, staticStyleNames: ctx.staticStyleNames, ops: tree.ops, depKeys: tree.depKeys,
    postChildOps, delegatedEvents: ctx.delegatedEvents, use: ctx.use, freshVar: ctx.freshVar, compileExpression: ctx.compileExpression,
  })

  let html = `<${tag}${ctx.devSrc(el, tag)}${attrHtml}>`
  if (VOID_ELEMENTS.has(tag))
    return html

  if (rawTextTag !== undefined) {
    html += compileRawTextChildren(el, rawTextTag, elVar, scopeRewrites, tree.ops, ctx.use, ctx.compileExpression)
    return `${html}</${tag}>`
  }

  const planned = planChildSlots(el.children, { jsxNodes: ctx.jsxNodes, exprContext: ctx.exprContext })
  let domIndex = 0
  let prevWasStaticText = false

  const claimRangeAnchor = (marker: HydrationMarker, open: string, close: string): string => {
    if (marker !== 'range')
      return 'null'
    const v = requestTreeChild(ctx, tree, elVar, domIndex)
    html += open + close
    addSlot(tree.rangeSlotsByParent, elVar, domIndex + 1)
    domIndex += 2
    return v
  }

  // A value that reads no signal is inserted once, without an effect.
  const emitInsert = (valueCode: string, marker: HydrationMarker, open: string, close: string, isStatic = false): void => {
    const call = isStatic ? `${ctx.use('insertStatic')}(${elVar}, ${valueCode}` : `${ctx.use('insert')}(${elVar}, () => ${valueCode}`
    if (marker === 'none') {
      tree.ops.push(`${call}, null, null);`)
    }
    else if (marker === 'range-open') {
      const startVar = requestTreeChild(ctx, tree, elVar, domIndex)
      html += open
      domIndex++
      tree.ops.push(`${call}, null, ${startVar});`)
    }
    else {
      const startVar = requestTreeChild(ctx, tree, elVar, domIndex)
      const endVar = requestTreeChild(ctx, tree, elVar, domIndex + 1)
      html += open + close
      addSlot(tree.rangeSlotsByParent, elVar, domIndex + 1)
      domIndex += 2
      tree.ops.push(`${call}, ${endVar}, ${startVar});`)
    }
  }

  const prevSvgDepth = ctx.svgDepth
  if (tag === 'svg')
    ctx.svgDepth = 1
  else if (tag === 'foreignObject' || tag === 'math')
    ctx.svgDepth = 0

  try {
    for (const { slot, marker, open, close, nodeCapable } of planned) {
      if (slot.kind === 'static-text') {
        html += escapeStaticText(slot.fromLiteral ? slot.text : decodeHtmlEntities(slot.text))
        if (!prevWasStaticText) {
          domIndex++
          prevWasStaticText = true
        }
        continue
      }

      prevWasStaticText = false

      if (slot.kind === 'element') {
        const subOpsBefore = tree.ops.length
        const subWalkBefore = tree.walkPlan.length
        const placeholderVar = `__SUB_${ctx.nextVarId()}`
        const subHtml = buildElementHtml(ctx, tree, slot.node, placeholderVar, scopeRewrites)
        if (tree.ops.length > subOpsBefore || tree.walkPlan.length > subWalkBefore)
          tree.varAliases.set(placeholderVar, requestTreeChild(ctx, tree, elVar, domIndex))
        html += subHtml
        domIndex++
        continue
      }

      if (slot.kind === 'component' || slot.kind === 'fragment') {
        const renderedCode = slot.kind === 'component'
          ? compileComponentCall(ctx, slot.node, scopeRewrites)
          : compileRootJsx(ctx, slot.node, scopeRewrites)
        emitInsert(renderedCode, marker, open, close)
        continue
      }

      if (slot.kind === 'loop') {
        const anchorVar = claimRangeAnchor(marker, open, close)
        const skipArg = marker === 'none' && domIndex > 0 ? `, ${domIndex}` : ''
        const compiled = compileLoopCall(ctx, slot.match, scopeRewrites, skipArg)
        tree.ops.push(`${compiled.call(elVar, anchorVar)};`)
        continue
      }

      if (slot.kind === 'and-show') {
        const anchorVar = claimRangeAnchor(marker, open, close)
        const whenCode = ctx.compileExpression(slot.expr.left, scopeRewrites)
        const trueCode = compileRootJsx(ctx, slot.right, scopeRewrites)
        tree.ops.push(`${ctx.use('show')}(${elVar}, ${anchorVar}, () => ${whenCode}, () => ${trueCode});`)
        continue
      }

      if (slot.kind === 'ternary-show') {
        const anchorVar = claimRangeAnchor(marker, open, close)
        const whenCode = ctx.compileExpression(slot.expr.test, scopeRewrites)
        const trueCode = isJsxNode(slot.cons) ? compileRootJsx(ctx, slot.cons, scopeRewrites) : ctx.compileExpression(slot.cons, scopeRewrites)
        const falseCode = isJsxNode(slot.alt) ? compileRootJsx(ctx, slot.alt, scopeRewrites) : ctx.compileExpression(slot.alt, scopeRewrites)
        tree.ops.push(`${ctx.use('show')}(${elVar}, ${anchorVar}, () => ${whenCode}, () => ${trueCode}, () => ${falseCode});`)
        continue
      }

      const exprCode = ctx.compileExpression(slot.expr, scopeRewrites)
      if (nodeCapable) {
        emitInsert(exprCode, marker, open, close, isStaticPropExpr(slot.expr, scopeRewrites))
      }
      else {
        const res = emitTextSlotOp(ctx, tree, elVar, domIndex, marker, open, close, exprCode, slot.expr, scopeRewrites)
        html += res.html
        domIndex = res.nextIndex
      }
    }
  }
  finally {
    ctx.svgDepth = prevSvgDepth
  }

  for (const op of postChildOps)
    tree.ops.push(op)

  return `${html}</${tag}>`
}

function compileElementTree(ctx: DomCompilerCtx, rootEl: JSXElement, scopeRewrites: ReadonlyMap<string, string>): string {
  const rootVar = ctx.freshVar('_e')
  const tree: ElementTreeState = {
    ops: [], depKeys: new Map(), walkPlan: [], childRefs: new Map(),
    textSlotsByParent: new Map(), rangeSlotsByParent: new Map(), varAliases: new Map(),
  }

  const rootTag = jsxTagName(rootEl.openingElement.name)
  // A root only SVG has (a component under its parent's <svg>) puts its dynamic children in the SVG namespace too, `<a>` and `<title>` included.
  const prevSvgDepth = ctx.svgDepth
  if (prevSvgDepth === 0 && SVG_CHILD_TAGS.has(rootTag))
    ctx.svgDepth = 1
  let html: string
  try {
    html = buildElementHtml(ctx, tree, rootEl, rootVar, scopeRewrites)
  }
  finally {
    ctx.svgDepth = prevSvgDepth
  }
  resolveElementAliases(tree)
  coalesceLeafEffects(tree.ops, tree.depKeys, ctx.alias)

  const tmplName = ctx.freshVar('_t')
  const isSvg = ctx.svgDepth > 0 ? rootTag !== 'svg' : SVG_CHILD_TAGS.has(rootTag)
  ctx.templates.push({ name: tmplName, html, isSvg })

  const walkStmts = emitWalkStatements(rootVar, tree.walkPlan, tree.textSlotsByParent, tree.rangeSlotsByParent, ctx.use)
  if (walkStmts.length === 0 && tree.ops.length === 0)
    return `${tmplName}()`

  return `(() => { const ${rootVar} = ${tmplName}(); ${walkStmts.join(' ')} ${tree.ops.join(' ')} return ${rootVar}; })()`
}

function compileFragmentChildren(ctx: DomCompilerCtx, children: readonly JSXChild[], scopeRewrites: ReadonlyMap<string, string>): string {
  const planned = planChildSlots(children, { jsxNodes: ctx.jsxNodes, exprContext: ctx.exprContext, inFragment: true })
  if (planned.length === 0)
    return 'null'

  const hasSiblings = planned.length > 1
  // Coalesce consecutive static-text slots (e.g. `<>a{"b"}c</>`) so DOM matches the single merged SSR text node.
  const items: string[] = []
  let pendingStatic: string | undefined
  const flushStatic = () => {
    if (pendingStatic !== undefined) {
      items.push(`${ctx.use('fragText')}(${JSON.stringify(pendingStatic)})`)
      pendingStatic = undefined
    }
  }

  const emitFragRangeOp = (
    hydrate: (sVar: string) => string,
    mount: (pVar: string, mVar: string) => string,
    needsRemoveChild: boolean,
  ): string => {
    const sVar = ctx.freshVar('_s')
    const fVar = ctx.freshVar('_f')
    const mVar = ctx.freshVar('_m')
    const pVar = ctx.freshVar('_p')
    const removeProp = needsRemoveChild ? ', removeChild: (n) => n.parentNode && n.parentNode.removeChild(n)' : ''
    return `(() => { const ${sVar} = ${ctx.use('claimRange')}(); if (${sVar} !== null) { ${hydrate(sVar)}; return null; } const ${fVar} = document.createDocumentFragment(); ${fVar}.appendChild(document.createComment("")); const ${mVar} = ${fVar}.appendChild(document.createComment("")); const ${pVar} = { insertBefore: (n, r) => (${mVar}.parentNode || ${fVar}).insertBefore(n, r)${removeProp} }; ${mount(pVar, mVar)}; return ${fVar}; })()`
  }

  for (const { slot, marker } of planned) {
    if (slot.kind === 'static-text') {
      const decoded = slot.fromLiteral ? slot.text : decodeHtmlEntities(slot.text)
      pendingStatic = pendingStatic === undefined ? decoded : pendingStatic + decoded
      continue
    }
    flushStatic()

    if (slot.kind === 'element') {
      items.push(compileRootJsx(ctx, slot.node, scopeRewrites))
    }
    else if (slot.kind === 'component' || slot.kind === 'fragment') {
      const rendered = compileRootJsx(ctx, slot.node, scopeRewrites)
      items.push(hasSiblings ? `${ctx.use('fragInsert')}(() => ${rendered})` : rendered)
    }
    else if (slot.kind === 'loop') {
      const compiled = compileLoopCall(ctx, slot.match, scopeRewrites)
      if (compiled.isStatic) {
        const sVar = ctx.freshVar('_s')
        const fVar = ctx.freshVar('_f')
        items.push(`(() => { const ${sVar} = ${ctx.use('claimRange')}(); if (${sVar} !== null) { ${compiled.call(`${sVar}.parentNode`, sVar)}; return null; } const ${fVar} = document.createDocumentFragment(); ${compiled.call(fVar, 'null')}; return ${fVar}; })()`)
      }
      else {
        items.push(emitFragRangeOp(s => compiled.call(`${s}.parentNode`, s), (p, m) => compiled.call(p, m), true))
      }
    }
    else if (slot.kind === 'and-show') {
      const whenCode = ctx.compileExpression(slot.expr.left, scopeRewrites)
      const trueCode = compileRootJsx(ctx, slot.right, scopeRewrites)
      items.push(emitFragRangeOp(
        s => `${ctx.use('show')}(${s}.parentNode, ${s}, () => ${whenCode}, () => ${trueCode})`,
        (p, m) => `${ctx.use('show')}(${p}, ${m}, () => ${whenCode}, () => ${trueCode})`,
        false,
      ))
    }
    else if (slot.kind === 'ternary-show') {
      const whenCode = ctx.compileExpression(slot.expr.test, scopeRewrites)
      const trueCode = isJsxNode(slot.cons) ? compileRootJsx(ctx, slot.cons, scopeRewrites) : ctx.compileExpression(slot.cons, scopeRewrites)
      const falseCode = isJsxNode(slot.alt) ? compileRootJsx(ctx, slot.alt, scopeRewrites) : ctx.compileExpression(slot.alt, scopeRewrites)
      items.push(emitFragRangeOp(
        s => `${ctx.use('show')}(${s}.parentNode, ${s}, () => ${whenCode}, () => ${trueCode}, () => ${falseCode})`,
        (p, m) => `${ctx.use('show')}(${p}, ${m}, () => ${whenCode}, () => ${trueCode}, () => ${falseCode})`,
        false,
      ))
    }
    else {
      const exprCode = ctx.compileExpression(slot.expr, scopeRewrites)
      if (marker === 'range') {
        items.push(`${ctx.use('fragInsert')}(() => (${exprCode}))`)
      }
      else {
        const tVar = ctx.freshVar('_t')
        items.push(`(() => { const ${tVar} = ${ctx.use('fragText')}("", true); ${formatSetTextOp(tVar, `(${exprCode})`, slot.expr, scopeRewrites, ctx.use)} return ${tVar}; })()`)
      }
    }
  }
  flushStatic()

  return items.length === 1 ? items[0]! : `${ctx.use('frag')}(${items.join(', ')})`
}

function compileRootJsx(ctx: DomCompilerCtx, node: JSXElement | JSXFragment, scopeRewrites: ReadonlyMap<string, string>): string {
  if (node.type === 'JSXFragment')
    return compileFragmentChildren(ctx, node.children, scopeRewrites)
  return isComponentTag(jsxTagName(node.openingElement.name))
    ? compileComponentCall(ctx, node, scopeRewrites)
    : compileElementTree(ctx, node, scopeRewrites)
}

export function compileDom(filename: string, code: string, options: CompileDomOptions = {}): CompileDomResult {
  const program = options.analysis?.program ?? parseTsx(filename, code)
  const analysis = options.analysis ?? analyzeModule(filename, code, program)

  if (!analysis.hasJsx && !analysis.hasLoadExport)
    return { code, analysis }

  const staticArrays = literalArrayConsts(program)
  const loadNodes = new Set<Node>(loadDeclarations(program))
  const jsxNodes = analysis.jsxNodes
  const exprContext = getExprContext(analysis)
  const staticStyleNames = collectStaticStyleNames(program, exprContext.primitiveVars)
  const devSrc = createDevSourceAttr(filename, code, options.devSourceRoot)

  const editor = new SourceEditor(code)
  const used = new Set<string>()
  const templates: { name: string, html: string, isSvg?: boolean }[] = []
  const delegatedEvents = new Set<string>()
  const taken = new Set(code.match(/\b_[\w$]*/g))
  const counters = new Map<string, number>()
  let varCounter = 0

  const alias = runtimeAlias(code)
  const use = (name: string): string => {
    used.add(name)
    return alias(name)
  }
  const freshVar = (prefix = '_e'): string => {
    let n = counters.get(prefix) ?? 0
    let name: string
    do {
      name = `${prefix}${n++}`
    } while (taken.has(name))
    counters.set(prefix, n)
    taken.add(name)
    return name
  }

  // Client builds keep the `load` binding, so every export form stays valid, and drop its server-only code.
  for (const node of loadNodes) {
    if (node.type === 'FunctionDeclaration' && node.id !== null)
      editor.replace(node.start, node.end, `const ${node.id.name} = undefined`)
    else
      editor.replace(node.start, node.end, 'undefined')
  }

  const { compileLoopRow, withPrelude, extractDestructuredParam, buildCompiledFunction, processFunction } = createPropCompiler({
    code,
    editor,
    jsxNodes,
    use,
    freshVar,
    compileExpression: (node, rewrites) => compileExpression(node, rewrites),
  })

  function compileNestedComponent(fn: ArrowFunctionExpression | OxcFunction, outerRewrites: ReadonlyMap<string, string>): string | undefined {
    if (!containsJsx(fn.body, jsxNodes))
      return undefined
    if (extractDestructuredParam(fn.params[0]) === undefined)
      return undefined
    return buildCompiledFunction(fn, outerRewrites)
  }

  function compileExpression(node: Node, scopeRewrites: ReadonlyMap<string, string>): string {
    return rewriteFreeIdentifiers(code, node, scopeRewrites, jsxNodes, (n, r) => compileRootJsx(ctx, n, r), compileNestedComponent)
  }

  const ctx: DomCompilerCtx = {
    code, analysis, jsxNodes, exprContext, staticArrays, staticStyleNames, devSrc, templates, delegatedEvents,
    svgDepth: 0, alias, use, freshVar, nextVarId: () => varCounter++, compileExpression, compileLoopRow, withPrelude,
  }

  walk(program, (node) => {
    if (loadNodes.has(node))
      return false
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      processFunction(node)
      return false
    }
    if (isJsxNode(node)) {
      editor.replace(node.start, node.end, compileRootJsx(ctx, node, new Map()))
      return false
    }
    return undefined
  })

  const header = moduleHeader(used, templates, delegatedEvents, alias)
  if (header !== '')
    editor.prepend(header)

  return { code: editor.toString(), analysis }
}
